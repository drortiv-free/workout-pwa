import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const CODE_GS_PATH = path.resolve("gas/Code.gs");
const CODE_GS_SRC = fs.readFileSync(CODE_GS_PATH, "utf8");

function createMockGasEnv({
  pin = "4829",
  sheets = {},
  maxRowsBySheet = {},
  timeZone = "UTC",
  lockBusy = false,
  strictSheetsBehavior = true,
} = {}) {
  const props = new Map();
  if (pin !== null) props.set("APP_PIN", pin);

  const sheetMap = new Map();

  function makeSheet(name, initialRows = [], initialMaxRows = null) {
    const grid = initialRows.map((r) => [...r]);
    const formats = new Map(); // "r,c" (1-based) -> numberFormat string
    let maxRows = Math.max(initialMaxRows || 1000, grid.length || 1);
    let hidden = false;
    let frozenRows = 0;
    let insertRowsCalls = 0;

    return {
      name,
      get _grid() {
        return grid;
      },
      get _formats() {
        return formats;
      },
      get _hidden() {
        return hidden;
      },
      get _frozenRows() {
        return frozenRows;
      },
      get _insertRowsCalls() {
        return insertRowsCalls;
      },
      getLastRow() {
        return grid.length;
      },
      getMaxRows() {
        return maxRows;
      },
      insertRowsAfter(afterPosition, howMany) {
        if (afterPosition < 1 || afterPosition > maxRows || howMany < 1) {
          throw new Error(`Invalid insertRowsAfter(${afterPosition}, ${howMany}) on maxRows=${maxRows}`);
        }
        maxRows += howMany;
        insertRowsCalls += 1;
      },
      clearContents() {
        grid.length = 0;
      },
      hideSheet() {
        hidden = true;
      },
      setFrozenRows(n) {
        frozenRows = n;
      },
      getRange(row, col, numRows = 1, numCols = 1) {
        return {
          setNumberFormat(fmt) {
            for (let r = 0; r < numRows; r++) {
              for (let c = 0; c < numCols; c++) {
                formats.set(`${row + r},${col + c}`, String(fmt));
              }
            }
            return this;
          },
          getValues() {
            const out = [];
            for (let r = 0; r < numRows; r++) {
              const rowArr = grid[row - 1 + r] || [];
              const slice = [];
              for (let c = 0; c < numCols; c++) {
                const v = rowArr[col - 1 + c];
                slice.push(v === undefined ? "" : v);
              }
              out.push(slice);
            }
            return out;
          },
          setValues(vals) {
            if (strictSheetsBehavior && row + vals.length - 1 > maxRows) {
              throw new Error(
                `Those rows are out of bounds (requested ${row}..${row + vals.length - 1}, maxRows=${maxRows})`
              );
            }
            for (let r = 0; r < vals.length; r++) {
              while (grid.length < row - 1 + r + 1) grid.push([]);
              const target = grid[row - 1 + r];
              for (let c = 0; c < vals[r].length; c++) {
                while (target.length < col - 1 + c + 1) target.push("");
                let cellVal = vals[r][c];
                if (strictSheetsBehavior && typeof cellVal === "string") {
                  if (cellVal.length > 50000) {
                    throw new Error("Your input contains more than the maximum of 50000 characters in a single cell.");
                  }
                  const fmt = formats.get(`${row + r},${col + c}`) || "";
                  if (cellVal.startsWith("'") && fmt !== "@") {
                    // General-formatted cells strip Sheets' leading escape apostrophe
                    cellVal = cellVal.slice(1);
                  } else if (cellVal.startsWith("=")) {
                    // Unescaped formula string evaluated by Sheets!
                    cellVal = "#NAME?";
                  } else if (fmt !== "@" && /^\d{4}-\d{2}-\d{2}$/.test(cellVal)) {
                    // Unformatted ISO date string auto-coerced to JS Date by Sheets!
                    cellVal = new Date(`${cellVal}T00:00:00.000Z`);
                  }
                }
                target[col - 1 + c] = cellVal;
              }
            }
          },
          setValue(val) {
            this.setValues([[val]]);
          },
        };
      },
    };
  }

  for (const [name, rows] of Object.entries(sheets)) {
    sheetMap.set(name, makeSheet(name, rows, maxRowsBySheet[name] || null));
  }

  let lockCount = 0;
  let releaseCount = 0;

  const sandbox = {
    console,
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (props.has(k) ? props.get(k) : null),
        setProperty: (k, v) => props.set(k, String(v)),
      }),
    },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({
        getSpreadsheetTimeZone: () => timeZone,
        getSheetByName: (name) => sheetMap.get(name) || null,
        insertSheet: (name) => {
          const sh = makeSheet(name, [], maxRowsBySheet[name] || null);
          sheetMap.set(name, sh);
          return sh;
        },
      }),
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => {
          if (lockBusy) return false;
          lockCount += 1;
          return true;
        },
        waitLock: () => {
          if (lockBusy) throw new Error("Lock timeout");
          lockCount += 1;
        },
        releaseLock: () => {
          releaseCount += 1;
        },
      }),
    },
    ContentService: {
      MimeType: { JSON: "application/json" },
      createTextOutput: (txt) => ({
        _txt: txt,
        _mime: null,
        setMimeType(m) {
          this._mime = m;
          return this;
        },
        getContent() {
          return this._txt;
        },
      }),
    },
    Utilities: {
      sleep: () => {},
      formatDate: (dateObj, _tz, fmt) => {
        const d = new Date(dateObj.getTime());
        if (fmt === "yyyy-MM-dd") {
          const y = d.getUTCFullYear();
          const m = String(d.getUTCMonth() + 1).padStart(2, "0");
          const day = String(d.getUTCDate()).padStart(2, "0");
          return `${y}-${m}-${day}`;
        }
        return d.toISOString();
      },
    },
  };

  vm.runInNewContext(CODE_GS_SRC, sandbox, { filename: "Code.gs" });
  return {
    sandbox,
    sheetMap,
    getLocks: () => ({ lockCount, releaseCount }),
  };
}

function postJson(sandbox, bodyObj) {
  const res = sandbox.doPost({
    postData: { contents: JSON.stringify(bodyObj) },
  });
  return JSON.parse(res.getContent());
}

test("doGet returns safe health status without leaking PIN", () => {
  const { sandbox } = createMockGasEnv({ pin: "9988" });
  const res = JSON.parse(sandbox.doGet().getContent());
  assert.equal(res.ok, true);
  assert.equal(res.configured, true);
  assert.equal(JSON.stringify(res).includes("9988"), false);
});

test("doPost rejects missing or wrong PIN without touching sheets", () => {
  const { sandbox } = createMockGasEnv({ pin: "4829" });
  const wrong = postJson(sandbox, { pin: "0000", action: "pull" });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.error, "unauthorized");

  const unconfigured = createMockGasEnv({ pin: null });
  const noPin = postJson(unconfigured.sandbox, { pin: "4829", action: "pull" });
  assert.equal(noPin.ok, false);
  assert.equal(noPin.error, "pin_not_configured");
});

test("pull reassembles chunked AppPlan weeks and parses AppLogs with blank metrics omitted", () => {
  const weekObj = { week: 2, label: "Week 2", days: [{ day_key: "sun", blocks: [] }] };
  const weekJson = JSON.stringify(weekObj);
  const mid = Math.floor(weekJson.length / 2);

  const metaObj = {
    schema_version: "1.0",
    app_title: "My Program",
    checkin_schema: {
      metrics: [
        { key: "metric_a", label: "Metric A", min: 0, max: 10 },
        { key: "metric_b", label: "Metric B", min: 0, max: 10 },
        { key: "metric_c", label: "Metric C", min: 0, max: 10 },
      ],
    },
  };

  const { sandbox } = createMockGasEnv({
    pin: "4829",
    sheets: {
      AppPlan: [
        ["key", "updated_at", "json_chunk"],
        ["meta", "2026-12-12T10:00:00Z", JSON.stringify(metaObj)],
        ["benchmarks", "2026-12-12T10:00:00Z", JSON.stringify([{ movement: "Snatch", working_max: 77.5, round_step: 1 }])],
        ["week_2#1", "2026-12-12T10:00:00Z", weekJson.slice(mid)],
        ["week_2#0", "2026-12-12T10:00:00Z", weekJson.slice(0, mid)],
      ],
      AppLogs: [
        [
          "log_key", "updated_at", "week", "day_key", "date_iso", "record_type", "block_key", "exercise",
          "done", "actual_load", "actual_effort", "notes", "day_status",
          "metric_1", "metric_2", "metric_3", "feeling", "mode_flags", "metrics_json",
        ],
        [
          "W2|sun|checkin", "2026-12-12T11:00:00Z", 2, "sun", "2026-12-12", "checkin", "", "",
          "", "", "", "Line 1\nLine 2", "done",
          1, "", 0, 4, "", JSON.stringify({ metric_a: 1, metric_c: 0 }),
        ],
      ],
    },
  });

  const res = postJson(sandbox, { pin: "4829", action: "pull" });
  assert.equal(res.ok, true);
  assert.equal(res.bundle.schema_version, "1.0");
  assert.equal(res.bundle.weeks.length, 1);
  assert.equal(res.bundle.weeks[0].week, 2);
  assert.equal(res.logs.length, 1);
  assert.equal(res.logs[0].notes, "Line 1\nLine 2");
  assert.deepEqual(res.logs[0].metrics, { metric_a: 1, metric_c: 0 });
  assert.equal("metric_b" in res.logs[0].metrics, false);
});

test("push upserts keyed AppLogs, preserves blank metrics, respects timestamps, and best-effort mirrors Week 1", () => {
  const metaObj = {
    schema_version: "1.0",
    checkin_schema: {
      metrics: [
        { key: "metric_a", label: "Metric A", min: 0, max: 10 },
        { key: "metric_b", label: "Metric B", min: 0, max: 10 },
        { key: "metric_c", label: "Metric C", min: 0, max: 10 },
      ],
    },
  };

  const { sandbox, sheetMap, getLocks } = createMockGasEnv({
    pin: "4829",
    sheets: {
      AppPlan: [
        ["key", "updated_at", "json_chunk"],
        ["meta", "2026-12-12T10:00:00Z", JSON.stringify(metaObj)],
      ],
      "Week 1": Array.from({ length: 26 }, () => Array(11).fill("")),
    },
  });

  // First push: block done + exercise + checkin (metric_b intentionally omitted -> UNKNOWN)
  const p1 = postJson(sandbox, {
    pin: "4829",
    action: "push",
    records: [
      {
        log_key: "W1|sunday|block|3",
        updated_at: "2026-12-12T12:00:00Z",
        week: 1,
        day_key: "sunday",
        date_iso: "2026-12-12",
        record_type: "block",
        block_key: "3",
        done: true,
        visual_row: 8,
      },
      {
        log_key: "W1|sunday|ex|3|0",
        updated_at: "2026-12-12T12:01:00Z",
        week: 1,
        day_key: "sunday",
        date_iso: "2026-12-12",
        record_type: "exercise",
        block_key: "3",
        exercise: "Hang Snatch",
        actual_load: "54",
        actual_effort: "6.5",
        notes: "Crisp pause\nFelt great",
        visual_row: 9,
        visual_notes_row: 9,
      },
      {
        log_key: "W1|sunday|checkin",
        updated_at: "2026-12-12T12:05:00Z",
        week: 1,
        day_key: "sunday",
        date_iso: "2026-12-12",
        record_type: "checkin",
        day_status: "done",
        metrics: { metric_a: 1, metric_c: 0 },
        feeling: 4,
        notes: "Awake 55m\nNo issues",
        visual_row: 24,
      },
    ],
  });

  assert.equal(p1.ok, true);
  assert.equal(p1.synced, 3);
  assert.equal(p1.warnings.length, 0);
  assert.deepEqual(getLocks(), { lockCount: 1, releaseCount: 1 });

  const logsGrid = sheetMap.get("AppLogs")._grid;
  assert.equal(logsGrid.length, 4); // header + 3 rows
  assert.equal(logsGrid[3][13], 1); // metric_1 = metric_a
  assert.equal(logsGrid[3][14], ""); // metric_2 = metric_b omitted -> blank
  assert.equal(logsGrid[3][15], 0); // metric_3 = metric_c

  // Verify visual Week 1 mirroring
  const wk1 = sheetMap.get("Week 1")._grid;
  assert.equal(wk1[7][6], true); // row 8 col G checkbox
  assert.equal(wk1[8][7], 54); // row 9 col H actual_load
  assert.equal(wk1[8][8], 6.5); // row 9 col I actual_effort
  assert.equal(wk1[8][9], "Crisp pause\nFelt great"); // row 9 col J notes
  assert.equal(wk1[23][2], "done"); // row 24 col C day_status
  assert.equal(wk1[23][4], 1); // row 24 col E metric_a
  assert.equal(wk1[23][5], ""); // row 24 col F metric_b blank!
  assert.equal(wk1[23][7], 4); // row 24 col H feeling

  // Second push: upsert existing checkin + ignore stale older timestamp
  const p2 = postJson(sandbox, {
    pin: "4829",
    action: "push",
    records: [
      {
        log_key: "W1|sunday|checkin",
        updated_at: "2026-12-12T11:00:00Z", // stale -> skipped
        week: 1,
        day_key: "sunday",
        record_type: "checkin",
        day_status: "partial",
      },
      {
        log_key: "W1|sunday|ex|3|0",
        updated_at: "2026-12-12T12:10:00Z", // newer -> upserts row in place
        week: 1,
        day_key: "sunday",
        record_type: "exercise",
        block_key: "3",
        exercise: "Hang Snatch",
        actual_load: "58",
        actual_effort: "7",
        notes: "Hit 58!",
        visual_row: 9,
      },
    ],
  });

  assert.equal(p2.ok, true);
  assert.equal(p2.synced, 1);
  assert.equal(p2.skipped_stale, 1);
  assert.equal(sheetMap.get("AppLogs")._grid.length, 4); // NO duplicate row!
  assert.equal(sheetMap.get("AppLogs")._grid[2][9], 58); // updated in place
});

test("BYOS sheet without visual Week N tab still pushes cleanly without errors", () => {
  const { sandbox, sheetMap } = createMockGasEnv({ pin: "1234", sheets: {} });
  const res = sandbox.initStarterSheets({
    schema_version: "1.0",
    meta: { app_title: "Starter PPL", checkin_schema: { metrics: [{ key: "energy", label: "Energy", min: 1, max: 5 }] } },
    benchmarks: [],
    weeks: [{ week: 1, label: "Week 1", days: [] }],
  });
  assert.equal(res.ok, true);
  assert.equal(sheetMap.get("AppPlan")._hidden, true);

  const pushed = postJson(sandbox, {
    pin: "1234",
    action: "push",
    records: [
      {
        log_key: "W1|day1|block|1",
        updated_at: "2026-12-12T13:00:00Z",
        week: 1,
        day_key: "day1",
        record_type: "block",
        block_key: "1",
        done: true,
        visual_row: 5, // No "Week 1" tab exists -> must skip silently
      },
    ],
  });
  assert.equal(pushed.ok, true);
  assert.equal(pushed.synced, 1);
  assert.equal(pushed.warnings.length, 0);
});

test("pull returns empty hrSessions when AppHeartRate tab is absent, and push_hr auto-creates hidden AppHeartRate with conflict protection", () => {
  const { sandbox, sheetMap, getLocks } = createMockGasEnv({
    pin: "4829",
    sheets: {
      AppPlan: [
        ["key", "updated_at", "json_chunk"],
        ["meta", "2026-12-12T10:00:00Z", JSON.stringify({ schema_version: "1.0", app_title: "HR Test" })],
      ],
    },
  });

  // Before AppHeartRate exists -> pull returns hrSessions: [] cleanly
  const initialPull = postJson(sandbox, { pin: "4829", action: "pull" });
  assert.equal(initialPull.ok, true);
  assert.deepEqual(initialPull.hrSessions, []);

  // Unauthorized push_hr rejected
  const badPush = postJson(sandbox, { pin: "0000", action: "push_hr", sessions: [{ hr_workout_id: "gh:1" }] });
  assert.equal(badPush.ok, false);
  assert.equal(badPush.error, "unauthorized");

  // Push HR session with manual link + user_confirmed segment
  const p1 = postJson(sandbox, {
    pin: "4829",
    action: "push_hr",
    sessions: [
      {
        hr_workout_id: "gh:9051",
        updated_at: "2026-12-12T12:00:00Z",
        source: "google-health-v4",
        activity_type: "WORKOUT",
        display_name: "Workout",
        date_iso: "2026-12-10",
        start_iso: "2026-12-10T13:35:00Z",
        end_iso: "2026-12-10T14:53:00Z",
        utc_offset_sec: 7200,
        duration_sec: 4680,
        linked_week: 2,
        linked_day_key: "thursday",
        link_status: "manual",
        avg_hr: 115,
        max_hr: 144,
        min_hr: 80,
        active_kcal: 412,
        hr_recovery_1m: 24,
        sample_step_sec: 15,
        zones_sec: { z1: 600, z2: 2400, z3: 1500, z4: 180, z5: 0 },
        segments: [
          {
            kind: "metcon",
            start_offset_sec: 2700,
            end_offset_sec: 3600,
            duration_sec: 900,
            avg_hr: 131,
            max_hr: 144,
            user_confirmed: true,
          },
        ],
        hr_samples: [100, 115, 131, 144],
      },
    ],
  });

  assert.equal(p1.ok, true);
  assert.equal(p1.synced, 1);
  assert.equal(sheetMap.get("AppHeartRate")._hidden, true);
  assert.equal(sheetMap.get("AppHeartRate")._grid.length, 2);
  assert.deepEqual(getLocks(), { lockCount: 1, releaseCount: 1 });

  // Stale timestamp skipped
  const stale = postJson(sandbox, {
    pin: "4829",
    action: "push_hr",
    sessions: [{ hr_workout_id: "gh:9051", updated_at: "2026-12-12T11:00:00Z", avg_hr: 99 }],
  });
  assert.equal(stale.skipped_stale, 1);
  assert.equal(stale.synced, 0);

  // Newer non-manual auto-sync updates metrics in place WITHOUT overwriting manual link or user_confirmed segment!
  const autoResync = postJson(sandbox, {
    pin: "4829",
    action: "push_hr",
    sessions: [
      {
        hr_workout_id: "gh:9051",
        updated_at: "2026-12-12T12:30:00Z",
        linked_week: null,
        linked_day_key: "",
        link_status: "unlinked",
        avg_hr: 116,
        segments: [{ kind: "metcon", start_offset_sec: 2600, end_offset_sec: 3500, user_confirmed: false }],
        hr_samples: [100, 116, 131, 144],
      },
    ],
  });
  assert.equal(autoResync.synced, 1);
  assert.equal(sheetMap.get("AppHeartRate")._grid.length, 2); // Upserted, no duplicate!
  assert.equal(autoResync.merged_sessions.length, 1);
  assert.equal(autoResync.merged_sessions[0].link_status, "manual");
  assert.equal(autoResync.merged_sessions[0].segments[0].user_confirmed, true);

  const afterPull = postJson(sandbox, { pin: "4829", action: "pull" });
  assert.equal(afterPull.hrSessions.length, 1);
  const s = afterPull.hrSessions[0];
  assert.equal(s.hr_workout_id, "gh:9051");
  assert.equal(s.avg_hr, 116);
  assert.equal(s.link_status, "manual");
  assert.equal(s.linked_week, 2);
  assert.equal(s.linked_day_key, "thursday");
  assert.equal(s.segments[0].user_confirmed, true);
  assert.equal(s.segments[0].start_offset_sec, 2700);
});

test("push_hr honors explicit user unlink (dismissed), clear-segment, and auto-detect, while blocking stale auto-resyncs", () => {
  const { sandbox } = createMockGasEnv({
    pin: "4829",
    sheets: {
      AppPlan: [
        ["key", "updated_at", "json_chunk"],
        ["meta", "2026-12-12T10:00:00Z", JSON.stringify({ schema_version: "1.0", app_title: "HR Intent" })],
      ],
    },
  });

  // 1. Seed manual link + user_confirmed segment
  postJson(sandbox, {
    pin: "4829",
    action: "push_hr",
    sessions: [
      {
        hr_workout_id: "gh:7001",
        updated_at: "2026-12-12T12:00:00Z",
        date_iso: "2026-12-10",
        linked_week: 2,
        linked_day_key: "thursday",
        link_status: "manual",
        link_intent: "user",
        segments: [{ kind: "metcon", start_offset_sec: 1800, end_offset_sec: 2700, user_confirmed: true }],
        segments_intent: "user",
        hr_samples: [110, 145, 160],
      },
    ],
  });

  // 2. User explicitly UNLINKS (dismissed) and CLEARS Metcon segments
  const unlinkRes = postJson(sandbox, {
    pin: "4829",
    action: "push_hr",
    sessions: [
      {
        hr_workout_id: "gh:7001",
        updated_at: "2026-12-12T12:10:00Z",
        date_iso: "2026-12-10",
        linked_week: null,
        linked_day_key: "",
        link_status: "dismissed",
        link_intent: "user",
        segments: [],
        segments_cleared: true,
        segments_intent: "user",
        hr_samples: [110, 145, 160],
      },
    ],
  });
  assert.equal(unlinkRes.ok, true);
  assert.equal(unlinkRes.merged_sessions[0].link_status, "dismissed");
  assert.equal(unlinkRes.merged_sessions[0].linked_week, null);
  assert.deepEqual(unlinkRes.merged_sessions[0].segments, []);
  assert.equal(unlinkRes.merged_sessions[0].segments_cleared, true);

  // 3. Stale auto re-sync (no user intent) tries to auto-link and auto-detect -> MUST stay dismissed & cleared!
  const staleAuto = postJson(sandbox, {
    pin: "4829",
    action: "push_hr",
    sessions: [
      {
        hr_workout_id: "gh:7001",
        updated_at: "2026-12-12T12:20:00Z",
        date_iso: "2026-12-10",
        linked_week: 2,
        linked_day_key: "thursday",
        link_status: "auto",
        segments: [{ kind: "metcon", start_offset_sec: 1500, end_offset_sec: 2500, user_confirmed: false }],
        hr_samples: [110, 145, 160],
      },
    ],
  });
  assert.equal(staleAuto.ok, true);
  assert.equal(staleAuto.merged_sessions[0].link_status, "dismissed");
  assert.equal(staleAuto.merged_sessions[0].linked_week, null);
  assert.deepEqual(staleAuto.merged_sessions[0].segments, []);
  assert.equal(staleAuto.merged_sessions[0].segments_cleared, true);

  const pulled = postJson(sandbox, { pin: "4829", action: "pull" });
  assert.equal(pulled.hrSessions[0].link_status, "dismissed");
  assert.deepEqual(pulled.hrSessions[0].segments, []);
  assert.equal(pulled.hrSessions[0].segments_cleared, true);

  // 4. User explicitly clicks Auto-Detect -> segments_intent: "user" replaces cleared state cleanly
  const redetect = postJson(sandbox, {
    pin: "4829",
    action: "push_hr",
    sessions: [
      {
        hr_workout_id: "gh:7001",
        updated_at: "2026-12-12T12:30:00Z",
        date_iso: "2026-12-10",
        linked_week: null,
        linked_day_key: "",
        link_status: "dismissed",
        segments: [{ kind: "metcon", start_offset_sec: 1600, end_offset_sec: 2400, user_confirmed: false }],
        segments_cleared: false,
        segments_intent: "user",
        hr_samples: [110, 145, 160],
      },
    ],
  });
  assert.equal(redetect.ok, true);
  assert.equal(redetect.merged_sessions[0].segments.length, 1);
  assert.equal(redetect.merged_sessions[0].segments_cleared, false);
});

test("handlePush_ and handlePushHr_ auto-grow sheet rows via insertRowsAfter when hitting maxRows", () => {
  const { sandbox, sheetMap } = createMockGasEnv({
    pin: "4829",
    maxRowsBySheet: { AppLogs: 3, AppHeartRate: 2 },
    sheets: {
      AppPlan: [
        ["key", "updated_at", "json_chunk"],
        ["meta", "2026-12-12T10:00:00Z", JSON.stringify({ schema_version: "1.0", app_title: "Grow Test" })],
      ],
    },
  });

  const logs = Array.from({ length: 5 }, (_, i) => ({
    log_key: `W1|d1|block|${i + 1}`,
    updated_at: "2026-12-12T12:00:00Z",
    week: 1,
    day_key: "d1",
    date_iso: "2026-12-12",
    record_type: "block",
    block_key: String(i + 1),
    done: true,
  }));
  const logRes = postJson(sandbox, { pin: "4829", action: "push", records: logs });
  assert.equal(logRes.ok, true);
  assert.equal(logRes.synced, 5);
  assert.equal(sheetMap.get("AppLogs")._grid.length, 6);
  assert.ok(sheetMap.get("AppLogs")._insertRowsCalls >= 1);

  const hrs = Array.from({ length: 4 }, (_, i) => ({
    hr_workout_id: `gh:grow${i}`,
    updated_at: "2026-12-12T12:00:00Z",
    date_iso: "2026-12-12",
    hr_samples: [110, 120],
  }));
  const hrRes = postJson(sandbox, { pin: "4829", action: "push_hr", sessions: hrs });
  assert.equal(hrRes.ok, true);
  assert.equal(hrRes.synced, 4);
  assert.equal(sheetMap.get("AppHeartRate")._grid.length, 5);
  assert.ok(sheetMap.get("AppHeartRate")._insertRowsCalls >= 1);
});

test("Sheets Date coercion and formula injection (=, +, -, @) are safely prevented and normalized on read", () => {
  const { sandbox, sheetMap } = createMockGasEnv({
    pin: "4829",
    sheets: {
      AppPlan: [
        ["key", "updated_at", "json_chunk"],
        ["meta", "2026-12-12T10:00:00Z", JSON.stringify({ schema_version: "1.0", app_title: "Coercion Test" })],
      ],
      "Week 1": Array.from({ length: 26 }, () => Array(11).fill("")),
      // Pre-existing legacy sheet rows where Google Sheets already coerced date_iso into JS Date objects!
      AppLogs: [
        [
          "log_key", "updated_at", "week", "day_key", "date_iso", "record_type", "block_key", "exercise",
          "done", "actual_load", "actual_effort", "notes", "day_status",
          "metric_1", "metric_2", "metric_3", "feeling", "mode_flags", "metrics_json",
        ],
        [
          "W1|d1|checkin", new Date("2026-12-10T15:00:00.000Z"), 1, "d1", new Date("2026-12-10T00:00:00.000Z"),
          "checkin", "", "", "", "", "", "Legacy date row", "done", "", "", "", 4, "", "",
        ],
      ],
      AppHeartRate: [
        [
          "hr_workout_id", "updated_at", "source", "activity_type", "display_name", "date_iso",
          "start_iso", "end_iso", "utc_offset_sec", "duration_sec", "linked_week", "linked_day_key",
          "link_status", "avg_hr", "max_hr", "min_hr", "active_kcal", "hr_recovery_1m",
          "sample_step_sec", "zones_json", "segments_json", "samples_json",
        ],
        [
          "gh:legacy", new Date("2026-12-10T16:00:00.000Z"), "google-health-v4", "WORKOUT", "Workout",
          new Date("2026-12-10T00:00:00.000Z"), new Date("2026-12-10T13:00:00.000Z"), new Date("2026-12-10T14:00:00.000Z"),
          0, 3600, 1, "d1", "auto", 130, 165, 90, 400, 22, 15, "{}", "[]", "[120,130]",
        ],
      ],
    },
  });

  // Legacy coerced Date rows normalize cleanly back to YYYY-MM-DD / ISO strings
  const legacyPull = postJson(sandbox, { pin: "4829", action: "pull" });
  assert.equal(legacyPull.logs[0].date_iso, "2026-12-10");
  assert.equal(legacyPull.logs[0].updated_at, "2026-12-10T15:00:00.000Z");
  assert.equal(legacyPull.hrSessions[0].date_iso, "2026-12-10");
  assert.equal(legacyPull.hrSessions[0].start_iso, "2026-12-10T13:00:00.000Z");

  // Pushing gym strings that start with =, +, -, @ or look like dates (2026-12-12, 7-8)
  const pushRes = postJson(sandbox, {
    pin: "4829",
    action: "push",
    records: [
      {
        log_key: "W1|d1|ex|1|0",
        updated_at: "2026-12-12T12:00:00Z",
        week: 1,
        day_key: "d1",
        date_iso: "2026-12-12",
        record_type: "exercise",
        block_key: "1",
        exercise: "Pull-Up",
        actual_load: "+15 kg",
        actual_effort: "7-8",
        notes: "=IMPORTXML(\"https://evil\",\"//a\")\n- felt strong",
        visual_row: 9,
      },
    ],
  });
  assert.equal(pushRes.ok, true);

  // Verify visual Week 1 mirror did NOT evaluate =IMPORTXML as #NAME?
  const wk1 = sheetMap.get("Week 1")._grid;
  assert.equal(wk1[8][7], "+15 kg");
  assert.equal(wk1[8][8], "7-8");
  assert.equal(wk1[8][9], "=IMPORTXML(\"https://evil\",\"//a\")\n- felt strong");

  // Verify pull reads back verbatim text (no Date coercion, no leading apostrophe leak, no #NAME?)
  const afterPull = postJson(sandbox, { pin: "4829", action: "pull" });
  const ex = afterPull.logs.find((l) => l.log_key === "W1|d1|ex|1|0");
  assert.equal(ex.date_iso, "2026-12-12");
  assert.equal(ex.actual_load, "+15 kg");
  assert.equal(ex.actual_effort, "7-8");
  assert.equal(ex.notes, "=IMPORTXML(\"https://evil\",\"//a\")\n- felt strong");
});

test("in-batch duplicate IDs dedupe cleanly without off-by-one row corruption or duplicate rows", () => {
  const { sandbox, sheetMap } = createMockGasEnv({
    pin: "4829",
    sheets: {
      AppPlan: [
        ["key", "updated_at", "json_chunk"],
        ["meta", "2026-12-12T10:00:00Z", JSON.stringify({ schema_version: "1.0", app_title: "Dupe Test" })],
      ],
    },
  });

  const logRes = postJson(sandbox, {
    pin: "4829",
    action: "push",
    records: [
      { log_key: "W1|d1|block|1", updated_at: "2026-12-12T12:00:00Z", week: 1, day_key: "d1", record_type: "block", done: false },
      { log_key: "W1|d1|block|1", updated_at: "2026-12-12T12:05:00Z", week: 1, day_key: "d1", record_type: "block", done: true },
    ],
  });
  assert.equal(logRes.ok, true);
  assert.equal(logRes.synced, 1);
  assert.equal(logRes.skipped_stale, 1);
  assert.equal(sheetMap.get("AppLogs")._grid.length, 2); // header + 1 row

  const hrRes = postJson(sandbox, {
    pin: "4829",
    action: "push_hr",
    sessions: [
      { hr_workout_id: "gh:dup1", updated_at: "2026-12-12T12:05:00Z", date_iso: "2026-12-12", avg_hr: 145, hr_samples: [145] },
      { hr_workout_id: "gh:dup1", updated_at: "2026-12-12T12:00:00Z", date_iso: "2026-12-12", avg_hr: 110, hr_samples: [110] },
    ],
  });
  assert.equal(hrRes.ok, true);
  assert.equal(hrRes.synced, 1);
  assert.equal(hrRes.skipped_stale, 1);
  assert.equal(sheetMap.get("AppHeartRate")._grid.length, 2); // header + 1 row, no blank row!

  const pulled = postJson(sandbox, { pin: "4829", action: "pull" });
  assert.equal(pulled.logs[0].done, true);
  assert.equal(pulled.hrSessions.length, 1);
  assert.equal(pulled.hrSessions[0].avg_hr, 145);
});

test("oversized hr_samples downsamples safely below 50k cell cap and lock contention returns retryable busy", () => {
  const { sandbox } = createMockGasEnv({
    pin: "4829",
    sheets: {
      AppPlan: [
        ["key", "updated_at", "json_chunk"],
        ["meta", "2026-12-12T10:00:00Z", JSON.stringify({ schema_version: "1.0", app_title: "Cap Test" })],
      ],
    },
  });

  // 15,000 samples (~60,000 chars JSON) would exceed Google Sheets 50k limit if not downsampled
  const hugeSamples = Array.from({ length: 15000 }, (_, i) => 100 + (i % 60));
  const hrRes = postJson(sandbox, {
    pin: "4829",
    action: "push_hr",
    sessions: [
      {
        hr_workout_id: "gh:ultra",
        updated_at: "2026-12-12T12:00:00Z",
        date_iso: "2026-12-12",
        sample_step_sec: 15,
        hr_samples: hugeSamples,
      },
    ],
  });
  assert.equal(hrRes.ok, true);
  assert.equal(hrRes.synced, 1);
  assert.ok(hrRes.warnings.some((w) => /Downsampled/i.test(w)));

  const pulled = postJson(sandbox, { pin: "4829", action: "pull" });
  assert.ok(pulled.hrSessions[0].sample_step_sec >= 30);
  assert.ok(pulled.hrSessions[0].hr_samples.length < hugeSamples.length);

  // Lock contention returns structured retryable busy response
  const busyEnv = createMockGasEnv({ pin: "4829", lockBusy: true });
  const busyRes = postJson(busyEnv.sandbox, {
    pin: "4829",
    action: "push",
    records: [{ log_key: "W1|d1|block|1", updated_at: "2026-12-12T12:00:00Z" }],
  });
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.error, "busy");
  assert.equal(busyRes.retryable, true);
});
