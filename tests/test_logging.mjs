import test from "node:test";
import assert from "node:assert/strict";

import {
  appendQuickTag,
  buildCheckinLogRecord,
  buildExerciseLogRecord,
  computeReadinessBadge,
  displayLoadInputValue,
  extractTargetFillValue,
  formatStoredLoad,
  parseLoadInputConfig,
} from "../docs/src/logging.js";

const CHECKIN_SCHEMA = {
  metrics: [
    { key: "metric_a", label: "Metric A", min: 0, max: 10, amber_at: 3, red_at: 5 },
    { key: "metric_b", label: "Metric B", min: 0, max: 10, amber_at: 3, red_at: 5 },
    { key: "metric_c", label: "Metric C", min: 0, max: 10, amber_at: 3, red_at: 5 },
  ],
};

test("buildCheckinLogRecord preserves blank metrics as omitted (UNKNOWN), never 0", () => {
  const rec = buildCheckinLogRecord({
    week: 1,
    dayKey: "sunday",
    dayStatus: "done",
    metrics: { metric_a: 1, metric_b: "", metric_c: null },
    feeling: 4,
    notes: "Line 1\nLine 2\nLine 3",
  });

  assert.deepEqual(rec.metrics, { metric_a: 1 });
  assert.equal("metric_b" in rec.metrics, false);
  assert.equal("metric_c" in rec.metrics, false);
  assert.equal(rec.notes, "Line 1\nLine 2\nLine 3");
});

test("computeReadinessBadge follows GREEN / AMBER / RED / UNKNOWN contract", () => {
  assert.equal(computeReadinessBadge({}, CHECKIN_SCHEMA).level, "unknown");
  assert.equal(computeReadinessBadge({ metric_a: 2, metric_b: 0 }, CHECKIN_SCHEMA).level, "green");
  assert.equal(computeReadinessBadge({ metric_a: 2, metric_c: 3 }, CHECKIN_SCHEMA).level, "amber");
  assert.equal(computeReadinessBadge({ metric_a: 5, metric_b: 1 }, CHECKIN_SCHEMA).level, "red");
});

test("buildExerciseLogRecord preserves multi-line notes verbatim", () => {
  const rec = buildExerciseLogRecord({
    week: 1,
    dayKey: "thursday",
    blockKey: "4",
    rowIdx: 0,
    exercise: "16:00 EMOM",
    actualLoad: "24",
    actualEffort: "7",
    notes: "Rd 1: 42s\nRd 2: 44s\nRd 3: 45s",
  });
  assert.equal(rec.log_key, "W1|thursday|ex|4|0");
  assert.equal(rec.notes.split("\n").length, 3);
});

test("extractTargetFillValue parses weights cleanly and ignores BW/Erg strings", () => {
  assert.equal(extractTargetFillValue("58 (opt 60)"), "58");
  assert.equal(extractTargetFillValue("65–70"), "65");
  assert.equal(extractTargetFillValue("+15–20"), "+15");
  assert.equal(extractTargetFillValue("2×16–22.5"), "16");
  assert.equal(extractTargetFillValue("BW/Erg"), "");
  assert.equal(extractTargetFillValue("Class"), "");
});

test("appendQuickTag appends tags cleanly without duplicates", () => {
  let n = appendQuickTag("", "Axial: M");
  assert.equal(n, "Axial: M");
  n = appendQuickTag(n, "OH: L");
  assert.equal(n, "Axial: M | OH: L");
  n = appendQuickTag(n, "Axial: M");
  assert.equal(n, "Axial: M | OH: L");
  n = appendQuickTag("Snatch up to 62kg\n", "Branch C");
  assert.equal(n, "Snatch up to 62kg\nBranch C");
});

test("appendQuickTag dedupes on whole tokens, not substrings", () => {
  // "OH" must still be added when only "OHP" is present
  assert.equal(appendQuickTag("OHP", "OH"), "OHP | OH");
  assert.equal(appendQuickTag("Strict OHP felt fine", "OH"), "Strict OHP felt fine | OH");
  // ...but a true whole-token repeat is skipped, whatever the separator
  assert.equal(appendQuickTag("OHP | OH", "OH"), "OHP | OH");
  assert.equal(appendQuickTag("OH\nnext line", "OH"), "OH\nnext line");
  assert.equal(appendQuickTag("warm-up done, OH", "OH"), "warm-up done, OH");
  // multi-word tags dedupe as one phrase; partial-word prefixes never count
  assert.equal(appendQuickTag("Paused Reps | Tempo", "Paused Reps"), "Paused Reps | Tempo");
  assert.equal(appendQuickTag("Pause Reps", "Paused Reps"), "Pause Reps | Paused Reps");
  assert.equal(appendQuickTag("Tempo Cleanish", "Tempo Clean"), "Tempo Cleanish | Tempo Clean");
  // regex metacharacters in tags are treated literally
  assert.equal(appendQuickTag("Axial: M (x2)", "Axial: M (x2)"), "Axial: M (x2)");
  assert.equal(appendQuickTag("Axial: MM", "Axial: M"), "Axial: MM | Axial: M");
});

test("parseLoadInputConfig puts Bar+ and + outside input with decimal pad and switches text loads to text pad", () => {
  const landmine = parseLoadInputConfig("Bar+12.5", "kg");
  assert.equal(landmine.prefix, "Bar +");
  assert.equal(landmine.storePrefix, "Bar+");
  assert.equal(landmine.inputMode, "decimal");
  assert.equal(landmine.placeholder, "12.5");
  assert.equal(landmine.fillDisplay, "12.5");
  assert.equal(landmine.fillStore, "Bar+12.5");
  assert.equal(displayLoadInputValue("Bar+12.5", "Bar+"), "12.5");
  assert.equal(formatStoredLoad("15", "Bar+"), "Bar+15");
  assert.equal(formatStoredLoad("", "Bar+"), "");
  assert.equal(extractTargetFillValue("Bar+12.5"), "Bar+12.5");

  const wpu = parseLoadInputConfig("+20–22.5", "kg");
  assert.equal(wpu.prefix, "+");
  assert.equal(wpu.storePrefix, "+");
  assert.equal(wpu.inputMode, "decimal");
  assert.equal(wpu.fillDisplay, "20");
  assert.equal(wpu.fillStore, "+20");
  assert.equal(displayLoadInputValue("+25", "+"), "25");
  assert.equal(formatStoredLoad("25", "+"), "+25");

  const pinLoad = parseLoadInputConfig("Mod (+1 pin)", "kg");
  assert.equal(pinLoad.inputMode, "text");
  assert.equal(pinLoad.prefix, "");
  assert.equal(pinLoad.fillStore, "");

  const perHand = parseLoadInputConfig("20–22.5/hand", "kg");
  assert.equal(perHand.inputMode, "decimal");
  assert.equal(perHand.suffix, "kg/hand");
  assert.equal(perHand.fillStore, "20");
});
