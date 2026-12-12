/**
 * Wall-clock (Date.now()) Workout Timer engine supporting Rest, EMOM/Interval, and AMRAP.
 * Immune to iOS background/screen-lock setInterval throttling.
 */

export const TIMER_PRESETS = {
  rest: [
    { id: "r45", label: "45s", totalSec: 45, intervalSec: 45 },
    { id: "r60", label: "60s", totalSec: 60, intervalSec: 60 },
    { id: "r90", label: "90s", totalSec: 90, intervalSec: 90 },
    { id: "r120", label: "2:00", totalSec: 120, intervalSec: 120 },
    { id: "r150", label: "2:30", totalSec: 150, intervalSec: 150 },
  ],
  emom: [
    { id: "e12", label: "EMOM 12m", totalSec: 720, intervalSec: 60 },
    { id: "e16", label: "EMOM 16m", totalSec: 960, intervalSec: 60 },
    { id: "e2_14", label: "E2MOM ×7", totalSec: 840, intervalSec: 120 },
    { id: "e230_5", label: "E2:30 ×5", totalSec: 750, intervalSec: 150 },
  ],
  amrap: [
    { id: "a8", label: "8:00", totalSec: 480, intervalSec: 480 },
    { id: "a10", label: "10:00", totalSec: 600, intervalSec: 600 },
    { id: "a12", label: "12:00", totalSec: 720, intervalSec: 720 },
    { id: "a15", label: "15:00", totalSec: 900, intervalSec: 900 },
    { id: "a20", label: "20:00", totalSec: 1200, intervalSec: 1200 },
  ],
};

export function formatClock(ms) {
  const clamped = Math.max(0, Math.ceil(ms / 1000));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function createTimerEngine({ nowFn = () => Date.now() } = {}) {
  let mode = "rest";
  let preset = TIMER_PRESETS.rest[2]; // 90s default
  let running = false;
  let startedAtMs = null;
  let elapsedBeforePauseMs = 0;

  function setMode(nextMode) {
    if (!TIMER_PRESETS[nextMode]) return;
    mode = nextMode;
    preset = TIMER_PRESETS[nextMode][0];
    reset();
  }

  function setPreset(presetId) {
    const found = (TIMER_PRESETS[mode] || []).find((p) => p.id === presetId);
    if (!found) return;
    preset = found;
    reset();
  }

  function start() {
    if (running) return;
    const snap = getSnapshot();
    if (snap.finished) {
      elapsedBeforePauseMs = 0;
    }
    startedAtMs = nowFn();
    running = true;
  }

  function pause() {
    if (!running) return;
    elapsedBeforePauseMs += Math.max(0, nowFn() - startedAtMs);
    startedAtMs = null;
    running = false;
  }

  function reset() {
    running = false;
    startedAtMs = null;
    elapsedBeforePauseMs = 0;
  }

  function getSnapshot(atMs = nowFn()) {
    const totalMs = preset.totalSec * 1000;
    const intervalMs = preset.intervalSec * 1000;
    const elapsedMs = running
      ? elapsedBeforePauseMs + Math.max(0, atMs - startedAtMs)
      : elapsedBeforePauseMs;

    const clampedElapsed = Math.min(elapsedMs, totalMs);
    const remainingMs = Math.max(0, totalMs - clampedElapsed);
    const finished = elapsedMs >= totalMs;

    const totalRounds = Math.max(1, Math.round(totalMs / intervalMs));
    let currentRound = 1;
    let roundRemainingMs = remainingMs;

    if (mode === "emom") {
      if (finished) {
        currentRound = totalRounds;
        roundRemainingMs = 0;
      } else {
        currentRound = Math.min(totalRounds, Math.floor(clampedElapsed / intervalMs) + 1);
        const intoRound = clampedElapsed % intervalMs;
        roundRemainingMs = intervalMs - intoRound;
      }
    }

    return {
      mode,
      preset,
      running: running && !finished,
      finished,
      elapsedMs: clampedElapsed,
      remainingMs,
      totalRounds,
      currentRound,
      roundRemainingMs,
      displayClock: formatClock(mode === "emom" ? roundRemainingMs : remainingMs),
      subtitle:
        finished
          ? "Complete!"
          : mode === "emom"
            ? `Round ${currentRound} / ${totalRounds} · Total left ${formatClock(remainingMs)}`
            : running
              ? `${mode.toUpperCase()} running`
              : elapsedBeforePauseMs > 0
                ? "Paused"
                : "Ready",
    };
  }

  return {
    getMode: () => mode,
    getPreset: () => preset,
    setMode,
    setPreset,
    start,
    pause,
    reset,
    getSnapshot,
  };
}

let audioCtx = null;

export function unlockAudio() {
  try {
    const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === "suspended") {
      audioCtx.resume();
    }
  } catch {
    // Audio optional
  }
}

export function playToneBurst(count = 2, freq = 880) {
  try {
    if (!audioCtx) unlockAudio();
    if (!audioCtx) return;
    const now = audioCtx.currentTime;
    for (let i = 0; i < count; i++) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.001, now + i * 0.22);
      gain.gain.exponentialRampToValueAtTime(0.18, now + i * 0.22 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.22 + 0.16);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now + i * 0.22);
      osc.stop(now + i * 0.22 + 0.18);
    }
  } catch {
    // Ignore audio errors on muted/restricted contexts
  }
}
