import test from "node:test";
import assert from "node:assert/strict";

import {
  applyManualMetconSegment,
  computeSegmentStats,
  detectWorkoutSegments,
  extractConditioningBlocks,
  parsePrescribedDurationMin,
  parsePrescribedIntervalRestSec,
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

test("v2.2 interval formats: parsePrescribedDurationMin, parsePrescribedIntervalRestSec, and extractConditioningBlocks", () => {
  // 1. Strip X:XX ON / Y:YY Rest (and work/rest + pyramid ON / Rest) without grabbing per-bout work times
  assert.equal(parsePrescribedDurationMin("4 Rds (1:30 ON / 0:45 Rest = 8:15): 10 cal Echo Bike"), 8);
  assert.equal(parsePrescribedDurationMin("3 rounds (4:00 ON / 1:30 Rest = 15:00 clock): Buy-In"), 15);
  assert.equal(parsePrescribedDurationMin("4 rounds (3:00 ON / 1:20 Rest = 16:00 clock): Buy-In"), 16);
  assert.equal(parsePrescribedDurationMin("2 x (5:00 ON / 2:30 Rest = 12:30 clock): Buy-In 32 cal BikeErg"), 13);
  assert.equal(parsePrescribedDurationMin("4 sets: 4:00 ON / 1:30 Rest"), null);
  assert.equal(parsePrescribedDurationMin("2 x (5:00 ON / 2:30–3:00 Rest)"), null);
  assert.equal(
    parsePrescribedDurationMin("5 Pyramid Intervals (1:00 - 2:00 - 3:00 - 2:00 - 1:00 ON / 1:00 Rest between = 13:00 clock)"),
    13
  );
  assert.equal(parsePrescribedDurationMin("2 x 7:00 AMRAP (3:00 Rest between = 17:00 clock)"), 17);
  assert.equal(parsePrescribedDurationMin("3 x 4:00 AMRAP / 1:00 Rest (14:00 clock)"), 14);
  assert.equal(parsePrescribedDurationMin("E3:30MOM x 4 (14:00, ~2:25 work / 1:05 rest)"), 14);
  assert.equal(parsePrescribedDurationMin("E4MOM x 4 (16:00, ~2:55 work / 1:05 rest)"), 16);
  assert.equal(parsePrescribedDurationMin("E3MOM x 5 (15:00)"), 15);
  assert.equal(parsePrescribedDurationMin("5. [OPT] Buy-In 8:15 Intervals + Pull-Aparts (12m total)"), 8);
  assert.equal(parsePrescribedDurationMin("4 rounds (1:30 Rest between rounds, ~2:35/rd = ~15m total)"), 15);
  assert.equal(parsePrescribedDurationMin("5 rounds (1:30 Rest between rounds, est. 18:10-19:10)"), 18);
  assert.equal(parsePrescribedDurationMin("15:00 AMRAP Ladder: 10 Shuttle Runs (1 rep = 10m one-way)"), 15);
  assert.equal(parsePrescribedDurationMin("Back Squat · Rest 2:30-3:00"), null);

  // 2. parsePrescribedIntervalRestSec extracts intra-interval rest while ignoring post-workout rest
  assert.equal(parsePrescribedIntervalRestSec("4 Rds (1:30 ON / 0:45 Rest = 8:15)"), 45);
  assert.equal(parsePrescribedIntervalRestSec("2 x (5:00 ON / 2:30 Rest = 12:30 clock)"), 150);
  assert.equal(parsePrescribedIntervalRestSec("2 x (5:00 ON / 2:30–3:00 Rest)"), 180);
  assert.equal(parsePrescribedIntervalRestSec("2 x 7:00 AMRAP (3:00 Rest between = 17:00 clock)"), 180);
  assert.equal(parsePrescribedIntervalRestSec("2 Blocks (Rest 2:30-3:00 between blocks)"), 180);
  assert.equal(parsePrescribedIntervalRestSec("3 x 4:00 AMRAP / 1:00 Rest (14:00 clock)"), 60);
  assert.equal(parsePrescribedIntervalRestSec("2x7m HSW & Ski, 3:00 rest"), 180);
  assert.equal(parsePrescribedIntervalRestSec("For Time (15:00 cap): 90 cal Ski. After finishing: 2:00 Rest."), null);
  assert.equal(parsePrescribedIntervalRestSec("Back Squat 4x4 · Rest 3:00"), null);

  // 3. extractConditioningBlocks recognizes e3mom, e4mom, e3:30, buy-in, ladder, fight gone, ON / Rest — and excludes WL waves
  const dayPlan = {
    blocks: [
      {
        block_key: "1",
        title: "1. Classic Clean & Split Jerk",
        format: "wave",
        items: [{ exercise: "Classic Clean & Split Jerk", display_title: "Classic Clean & Split Jerk · E2:15MOM" }],
      },
      { block_key: "2", title: "2. E3MOM x 5 (15:00)", format: "notes_block", items: [] },
      { block_key: "3", title: "3. E4MOM Engine (16:00)", format: "notes_block", items: [] },
      { block_key: "4", title: "4. E3:30 Strict Skill (14:00)", format: "notes_block", items: [] },
      {
        block_key: "5",
        title: "5. Buy-In Bike & RMU",
        format: "notes_block",
        items: [{ exercise: "2 x (5:00 ON / 2:30 Rest = 12:30 clock): Buy-In 32 cal BikeErg", display_title: "" }],
      },
      { block_key: "6", title: "6. Row & Box Ladder (10m)", format: "notes_block", items: [] },
      { block_key: "7", title: "7. Fight Gone Smart (17:00 clock)", format: "notes_block", items: [] },
      {
        block_key: "8",
        title: "8. Work/Rest Piece",
        format: "notes_block",
        items: [{ exercise: "4 Rds (1:30 ON / 0:45 Rest = 8:15): Echo + WB", display_title: "" }],
      },
    ],
  };

  const blocks = extractConditioningBlocks(dayPlan);
  assert.deepEqual(
    blocks.map((b) => b.block_key),
    ["2", "3", "4", "5", "6", "7", "8"],
    "Expected all v2.2 conditioning formats detected and WL wave block excluded"
  );
  const byKey = Object.fromEntries(blocks.map((b) => [b.block_key, b]));
  assert.equal(byKey["2"].is_interval, true);
  assert.equal(byKey["2"].prescribed_min, 15);
  assert.equal(byKey["3"].is_interval, true);
  assert.equal(byKey["3"].prescribed_min, 16);
  assert.equal(byKey["4"].is_interval, true);
  assert.equal(byKey["4"].prescribed_min, 14);
  assert.equal(byKey["5"].is_interval, true);
  assert.equal(byKey["5"].interval_rest_sec, 150);
  assert.equal(byKey["5"].prescribed_min, 13);
  assert.equal(byKey["6"].is_interval, false);
  assert.equal(byKey["6"].prescribed_min, 10);
  assert.equal(byKey["7"].is_interval, true);
  assert.equal(byKey["7"].prescribed_min, 17);
  assert.equal(byKey["8"].is_interval, true);
  assert.equal(byKey["8"].interval_rest_sec, 45);
  assert.equal(byKey["8"].prescribed_min, 8);
});

test("detectWorkoutSegments bridges up to 180s inter-block rest valleys when interval specifies 2:30-3:00 rest", () => {
  // 1. 2 x 7:00 AMRAP with a full 3:00 (180s) low-HR rest valley inside a 70m hybrid session
  //    Prior 35m has 45s lifting spikes (144 bpm) separated by 2:45 rests -> must NOT bleed into Metcon!
  const twoBySevenCurve = makeBinnedCurve([
    [35, (i) => (i % 14 < 3 ? 144 : 104)], // 45s lifting bouts @ 144 + 2:45 rest @ 104
    [5, 104], // 5m transition before Metcon
    [7, (i) => 146 + Math.round((i / 28) * 14)], // 40-47m AMRAP #1 (146..160 bpm)
    [3, 108], // 47-50m full 3:00 (180s) inter-block rest valley!
    [7, (i) => 150 + Math.round((i / 28) * 16)], // 50-57m AMRAP #2 (150..166 bpm)
    [13, 106], // cooldown
  ]);
  const sess2x7 = {
    hr_workout_id: "gh:2x7-3m-rest",
    duration_sec: twoBySevenCurve.length * 15,
    sample_step_sec: 15,
    hr_samples: twoBySevenCurve,
  };
  const plan2x7 = {
    blocks: [
      { block_key: "1", title: "1. Hang Clean & Jerk", format: "wave", items: [] },
      {
        block_key: "4",
        title: "4. Multi-AMRAP Skill Metcon",
        format: "interval",
        items: [{ exercise: "2 x 7:00 AMRAP (3:00 Rest between = 17:00 clock): HSW + RMU + Ski", display_title: "" }],
      },
    ],
  };

  const bridged2x7 = detectWorkoutSegments(sess2x7, { dayPlan: plan2x7, hrZones: { hr_max: 176 } });
  assert.equal(bridged2x7.length, 1);
  assert.equal(bridged2x7[0].linked_block_key, "4");
  assert.equal(bridged2x7[0].confidence, "high");
  assert.ok(
    bridged2x7[0].start_offset_sec >= 39 * 60 && bridged2x7[0].start_offset_sec <= 41 * 60,
    `Expected start ~40m (without absorbing lifting set), got ${bridged2x7[0].start_offset_sec / 60}m`
  );
  assert.ok(
    bridged2x7[0].duration_sec >= 16 * 60 && bridged2x7[0].duration_sec <= 18 * 60,
    `Expected bridged ~17m duration, got ${bridged2x7[0].duration_sec / 60}m`
  );

  // Without a 2:30-3:00 rest specification (e.g. standard 1:00 rest interval), 180s valley MUST NOT bridge
  const shortRestPlan = {
    blocks: [
      {
        block_key: "4",
        title: "4. Intervals (1:00 Rest between)",
        format: "interval",
        items: [{ exercise: "4 x 3:00 AMRAP / 1:00 Rest (15:00 clock)", display_title: "" }],
      },
    ],
  };
  const unbridged = detectWorkoutSegments(sess2x7, { dayPlan: shortRestPlan, hrZones: { hr_max: 176 } });
  assert.equal(unbridged.length, 1);
  assert.ok(
    unbridged[0].duration_sec <= 8 * 60,
    `Expected unbridged single ~7m bout when plan does not specify 2:30-3:00 rest, got ${unbridged[0].duration_sec / 60}m`
  );

  // 2. 2 x (5:00 ON / 2:30 Rest = 12:30 clock) Buy-In skill-under-fatigue curve (moderate RPE 7.5, p20 inside rest)
  const twoByFiveCurve = makeBinnedCurve([
    [35, 106],
    [5, (i) => 132 + Math.round((i / 20) * 14)], // 35-40m Block #1 (132..146 bpm)
    [2.5, 108], // 40-42.5m 2:30 (150s) rest valley (exactly 20% of 12.5m span!)
    [5, (i) => 136 + Math.round((i / 20) * 14)], // 42.5-47.5m Block #2 (136..150 bpm)
    [10, 105],
  ]);
  const plan2x5 = {
    blocks: [
      {
        block_key: "4",
        title: "4. Buy-In Bike + Goblet & RMU",
        format: "notes_block",
        items: [{ exercise: "2 x (5:00 ON / 2:30 Rest = 12:30 clock): Buy-In 32 cal BikeErg + AMRAP", display_title: "" }],
      },
    ],
  };
  const bridged2x5 = detectWorkoutSegments(
    { hr_workout_id: "gh:2x5-230-rest", duration_sec: twoByFiveCurve.length * 15, sample_step_sec: 15, hr_samples: twoByFiveCurve },
    { dayPlan: plan2x5, hrZones: { hr_max: 176 } }
  );
  assert.equal(bridged2x5.length, 1);
  assert.equal(bridged2x5[0].linked_block_key, "4");
  assert.ok(
    bridged2x5[0].duration_sec >= 11.5 * 60 && bridged2x5[0].duration_sec <= 13.5 * 60,
    `Expected bridged ~12.5m duration, got ${bridged2x5[0].duration_sec / 60}m`
  );

  // 3. Even with 3:00 rest declared, a 210s (3:30) valley exceeds the 180s cap and MUST NOT bridge
  const overCapCurve = makeBinnedCurve([
    [30, 104],
    [7, 152],
    [3.5, 106], // 210s > 180s cap!
    [7, 158],
    [10, 105],
  ]);
  const unbridgedOverCap = detectWorkoutSegments(
    { hr_workout_id: "gh:over-180s", duration_sec: overCapCurve.length * 15, sample_step_sec: 15, hr_samples: overCapCurve },
    { dayPlan: plan2x7, hrZones: { hr_max: 176 } }
  );
  assert.equal(unbridgedOverCap.length, 1);
  assert.ok(
    unbridgedOverCap[0].duration_sec <= 8 * 60,
    `Expected >180s valley (210s) to stay unbridged, got ${unbridgedOverCap[0].duration_sec / 60}m`
  );
});

test("detectWorkoutSegments isolates a 5m Z5 sprint from a preceding Z3 gymnastics shelf and trailing cooldown + finisher", () => {
  // Modeled on a heavy hybrid session: 55m WL/Strength (~112-145), 55-62.5m Z3 gymnastics/setup (133-148 w/ 45s dip to 117),
  // 62.5-67.5m 5m Z5 sprint (162-174), 67.5-70m exponential cooldown (165->117), 70-72m band pull-aparts (127-130), 72-76m cool (104)
  const sprintHybrid = [
    ...makeBinnedCurve([
      [15, 118],
      [20, (i) => (i % 10 < 2 ? 148 : 122)],
      [20, (i) => (i % 10 < 2 ? 142 : 114)],
      [5, (i) => (i % 6 === 0 ? 148 : 136)], // 55-60m Z3/low-Z4 gymnastics
    ]),
    123, 119, 117, 116, // 60-61m brief 45s dip
    142, 143, 143, 142, // 61-62m setup/practice reps
    127, 126, 154, 165, // 62-63m Metcon starts at 62:30!
    162, 163, 161, 161, // 63-64m
    161, 164, 164, 169, // 64-65m
    166, 171, 169, 168, // 65-66m
    170, 169, 169, 174, // 66-67m
    171, 173, 171, 166, // 67-68m Metcon finishes ~67:24!
    165, 159, 157, 153, // 68-69m cooldown decay
    148, 141, 135, 125, // 69-70m cooldown decay
    117, 119, 127, 130, // 70-71m band pull-aparts bump
    129, 125, 118, 116, // 71-72m
    ...makeBinnedCurve([[4, 104]]),
  ];

  const sess = {
    hr_workout_id: "gh:z5-sprint-hybrid",
    start_iso: "2026-12-18T10:23:00Z",
    end_iso: "2026-12-18T11:39:00Z",
    duration_sec: sprintHybrid.length * 15,
    sample_step_sec: 15,
    hr_samples: sprintHybrid,
  };

  const dayPlan = {
    blocks: [
      { block_key: "1", title: "1. Classic Snatch (18m)", format: "wave", items: [] },
      { block_key: "4", title: "4. Strict Gymnastics (9m)", format: "straight_sets", items: [] },
      {
        block_key: "5",
        title: "5. [OPT] 15-12-9 HPC & Burpee Sprint + Pull-Aparts (10m total)",
        format: "for_time",
        items: [
          {
            exercise: "For Time (7:00 cap): 15-12-9 Hang Power Cleans | 15-12-9 Bar-Facing Burpees + Pull-Aparts 3x15",
            display_title: "• For Time (7:00 cap, est. 5:20-6:00):",
          },
        ],
      },
    ],
  };

  // 1. extractConditioningBlocks prefers explicit "For Time (7:00 cap)" over "(10m total)" in title
  const condBlks = extractConditioningBlocks(dayPlan);
  assert.equal(condBlks.length, 1);
  assert.equal(condBlks[0].prescribed_min, 7);
  assert.equal(condBlks[0].is_cap, true);

  // 2. With plan + logged "4:54" note: isolates exact ~5-6m sprint (NOT 16-17m!)
  const withPlanAndLog = detectWorkoutSegments(sess, {
    dayPlan,
    dayLogs: [
      { block_key: "5", done: true, updated_at: "2026-12-18T11:41:00Z", notes: "" },
      { block_key: "5", done: false, updated_at: "2026-12-18T11:41:09Z", notes: "4:54" },
    ],
    hrZones: { hr_max: 176 },
  });
  assert.equal(withPlanAndLog.length, 1);
  assert.equal(withPlanAndLog[0].linked_block_key, "5");
  assert.ok(
    withPlanAndLog[0].start_offset_sec >= 62 * 60 && withPlanAndLog[0].start_offset_sec <= 63 * 60,
    `Expected sprint start ~62.5m (skipping Z3 preface), got ${withPlanAndLog[0].start_offset_sec / 60}m`
  );
  assert.ok(
    withPlanAndLog[0].end_offset_sec >= 67 * 60 && withPlanAndLog[0].end_offset_sec <= 68.75 * 60,
    `Expected sprint end ~68m (trimming cooldown + pull-aparts), got ${withPlanAndLog[0].end_offset_sec / 60}m`
  );
  assert.ok(withPlanAndLog[0].duration_sec <= 6.5 * 60, `Expected <=6.5m duration, got ${withPlanAndLog[0].duration_sec / 60}m`);
  assert.ok(withPlanAndLog[0].avg_hr >= 162, `Expected high Z5 avg HR >=162, got ${withPlanAndLog[0].avg_hr}`);

  // 3. Even with ZERO plan and ZERO logs (pure HR curve), core refinement still isolates the 5-6m sprint cleanly!
  const pureCurve = detectWorkoutSegments(sess, { hrZones: { hr_max: 176 } });
  assert.equal(pureCurve.length, 1);
  assert.ok(pureCurve[0].start_offset_sec >= 62 * 60, `Pure curve expected start >=62m, got ${pureCurve[0].start_offset_sec / 60}m`);
  assert.ok(pureCurve[0].duration_sec <= 6.5 * 60, `Pure curve expected <=6.5m, got ${pureCurve[0].duration_sec / 60}m`);
});
