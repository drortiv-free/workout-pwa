import test from "node:test";
import assert from "node:assert/strict";

import {
  appendQuickTag,
  buildCheckinLogRecord,
  buildExerciseLogRecord,
  computeReadinessBadge,
  extractTargetFillValue,
} from "../docs/src/logging.js";

const CHECKIN_SCHEMA = {
  metrics: [
    { key: "l4_l5", label: "L4-L5", min: 0, max: 10, amber_at: 3, red_at: 5 },
    { key: "r_sh", label: "R-Sh", min: 0, max: 10, amber_at: 3, red_at: 5 },
    { key: "r_sh_nerve", label: "Rest Nerve", min: 0, max: 10, amber_at: 3, red_at: 5 },
  ],
};

test("buildCheckinLogRecord preserves blank metrics as omitted (UNKNOWN), never 0", () => {
  const rec = buildCheckinLogRecord({
    week: 1,
    dayKey: "sunday",
    dayStatus: "done",
    metrics: { l4_l5: 1, r_sh: "", r_sh_nerve: null },
    feeling: 4,
    notes: "Line 1\nLine 2\nLine 3",
  });

  assert.deepEqual(rec.metrics, { l4_l5: 1 });
  assert.equal("r_sh" in rec.metrics, false);
  assert.equal("r_sh_nerve" in rec.metrics, false);
  assert.equal(rec.notes, "Line 1\nLine 2\nLine 3");
});

test("computeReadinessBadge follows GREEN / AMBER / RED / UNKNOWN contract", () => {
  assert.equal(computeReadinessBadge({}, CHECKIN_SCHEMA).level, "unknown");
  assert.equal(computeReadinessBadge({ l4_l5: 2, r_sh: 0 }, CHECKIN_SCHEMA).level, "green");
  assert.equal(computeReadinessBadge({ l4_l5: 2, r_sh_nerve: 3 }, CHECKIN_SCHEMA).level, "amber");
  assert.equal(computeReadinessBadge({ l4_l5: 5, r_sh: 1 }, CHECKIN_SCHEMA).level, "red");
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
