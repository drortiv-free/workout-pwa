import { normalizePlanBundle } from "./provider-interface.js";
import { normalizeHeartRateSession } from "../hr/hr-interface.js";
import { detectWorkoutSegments } from "../hr/hr-segments.js";

/**
 * Local calendar date (YYYY-MM-DD) for `now`. Inlined (not imported from store.js) to avoid an
 * import cycle; toISOString() would give the UTC date, which is wrong near local midnight.
 */
export function localDemoDateIso(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Build a deterministic, zero-PII 60-minute synthetic HR session for Day 1 demo preview:
 * 0-8m warm-up, 8-38m strength/WL waves with rests, 38-50m 12-min Metcon plateau, 50-60m cooldown.
 */
function buildDemoHrSessions(bundle, now = new Date()) {
  const samples = [];
  for (let i = 0; i < 240; i++) {
    const min = i / 4;
    let bpm;
    if (min < 8) {
      bpm = 96 + Math.round(min * 2);
    } else if (min < 38) {
      // Strength sets every ~2.5m peaking ~132 then dropping ~106
      const phase = i % 10;
      bpm = phase <= 1 ? 132 : phase === 2 ? 120 : 107;
    } else if (min < 50) {
      // 12-minute Metcon (38-50m) ramping 144 -> 164
      const frac = (min - 38) / 12;
      bpm = 144 + Math.round(frac * 18) + (i % 4 === 0 ? 4 : 0);
    } else {
      // Cool-down showing crisp ~28 bpm 1-minute HR recovery
      const cd = min - 50;
      bpm = Math.max(102, Math.round(162 - cd * 26));
    }
    samples.push(bpm);
  }

  const todayIso = localDemoDateIso(now);
  const hrZones = (bundle && bundle.meta && bundle.meta.hr_zones) || { hr_max: 180 };
  const base = normalizeHeartRateSession(
    {
      hr_workout_id: "demo:day_1_sample",
      source: "local-demo",
      activity_type: "WORKOUT",
      display_name: "Sample Hybrid Session",
      date_iso: todayIso,
      start_iso: `${todayIso}T07:00:00Z`,
      end_iso: `${todayIso}T08:00:00Z`,
      utc_offset_sec: 0,
      duration_sec: 3600,
      active_kcal: 465,
      sample_step_sec: 15,
      hr_samples: samples,
      linked_week: 1,
      linked_day_key: "day_1",
      link_status: "auto",
      updated_at: "2026-01-01T08:00:00Z",
    },
    hrZones
  );

  const day1 =
    bundle && Array.isArray(bundle.weeks) && bundle.weeks[0] && Array.isArray(bundle.weeks[0].days)
      ? bundle.weeks[0].days[0]
      : null;
  base.segments = detectWorkoutSegments(base, { dayPlan: day1, hrZones });
  return [base];
}

/**
 * Built-in zero-PII local preview provider backed by ./starter-plan.json.
 * Lets new users preview all PWA capabilities (including HR chart & Metcon segments) offline.
 */
export const localDemoProvider = {
  id: "local-demo",
  label: "Local Demo (Offline Sample)",
  description: "Preview the app offline using a generic 3-day sample program (saved locally on this device only).",
  configFields: [],

  validateConfig() {
    return { ok: true };
  },

  parsePairPayload() {
    return {};
  },

  async pull(config, fetchImpl = globalThis.fetch) {
    if (config && config.inlineBundle) {
      const bundle = normalizePlanBundle(config.inlineBundle);
      return {
        bundle,
        logs: [],
        hrSessions: buildDemoHrSessions(bundle),
        serverTime: new Date().toISOString(),
      };
    }
    const url = (config && config.planUrl) || "./starter-plan.json";
    const res = await fetchImpl(url);
    if (!res.ok) {
      throw new Error(`Could not load sample plan (${res.status}).`);
    }
    const raw = await res.json();
    const bundle = normalizePlanBundle(raw);
    return {
      bundle,
      logs: [],
      hrSessions: buildDemoHrSessions(bundle),
      serverTime: new Date().toISOString(),
    };
  },

  async push(_config, records) {
    return {
      ok: true,
      synced: Array.isArray(records) ? records.length : 0,
      skippedStale: 0,
      warnings: [],
      serverTime: new Date().toISOString(),
    };
  },

  async pushHr(_config, sessions) {
    return {
      ok: true,
      synced: Array.isArray(sessions) ? sessions.length : 0,
      skippedStale: 0,
      warnings: [],
      serverTime: new Date().toISOString(),
    };
  },
};
