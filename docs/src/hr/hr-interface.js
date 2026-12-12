/**
 * Source-agnostic HrAcquisitionAdapter contract and canonical HeartRateSession v1.0 normalizer.
 *
 * Any future heart-rate acquisition source (Google Health API v4, Health Auto Export Drive JSON,
 * Intervals.icu REST API, Apple Shortcuts POST, etc.) implements this adapter contract so
 * storage, matching, SVG charting, automatic Metcon segmentation, and coach ingestion stay
 * completely decoupled from the HR source.
 */

export const HR_SCHEMA_VERSION = "1.0";
export const DEFAULT_SAMPLE_STEP_SEC = 15;
export const DEFAULT_HR_MAX = 180;

export const DEFAULT_ZONE_PCTS = Object.freeze({
  z1_max: 0.6,
  z2_max: 0.7,
  z3_max: 0.8,
  z4_max: 0.9,
});

/**
 * Validate that an object conforms to the HrAcquisitionAdapter interface.
 */
export function assertValidHrAdapter(adapter) {
  const requiredStrings = ["id", "label", "description"];
  for (const key of requiredStrings) {
    if (!adapter || typeof adapter[key] !== "string" || !adapter[key].trim()) {
      throw new Error(`HrAcquisitionAdapter missing non-empty string field '${key}'.`);
    }
  }
  if (!Array.isArray(adapter.configFields)) {
    throw new Error(`HrAcquisitionAdapter '${adapter.id}' must define configFields array.`);
  }
  const requiredFns = [
    "validateConfig",
    "hasValidSession",
    "beginAuth",
    "completeAuthFromUrl",
    "clearSession",
    "fetchWorkouts",
  ];
  for (const fn of requiredFns) {
    if (typeof adapter[fn] !== "function") {
      throw new Error(`HrAcquisitionAdapter '${adapter.id}' missing method '${fn}()'.`);
    }
  }
  return adapter;
}

/**
 * Resolve HR zone BPM ceilings from optional PlanBundle meta.hr_zones.
 * Supports either %HRmax (default) or Karvonen Heart Rate Reserve when hr_rest is provided.
 */
export function resolveHrZones(rawZones) {
  const cfg = rawZones && typeof rawZones === "object" ? rawZones : {};
  const hrMaxNum = Number(cfg.hr_max);
  const hrMax = Number.isFinite(hrMaxNum) && hrMaxNum >= 120 && hrMaxNum <= 230 ? Math.round(hrMaxNum) : DEFAULT_HR_MAX;

  const hrRestNum = cfg.hr_rest !== null && cfg.hr_rest !== undefined && cfg.hr_rest !== "" ? Number(cfg.hr_rest) : null;
  const hrRest =
    hrRestNum !== null && Number.isFinite(hrRestNum) && hrRestNum >= 30 && hrRestNum < hrMax - 40
      ? Math.round(hrRestNum)
      : null;

  const pcts = {
    z1_max: numOr(cfg.z1_max, DEFAULT_ZONE_PCTS.z1_max),
    z2_max: numOr(cfg.z2_max, DEFAULT_ZONE_PCTS.z2_max),
    z3_max: numOr(cfg.z3_max, DEFAULT_ZONE_PCTS.z3_max),
    z4_max: numOr(cfg.z4_max, DEFAULT_ZONE_PCTS.z4_max),
  };

  const toBpm = (pct) => {
    if (hrRest !== null) {
      return Math.round(hrRest + (hrMax - hrRest) * pct);
    }
    return Math.round(hrMax * pct);
  };

  return {
    hr_max: hrMax,
    hr_rest: hrRest,
    method: hrRest !== null ? "hrr" : "hrmax",
    bounds: {
      z1_max: toBpm(pcts.z1_max),
      z2_max: toBpm(pcts.z2_max),
      z3_max: toBpm(pcts.z3_max),
      z4_max: toBpm(pcts.z4_max),
    },
    pcts,
  };
}

/**
 * Classify a single BPM reading into z1..z5.
 */
export function classifyHrZone(bpm, hrZones) {
  const z = hrZones && hrZones.bounds ? hrZones : resolveHrZones(hrZones);
  const v = Number(bpm);
  if (!Number.isFinite(v) || v <= 0) return null;
  if (v < z.bounds.z1_max) return "z1";
  if (v < z.bounds.z2_max) return "z2";
  if (v < z.bounds.z3_max) return "z3";
  if (v < z.bounds.z4_max) return "z4";
  return "z5";
}

/**
 * Parse Google Health / RFC offset strings like "7200s", "-18000s", "+02:00", or numeric seconds.
 */
export function parseUtcOffsetSeconds(raw) {
  if (raw === null || raw === undefined || raw === "") return 0;
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.round(raw);
  const s = String(raw).trim();
  const secMatch = s.match(/^([+-]?\d+(?:\.\d+)?)s$/i);
  if (secMatch) return Math.round(Number(secMatch[1]));
  const hhmmMatch = s.match(/^([+-])(\d{2}):?(\d{2})$/);
  if (hhmmMatch) {
    const sign = hhmmMatch[1] === "-" ? -1 : 1;
    return sign * (parseInt(hhmmMatch[2], 10) * 3600 + parseInt(hhmmMatch[3], 10) * 60);
  }
  const plain = Number(s);
  return Number.isFinite(plain) ? Math.round(plain) : 0;
}

/**
 * Compute local civil calendar date YYYY-MM-DD from a UTC ISO timestamp + UTC offset in seconds.
 */
export function deriveLocalDateIso(startIso, utcOffsetSec = 0) {
  const ms = Date.parse(String(startIso || ""));
  if (!Number.isFinite(ms)) return "";
  const shifted = new Date(ms + Number(utcOffsetSec || 0) * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Compute Time-in-Zones (seconds) from a binned hr_samples array.
 */
export function computeZonesFromSamples(samples, sampleStepSec, hrZones) {
  const z = resolveHrZones(hrZones);
  const step = Math.max(1, Number(sampleStepSec || DEFAULT_SAMPLE_STEP_SEC));
  const out = { z1: 0, z2: 0, z3: 0, z4: 0, z5: 0 };
  for (const bpm of Array.isArray(samples) ? samples : []) {
    const zone = classifyHrZone(bpm, z);
    if (zone) out[zone] += step;
  }
  return out;
}

/**
 * Compute 1-minute heart-rate recovery (HRR-1m): the largest 60-second BPM drop
 * following any near-peak 30s effort window (within 10 bpm of the session's highest 30s window,
 * and >= 115 bpm) that has at least 45 seconds of subsequent measured HR data.
 * This reliably captures true post-Metcon recovery even when peak HR occurs 1-2 min before finish.
 */
export function computeHrRecovery1m(binnedSamples, sampleStepSec = DEFAULT_SAMPLE_STEP_SEC) {
  const arr = Array.isArray(binnedSamples) ? binnedSamples : [];
  const step = Math.max(1, Number(sampleStepSec || DEFAULT_SAMPLE_STEP_SEC));
  const winBins = Math.max(1, Math.round(30 / step)); // 30s window (2 bins at 15s)
  const dropOffset = Math.max(1, Math.round(60 / step)); // +60s (4 bins at 15s)
  const minFollowOffset = Math.max(1, Math.round(45 / step)); // at least +45s

  if (arr.length <= winBins + minFollowOffset) return null;

  const winAvgs = [];
  let maxWinAvg = -1;
  for (let i = 0; i <= arr.length - winBins - minFollowOffset; i++) {
    let sum = 0;
    let cnt = 0;
    for (let j = i; j < i + winBins; j++) {
      const v = arr[j];
      if (v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) > 0) {
        sum += Number(v);
        cnt += 1;
      }
    }
    if (cnt === 0) continue;
    const avg = sum / cnt;
    winAvgs.push({ endIdx: i + winBins - 1, avg });
    if (avg > maxWinAvg) maxWinAvg = avg;
  }

  if (maxWinAvg < 115) return null;

  const nearPeakFloor = Math.max(115, maxWinAvg - 10);
  let bestDrop = null;

  for (const w of winAvgs) {
    if (w.avg < nearPeakFloor) continue;
    const targetIdx = Math.min(arr.length - 1, w.endIdx + dropOffset);
    const recVals = [];
    for (
      let k = Math.max(w.endIdx + minFollowOffset, targetIdx - 1);
      k <= Math.min(arr.length - 1, targetIdx + 1);
      k++
    ) {
      const v = arr[k];
      if (v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) > 0) {
        recVals.push(Number(v));
      }
    }
    if (!recVals.length) continue;
    const recAvg = recVals.reduce((a, b) => a + b, 0) / recVals.length;
    const drop = Math.round(w.avg - recAvg);
    if (bestDrop === null || drop > bestDrop) {
      bestDrop = drop;
    }
  }

  if (bestDrop === null) return null;
  return bestDrop >= 0 ? bestDrop : 0;
}

/**
 * Normalize raw workout + raw HR points into a canonical HeartRateSession v1.0 object.
 *
 * @param {object} raw
 *   - hr_workout_id, source, activity_type, display_name
 *   - start_iso, end_iso, utc_offset_sec (or startUtcOffset), duration_sec?, active_kcal?
 *   - raw_samples?: Array<{ time_iso?: string, time_ms?: number, bpm: number }>
 *   - hr_samples?: Array<number|null> (already binned)
 *   - sample_step_sec?: number (default 15)
 *   - summary_avg_hr?, avg_hr?, max_hr?, min_hr?, hr_recovery_1m?
 *   - linked_week?, linked_day_key?, link_status?, segments?, updated_at?
 * @param {object} [hrZones]
 */
export function normalizeHeartRateSession(raw, hrZones) {
  if (!raw || typeof raw !== "object") {
    throw new Error("HeartRateSession input must be an object.");
  }
  const workoutId = String(raw.hr_workout_id || "").trim();
  if (!workoutId) {
    throw new Error("HeartRateSession missing required 'hr_workout_id'.");
  }

  const startIso = String(raw.start_iso || "").trim();
  const endIso = String(raw.end_iso || "").trim();
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  const utcOffsetSec = parseUtcOffsetSeconds(
    raw.utc_offset_sec !== undefined ? raw.utc_offset_sec : raw.startUtcOffset
  );

  const computedDur =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? Math.round((endMs - startMs) / 1000)
      : 0;
  const durationSec =
    raw.duration_sec !== undefined && raw.duration_sec !== null && Number(raw.duration_sec) > 0
      ? Math.round(Number(raw.duration_sec))
      : computedDur;

  const dateIso = String(raw.date_iso || "").trim() || deriveLocalDateIso(startIso, utcOffsetSec);
  const stepSec = Math.max(1, Math.round(Number(raw.sample_step_sec || DEFAULT_SAMPLE_STEP_SEC)));

  let binned = [];
  let rawMin = null;
  let rawMax = null;
  let weightedAvg = null;

  if (Array.isArray(raw.raw_samples) && raw.raw_samples.length > 0 && Number.isFinite(startMs)) {
    const clean = [];
    for (const pt of raw.raw_samples) {
      if (!pt) continue;
      const tMs =
        typeof pt.time_ms === "number" && Number.isFinite(pt.time_ms)
          ? pt.time_ms
          : Date.parse(String(pt.time_iso || ""));
      const bpm = Number(pt.bpm);
      if (!Number.isFinite(tMs) || !Number.isFinite(bpm) || bpm <= 20 || bpm >= 250) continue;
      clean.push({ tMs, bpm });
    }
    // Sort chronologically ascending (Google Health returns reverse chronological order)
    clean.sort((a, b) => a.tMs - b.tMs);

    if (clean.length > 0) {
      rawMin = Math.round(Math.min(...clean.map((p) => p.bpm)));
      rawMax = Math.round(Math.max(...clean.map((p) => p.bpm)));

      // Time-weighted average (capped at 60s per interval so optical dropouts don't dominate)
      if (clean.length === 1) {
        weightedAvg = Math.round(clean[0].bpm);
      } else {
        let weightedSum = 0;
        let totalWeight = 0;
        for (let i = 0; i < clean.length; i++) {
          const prevDt = i > 0 ? Math.min(60, Math.max(1, (clean[i].tMs - clean[i - 1].tMs) / 1000)) : 5;
          const nextDt =
            i < clean.length - 1 ? Math.min(60, Math.max(1, (clean[i + 1].tMs - clean[i].tMs) / 1000)) : prevDt;
          const w = (prevDt + nextDt) / 2;
          weightedSum += clean[i].bpm * w;
          totalWeight += w;
        }
        weightedAvg = totalWeight > 0 ? Math.round(weightedSum / totalWeight) : Math.round(clean[0].bpm);
      }

      const effectiveEndMs =
        Number.isFinite(endMs) && endMs > startMs ? endMs : clean[clean.length - 1].tMs + stepSec * 1000;
      const numBins = Math.max(1, Math.ceil((effectiveEndMs - startMs) / (stepSec * 1000)));
      const sums = new Array(numBins).fill(0);
      const counts = new Array(numBins).fill(0);

      for (const pt of clean) {
        const idx = Math.floor((pt.tMs - startMs) / (stepSec * 1000));
        if (idx >= 0 && idx < numBins) {
          sums[idx] += pt.bpm;
          counts[idx] += 1;
        }
      }

      binned = new Array(numBins).fill(null);
      for (let i = 0; i < numBins; i++) {
        if (counts[i] > 0) {
          binned[i] = Math.round(sums[i] / counts[i]);
        }
      }

      // Linearly interpolate short gaps <= 3 bins (<= 45s) while leaving long dropouts null
      let i = 0;
      while (i < binned.length) {
        if (binned[i] !== null) {
          i += 1;
          continue;
        }
        let j = i;
        while (j < binned.length && binned[j] === null) j += 1;
        const gapLen = j - i;
        if (gapLen <= 3 && i > 0 && j < binned.length) {
          const leftVal = binned[i - 1];
          const rightVal = binned[j];
          for (let g = 0; g < gapLen; g++) {
            const frac = (g + 1) / (gapLen + 1);
            binned[i + g] = Math.round(leftVal + (rightVal - leftVal) * frac);
          }
        }
        i = j;
      }
    }
  } else if (Array.isArray(raw.hr_samples)) {
    binned = raw.hr_samples.map((v) => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
    });
    const valid = binned.filter((v) => v !== null);
    if (valid.length > 0) {
      rawMin = Math.min(...valid);
      rawMax = Math.max(...valid);
      weightedAvg = Math.round(valid.reduce((a, b) => a + b, 0) / valid.length);
    }
  }

  const avgHr =
    weightedAvg !== null
      ? weightedAvg
      : cleanIntOrNull(raw.avg_hr !== undefined ? raw.avg_hr : raw.summary_avg_hr);
  const maxHr = rawMax !== null ? rawMax : cleanIntOrNull(raw.max_hr);
  const minHr = rawMin !== null ? rawMin : cleanIntOrNull(raw.min_hr);
  const activeKcal = cleanIntOrNull(raw.active_kcal);

  const hrRecovery1m =
    raw.hr_recovery_1m !== undefined && raw.hr_recovery_1m !== null && raw.hr_recovery_1m !== ""
      ? cleanIntOrNull(raw.hr_recovery_1m)
      : computeHrRecovery1m(binned, stepSec);

  const zonesSec =
    binned.length > 0
      ? computeZonesFromSamples(binned, stepSec, hrZones)
      : normalizeZonesObj(raw.zones_sec);

  const linkStatusRaw = String(raw.link_status || "unlinked").trim().toLowerCase();
  const linkStatus =
    linkStatusRaw === "auto" || linkStatusRaw === "manual" || linkStatusRaw === "unlinked"
      ? linkStatusRaw
      : "unlinked";

  const linkedWeek =
    raw.linked_week !== undefined && raw.linked_week !== null && raw.linked_week !== ""
      ? Number(raw.linked_week)
      : null;
  const linkedDayKey = String(raw.linked_day_key || "").trim();

  return {
    schema_version: HR_SCHEMA_VERSION,
    hr_workout_id: workoutId,
    updated_at: String(raw.updated_at || new Date().toISOString()),
    source: String(raw.source || "unknown").trim(),
    activity_type: String(raw.activity_type || "WORKOUT").trim().toUpperCase(),
    display_name: String(raw.display_name || "Workout").trim(),
    date_iso: dateIso,
    start_iso: startIso,
    end_iso: endIso,
    utc_offset_sec: utcOffsetSec,
    duration_sec: durationSec,
    active_kcal: activeKcal,
    avg_hr: avgHr,
    max_hr: maxHr,
    min_hr: minHr,
    hr_recovery_1m: hrRecovery1m,
    sample_step_sec: stepSec,
    hr_samples: binned,
    zones_sec: zonesSec,
    segments: Array.isArray(raw.segments) ? raw.segments.map((s) => ({ ...s })) : [],
    linked_week: Number.isFinite(linkedWeek) ? linkedWeek : null,
    linked_day_key: linkedDayKey,
    link_status: linkedWeek && linkedDayKey ? (linkStatus === "unlinked" ? "auto" : linkStatus) : "unlinked",
  };
}

function numOr(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : fallback;
}

function cleanIntOrNull(val) {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function normalizeZonesObj(z) {
  const obj = z && typeof z === "object" ? z : {};
  return {
    z1: Math.max(0, Math.round(Number(obj.z1 || 0))),
    z2: Math.max(0, Math.round(Number(obj.z2 || 0))),
    z3: Math.max(0, Math.round(Number(obj.z3 || 0))),
    z4: Math.max(0, Math.round(Number(obj.z4 || 0))),
    z5: Math.max(0, Math.round(Number(obj.z5 || 0))),
  };
}
