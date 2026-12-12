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
      serverTime: new Date().toISOString(),
    };
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const logsSheet = ensureAppLogsSheet_(ss);
    const metricOrder = getMetricOrder_(ss);

    const lastRow = logsSheet.getLastRow();
    const keyToRow = {};
    const keyToUpdated = {};
    if (lastRow >= 2) {
      const existing = logsSheet.getRange(2, 1, lastRow - 1, 2).getValues();
      for (let i = 0; i < existing.length; i++) {
        const k = String(existing[i][0] || "").trim();
        if (k) {
          keyToRow[k] = i + 2;
          keyToUpdated[k] = String(existing[i][1] || "").trim();
        }
      }
    }

    let synced = 0;
    let skippedStale = 0;
    const warnings = [];
    const appendBatch = [];

    for (let r = 0; r < records.length; r++) {
      const rec = records[r];
      if (!rec || !rec.log_key) {
        warnings.push("Skipped record missing log_key at index " + r);
        continue;
      }

      const logKey = String(rec.log_key).trim();
      const incomingTs = String(rec.updated_at || new Date().toISOString()).trim();
      const existingTs = keyToUpdated[logKey] || "";

      if (existingTs && incomingTs < existingTs) {
        skippedStale += 1;
        continue;
      }

      const rowVals = serializeLogRecord_(rec, incomingTs, metricOrder);
      if (keyToRow[logKey]) {
        logsSheet.getRange(keyToRow[logKey], 1, 1, APP_LOGS_HEADERS.length).setValues([rowVals]);
      } else {
        appendBatch.push({ logKey: logKey, ts: incomingTs, rowVals: rowVals });
      }
      keyToUpdated[logKey] = incomingTs;
      synced += 1;

      const mirrorWarn = mirrorToVisualWeek_(ss, rec, metricOrder);
      if (mirrorWarn) {
        warnings.push(mirrorWarn);
      }
    }

    if (appendBatch.length > 0) {
      const startRow = Math.max(logsSheet.getLastRow() + 1, 2);
      const values = appendBatch.map(function (item) {
        return item.rowVals;
      });
      logsSheet.getRange(startRow, 1, values.length, APP_LOGS_HEADERS.length).setValues(values);
    }

    return {
      ok: true,
      synced: synced,
      skipped_stale: skippedStale,
      warnings: warnings,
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
  const values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 3).getValues();
  const grouped = {};
  let latestUpdated = "";

  for (let i = 0; i < values.length; i++) {
    const rawKey = String(values[i][0] || "").trim();
    const updatedAt = String(values[i][1] || "").trim();
    const chunk = String(values[i][2] || "");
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
    const logKey = String(row[0] || "").trim();
    if (!logKey) continue;

    let metrics = {};
    const rawJson = String(row[18] || "").trim();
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
      updated_at: String(row[1] || ""),
      week: row[2] !== "" && row[2] !== null ? Number(row[2]) : null,
      day_key: String(row[3] || ""),
      date_iso: String(row[4] || ""),
      record_type: String(row[5] || ""),
      block_key: String(row[6] || ""),
      exercise: String(row[7] || ""),
      done: doneVal,
      actual_load: row[9] !== "" && row[9] !== null && row[9] !== undefined ? String(row[9]) : "",
      actual_effort: row[10] !== "" && row[10] !== null && row[10] !== undefined ? String(row[10]) : "",
      notes: String(row[11] || ""),
      day_status: String(row[12] || ""),
      metrics: metrics,
      feeling: feelingVal,
      mode_flags: String(row[17] || ""),
    });
  }
  return out;
}

function serializeLogRecord_(rec, ts, metricOrder) {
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

  return [
    String(rec.log_key).trim(),
    ts,
    rec.week !== undefined && rec.week !== null && rec.week !== "" ? Number(rec.week) : "",
    String(rec.day_key || ""),
    String(rec.date_iso || ""),
    String(rec.record_type || ""),
    String(rec.block_key || ""),
    String(rec.exercise || ""),
    doneCell,
    rec.actual_load !== undefined && rec.actual_load !== null ? parseNumberIfClean_(rec.actual_load) : "",
    rec.actual_effort !== undefined && rec.actual_effort !== null ? parseNumberIfClean_(rec.actual_effort) : "",
    String(rec.notes || ""),
    String(rec.day_status || ""),
    m1,
    m2,
    m3,
    feelingCell,
    String(rec.mode_flags || ""),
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
        sheet.getRange(visualRow, 8).setValue(parseNumberIfClean_(rec.actual_load)); // Col H Actual kg
      }
      if (rec.actual_effort !== undefined && rec.actual_effort !== null) {
        sheet.getRange(visualRow, 9).setValue(parseNumberIfClean_(rec.actual_effort)); // Col I Actual RPE
      }
      if (rec.notes !== undefined && rec.notes !== null) {
        const notesRow = Number(rec.visual_notes_row || visualRow);
        sheet.getRange(notesRow, 10).setValue(String(rec.notes)); // Col J Results & Notes
      }
    } else if (rtype === "checkin") {
      const m = rec.metrics && typeof rec.metrics === "object" ? rec.metrics : {};
      const m1 = metricOrder[0] && m[metricOrder[0]] !== undefined && m[metricOrder[0]] !== "" ? Number(m[metricOrder[0]]) : "";
      const m2 = metricOrder[1] && m[metricOrder[1]] !== undefined && m[metricOrder[1]] !== "" ? Number(m[metricOrder[1]]) : "";
      const m3 = metricOrder[2] && m[metricOrder[2]] !== undefined && m[metricOrder[2]] !== "" ? Number(m[metricOrder[2]]) : "";
      const feel = rec.feeling !== "" && rec.feeling !== null && rec.feeling !== undefined ? Number(rec.feeling) : "";

      sheet.getRange(visualRow, 3).setValue(String(rec.day_status || "")); // Col C Day Status
      sheet.getRange(visualRow, 5).setValue(m1); // Col E Metric 1 (L4-L5)
      sheet.getRange(visualRow, 6).setValue(m2); // Col F Metric 2 (R-Sh)
      sheet.getRange(visualRow, 7).setValue(m3); // Col G Metric 3 (Rest Nerve)
      sheet.getRange(visualRow, 8).setValue(feel); // Col H Feeling (1-5)
      sheet.getRange(visualRow, 9).setValue(String(rec.notes || "")); // Col I Session Notes
    }
    return null;
  } catch (err) {
    return "Visual mirror skipped for " + rec.log_key + ": " + (err && err.message ? err.message : String(err));
  }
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
      serverTime: new Date().toISOString(),
    };
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const hrSheet = ensureAppHeartRateSheet_(ss);

    const lastRow = hrSheet.getLastRow();
    const existingById = {};
    if (lastRow >= 2) {
      const rows = hrSheet.getRange(2, 1, lastRow - 1, APP_HR_HEADERS.length).getValues();
      for (let i = 0; i < rows.length; i++) {
        const id = String(rows[i][0] || "").trim();
        if (!id) continue;
        existingById[id] = {
          rowNum: i + 2,
          updated_at: String(rows[i][1] || "").trim(),
          linked_week: rows[i][10] !== "" && rows[i][10] !== null ? Number(rows[i][10]) : null,
          linked_day_key: String(rows[i][11] || "").trim(),
          link_status: String(rows[i][12] || "").trim(),
          segments: safeParseJsonArray_(rows[i][20]),
        };
      }
    }

    let synced = 0;
    let skippedStale = 0;
    const warnings = [];
    const appendBatch = [];

    for (let s = 0; s < sessions.length; s++) {
      const raw = sessions[s];
      if (!raw || !raw.hr_workout_id) {
        warnings.push("Skipped HR session missing hr_workout_id at index " + s);
        continue;
      }

      const id = String(raw.hr_workout_id).trim();
      const incomingTs = String(raw.updated_at || new Date().toISOString()).trim();
      const prev = existingById[id];

      if (prev && prev.updated_at && incomingTs < prev.updated_at) {
        skippedStale += 1;
        continue;
      }

      // Preserve existing manual day link and user_confirmed segments against non-manual auto re-syncs
      const merged = Object.assign({}, raw);
      if (prev) {
        const incomingLinkStatus = String(merged.link_status || "unlinked").trim().toLowerCase();
        if (prev.link_status === "manual" && incomingLinkStatus !== "manual") {
          merged.linked_week = prev.linked_week;
          merged.linked_day_key = prev.linked_day_key;
          merged.link_status = "manual";
        }
        const prevConfirmed = prev.segments.filter(function (seg) {
          return seg && seg.user_confirmed === true;
        });
        const incomingSegs = Array.isArray(merged.segments) ? merged.segments : [];
        const incomingHasConfirmed = incomingSegs.some(function (seg) {
          return seg && seg.user_confirmed === true;
        });
        if (prevConfirmed.length > 0 && !incomingHasConfirmed) {
          merged.segments = prev.segments;
        }
      }

      const rowVals = serializeHrSession_(merged, incomingTs);
      if (prev) {
        hrSheet.getRange(prev.rowNum, 1, 1, APP_HR_HEADERS.length).setValues([rowVals]);
        prev.updated_at = incomingTs;
        prev.linked_week = merged.linked_week;
        prev.linked_day_key = merged.linked_day_key;
        prev.link_status = merged.link_status;
        prev.segments = Array.isArray(merged.segments) ? merged.segments : [];
      } else {
        appendBatch.push(rowVals);
        existingById[id] = {
          rowNum: lastRow + appendBatch.length + 1,
          updated_at: incomingTs,
          linked_week: merged.linked_week,
          linked_day_key: merged.linked_day_key,
          link_status: merged.link_status,
          segments: Array.isArray(merged.segments) ? merged.segments : [],
        };
      }
      synced += 1;
    }

    if (appendBatch.length > 0) {
      const startRow = Math.max(hrSheet.getLastRow() + 1, 2);
      hrSheet.getRange(startRow, 1, appendBatch.length, APP_HR_HEADERS.length).setValues(appendBatch);
    }

    return {
      ok: true,
      synced: synced,
      skipped_stale: skippedStale,
      warnings: warnings,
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
  const values = sheet.getRange(2, 1, sheet.getLastRow() - 1, APP_HR_HEADERS.length).getValues();
  const out = [];
  for (let i = 0; i < values.length; i++) {
    const row = values[i];
    const id = String(row[0] || "").trim();
    if (!id) continue;
    out.push({
      schema_version: "1.0",
      hr_workout_id: id,
      updated_at: String(row[1] || ""),
      source: String(row[2] || ""),
      activity_type: String(row[3] || "WORKOUT"),
      display_name: String(row[4] || "Workout"),
      date_iso: String(row[5] || ""),
      start_iso: String(row[6] || ""),
      end_iso: String(row[7] || ""),
      utc_offset_sec: numOrZero_(row[8]),
      duration_sec: numOrZero_(row[9]),
      linked_week: numOrNull_(row[10]),
      linked_day_key: String(row[11] || ""),
      link_status: String(row[12] || "unlinked"),
      avg_hr: numOrNull_(row[13]),
      max_hr: numOrNull_(row[14]),
      min_hr: numOrNull_(row[15]),
      active_kcal: numOrNull_(row[16]),
      hr_recovery_1m: numOrNull_(row[17]),
      sample_step_sec: numOrNull_(row[18]) || 15,
      zones_sec: safeParseJsonObject_(row[19], { z1: 0, z2: 0, z3: 0, z4: 0, z5: 0 }),
      segments: safeParseJsonArray_(row[20]),
      hr_samples: safeParseJsonArray_(row[21]),
    });
  }
  return out;
}

function serializeHrSession_(s, ts) {
  const numCell = function (v) {
    return v !== undefined && v !== null && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : "";
  };
  return [
    String(s.hr_workout_id).trim(),
    ts,
    String(s.source || ""),
    String(s.activity_type || "WORKOUT"),
    String(s.display_name || "Workout"),
    String(s.date_iso || ""),
    String(s.start_iso || ""),
    String(s.end_iso || ""),
    numCell(s.utc_offset_sec !== undefined ? s.utc_offset_sec : 0),
    numCell(s.duration_sec !== undefined ? s.duration_sec : 0),
    numCell(s.linked_week),
    String(s.linked_day_key || ""),
    String(s.link_status || "unlinked"),
    numCell(s.avg_hr),
    numCell(s.max_hr),
    numCell(s.min_hr),
    numCell(s.active_kcal),
    numCell(s.hr_recovery_1m),
    numCell(s.sample_step_sec || 15),
    JSON.stringify(s.zones_sec && typeof s.zones_sec === "object" ? s.zones_sec : { z1: 0, z2: 0, z3: 0, z4: 0, z5: 0 }),
    JSON.stringify(Array.isArray(s.segments) ? s.segments : []),
    JSON.stringify(Array.isArray(s.hr_samples) ? s.hr_samples : []),
  ];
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
  for (let start = 0; start < raw.length; start += APP_PLAN_CHUNK_LIMIT) {
    rows.push([key + "#" + idx, ts, raw.slice(start, start + APP_PLAN_CHUNK_LIMIT)]);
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
