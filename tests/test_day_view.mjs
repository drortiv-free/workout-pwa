import test from "node:test";
import assert from "node:assert/strict";

import {
  computeBenchmarkPercentages,
  computeDayKpi,
  groupBlockItems,
  resolveDefaultDayKey,
  shouldShowAltToggle,
  shouldShowExpressToggle,
} from "../docs/src/day-view.js";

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
