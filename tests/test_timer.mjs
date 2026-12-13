import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  buildFightGonePhases,
  buildMultiBlockPhases,
  buildPyramidPhases,
  buildWorkRestPhases,
  createTimerEngine,
  deriveBlockTimerPreset,
  deriveDayTimerPresets,
  formatClock,
  formatClockUp,
  TIMER_PRESETS,
} from "../docs/src/timer.js";

test("formatClock counts down with ceil and formatClockUp counts up with floor", () => {
  assert.equal(formatClock(0), "00:00");
  assert.equal(formatClock(100), "00:01");
  assert.equal(formatClock(90_000), "01:30");

  assert.equal(formatClockUp(0), "00:00");
  assert.equal(formatClockUp(999), "00:00");
  assert.equal(formatClockUp(1_000), "00:01");
  assert.equal(formatClockUp(900_000), "15:00");
});

test("multi-phase interval timer tracks Work/Rest transitions accurately across wall-clock screen locks", () => {
  let fakeNow = 100_000;
  const t = createTimerEngine({ nowFn: () => fakeNow });

  // 4 rounds of 1:30 ON / 0:45 Rest = 495s (8:15) exact (no trailing dead rest)
  const phases = buildWorkRestPhases(4, 90, 45);
  assert.equal(phases.length, 7);
  t.loadPreset({ id: "blk:5", mode: "interval", label: "4× 1:30/0:45", totalSec: 495, phases, blockTitle: "5. Intervals" });

  assert.equal(t.getSnapshot().displayClock, "01:30");
  assert.equal(t.getSnapshot().phaseKind, "work");
  assert.equal(t.getSnapshot().currentRound, 1);
  assert.equal(t.getSnapshot().totalRounds, 4);

  t.start();
  // Simulate 95-second screen lock -> should land 5s into Round 1 REST (40s left)
  fakeNow += 95_000;
  let snap = t.getSnapshot();
  assert.equal(snap.phaseKind, "rest");
  assert.equal(snap.phaseIndex, 1);
  assert.equal(snap.currentRound, 1);
  assert.equal(snap.displayClock, "00:40");
  assert.equal(snap.running, true);

  // Advance another 40s -> Round 2 WORK starts at 01:30
  fakeNow += 40_000;
  snap = t.getSnapshot();
  assert.equal(snap.phaseKind, "work");
  assert.equal(snap.phaseIndex, 2);
  assert.equal(snap.currentRound, 2);
  assert.equal(snap.displayClock, "01:30");

  // Pause for 60s -> elapsed time must NOT advance while paused
  t.pause();
  fakeNow += 60_000;
  assert.equal(t.getSnapshot().displayClock, "01:30");

  // Resume and jump to exact end (495s total - 135s elapsed = 360s remaining)
  t.start();
  fakeNow += 360_000;
  snap = t.getSnapshot();
  assert.equal(snap.finished, true);
  assert.equal(snap.running, false);
  assert.equal(snap.displayClock, "00:00");
  assert.equal(snap.subtitle, "Complete!");
});

test("pyramid, multi-block 40/20, and Fight Gone phase schedules compute exact wall-clock durations", () => {
  // 1-2-3-2-1m ON / 1:00 Rest = 9m work + 4m rest = 13:00 (780s)
  const pyr = buildPyramidPhases([60, 120, 180, 120, 60], 60);
  assert.equal(pyr.length, 9);
  assert.equal(pyr.reduce((s, p) => s + p.durationSec, 0), 780);

  // 2 Blocks x 6 x (40s/20s) + 2:00 inter-block rest -> no back-to-back rest phases
  const mb = buildMultiBlockPhases(2, 6, 40, 20, 120);
  assert.equal(mb.length, 23);
  for (let i = 1; i < mb.length; i++) {
    assert.notEqual(mb[i].kind, mb[i - 1].kind, "Multi-block phases must alternate cleanly without double-rest");
  }

  // Fight Gone: 3 rounds x (5 x 60s stations) + 2 x 60s round rests = 17:00 (1020s)
  const fgb = buildFightGonePhases(3, 5, 60, 60);
  assert.equal(fgb.length, 17);
  assert.equal(fgb.reduce((s, p) => s + p.durationSec, 0), 1020);
  assert.equal(fgb[0].label, "Station 1/5");
  assert.equal(fgb[5].kind, "rest");
  assert.equal(fgb[5].label, "ROUND REST");
});

test("for_time mode counts up from 00:00 via wall-clock and enforces optional capSec", () => {
  let fakeNow = 500_000;
  const t = createTimerEngine({ nowFn: () => fakeNow });
  t.setMode("for_time");
  assert.equal(t.getPreset().id, "ft_open");
  assert.equal(t.getSnapshot().displayClock, "00:00");

  // Uncapped stopwatch survives 25-minute jump without finishing
  t.start();
  fakeNow += 25 * 60 * 1000;
  let snap = t.getSnapshot();
  assert.equal(snap.displayClock, "25:00");
  assert.equal(snap.finished, false);
  assert.equal(snap.running, true);

  // Capped For Time (15:00 cap) stops cleanly at cap
  t.setPreset("ft_15");
  assert.equal(t.getSnapshot().displayClock, "00:00");
  t.start();
  fakeNow += 12 * 60 * 1000 + 34_000;
  snap = t.getSnapshot();
  assert.equal(snap.displayClock, "12:34");
  assert.equal(snap.finished, false);

  fakeNow += 5 * 60 * 1000; // past 15:00 cap
  snap = t.getSnapshot();
  assert.equal(snap.displayClock, "15:00");
  assert.equal(snap.finished, true);
  assert.equal(snap.running, false);
  assert.match(snap.subtitle, /Time Cap Reached/i);
});

test("deriveBlockTimerPreset derives coordinated timers across WL waves, strength rests, and v2.2 conditioning formats", () => {
  // 1. Warm-up / Morning flow / Group class -> null (no clutter chip)
  assert.equal(
    deriveBlockTimerPreset({ block_key: "0", title: "0+1. Merged Morning Flow (12m)", format: "notes_block", items: [] }),
    null
  );
  assert.equal(
    deriveBlockTimerPreset({
      block_key: "1",
      title: "1. WL Group Class",
      format: "notes_block",
      items: [{ exercise: "External Olympic WL Group Class (60m)", rest: "Class" }],
    }),
    null
  );

  // 2. Olympic WL wave on E2MOM / E2:15MOM clock -> sums wave sets for exact rounds
  const jerkWave = deriveBlockTimerPreset({
    block_key: "2b",
    title: "2B. Rack Split Jerk",
    format: "wave",
    items: [
      { exercise: "Rack Split Jerk", sets: 2, rest: "E2:15MOM" },
      { exercise: "Rack Split Jerk", sets: 2, rest: "E2:15MOM" },
    ],
  });
  assert.equal(jerkWave.mode, "emom");
  assert.equal(jerkWave.label, "E2:15 ×4");
  assert.equal(jerkWave.intervalSec, 135);
  assert.equal(jerkWave.totalSec, 540);
  assert.equal(jerkWave.shortPrefix, "B2B");

  // 3. Strength rest countdown (including ranges -> upper bound)
  const squat = deriveBlockTimerPreset({
    block_key: "3b",
    title: "3B. Back Squat",
    format: "straight_sets",
    items: [{ exercise: "Back Squat", sets: 4, reps: "4", rest: "2:30" }],
  });
  assert.equal(squat.mode, "rest");
  assert.equal(squat.label, "Rest 2:30");
  assert.equal(squat.totalSec, 150);

  const row = deriveBlockTimerPreset({
    block_key: "5b",
    title: "5B. Upper Back",
    format: "straight_sets",
    items: [{ exercise: "SA DB Row", sets: 4, reps: "10/arm", rest: "60-75s" }],
  });
  assert.equal(row.mode, "rest");
  assert.equal(row.totalSec, 75);
  assert.equal(row.label, "Rest 1:15");

  // 4. v2.2 Work/Rest Buy-In Intervals
  const buyInInt = deriveBlockTimerPreset({
    block_key: "5",
    title: "5. [OPT] Buy-In Intervals",
    format: "interval",
    items: [{ exercise: "4 Rds (1:30 ON / 0:45 Rest = 8:15): 10 cal Echo | 6 Burpee Step-Ups | Max Wall Balls" }],
  });
  assert.equal(buyInInt.mode, "interval");
  assert.equal(buyInInt.label, "4× 1:30/0:45");
  assert.equal(buyInInt.totalSec, 495);
  assert.equal(buyInInt.phases.length, 7);

  // 5. v2.2 Multi-AMRAP with 3:00 inter-block rest
  const multiAmrap = deriveBlockTimerPreset({
    block_key: "4",
    title: "4. Skill Multi-AMRAP",
    format: "interval",
    items: [{ exercise: "2 x 7:00 AMRAP (3:00 Rest between = 17:00 clock): HSW + Strict RMU + Ski" }],
  });
  assert.equal(multiAmrap.mode, "interval");
  assert.equal(multiAmrap.label, "2× 7:00/3:00");
  assert.equal(multiAmrap.totalSec, 1020);
  assert.equal(multiAmrap.phases.length, 3);

  // 6. E4MOM with estimated duty-cycle comment ("~2:55 work / 1:05 rest") MUST stay EMOM, not interval!
  const e4mom = deriveBlockTimerPreset({
    block_key: "5",
    title: "5. E4MOM Engine",
    format: "emom",
    items: [{ exercise: "E4MOM x 4 (16:00, ~2:55 work / 1:05 rest = 73% duty): Echo + WB + Shuttle" }],
  });
  assert.equal(e4mom.mode, "emom");
  assert.equal(e4mom.label, "E4MOM ×4");
  assert.equal(e4mom.intervalSec, 240);
  assert.equal(e4mom.totalSec, 960);

  // 7. Pyramid & Buchheit 2x6 40/20 & Fight Gone
  const pyr = deriveBlockTimerPreset({
    block_key: "5",
    title: "5. Pyramid Intervals",
    format: "interval",
    items: [{ exercise: "5 Pyramid Intervals (1:00 - 2:00 - 3:00 - 2:00 - 1:00 ON / 1:00 Rest between = 13:00 clock)" }],
  });
  assert.equal(pyr.mode, "interval");
  assert.equal(pyr.label, "Pyramid 13m");
  assert.equal(pyr.totalSec, 780);

  const vo2 = deriveBlockTimerPreset({
    block_key: "5",
    title: "5. VO2 Intervals",
    format: "interval",
    items: [
      {
        exercise:
          "2 Blocks (2:00 Rest between blocks = 14:00 clock): Each 6:00 block = 6 x (0:40 Hard BikeErg / 0:20 Easy Spin)",
      },
    ],
  });
  assert.equal(vo2.mode, "interval");
  assert.equal(vo2.label, "2×6 40/20");
  assert.equal(vo2.phases.length, 23);

  const fgb = deriveBlockTimerPreset({
    block_key: "5",
    title: "5. Fight Gone Smart",
    format: "interval",
    items: [{ exercise: "3 Rounds (17:00 clock: 1:00 each station, 1:00 Rest between rounds): Min 1..5" }],
  });
  assert.equal(fgb.mode, "interval");
  assert.equal(fgb.label, "FGB 17m");
  assert.equal(fgb.totalSec, 1020);

  // 8. Continuous For Time with 15:00 cap -> count-up for_time mode
  const chipper = deriveBlockTimerPreset({
    block_key: "6",
    title: "6. Ski Rope & DU Chipper",
    format: "for_time",
    items: [{ exercise: "3 Rounds For Time (15:00 cap): 30 cal SkiErg | 3 Rope Climbs | 50 DU" }],
  });
  assert.equal(chipper.mode, "for_time");
  assert.equal(chipper.capSec, 900);
  assert.equal(chipper.label, "For Time 15m");

  // 9. Continuous AMRAP -> amrap countdown
  const amrap = deriveBlockTimerPreset({
    block_key: "4",
    title: "4. Metcon AMRAP",
    format: "amrap",
    items: [{ exercise: "12:00 Continuous AMRAP: 12 cal BikeErg | 30 DU | 10 Box Step-Overs" }],
  });
  assert.equal(amrap.mode, "amrap");
  assert.equal(amrap.label, "AMRAP 12m");
  assert.equal(amrap.totalSec, 720);
});

test("deriveDayTimerPresets coordinates cleanly with starter-plan.json Demo days and TIMER_PRESETS exposes all 5 modes", () => {
  assert.deepEqual(Object.keys(TIMER_PRESETS).sort(), ["amrap", "emom", "for_time", "interval", "rest"]);

  const starterPath = path.resolve(process.cwd(), "docs/starter-plan.json");
  const starter = JSON.parse(fs.readFileSync(starterPath, "utf8"));
  const day1Presets = deriveDayTimerPresets(starter.weeks[0].days[0]);
  assert.equal(day1Presets.length, 3);
  assert.equal(day1Presets[0].mode, "rest");
  assert.equal(day1Presets[2].mode, "amrap");
  assert.equal(day1Presets[2].totalSec, 720);

  const day3Presets = deriveDayTimerPresets(starter.weeks[0].days[2]);
  assert.equal(day3Presets.length, 1);
  assert.equal(day3Presets[0].mode, "emom");
  assert.equal(day3Presets[0].totalSec, 960);
});
