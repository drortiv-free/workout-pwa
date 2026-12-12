import test from "node:test";
import assert from "node:assert/strict";

import {
  applyManualMetconSegment,
  computeSegmentStats,
  detectWorkoutSegments,
  extractConditioningBlocks,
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
  // Modeled on a verified hybrid 78-minute Apple Watch curve (hr_max = 176):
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

  // Out-of-bounds startMin clamps cleanly to a full 1-min tail window (not a 15s stub)
  const clamped = applyManualMetconSegment(hrSession, { startMin: 70, endMin: 80, hrZones: { hr_max: 176 } });
  assert.equal(clamped[0].start_offset_sec, 1740);
  assert.equal(clamped[0].end_offset_sec, 1800);
  assert.equal(clamped[0].duration_sec, 60);

  // Empty 0-second session returns no fabricated manual segment
  const emptySeg = applyManualMetconSegment({ duration_sec: 0, sample_step_sec: 15, hr_samples: [] }, { startMin: 5, endMin: 15 });
  assert.equal(emptySeg.length, 0);
});

test("parsePrescribedDurationMin and extractConditioningBlocks reject rest/warm-up false matches and parse compact formats", () => {
  assert.equal(parsePrescribedDurationMin("3x5 @ 80% Rest 2 min"), null);
  assert.equal(parsePrescribedDurationMin("3x5 @ 80% Rest 3 min"), null);
  assert.equal(parsePrescribedDurationMin("Back Squat · Rest 3:00"), null);
  assert.equal(parsePrescribedDurationMin("4 sets: 4:00 on / 2:00 off"), null);
  assert.equal(parsePrescribedDurationMin("10:00 AM class"), null);
  assert.equal(parsePrescribedDurationMin("16m AMRAP"), 16);
  assert.equal(parsePrescribedDurationMin("EMOM 16"), 16);
  assert.equal(parsePrescribedDurationMin("40-min Murph For Time"), 40);
  assert.equal(parsePrescribedDurationMin("4. 2:00 on / 2:00 off x5 (20m)"), 20);

  const dayPlan = {
    blocks: [
      {
        block_key: "0",
        title: "0. Warm-Up (12m)",
        format: "notes_block",
        items: [{ exercise: "Easy Cardio Bike", display_title: "6m Cardio Bike + Mobility", rest: "0s" }],
      },
      {
        block_key: "4",
        title: "4. Erg Intervals",
        format: "interval",
        items: [{ exercise: "4x500m Row", display_title: "4x500m Row", rest: "3:00" }],
      },
    ],
  };
  const blocks = extractConditioningBlocks(dayPlan);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].block_key, "4");
  assert.equal(blocks[0].prescribed_min, null); // Did NOT parse rest: "3:00" as 3m
});

test("detectWorkoutSegments handles standalone 20m aerobic EMOM, 2:00/2:00 intervals, 3-5m sprints, null dropouts, 40m WODs, and Z3 leg supersets", () => {
  // 1. Standalone 20m aerobic EMOM (conditioning-dominant session)
  const standaloneEmom = makeBinnedCurve([
    [3, 104],
    [20, (i) => 132 + (i % 4 === 0 ? 5 : 0)],
    [2, 110],
  ]);
  const emomSegs = detectWorkoutSegments(
    { hr_samples: standaloneEmom, duration_sec: 1500, sample_step_sec: 15 },
    { dayPlan: { blocks: [{ block_key: "1", title: "1. 20:00 Quality EMOM (20m)", format: "emom", items: [] }] }, hrZones: { hr_max: 176 } }
  );
  assert.equal(emomSegs.length, 1);
  assert.ok(emomSegs[0].duration_sec >= 18 * 60 && emomSegs[0].duration_sec <= 21 * 60);

  // 2. 2:00 on / 2:00 off intervals (105s low-HR valleys)
  const twoOnTwoOff = makeBinnedCurve([
    [30, (i) => (i % 12 === 0 ? 132 : 105)],
    [
      20,
      (i) => {
        const pos = i % 16;
        if (pos < 8) return 158 + pos * 2;
        if (pos === 8) return 138;
        return 112;
      },
    ],
    [10, 106],
  ]);
  const ivSegs = detectWorkoutSegments(
    { hr_samples: twoOnTwoOff, duration_sec: 3600, sample_step_sec: 15 },
    { dayPlan: { blocks: [{ block_key: "4", title: "4. 2:00 on / 2:00 off x5 (20m)", format: "interval", items: [] }] }, hrZones: { hr_max: 176 } }
  );
  assert.equal(ivSegs.length, 1);
  assert.ok(ivSegs[0].duration_sec >= 16 * 60 && ivSegs[0].duration_sec <= 21 * 60);

  // 3. Short 4m Z4-5 Fran sprint (45s ramp, immediate stop) & untagged Finisher
  const franNoCool = makeBinnedCurve([
    [35, (i) => (i % 12 === 0 ? 132 : 105)],
    [0.75, 115],
    [3.25, 168],
  ]);
  const franSegs = detectWorkoutSegments(
    { hr_samples: franNoCool, duration_sec: franNoCool.length * 15, sample_step_sec: 15 },
    { dayPlan: { blocks: [{ block_key: "4", title: "4. Finisher: Fran 21-15-9", format: "notes_block", items: [] }] }, hrZones: { hr_max: 176 } }
  );
  assert.equal(franSegs.length, 1);
  assert.equal(franSegs[0].linked_block_key, "4");

  // 4. Lower-body Zone-3 hypertrophy superset under pure-strength plan -> rejected
  const lowerSuperset = makeBinnedCurve([
    [10, 100],
    [25, (i) => (i % 12 <= 1 ? 130 : 104)],
    [14, (i) => (i % 8 < 5 ? 140 : 124)],
    [10, 102],
  ]);
  const supersetSegs = detectWorkoutSegments(
    { hr_samples: lowerSuperset, duration_sec: lowerSuperset.length * 15, sample_step_sec: 15 },
    {
      dayPlan: {
        blocks: [
          { block_key: "1", title: "1. Back Squat", format: "wave", items: [] },
          { block_key: "2", title: "2. RDL + Lunge Superset", format: "superset", items: [] },
        ],
      },
      hrZones: { hr_max: 176 },
    }
  );
  assert.equal(supersetSegs.length, 0);

  // 5. 9m Metcon with 105s null PPG dropout -> bridged cleanly
  const nullGap = [
    ...makeBinnedCurve([[30, 105], [3.5, 162]]),
    ...Array(7).fill(null),
    ...makeBinnedCurve([[3.5, 164], [10, 106]]),
  ];
  const dropoutSegs = detectWorkoutSegments(
    { hr_samples: nullGap, duration_sec: nullGap.length * 15, sample_step_sec: 15 },
    { hrZones: { hr_max: 176 } }
  );
  assert.equal(dropoutSegs.length, 1);
  assert.ok(dropoutSegs[0].duration_sec >= 8 * 60);

  // 6. 40m Hero WOD (under raised 50m cap) -> detected
  const heroWod = makeBinnedCurve([[15, 104], [40, 152], [10, 108]]);
  const heroSegs = detectWorkoutSegments(
    { hr_samples: heroWod, duration_sec: heroWod.length * 15, sample_step_sec: 15 },
    { dayPlan: { blocks: [{ block_key: "2", title: "2. Hero WOD For Time (40m)", format: "for_time", items: [] }] }, hrZones: { hr_max: 176 } }
  );
  assert.equal(heroSegs.length, 1);
  assert.ok(heroSegs[0].duration_sec >= 38 * 60);

  // 7. Standalone EMOM & 2:00/2:00 intervals also work with zero dayPlan metadata
  assert.equal(
    detectWorkoutSegments({ hr_samples: standaloneEmom, duration_sec: 1500, sample_step_sec: 15 }, { hrZones: { hr_max: 176 } }).length,
    1
  );
  assert.equal(
    detectWorkoutSegments({ hr_samples: twoOnTwoOff, duration_sec: 3600, sample_step_sec: 15 }, { hrZones: { hr_max: 176 } }).length,
    1
  );

  // 8. extractLogAnchors ignores done:false logs and never stacks +24 across multiple rows for one block
  const twoCandidates = makeBinnedCurve([[10, 102], [10, 134], [10, 102], [10, 135], [10, 102]]);
  const twoSess = {
    start_iso: "2026-12-10T10:00:00Z",
    end_iso: "2026-12-10T10:50:00Z",
    hr_samples: twoCandidates,
    duration_sec: 3000,
    sample_step_sec: 15,
  };
  const twoPlan = { blocks: [{ block_key: "5", title: "5. Conditioning (10m)", format: "emom", items: [] }] };
  // Five unchecked done:false logs near the first candidate (10:21Z) must NOT override the stronger second candidate (10:30-10:40Z)
  const fakeLogs = [0, 1, 2, 3, 4].map((k) => ({
    block_key: "5",
    done: false,
    updated_at: `2026-12-10T10:21:0${k}Z`,
  }));
  const picked = detectWorkoutSegments(twoSess, { dayPlan: twoPlan, dayLogs: fakeLogs, hrZones: { hr_max: 176 } });
  assert.equal(picked.length, 1);
  assert.ok(picked[0].start_offset_sec >= 28 * 60, `Expected second stronger span, got start=${picked[0].start_offset_sec / 60}m`);
});
