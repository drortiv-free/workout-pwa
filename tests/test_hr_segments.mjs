import test from "node:test";
import assert from "node:assert/strict";

import {
  applyManualMetconSegment,
  computeSegmentStats,
  detectWorkoutSegments,
  parsePrescribedDurationMin,
} from "../docs/src/hr/hr-segments.js";

function makeBinnedCurve(minuteBlocks) {
  // Each block: [minutes, bpmOrFn(binInBlock)] -> 4 bins per minute (15s step)
  const samples = [];
  for (const [mins, spec] of minuteBlocks) {
    const bins = Math.round(mins * 4);
    for (let i = 0; i < bins; i++) {
      samples.push(typeof spec === "function" ? Math.round(spec(i, bins)) : Math.round(spec));
    }
  }
  return samples;
}

test("parsePrescribedDurationMin extracts clock durations cleanly", () => {
  assert.equal(parsePrescribedDurationMin("5. FBB Aerobic Pump EMOM (16m)"), 16);
  assert.equal(parsePrescribedDurationMin("12:00 AMRAP — SkiErg + Wall Balls"), 12);
  assert.equal(parsePrescribedDurationMin("14-min For Time Cap"), 14);
  assert.equal(parsePrescribedDurationMin("Back Squat 4x5"), null);
});

test("detectWorkoutSegments isolates Thursday Dec 10-style 15m Aerobic FBB EMOM inside a 78m hybrid session", () => {
  // Modeled directly on Dror's verified Dec 10 Apple Watch curve (hr_max = 176):
  // 0-15m warm-up (~98-105), 15-45m WL/Strength (~108-117 with brief 15s spikes to 138 then 2m rests),
  // 45-60m 16m Aerobic FBB EMOM (sustained 126-135, peak 144), 60-78m cooldown/accessories (110-115).
  const samples = makeBinnedCurve([
    [15, (i) => (i % 8 === 0 ? 124 : 100)],
    [30, (i) => (i % 10 === 0 ? 138 : i % 10 === 1 ? 125 : 109)], // WL sets + 2.5m rests
    [15, (i) => 126 + Math.round((i / 60) * 10) + (i % 4 === 0 ? 6 : 0)], // 45-60m sustained EMOM!
    [18, (i) => (i % 12 === 0 ? 128 : 111)],
  ]);

  const hrSession = {
    hr_workout_id: "gh:dec10",
    start_iso: "2026-12-10T13:35:00Z",
    end_iso: "2026-12-10T14:53:00Z",
    duration_sec: samples.length * 15,
    sample_step_sec: 15,
    hr_samples: samples,
  };

  const dayPlan = {
    day_key: "thursday",
    blocks: [
      { block_key: "0+1", title: "0+1. Warm-Up (12m)", format: "notes_block", items: [] },
      { block_key: "2", title: "2. Hang Clean + Split Jerk (22m)", format: "wave", items: [] },
      { block_key: "5", title: "5. FBB Aerobic Pump EMOM (16m)", format: "emom", items: [] },
    ],
  };

  // Block 5 checked off ~1 min after minute 60 (14:36Z)
  const dayLogs = [
    { block_key: "5", updated_at: "2026-12-10T14:36:00Z", done: true },
  ];

  const segs = detectWorkoutSegments(hrSession, {
    dayPlan,
    dayLogs,
    hrZones: { hr_max: 176 },
  });

  assert.equal(segs.length, 1);
  const metcon = segs[0];
  assert.equal(metcon.kind, "metcon");
  assert.equal(metcon.linked_block_key, "5");
  assert.equal(metcon.confidence, "high");
  assert.ok(metcon.start_offset_sec >= 43 * 60 && metcon.start_offset_sec <= 47 * 60, `Expected start ~45m, got ${metcon.start_offset_sec / 60}m`);
  assert.ok(metcon.end_offset_sec >= 58 * 60 && metcon.end_offset_sec <= 62 * 60, `Expected end ~60m, got ${metcon.end_offset_sec / 60}m`);
  assert.ok(metcon.avg_hr >= 126 && metcon.avg_hr <= 140);
});

test("detectWorkoutSegments bridges brief work/rest interval dips in a high-intensity 12m CrossFit metcon", () => {
  // 0-40m lifting (baseline ~108, brief spikes), 40-52m 12m intervals (45s hard @ 162 / 45s rest @ 116), 52-60m cooldown
  const samples = makeBinnedCurve([
    [40, (i) => (i % 12 === 0 ? 136 : 106)],
    [12, (i) => (i % 6 < 3 ? 162 : 116)], // 45s @ 162 / 45s @ 116 -> bridged into one 12m block!
    [8, 108],
  ]);

  const hrSession = {
    hr_workout_id: "gh:fri-metcon",
    start_iso: "2026-12-11T10:00:00Z",
    end_iso: "2026-12-11T11:00:00Z",
    duration_sec: 3600,
    sample_step_sec: 15,
    hr_samples: samples,
  };

  const dayPlan = {
    day_key: "friday",
    blocks: [
      { block_key: "4", title: "4. CrossFit Intervals (12m)", format: "interval", items: [] },
    ],
  };

  const segs = detectWorkoutSegments(hrSession, { dayPlan, hrZones: { hr_max: 176 } });
  assert.equal(segs.length, 1);
  assert.equal(segs[0].confidence, "high");
  assert.ok(segs[0].duration_sec >= 10 * 60 && segs[0].duration_sec <= 14 * 60);
  assert.ok(segs[0].z4_z5_sec >= 300);
});

test("detectWorkoutSegments avoids false-positive metcon on a pure lifting/strength session", () => {
  // 65 min strength session: 30s lifting sets peaking at 134 bpm separated by 2.5-min rests at 100-108 bpm
  const samples = makeBinnedCurve([
    [10, 96],
    [50, (i) => (i % 12 <= 1 ? 134 : 104)],
    [5, 95],
  ]);

  const hrSession = {
    hr_workout_id: "gh:wed-gym",
    start_iso: "2026-12-09T06:00:00Z",
    end_iso: "2026-12-09T07:05:00Z",
    duration_sec: 3900,
    sample_step_sec: 15,
    hr_samples: samples,
  };

  const dayPlan = {
    day_key: "wed",
    blocks: [
      { block_key: "1", title: "1. Incline DB Press + Chest-Supported Row", format: "superset", items: [] },
      { block_key: "2", title: "2. Leg Press + Leg Curl", format: "superset", items: [] },
    ],
  };

  const segs = detectWorkoutSegments(hrSession, { dayPlan, hrZones: { hr_max: 176 } });
  assert.equal(segs.length, 0);
});

test("applyManualMetconSegment recalculates stats cleanly and marks user_confirmed=true", () => {
  const samples = makeBinnedCurve([
    [10, 100],
    [10, 155],
    [10, 105],
  ]);
  const hrSession = {
    hr_workout_id: "gh:manual",
    duration_sec: 1800,
    sample_step_sec: 15,
    hr_samples: samples,
    segments: [],
  };

  const stats = computeSegmentStats(hrSession, 600, 1200, { hr_max: 176 });
  assert.equal(stats.avg_hr, 155);
  assert.equal(stats.duration_sec, 600);

  const updated = applyManualMetconSegment(hrSession, {
    startMin: 10,
    endMin: 20,
    linkedBlockKey: "5",
    hrZones: { hr_max: 176 },
  });
  assert.equal(updated.length, 1);
  assert.equal(updated[0].method, "manual");
  assert.equal(updated[0].user_confirmed, true);
  assert.equal(updated[0].avg_hr, 155);
  assert.equal(updated[0].linked_block_key, "5");
});
