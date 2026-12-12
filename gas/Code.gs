/**
 * Generic Workout PWA — Google Apps Script JSON Bridge ("Bring Your Own Google Sheet")
 *
 * Setup (one-time, ~3 minutes):
 * 1. Open your Google Sheet -> Extensions -> Apps Script.
 * 2. Paste this entire file into Code.gs and Save.
 * 3. Set your personal PIN in Project Settings -> Script Properties:
 *      Key:   APP_PIN
 *      Value: <your-secret-pin>
 *    (Or run setAppPin("your-pin") once from the Apps Script editor.)
 * 4. Click Deploy -> New deployment -> Web app:
 *      Execute as:     Me
 *      Who has access: Anyone
 * 5. Copy the Web App URL (ends with /exec) and pair it in the PWA.
 *
 * Security:
 * - Never hardcode your PIN in this file.
 * - All data requests use POST with Content-Type: text/plain;charset=utf-8
 *   so iOS Safari/Chrome skip CORS preflight OPTIONS and never put PINs in URLs.
 */

const APP_PLAN_TAB = "AppPlan";
const APP_LOGS_TAB = "AppLogs";
const APP_HR_TAB = "AppHeartRate";
const APP_PLAN_CHUNK_LIMIT = 40000;
// Google Sheets hard limit is 50,000 characters per cell; stay safely below it.
const SHEET_CELL_CHAR_LIMIT = 49000;
// Spare rows added whenever an append would run past the sheet grid (getRange() throws out of bounds).
const SHEET_GROW_PADDING_ROWS = 200;
// Lock wait budget (ms). On timeout we return a retryable "busy" error instead of throwing.
const LOCK_WAIT_MS = 20000;
// Stored inside segments_json when the user explicitly cleared all Metcon segments, so the
// "cleared" decision survives round-trips without changing the 22-column AppHeartRate schema.
const SEGMENTS_CLEARED_MARKER_KIND = "cleared";
// Link statuses chosen by the user that non-user (auto re-sync) pushes must never override.
const USER_OWNED_LINK_STATUSES = ["manual", "dismissed"];

const APP_HR_HEADERS = [
  "hr_workout_id",
  "updated_at",
  "source",
  "activity_type",
  "display_name",
  "date_iso",
  "start_iso",
  "end_iso",
  "utc_offset_sec",
  "duration_sec",
  "linked_week",
  "linked_day_key",
  "link_status",
  "avg_hr",
  "max_hr",
  "min_hr",
  "active_kcal",
  "hr_recovery_1m",
  "sample_step_sec",
  "zones_json",
  "segments_json",
  "samples_json",
];

const APP_LOGS_HEADERS = [
  "log_key",
  "updated_at",
  "week",
  "day_key",
  "date_iso",
  "record_type",
  "block_key",
  "exercise",
  "done",
  "actual_load",
  "actual_effort",
  "notes",
  "day_status",
  "metric_1",
  "metric_2",
  "metric_3",
  "feeling",
  "mode_flags",
  "metrics_json",
];

// 1-based column groups stored as Plain Text ("@") so Sheets never coerces user text:
// e.g. date_iso "2026-12-12" -> Date, RPE "7-8" -> Date, "1:30" -> time, "=..."/"+..." -> formula.
// AppLogs: A:B, D:H, J:M, R:S (week C, done I, metric_1..3 N:P, feeling Q stay numeric/boolean).
const APP_LOGS_TEXT_COL_GROUPS = [
  [1, 2],
  [4, 8],
  [10, 13],
  [18, 19],
];
// AppHeartRate: A:H, L:M, T:V (numeric telemetry columns stay numeric).
const APP_HR_TEXT_COL_GROUPS = [
  [1, 8],
  [12, 13],
  [20, 22],
];

/**
 * Optional editor helper: set your PIN in Script Properties without using UI.
 * Run once in the Apps Script editor, then delete the literal PIN if you typed it.
 */
function setAppPin(pin) {
  const clean = String(pin || "").trim();
  if (clean.length < 4) {
    throw new Error("PIN must be at least 4 characters.");
  }
  PropertiesService.getScriptProperties().setProperty("APP_PIN", clean);
  return "APP_PIN saved in Script Properties.";
}

/**
 * Optional BYOS helper: populate AppPlan and AppLogs in a brand-new Google Sheet
 * from a canonical PlanBundle v1.0 JSON string (e.g., templates/starter-plan.json).
 */
function initStarterSheets(planBundleJson) {
  const bundle = typeof planBundleJson === "string" ? JSON.parse(planBundleJson) : planBundleJson;
  if (!bundle || bundle.schema_version !== "1.0") {
    throw new Error("Expected a canonical PlanBundle with schema_version '1.0'.");
  }
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const ts = bundle.generated_at || new Date().toISOString();

  let planSheet = ss.getSheetByName(APP_PLAN_TAB);
  if (!planSheet) {
    planSheet = ss.insertSheet(APP_PLAN_TAB);
  }
  planSheet.clearContents();

  const rows = [["key", "updated_at", "json_chunk"]];
  appendChunkedRows_(rows, "meta", Object.assign({}, bundle.meta || {}, { schema_version: bundle.schema_version }), ts);
  appendChunkedRows_(rows, "benchmarks", bundle.benchmarks || [], ts);
  (bundle.weeks || []).forEach(function (wk) {
    appendChunkedRows_(rows, "week_" + wk.week, wk, ts);
  });

  ensureRowCapacity_(planSheet, rows.length, [[1, 3]]);
  // Plain Text so JSON chunks starting with "=", "+" or "-" are never parsed as formulas.
  applyTextFormat_(planSheet, 1, Math.max(sheetMaxRows_(planSheet), rows.length), [[1, 3]]);
  planSheet.getRange(1, 1, rows.length, 3).setValues(rows);
  if (typeof planSheet.hideSheet === "function") {
    planSheet.hideSheet();
  }

  ensureAppLogsSheet_(ss);
  ensureAppHeartRateSheet_(ss);
  return { ok: true, planEntries: rows.length - 1 };
}

/**
 * Safe health check (never exposes sheet data or PIN).
 */
function doGet() {
  const configured = Boolean(PropertiesService.getScriptProperties().getProperty("APP_PIN"));
  return jsonResponse_({
    ok: true,
    service: "workout-pwa-gas-bridge",
    version: "1.1",
    configured: configured,
    serverTime: new Date().toISOString(),
  });
}

/**
 * Authenticated JSON endpoint for PWA pull and push.
 * Accepts POST bodies sent as text/plain;charset=utf-8 (CORS simple request on iOS).
 */
function doPost(e) {
  try {
    const rawBody = e && e.postData && e.postData.contents ? String(e.postData.contents) : "";
    if (!rawBody) {
      return jsonResponse_({ ok: false, error: "empty_body" });
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch (_err) {
      return jsonResponse_({ ok: false, error: "invalid_json" });
    }

    const auth = verifyPin_(payload && payload.pin);
    if (!auth.ok) {
      return jsonResponse_(auth);
    }

    const action = String((payload && payload.action) || "").trim().toLowerCase();
    if (action === "pull") {
      return jsonResponse_(handlePull_());
    }
    if (action === "push") {
      return jsonResponse_(handlePush_(payload));
    }
    if (action === "push_hr") {
      return jsonResponse_(handlePushHr_(payload));
    }

    return jsonResponse_({ ok: false, error: "unknown_action" });
  } catch (err) {
    return jsonResponse_({
      ok: false,
      error: "server_error",
      message: err && err.message ? String(err.message) : String(err),
    });
  }
}

function handlePull_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const bundle = readAppPlan_(ss);
  const logs = readAppLogs_(ss, bundle.meta);
  const hrSessions = readAppHeartRate_(ss);
  return {
    ok: true,
    bundle: bundle,
    logs: logs,
    hrSessions: hrSessions,
    serverTime: new Date().toISOString(),
  };
}

function handlePush_(payload) {
  const records = Array.isArray(payload && payload.records) ? payload.records : [];
  if (!records.length) {
    return {
      ok: true,
      synced: 0,
      skipped_stale: 0,
      warnings: [],
      rejected: [],
      serverTime: new Date().toISOString(),
    };
  }

  const lock = LockService.getScriptLock();
  if (!acquireLock_(lock)) {
    return busyResponse_();
  }
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const logsSheet = ensureAppLogsSheet_(ss);
    const metricOrder = getMetricOrder_(ss);
    const tz = spreadsheetTimeZone_(ss);

    const lastRow = logsSheet.getLastRow();
    const keyToRow = {};
    const keyToUpdated = {};
    if (lastRow >= 2) {
      const existing = logsSheet.getRange(2, 1, lastRow - 1, 2).getValues();
      for (let i = 0; i < existing.length; i++) {
        const k = String(existing[i][0] || "").trim();
        if (k) {
          keyToRow[k] = i + 2;
          keyToUpdated[k] = cellText_(existing[i][1], tz, "datetime").trim();
        }
      }
    }

    let synced = 0;
    let skippedStale = 0;
    const warnings = [];
    const rejected = [];
    const appendBatch = [];
    const appendIndexByKey = {};

    // In-batch dedupe: only the newest copy of each log_key is written (ties -> last occurrence).
    const winnerIdx = {};
    for (let r = 0; r < records.length; r++) {
      const rec = records[r];
      if (!rec || !rec.log_key) continue;
      const k = String(rec.log_key).trim();
      const ts = String(rec.updated_at || "").trim();
      if (winnerIdx[k] === undefined || ts >= String(records[winnerIdx[k]].updated_at || "").trim()) {
        winnerIdx[k] = r;
      }
    }

    for (let r = 0; r < records.length; r++) {
      const rec = records[r];
      if (!rec || !rec.log_key) {
        warnings.push("Skipped record missing log_key at index " + r);
        continue;
      }

      const logKey = String(rec.log_key).trim();
      if (winnerIdx[logKey] !== r) {
        skippedStale += 1; // superseded by a newer copy in the same batch
        continue;
      }
      const incomingTs = String(rec.updated_at || new Date().toISOString()).trim();
      const existingTs = keyToUpdated[logKey] || "";

      if (existingTs && incomingTs < existingTs) {
        skippedStale += 1;
        continue;
      }

      try {
        const rowVals = serializeLogRecord_(rec, incomingTs, metricOrder, warnings);
        if (keyToRow[logKey]) {
          applyTextFormat_(logsSheet, keyToRow[logKey], 1, APP_LOGS_TEXT_COL_GROUPS);
          logsSheet.getRange(keyToRow[logKey], 1, 1, APP_LOGS_HEADERS.length).setValues([rowVals]);
        } else if (appendIndexByKey[logKey] !== undefined) {
          appendBatch[appendIndexByKey[logKey]] = rowVals;
        } else {
          appendIndexByKey[logKey] = appendBatch.length;
          appendBatch.push(rowVals);
        }
        keyToUpdated[logKey] = incomingTs;
        synced += 1;
      } catch (err) {
        rejected.push({ log_key: logKey, error: errMessage_(err) });
        continue;
      }

      const mirrorWarn = mirrorToVisualWeek_(ss, rec, metricOrder);
      if (mirrorWarn) {
        warnings.push(mirrorWarn);
      }
    }

    if (appendBatch.length > 0) {
      const startRow = Math.max(lastRow + 1, 2);
      ensureRowCapacity_(logsSheet, startRow + appendBatch.length - 1, APP_LOGS_TEXT_COL_GROUPS);
      applyTextFormat_(logsSheet, startRow, appendBatch.length, APP_LOGS_TEXT_COL_GROUPS);
      logsSheet.getRange(startRow, 1, appendBatch.length, APP_LOGS_HEADERS.length).setValues(appendBatch);
    }

    return {
      ok: true,
      synced: synced,
      skipped_stale: skippedStale,
      warnings: warnings,
      rejected: rejected,
      serverTime: new Date().toISOString(),
    };
  } finally {
    lock.releaseLock();
  }
}

function readAppPlan_(ss) {
  const sheet = ss.getSheetByName(APP_PLAN_TAB);
  if (!sheet || sheet.getLastRow() < 2) {
    throw new Error("AppPlan tab is missing or empty.");
  }
  const tz = spreadsheetTimeZone_(ss);
  const values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 3).getValues();
  const grouped = {};
  let latestUpdated = "";

  for (let i = 0; i < values.length; i++) {
    const rawKey = cellText_(values[i][0], tz, "text").trim();
    const updatedAt = cellText_(values[i][1], tz, "datetime").trim();
    const chunk = cellText_(values[i][2], tz, "text");
    if (!rawKey) continue;
    if (updatedAt > latestUpdated) latestUpdated = updatedAt;

    let baseKey = rawKey;
    let idx = 0;
    const hashPos = rawKey.lastIndexOf("#");
    if (hashPos > 0) {
      const suffix = rawKey.slice(hashPos + 1);
      if (/^\d+$/.test(suffix)) {
        baseKey = rawKey.slice(0, hashPos);
        idx = parseInt(suffix, 10);
      }
    }
    if (!grouped[baseKey]) grouped[baseKey] = [];
    grouped[baseKey].push({ idx: idx, chunk: chunk });
  }

  const parsed = {};
  Object.keys(grouped).forEach(function (baseKey) {
    grouped[baseKey].sort(function (a, b) {
      return a.idx - b.idx;
    });
    const joined = grouped[baseKey]
      .map(function (p) {
        return p.chunk;
      })
      .join("");
    parsed[baseKey] = JSON.parse(joined);
  });

  const metaRaw = parsed.meta || {};
  const schemaVersion = metaRaw.schema_version || "1.0";
  const weeks = [];
  Object.keys(parsed).forEach(function (k) {
    if (/^week_\d+$/.test(k)) {
      weeks.push(parsed[k]);
    }
  });
  weeks.sort(function (a, b) {
    return Number(a.week) - Number(b.week);
  });

  return {
    schema_version: schemaVersion,
    generated_at: latestUpdated,
    meta: metaRaw,
    benchmarks: Array.isArray(parsed.benchmarks) ? parsed.benchmarks : [],
    weeks: weeks,
  };
}

function readAppLogs_(ss, meta) {
  const sheet = ss.getSheetByName(APP_LOGS_TAB);
  if (!sheet || sheet.getLastRow() < 2) {
    return [];
  }
  const tz = spreadsheetTimeZone_(ss);
  const values = sheet.getRange(2, 1, sheet.getLastRow() - 1, APP_LOGS_HEADERS.length).getValues();
  const schemaMetrics =
    meta && meta.checkin_schema && Array.isArray(meta.checkin_schema.metrics)
      ? meta.checkin_schema.metrics.map(function (m) {
          return m.key;
        })
      : ["metric_1", "metric_2", "metric_3"];

  const out = [];
  for (let i = 0; i < values.length; i++) {
    const row = values[i];
    const logKey = cellText_(row[0], tz, "text").trim();
    if (!logKey) continue;

    let metrics = {};
    const rawJson = cellText_(row[18], tz, "text").trim();
    if (rawJson) {
      try {
        const obj = JSON.parse(rawJson);
        if (obj && typeof obj === "object") {
          Object.keys(obj).forEach(function (k) {
            if (obj[k] !== "" && obj[k] !== null && obj[k] !== undefined) {
              metrics[k] = Number(obj[k]);
            }
          });
        }
      } catch (_err) {
        metrics = {};
      }
    } else {
      for (let m = 0; m < 3; m++) {
        const val = row[13 + m];
        if (val !== "" && val !== null && val !== undefined) {
          const mk = schemaMetrics[m] || "metric_" + (m + 1);
          metrics[mk] = Number(val);
        }
      }
    }

    const doneRaw = row[8];
    const doneVal =
      doneRaw === true || String(doneRaw).toUpperCase() === "TRUE"
        ? true
        : doneRaw === false || String(doneRaw).toUpperCase() === "FALSE"
          ? false
          : null;

    const feelingRaw = row[16];
    const feelingVal =
      feelingRaw !== "" && feelingRaw !== null && feelingRaw !== undefined ? Number(feelingRaw) : null;

    out.push({
      log_key: logKey,
      updated_at: cellText_(row[1], tz, "datetime"),
      week: row[2] !== "" && row[2] !== null ? Number(row[2]) : null,
      day_key: cellText_(row[3], tz, "text"),
      date_iso: cellText_(row[4], tz, "date"),
      record_type: cellText_(row[5], tz, "text"),
      block_key: cellText_(row[6], tz, "text"),
      exercise: cellText_(row[7], tz, "text"),
      done: doneVal,
      actual_load: cellText_(row[9], tz, "text"),
      actual_effort: cellText_(row[10], tz, "text"),
      notes: cellText_(row[11], tz, "text"),
      day_status: cellText_(row[12], tz, "text"),
      metrics: metrics,
      feeling: feelingVal,
      mode_flags: cellText_(row[17], tz, "text"),
    });
  }
  return out;
}

function serializeLogRecord_(rec, ts, metricOrder, warnings) {
  const cleanMetrics = {};
  if (rec.metrics && typeof rec.metrics === "object") {
    Object.keys(rec.metrics).forEach(function (k) {
      const v = rec.metrics[k];
      if (v !== "" && v !== null && v !== undefined && !Number.isNaN(Number(v))) {
        cleanMetrics[k] = Number(v);
      }
    });
  }

  const m1 = metricOrder[0] && cleanMetrics[metricOrder[0]] !== undefined ? cleanMetrics[metricOrder[0]] : "";
  const m2 = metricOrder[1] && cleanMetrics[metricOrder[1]] !== undefined ? cleanMetrics[metricOrder[1]] : "";
  const m3 = metricOrder[2] && cleanMetrics[metricOrder[2]] !== undefined ? cleanMetrics[metricOrder[2]] : "";

  const doneCell = rec.done === true ? true : rec.done === false ? false : "";
  const feelingCell =
    rec.feeling !== "" && rec.feeling !== null && rec.feeling !== undefined ? Number(rec.feeling) : "";
  const metricsJson = Object.keys(cleanMetrics).length > 0 ? JSON.stringify(cleanMetrics) : "";

  let notesStr = String(rec.notes || "");
  if (notesStr.length > SHEET_CELL_CHAR_LIMIT) {
    notesStr = notesStr.slice(0, SHEET_CELL_CHAR_LIMIT);
    if (Array.isArray(warnings)) {
      warnings.push("Truncated oversized notes for " + rec.log_key);
    }
  }

  const loadVal =
    rec.actual_load !== undefined && rec.actual_load !== null ? sanitizeSheetCell_(parseNumberIfClean_(rec.actual_load)) : "";
  const effortVal =
    rec.actual_effort !== undefined && rec.actual_effort !== null
      ? sanitizeSheetCell_(parseNumberIfClean_(rec.actual_effort))
      : "";

  return [
    sanitizeSheetCell_(String(rec.log_key).trim()),
    String(ts || ""),
    rec.week !== undefined && rec.week !== null && rec.week !== "" ? Number(rec.week) : "",
    sanitizeSheetCell_(String(rec.day_key || "")),
    String(rec.date_iso || ""),
    sanitizeSheetCell_(String(rec.record_type || "")),
    sanitizeSheetCell_(String(rec.block_key || "")),
    sanitizeSheetCell_(String(rec.exercise || "")),
    doneCell,
    loadVal,
    effortVal,
    sanitizeSheetCell_(notesStr),
    sanitizeSheetCell_(String(rec.day_status || "")),
    m1,
    m2,
    m3,
    feelingCell,
    sanitizeSheetCell_(String(rec.mode_flags || "")),
    metricsJson,
  ];
}

function mirrorToVisualWeek_(ss, rec, metricOrder) {
  try {
    const visualRow = Number(rec.visual_row || 0);
    const weekNum = Number(rec.week || 0);
    if (!visualRow || !weekNum) return null;

    const tabName = String(rec.visual_tab || "Week " + weekNum);
    const sheet = ss.getSheetByName(tabName);
    if (!sheet) return null; // BYOS sheet without visual Week N tab — skip silently

    const rtype = String(rec.record_type || "");
    if (rtype === "block") {
      if (rec.done === true || rec.done === false) {
        sheet.getRange(visualRow, 7).setValue(rec.done); // Col G checkbox
      }
    } else if (rtype === "exercise") {
      if (rec.actual_load !== undefined && rec.actual_load !== null) {
        setVisualCell_(sheet.getRange(visualRow, 8), parseNumberIfClean_(rec.actual_load)); // Col H Actual load
      }
      if (rec.actual_effort !== undefined && rec.actual_effort !== null) {
        setVisualCell_(sheet.getRange(visualRow, 9), parseNumberIfClean_(rec.actual_effort)); // Col I Actual effort
      }
      if (rec.notes !== undefined && rec.notes !== null) {
        const notesRow = Number(rec.visual_notes_row || visualRow);
        setVisualCell_(sheet.getRange(notesRow, 10), String(rec.notes)); // Col J Results & Notes
      }
    } else if (rtype === "checkin") {
      const m = rec.metrics && typeof rec.metrics === "object" ? rec.metrics : {};
      const m1 = metricOrder[0] && m[metricOrder[0]] !== undefined && m[metricOrder[0]] !== "" ? Number(m[metricOrder[0]]) : "";
      const m2 = metricOrder[1] && m[metricOrder[1]] !== undefined && m[metricOrder[1]] !== "" ? Number(m[metricOrder[1]]) : "";
      const m3 = metricOrder[2] && m[metricOrder[2]] !== undefined && m[metricOrder[2]] !== "" ? Number(m[metricOrder[2]]) : "";
      const feel = rec.feeling !== "" && rec.feeling !== null && rec.feeling !== undefined ? Number(rec.feeling) : "";

      setVisualCell_(sheet.getRange(visualRow, 3), String(rec.day_status || "")); // Col C Day Status
      sheet.getRange(visualRow, 5).setValue(m1); // Col E Metric 1
      sheet.getRange(visualRow, 6).setValue(m2); // Col F Metric 2
      sheet.getRange(visualRow, 7).setValue(m3); // Col G Metric 3
      sheet.getRange(visualRow, 8).setValue(feel); // Col H Feeling (1-5)
      setVisualCell_(sheet.getRange(visualRow, 9), String(rec.notes || "")); // Col I Session Notes
    }
    return null;
  } catch (err) {
    return "Visual mirror skipped for " + rec.log_key + ": " + errMessage_(err);
  }
}

function setVisualCell_(range, val) {
  if (typeof val === "string" && val !== "") {
    if (/^[=+\-@]/.test(val)) {
      if (typeof range.setNumberFormat === "function") {
        range.setNumberFormat("General");
      }
      range.setValue(sanitizeSheetCell_(val));
    } else {
      if (typeof range.setNumberFormat === "function") {
        range.setNumberFormat("@");
      }
      range.setValue(val);
    }
    return;
  }
  range.setValue(val);
}

function getMetricOrder_(ss) {
  try {
    const plan = readAppPlan_(ss);
    if (plan.meta && plan.meta.checkin_schema && Array.isArray(plan.meta.checkin_schema.metrics)) {
      return plan.meta.checkin_schema.metrics.map(function (m) {
        return m.key;
      });
    }
  } catch (_err) {
    // Fallback below
  }
  return ["metric_1", "metric_2", "metric_3"];
}

function ensureAppLogsSheet_(ss) {
  let sheet = ss.getSheetByName(APP_LOGS_TAB);
  if (!sheet) {
    sheet = ss.insertSheet(APP_LOGS_TAB);
  }
  if (sheet.getLastRow() === 0) {
    applyTextFormat_(sheet, 1, sheetMaxRows_(sheet), APP_LOGS_TEXT_COL_GROUPS);
    sheet.getRange(1, 1, 1, APP_LOGS_HEADERS.length).setValues([APP_LOGS_HEADERS]);
    if (typeof sheet.setFrozenRows === "function") {
      sheet.setFrozenRows(1);
    }
  }
  return sheet;
}

function ensureAppHeartRateSheet_(ss) {
  let sheet = ss.getSheetByName(APP_HR_TAB);
  if (!sheet) {
    sheet = ss.insertSheet(APP_HR_TAB);
    if (typeof sheet.hideSheet === "function") {
      sheet.hideSheet();
    }
  }
  if (sheet.getLastRow() === 0) {
    applyTextFormat_(sheet, 1, sheetMaxRows_(sheet), APP_HR_TEXT_COL_GROUPS);
    sheet.getRange(1, 1, 1, APP_HR_HEADERS.length).setValues([APP_HR_HEADERS]);
    if (typeof sheet.setFrozenRows === "function") {
      sheet.setFrozenRows(1);
    }
  }
  return sheet;
}

function handlePushHr_(payload) {
  const sessions = Array.isArray(payload && payload.sessions) ? payload.sessions : [];
  if (!sessions.length) {
    return {
      ok: true,
      synced: 0,
      skipped_stale: 0,
      warnings: [],
      rejected: [],
      merged_sessions: [],
      serverTime: new Date().toISOString(),
    };
  }

  const lock = LockService.getScriptLock();
  if (!acquireLock_(lock)) {
    return busyResponse_();
  }
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const hrSheet = ensureAppHeartRateSheet_(ss);
    const tz = spreadsheetTimeZone_(ss);

    const lastRow = hrSheet.getLastRow();
    const existingById = {};
    if (lastRow >= 2) {
      const rows = hrSheet.getRange(2, 1, lastRow - 1, APP_HR_HEADERS.length).getValues();
      for (let i = 0; i < rows.length; i++) {
        const id = cellText_(rows[i][0], tz, "text").trim();
        if (!id) continue;
        const decodedSegs = decodeSegmentsCell_(rows[i][20]);
        existingById[id] = {
          rowNum: i + 2,
          batchIdx: -1,
          updated_at: cellText_(rows[i][1], tz, "datetime").trim(),
          linked_week: numOrNull_(rows[i][10]),
          linked_day_key: cellText_(rows[i][11], tz, "text").trim(),
          link_status: cellText_(rows[i][12], tz, "text").trim().toLowerCase() || "unlinked",
          segments: decodedSegs.segments,
          segments_cleared: decodedSegs.segments_cleared,
        };
      }
    }

    // In-batch dedupe: only process the newest copy per hr_workout_id (ties -> last occurrence).
    // Preserve user intent if an earlier item in the same batch carried explicit user intent at the same ts.
    const winnerIdx = {};
    for (let s = 0; s < sessions.length; s++) {
      const raw = sessions[s];
      if (!raw || !raw.hr_workout_id) continue;
      const id = String(raw.hr_workout_id).trim();
      const ts = String(raw.updated_at || "").trim();
      if (winnerIdx[id] === undefined || ts >= String(sessions[winnerIdx[id]].updated_at || "").trim()) {
        winnerIdx[id] = s;
      }
    }

    let synced = 0;
    let skippedStale = 0;
    const warnings = [];
    const rejected = [];
    const mergedSessions = [];
    const appendBatch = [];

    for (let s = 0; s < sessions.length; s++) {
      const raw = sessions[s];
      if (!raw || !raw.hr_workout_id) {
        warnings.push("Skipped HR session missing hr_workout_id at index " + s);
        continue;
      }

      const id = String(raw.hr_workout_id).trim();
      if (winnerIdx[id] !== s) {
        skippedStale += 1;
        continue;
      }

      const incomingTs = String(raw.updated_at || new Date().toISOString()).trim();
      const prev = existingById[id];

      if (prev && prev.updated_at && incomingTs < prev.updated_at) {
        skippedStale += 1;
        continue;
      }

      const merged = Object.assign({}, raw);
      merged.hr_workout_id = id;
      merged.updated_at = incomingTs;
      const incomingLinkIntent = String(raw.link_intent || "").trim().toLowerCase();
      const incomingSegIntent = String(raw.segments_intent || "").trim().toLowerCase();
      const incomingLinkStatus = String(merged.link_status || "unlinked").trim().toLowerCase();
      merged.link_status = incomingLinkStatus || "unlinked";
      merged.segments = Array.isArray(merged.segments)
        ? merged.segments.filter(function (seg) {
            return seg && seg.kind !== SEGMENTS_CLEARED_MARKER_KIND;
          })
        : [];
      merged.segments_cleared = Boolean(raw.segments_cleared) && merged.segments.length === 0;

      // Preserve existing user-owned day links ("manual" or "dismissed") and user-owned segments
      // ("user_confirmed" or explicitly cleared) against non-user auto re-syncs, while honoring
      // explicit user unlinks, reassignments, clears, and re-detections (intent === "user").
      if (prev) {
        const prevLinkUserOwned = USER_OWNED_LINK_STATUSES.indexOf(prev.link_status) !== -1;
        const incomingLinkUserOwned =
          incomingLinkIntent === "user" || USER_OWNED_LINK_STATUSES.indexOf(incomingLinkStatus) !== -1;
        if (prevLinkUserOwned && !incomingLinkUserOwned) {
          merged.linked_week = prev.linked_week;
          merged.linked_day_key = prev.linked_day_key;
          merged.link_status = prev.link_status;
        }

        const prevHasConfirmed = prev.segments.some(function (seg) {
          return seg && seg.user_confirmed === true;
        });
        const incomingHasConfirmed = merged.segments.some(function (seg) {
          return seg && seg.user_confirmed === true;
        });
        const incomingSegUserOwned = incomingSegIntent === "user" || incomingHasConfirmed;

        if (!incomingSegUserOwned) {
          if (prevHasConfirmed) {
            merged.segments = prev.segments;
            merged.segments_cleared = false;
          } else if (prev.segments_cleared) {
            merged.segments = [];
            merged.segments_cleared = true;
          }
        }
      }

      try {
        const rowVals = serializeHrSession_(merged, incomingTs, warnings);
        if (prev && prev.rowNum > 0) {
          applyTextFormat_(hrSheet, prev.rowNum, 1, APP_HR_TEXT_COL_GROUPS);
          hrSheet.getRange(prev.rowNum, 1, 1, APP_HR_HEADERS.length).setValues([rowVals]);
          prev.updated_at = incomingTs;
          prev.linked_week = numOrNull_(merged.linked_week);
          prev.linked_day_key = String(merged.linked_day_key || "");
          prev.link_status = merged.link_status;
          prev.segments = merged.segments;
          prev.segments_cleared = merged.segments_cleared;
        } else if (prev && prev.batchIdx >= 0) {
          appendBatch[prev.batchIdx] = rowVals;
          prev.updated_at = incomingTs;
          prev.linked_week = numOrNull_(merged.linked_week);
          prev.linked_day_key = String(merged.linked_day_key || "");
          prev.link_status = merged.link_status;
          prev.segments = merged.segments;
          prev.segments_cleared = merged.segments_cleared;
        } else {
          const batchIdx = appendBatch.length;
          appendBatch.push(rowVals);
          existingById[id] = {
            rowNum: -1,
            batchIdx: batchIdx,
            updated_at: incomingTs,
            linked_week: numOrNull_(merged.linked_week),
            linked_day_key: String(merged.linked_day_key || ""),
            link_status: merged.link_status,
            segments: merged.segments,
            segments_cleared: merged.segments_cleared,
          };
        }
        synced += 1;
        mergedSessions.push({
          hr_workout_id: id,
          updated_at: incomingTs,
          linked_week: numOrNull_(merged.linked_week),
          linked_day_key: String(merged.linked_day_key || ""),
          link_status: merged.link_status,
          segments: merged.segments,
          segments_cleared: merged.segments_cleared,
        });
      } catch (err) {
        rejected.push({ hr_workout_id: id, error: errMessage_(err) });
      }
    }

    if (appendBatch.length > 0) {
      const startRow = Math.max(lastRow + 1, 2);
      ensureRowCapacity_(hrSheet, startRow + appendBatch.length - 1, APP_HR_TEXT_COL_GROUPS);
      applyTextFormat_(hrSheet, startRow, appendBatch.length, APP_HR_TEXT_COL_GROUPS);
      hrSheet.getRange(startRow, 1, appendBatch.length, APP_HR_HEADERS.length).setValues(appendBatch);
    }

    return {
      ok: true,
      synced: synced,
      skipped_stale: skippedStale,
      warnings: warnings,
      rejected: rejected,
      merged_sessions: mergedSessions,
      serverTime: new Date().toISOString(),
    };
  } finally {
    lock.releaseLock();
  }
}

function readAppHeartRate_(ss) {
  const sheet = ss.getSheetByName(APP_HR_TAB);
  if (!sheet || sheet.getLastRow() < 2) {
    return [];
  }
  const tz = spreadsheetTimeZone_(ss);
  const values = sheet.getRange(2, 1, sheet.getLastRow() - 1, APP_HR_HEADERS.length).getValues();
  const out = [];
  for (let i = 0; i < values.length; i++) {
    const row = values[i];
    const id = cellText_(row[0], tz, "text").trim();
    if (!id) continue;
    const decodedSegs = decodeSegmentsCell_(row[20]);
    out.push({
      schema_version: "1.0",
      hr_workout_id: id,
      updated_at: cellText_(row[1], tz, "datetime"),
      source: cellText_(row[2], tz, "text"),
      activity_type: cellText_(row[3], tz, "text") || "WORKOUT",
      display_name: cellText_(row[4], tz, "text") || "Workout",
      date_iso: cellText_(row[5], tz, "date"),
      start_iso: cellText_(row[6], tz, "datetime"),
      end_iso: cellText_(row[7], tz, "datetime"),
      utc_offset_sec: numOrZero_(row[8]),
      duration_sec: numOrZero_(row[9]),
      linked_week: numOrNull_(row[10]),
      linked_day_key: cellText_(row[11], tz, "text"),
      link_status: cellText_(row[12], tz, "text") || "unlinked",
      avg_hr: numOrNull_(row[13]),
      max_hr: numOrNull_(row[14]),
      min_hr: numOrNull_(row[15]),
      active_kcal: numOrNull_(row[16]),
      hr_recovery_1m: numOrNull_(row[17]),
      sample_step_sec: numOrNull_(row[18]) || 15,
      zones_sec: safeParseJsonObject_(row[19], { z1: 0, z2: 0, z3: 0, z4: 0, z5: 0 }),
      segments: decodedSegs.segments,
      segments_cleared: decodedSegs.segments_cleared,
      hr_samples: safeParseJsonArray_(row[21]),
    });
  }
  return out;
}

function serializeHrSession_(s, ts, warnings) {
  const numCell = function (v) {
    return v !== undefined && v !== null && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : "";
  };
  let stepSec = numOrNull_(s.sample_step_sec) || 15;
  let samples = Array.isArray(s.hr_samples) ? s.hr_samples : [];
  let samplesJson = JSON.stringify(samples);
  if (samplesJson.length > SHEET_CELL_CHAR_LIMIT && samples.length > 1) {
    let factor = 2;
    while (samplesJson.length > SHEET_CELL_CHAR_LIMIT && factor <= samples.length) {
      const down = [];
      for (let i = 0; i < samples.length; i += factor) {
        down.push(samples[i]);
      }
      samplesJson = JSON.stringify(down);
      if (samplesJson.length <= SHEET_CELL_CHAR_LIMIT) {
        stepSec = stepSec * factor;
        break;
      }
      factor += 1;
    }
    if (samplesJson.length > SHEET_CELL_CHAR_LIMIT) {
      samplesJson = "[]";
    }
    if (Array.isArray(warnings)) {
      warnings.push("Downsampled hr_samples to fit Sheets 50k cell limit for " + s.hr_workout_id);
    }
  }

  const segList = Array.isArray(s.segments)
    ? s.segments.filter(function (seg) {
        return seg && seg.kind !== SEGMENTS_CLEARED_MARKER_KIND;
      })
    : [];
  const segmentsToWrite =
    segList.length === 0 && s.segments_cleared === true
      ? [{ kind: SEGMENTS_CLEARED_MARKER_KIND, user_confirmed: true }]
      : segList;

  return [
    sanitizeSheetCell_(String(s.hr_workout_id).trim()),
    String(ts || ""),
    sanitizeSheetCell_(String(s.source || "")),
    sanitizeSheetCell_(String(s.activity_type || "WORKOUT")),
    sanitizeSheetCell_(String(s.display_name || "Workout")),
    String(s.date_iso || ""),
    String(s.start_iso || ""),
    String(s.end_iso || ""),
    numCell(s.utc_offset_sec !== undefined ? s.utc_offset_sec : 0),
    numCell(s.duration_sec !== undefined ? s.duration_sec : 0),
    numCell(s.linked_week),
    sanitizeSheetCell_(String(s.linked_day_key || "")),
    sanitizeSheetCell_(String(s.link_status || "unlinked")),
    numCell(s.avg_hr),
    numCell(s.max_hr),
    numCell(s.min_hr),
    numCell(s.active_kcal),
    numCell(s.hr_recovery_1m),
    numCell(stepSec),
    JSON.stringify(s.zones_sec && typeof s.zones_sec === "object" ? s.zones_sec : { z1: 0, z2: 0, z3: 0, z4: 0, z5: 0 }),
    JSON.stringify(segmentsToWrite),
    samplesJson,
  ];
}

function decodeSegmentsCell_(raw) {
  const arr = safeParseJsonArray_(raw);
  let cleared = false;
  const segments = [];
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (item && item.kind === SEGMENTS_CLEARED_MARKER_KIND) {
      cleared = true;
    } else if (item) {
      segments.push(item);
    }
  }
  return {
    segments: segments,
    segments_cleared: cleared && segments.length === 0,
  };
}

function acquireLock_(lock) {
  if (typeof lock.tryLock === "function") {
    return Boolean(lock.tryLock(LOCK_WAIT_MS));
  }
  try {
    lock.waitLock(LOCK_WAIT_MS);
    return true;
  } catch (_err) {
    return false;
  }
}

function busyResponse_() {
  return {
    ok: false,
    error: "busy",
    retryable: true,
    message: "Spreadsheet is busy processing another sync; please retry shortly.",
    serverTime: new Date().toISOString(),
  };
}

function spreadsheetTimeZone_(ss) {
  if (ss && typeof ss.getSpreadsheetTimeZone === "function") {
    return ss.getSpreadsheetTimeZone() || "UTC";
  }
  return "UTC";
}

function sheetMaxRows_(sheet) {
  if (sheet && typeof sheet.getMaxRows === "function") {
    return Math.max(1, Number(sheet.getMaxRows()) || 1);
  }
  return Math.max(1, sheet ? sheet.getLastRow() : 1);
}

function ensureRowCapacity_(sheet, requiredLastRow, textColGroups) {
  if (!sheet || typeof sheet.getMaxRows !== "function" || typeof sheet.insertRowsAfter !== "function") {
    return;
  }
  const currentMax = sheet.getMaxRows();
  if (requiredLastRow <= currentMax) {
    return;
  }
  const addCount = requiredLastRow - currentMax + SHEET_GROW_PADDING_ROWS;
  sheet.insertRowsAfter(currentMax, addCount);
  if (Array.isArray(textColGroups) && textColGroups.length > 0) {
    applyTextFormat_(sheet, currentMax + 1, addCount, textColGroups);
  }
}

function applyTextFormat_(sheet, startRow, numRows, colGroups) {
  if (!sheet || numRows <= 0 || !Array.isArray(colGroups)) return;
  for (let i = 0; i < colGroups.length; i++) {
    const startCol = colGroups[i][0];
    const endCol = colGroups[i][1];
    const range = sheet.getRange(startRow, startCol, numRows, endCol - startCol + 1);
    if (range && typeof range.setNumberFormat === "function") {
      range.setNumberFormat("@");
    }
  }
}

function sanitizeSheetCell_(val) {
  if (val === null || val === undefined) return "";
  if (typeof val !== "string") return val;
  if (/^[=+\-@]/.test(val)) {
    return "'" + val;
  }
  return val;
}

function unsanitizeSheetCell_(str) {
  if (typeof str !== "string") return "";
  if (/^'[=+\-@]/.test(str)) {
    return str.slice(1);
  }
  return str;
}

function cellText_(val, tz, mode) {
  if (val === null || val === undefined || val === "") return "";
  if (Object.prototype.toString.call(val) === "[object Date]" && !Number.isNaN(val.getTime())) {
    if (mode === "date") {
      if (typeof Utilities !== "undefined" && typeof Utilities.formatDate === "function") {
        return Utilities.formatDate(val, tz || "UTC", "yyyy-MM-dd");
      }
      return val.toISOString().slice(0, 10);
    }
    return val.toISOString();
  }
  return unsanitizeSheetCell_(String(val));
}

function errMessage_(err) {
  return err && err.message ? String(err.message) : String(err);
}

function numOrNull_(val) {
  if (val === "" || val === null || val === undefined) return null;
  const n = Number(val);
  return Number.isNaN(n) ? null : n;
}

function numOrZero_(val) {
  const n = numOrNull_(val);
  return n === null ? 0 : n;
}

function safeParseJsonArray_(raw) {
  const s = String(raw || "").trim();
  if (!s) return [];
  try {
    const parsed = JSON.parse(s);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_err) {
    return [];
  }
}

function safeParseJsonObject_(raw, fallback) {
  const s = String(raw || "").trim();
  if (!s) return fallback;
  try {
    const parsed = JSON.parse(s);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : fallback;
  } catch (_err) {
    return fallback;
  }
}

function appendChunkedRows_(rows, key, obj, ts) {
  const raw = JSON.stringify(obj);
  if (raw.length <= APP_PLAN_CHUNK_LIMIT) {
    rows.push([key, ts, raw]);
    return;
  }
  let idx = 0;
  let start = 0;
  while (start < raw.length) {
    let end = Math.min(start + APP_PLAN_CHUNK_LIMIT, raw.length);
    // Never split a UTF-16 surrogate pair across chunk boundaries
    if (end < raw.length) {
      const lastCode = raw.charCodeAt(end - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        end -= 1;
      }
    }
    rows.push([key + "#" + idx, ts, raw.slice(start, end)]);
    start = end;
    idx += 1;
  }
}

function parseNumberIfClean_(val) {
  const s = String(val === undefined || val === null ? "" : val).trim();
  if (!s) return "";
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    return Number(s);
  }
  return s;
}

function verifyPin_(providedPin) {
  const expected = PropertiesService.getScriptProperties().getProperty("APP_PIN");
  if (!expected) {
    return { ok: false, error: "pin_not_configured" };
  }
  const actual = String(providedPin === undefined || providedPin === null ? "" : providedPin).trim();
  if (!constantTimeEqual_(actual, String(expected).trim())) {
    if (typeof Utilities !== "undefined" && typeof Utilities.sleep === "function") {
      Utilities.sleep(250);
    }
    return { ok: false, error: "unauthorized" };
  }
  return { ok: true };
}

function constantTimeEqual_(a, b) {
  let diff = a.length ^ b.length;
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
