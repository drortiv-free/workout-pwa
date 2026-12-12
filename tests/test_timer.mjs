import test from "node:test";
import assert from "node:assert/strict";

import { createTimerEngine, formatClock } from "../docs/src/timer.js";

test("wall-clock timer survives simulated 45-second phone screen lock accurately", () => {
  let fakeNow = 1_000_000;
  const engine = createTimerEngine({ nowFn: () => fakeNow });
  engine.setMode("rest");
  engine.setPreset("r90"); // 90s
  engine.start();

  // Simulate screen lock for 45 seconds without ticks
  fakeNow += 45_000;
  let snap = engine.getSnapshot();
  assert.equal(snap.running, true);
  assert.equal(snap.finished, false);
  assert.equal(snap.displayClock, "00:45");

  // Pause for 20s, then resume
  engine.pause();
  fakeNow += 20_000;
  assert.equal(engine.getSnapshot().displayClock, "00:45");

  engine.start();
  fakeNow += 45_000;
  snap = engine.getSnapshot();
  assert.equal(snap.finished, true);
  assert.equal(snap.displayClock, "00:00");
});

test("EMOM timer tracks round transitions accurately across wall-clock jumps", () => {
  let fakeNow = 5_000_000;
  const engine = createTimerEngine({ nowFn: () => fakeNow });
  engine.setMode("emom");
  engine.setPreset("e16"); // 16 rounds x 60s
  engine.start();

  // Jump 3m 15s into the EMOM -> Round 4, 45s left in round
  fakeNow += 195_000;
  const snap = engine.getSnapshot();
  assert.equal(snap.currentRound, 4);
  assert.equal(snap.totalRounds, 16);
  assert.equal(snap.displayClock, "00:45");
  assert.equal(formatClock(snap.remainingMs), "12:45");
});
