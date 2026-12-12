import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const CODE_GS_PATH = path.resolve("gas/Code.gs");
const CODE_GS_SRC = fs.readFileSync(CODE_GS_PATH, "utf8");

function createMockGasEnv({ pin = "4829", sheets = {} } = {}) {
  const props = new Map();
  if (pin !== null) props.set("APP_PIN", pin);

  const sheetMap = new Map();

  function makeSheet(name, initialRows = []) {
    const grid = initialRows.map((r) => [...r]);
    let hidden = false;
    let frozenRows = 0;
    return {
      name,
      get _grid() {
        return grid;
      },
      get _hidden() {
        return hidden;
      },
      get _frozenRows() {
        return frozenRows;
      },
      getLastRow() {
        return grid.length;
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
            for (let r = 0; r < vals.length; r++) {
              while (grid.length < row - 1 + r + 1) grid.push([]);
              const target = grid[row - 1 + r];
              for (let c = 0; c < vals[r].length; c++) {
                while (target.length < col - 1 + c + 1) target.push("");
                target[col - 1 + c] = vals[r][c];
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
    sheetMap.set(name, makeSheet(name, rows));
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
        getSheetByName: (name) => sheetMap.get(name) || null,
        insertSheet: (name) => {
          const sh = makeSheet(name, []);
          sheetMap.set(name, sh);
          return sh;
        },
      }),
    },
    LockService: {
      getScriptLock: () => ({
        waitLock: () => {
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
        { key: "l4_l5", label: "L4-L5", min: 0, max: 10 },
        { key: "r_sh", label: "R-Sh", min: 0, max: 10 },
        { key: "r_sh_nerve", label: "Rest Nerve", min: 0, max: 10 },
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
          1, "", 0, 4, "", JSON.stringify({ l4_l5: 1, r_sh_nerve: 0 }),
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
  assert.deepEqual(res.logs[0].metrics, { l4_l5: 1, r_sh_nerve: 0 });
  assert.equal("r_sh" in res.logs[0].metrics, false);
});

test("push upserts keyed AppLogs, preserves blank metrics, respects timestamps, and best-effort mirrors Week 1", () => {
  const metaObj = {
    schema_version: "1.0",
    checkin_schema: {
      metrics: [
        { key: "l4_l5", label: "L4-L5", min: 0, max: 10 },
        { key: "r_sh", label: "R-Sh", min: 0, max: 10 },
        { key: "r_sh_nerve", label: "Rest Nerve", min: 0, max: 10 },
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

  // First push: block done + exercise + checkin (r_sh intentionally omitted -> UNKNOWN)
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
        metrics: { l4_l5: 1, r_sh_nerve: 0 },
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
  assert.equal(logsGrid[3][13], 1); // metric_1 = l4_l5
  assert.equal(logsGrid[3][14], ""); // metric_2 = r_sh omitted -> blank
  assert.equal(logsGrid[3][15], 0); // metric_3 = r_sh_nerve

  // Verify visual Week 1 mirroring
  const wk1 = sheetMap.get("Week 1")._grid;
  assert.equal(wk1[7][6], true); // row 8 col G checkbox
  assert.equal(wk1[8][7], 54); // row 9 col H actual_load
  assert.equal(wk1[8][8], 6.5); // row 9 col I actual_effort
  assert.equal(wk1[8][9], "Crisp pause\nFelt great"); // row 9 col J notes
  assert.equal(wk1[23][2], "done"); // row 24 col C day_status
  assert.equal(wk1[23][4], 1); // row 24 col E l4_l5
  assert.equal(wk1[23][5], ""); // row 24 col F r_sh blank!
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
  assert.deepEqual(s.hr_samples, [100, 116, 131, 144]);
});
