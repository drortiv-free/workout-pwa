import test from "node:test";
import assert from "node:assert/strict";

import {
  classifyDisplayBullet,
  computeBenchmarkPercentages,
  computeDayKpi,
  formatExerciseDisplay,
  groupBlockItems,
  resolveDefaultDayKey,
  shouldShowAltToggle,
  shouldShowExpressToggle,
  splitCueSummaryAndDetails,
} from "../docs/src/day-view.js";
import { localDemoDateIso, localDemoProvider } from "../docs/src/providers/local-demo.js";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

const WEEKDAY_WEEK = {
  week: 1,
  days: [
    { day_key: "sunday", weekdays: [0], blocks: [{ block_key: "1", tag: "CORE" }, { block_key: "2", tag: "OPT" }] },
    { day_key: "monday", weekdays: [1], blocks: [{ block_key: "1", tag: "CORE" }] },
    { day_key: "wed", weekdays: [2, 3], blocks: [{ block_key: "1", tag: "CORE" }] },
    { day_key: "thursday", weekdays: [4], blocks: [{ block_key: "1", tag: "CORE" }] },
    { day_key: "friday", weekdays: [5, 6], blocks: [{ block_key: "1", tag: "CORE" }] },
  ],
};

const SEQUENTIAL_WEEK = {
  week: 1,
  days: [
    { day_key: "day_1", weekdays: [], blocks: [{ block_key: "1", tag: "CORE" }] },
    { day_key: "day_2", weekdays: [], blocks: [{ block_key: "1", tag: "CORE" }] },
    { day_key: "day_3", weekdays: [], blocks: [{ block_key: "1", tag: "CORE" }] },
  ],
};

test("resolveDefaultDayKey routes weekdays accurately and honors same-date manual override", () => {
  // 2026-12-10 is a Thursday (day 4), 2026-12-08 is a Tuesday (day 2), 2026-12-12 is Saturday (day 6)
  assert.equal(resolveDefaultDayKey(WEEKDAY_WEEK, {}, null, new Date("2026-12-10T09:00:00")), "thursday");
  assert.equal(resolveDefaultDayKey(WEEKDAY_WEEK, {}, null, new Date("2026-12-08T18:00:00")), "wed");
  assert.equal(resolveDefaultDayKey(WEEKDAY_WEEK, {}, null, new Date("2026-12-12T10:00:00")), "friday");

  // Same-day manual override preserved
  const override = { dateIso: "2026-12-10", dayKey: "sunday" };
  assert.equal(resolveDefaultDayKey(WEEKDAY_WEEK, {}, override, new Date("2026-12-10T11:00:00")), "sunday");

  // Next calendar date resets override back to weekday match
  assert.equal(resolveDefaultDayKey(WEEKDAY_WEEK, {}, override, new Date("2026-12-11T08:00:00")), "friday");
});

test("resolveDefaultDayKey selects first incomplete day for sequential non-weekday programs", () => {
  assert.equal(resolveDefaultDayKey(SEQUENTIAL_WEEK, {}, null, new Date("2026-12-10T09:00:00")), "day_1");

  const logs = { "W1|day_1|block|1": { done: true } };
  assert.equal(resolveDefaultDayKey(SEQUENTIAL_WEEK, logs, null, new Date("2026-12-10T09:00:00")), "day_2");
});

test("Express and Alt toggles hide cleanly when program does not use them", () => {
  assert.equal(shouldShowExpressToggle(WEEKDAY_WEEK), true);
  assert.equal(shouldShowExpressToggle(SEQUENTIAL_WEEK), false);
  assert.equal(shouldShowAltToggle({ alt_mode: null }, SEQUENTIAL_WEEK), false);
  assert.equal(shouldShowAltToggle({ alt_mode: { enabled: true } }, SEQUENTIAL_WEEK), true);
});

test("computeDayKpi excludes OPT blocks in Express mode", () => {
  const logs = { "W1|sunday|block|1": { done: true } };
  const full = computeDayKpi(1, WEEKDAY_WEEK.days[0], logs, { expressMode: false });
  const exp = computeDayKpi(1, WEEKDAY_WEEK.days[0], logs, { expressMode: true });
  assert.deepEqual({ done: full.done, total: full.total, pct: full.pct }, { done: 1, total: 2, pct: 50 });
  assert.deepEqual({ done: exp.done, total: exp.total, pct: exp.pct }, { done: 1, total: 1, pct: 100 });
});

test("computeBenchmarkPercentages respects per-item round_step (1 kg WL vs 2.5 kg Strength vs 5 lb)", () => {
  const snatch = computeBenchmarkPercentages({ working_max: 77.5, round_step: 1 }, [0.65, 0.7, 0.75, 0.8]);
  assert.deepEqual(
    snatch.map((p) => p.value),
    [50, 54, 58, 62]
  );

  const squat = computeBenchmarkPercentages({ working_max: 145, round_step: 2.5 }, [0.75, 0.8]);
  assert.deepEqual(
    squat.map((p) => p.value),
    [110, 115]
  );

  const lbBench = computeBenchmarkPercentages({ working_max: 225, round_step: 5 }, [0.8]);
  assert.equal(lbBench[0].value, 180);

  const reps = computeBenchmarkPercentages({ working_max: 6, round_step: null });
  assert.equal(reps.length, 0);
});

test("groupBlockItems consolidates wave steps under one wave group", () => {
  const groups = groupBlockItems([
    { row_idx: 0, wave_group: "w0" },
    { row_idx: 1, wave_group: "w0" },
    { row_idx: 2, wave_group: null },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].type, "wave");
  assert.equal(groups[0].items.length, 2);
  assert.equal(groups[1].type, "single");
});

test("resolveDefaultDayKey prefers an exact single-weekday slot over a flexible slot covering today", () => {
  // 2026-12-09 is a Wednesday (day 3)
  const week = {
    week: 2,
    days: [
      { day_key: "flex_tue_wed", weekdays: [2, 3], blocks: [{ block_key: "1", tag: "CORE" }] },
      { day_key: "exact_wed", weekdays: [3], blocks: [{ block_key: "1", tag: "CORE" }] },
    ],
  };
  assert.equal(resolveDefaultDayKey(week, {}, null, new Date("2026-12-09T09:00:00")), "exact_wed");
  // Tuesday has no exact slot -> flexible slot
  assert.equal(resolveDefaultDayKey(week, {}, null, new Date("2026-12-08T09:00:00")), "flex_tue_wed");
});

test("resolveDefaultDayKey skips a flexible slot already completed and opens the next incomplete one", () => {
  const week = {
    week: 1,
    days: [
      { day_key: "slot_a", weekdays: [2, 3], blocks: [{ block_key: "1", tag: "CORE" }, { block_key: "2", tag: "OPT" }] },
      { day_key: "slot_b", weekdays: [3, 4], blocks: [{ block_key: "1", tag: "CORE" }] },
      { day_key: "slot_c", weekdays: [5, 6], blocks: [{ block_key: "1", tag: "CORE" }] },
    ],
  };
  const wed = new Date("2026-12-09T09:00:00");
  assert.equal(resolveDefaultDayKey(week, {}, null, wed), "slot_a");

  // slot_a's CORE block was finished on Tuesday -> Wednesday opens slot_b (OPT doesn't matter)
  const logs = { "W1|slot_a|block|1": { done: true } };
  assert.equal(resolveDefaultDayKey(week, logs, null, wed), "slot_b");

  // Both flexible slots covering Wednesday complete -> fall back to the first slot covering today
  const allDone = { ...logs, "W1|slot_b|block|1": { done: true } };
  assert.equal(resolveDefaultDayKey(week, allDone, null, wed), "slot_a");

  // A same-day manual override still wins
  assert.equal(
    resolveDefaultDayKey(week, logs, { dateIso: "2026-12-09", dayKey: "slot_c" }, wed),
    "slot_c"
  );

  // logsByKey is optional / tolerant of null
  assert.equal(resolveDefaultDayKey(week, undefined, null, wed), "slot_a");
  assert.equal(resolveDefaultDayKey(week, null, null, wed), "slot_a");
});

test("local-demo stamps the LOCAL calendar date, not the UTC date", async () => {
  // Built with the local-time constructor, so these are local midnight-edge instants in any TZ
  assert.equal(localDemoDateIso(new Date(2026, 11, 12, 0, 15)), "2026-12-12");
  assert.equal(localDemoDateIso(new Date(2026, 11, 12, 23, 45)), "2026-12-12");
  assert.equal(localDemoDateIso(new Date(2026, 0, 5, 12, 0)), "2026-01-05");

  const raw = JSON.parse(fs.readFileSync(`${REPO_ROOT}templates/starter-plan.json`, "utf8"));
  const before = localDemoDateIso(new Date());
  const res = await localDemoProvider.pull({ inlineBundle: raw });
  const after = localDemoDateIso(new Date());
  assert.ok([before, after].includes(res.hrSessions[0].date_iso));
});

test("starter-plan copies are byte-identical, declare hr_zones, and express tips name real OPT blocks", () => {
  const tpl = fs.readFileSync(`${REPO_ROOT}templates/starter-plan.json`);
  const docs = fs.readFileSync(`${REPO_ROOT}docs/starter-plan.json`);
  assert.ok(tpl.equals(docs), "templates/ and docs/ starter-plan.json must stay byte-identical");

  const plan = JSON.parse(tpl.toString("utf8"));
  assert.deepEqual(plan.meta.hr_zones, { hr_max: 180 });
  for (const wk of plan.weeks) {
    for (const day of wk.days) {
      const tip = String(day.express_tip || "");
      for (const m of tip.matchAll(/Block (\d+) \[OPT\]/g)) {
        const blk = day.blocks.find((b) => String(b.block_key) === m[1]);
        assert.ok(blk, `${day.day_key}: express tip references missing Block ${m[1]}`);
        assert.equal(String(blk.tag).toUpperCase(), "OPT", `${day.day_key}: Block ${m[1]} is not OPT`);
      }
    }
  }
});

test("formatExerciseDisplay separates condition, bold exercise name, sets×reps@weight, and new-line explanation", () => {
  const structured = formatExerciseDisplay(
    {
      exercise: "B1. Barbell Front Squat",
      display_lines: ["B1. Barbell Front Squat · Rest 90s"],
      condition: "AM Bonus (awake >=45m)",
      clean_name: "B1. Barbell Front Squat",
      rx_line: "4×3 @ 85–87.5 kg",
      target_effort: "7.5",
      explanation: "2010 tempo · Superset w/ B2",
    },
    { unit: "kg", effort_label: "RPE" }
  );
  assert.equal(structured.isBulletFlow, false);
  assert.equal(structured.condition, "AM Bonus (awake >=45m)");
  assert.equal(structured.name, "B1. Barbell Front Squat");
  assert.equal(structured.rxInline, "4×3 @ 85–87.5 kg");
  assert.equal(structured.rpeLabel, "RPE 7.5");
  assert.equal(structured.explanation, "2010 tempo · Superset w/ B2");

  // Legacy PlanBundle item without structured fields falls back cleanly and parses Cond: prefix
  const legacy = formatExerciseDisplay(
    {
      exercise: "A1. Incline Barbell Bench Press",
      display_lines: ["A1. Incline Barbell Bench Press · Rest 90s"],
      sets: 4,
      reps: "5",
      target_load: "72.5–75",
      target_effort: "7.5",
      rest: "90s",
      cues: "Cond: Shoulder <=1/10 | 2110 tempo; controlled descent",
    },
    { unit: "kg", effort_label: "RPE" }
  );
  assert.equal(legacy.condition, "Shoulder <=1/10");
  assert.equal(legacy.name, "A1. Incline Barbell Bench Press");
  assert.equal(legacy.rxInline, "4×5 @ 72.5–75 kg");
  assert.equal(legacy.explanation, "2110 tempo; controlled descent · Rest 90s");

  // Bullet classification highlights branch conditions and sub-items cleanly
  assert.deepEqual(
    classifyDisplayBullet("• Branch A (Squat-Heavy) — Sprint Ladder (6:00 cap):"),
    { kind: "branch", condition: "Branch A · Squat-Heavy", title: "Sprint Ladder (6:00 cap)" }
  );
  assert.deepEqual(classifyDisplayBullet("  ◦ 20-15-10 cal Bike"), { kind: "sub", text: "20-15-10 cal Bike" });
  assert.deepEqual(classifyDisplayBullet("• 3 Rounds For Time:"), { kind: "head", text: "3 Rounds For Time" });

  // Two-tier cue splitter keeps 1-line gym cues (incl. Rest) visible and moves meta/express/history to Details
  const split = splitCueSummaryAndDetails(
    "15-30° · 2110 tempo · assisted liftoff · progressed from W1 4×6 @ 70 kg · FBB Track W2/3 · Express: trim 1 set · Rest 90s"
  );
  assert.equal(split.shortCue, "15-30° · 2110 tempo · Rest 90s");
  assert.ok(split.extraDetails.includes("progressed from W1"));
  assert.ok(split.extraDetails.includes("Express: trim 1 set"));
  assert.ok(split.extraDetails.includes("assisted liftoff"));
});
