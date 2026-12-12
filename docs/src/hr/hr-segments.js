/**
 * Two-signal automatic Metcon / Conditioning segment detector for hybrid workouts.
 *
 * Signal 1 (HR Curve Shape — works standalone with zero plan or log metadata):
 * - 3-bin (45s) rolling median filter to suppress Apple Watch wrist-grip PPG artifacts.
 * - Adaptive session baseline (25th percentile) & conditioning floor separating sustained
 *   conditioning plateaus / rhythmic intervals from WL & strength sawtooth rest valleys.
 * - Bridges short intra-interval valleys (<= 60s; <= 90s when plan declares an interval block
 *   with high surrounding peaks) while requiring >= 4 min sustained duration.
 *
 * Signal 2 (PlanBundle + AppLogs Context Fusion — optional accuracy multiplier):
 * - Detects prescribed conditioning blocks (emom / amrap / for_time / interval or keywords)
 *   and parses prescribed clock duration (e.g., "16:00 EMOM" -> 16m).
 * - Uses same-day AppLogs check-off timestamps (`updated_at`) falling inside the workout window
 *   as soft temporal anchors without requiring manual lap tapping.
 */

import { classifyHrZone, DEFAULT_SAMPLE_STEP_SEC, resolveHrZones } from "./hr-interface.js";

const CONDITIONING_FORMATS = new Set(["emom", "amrap", "for_time", "interval"]);
const CONDITIONING_TITLE_RE = /\b(metcon|conditioning|emom|e2mom|amrap|for\s+time|chipper|intervals?|cardio|aerobic\s+pump|erg\s+intervals?)\b/i;

/**
 * Compute summary HR metrics for an arbitrary [startOffsetSec, endOffsetSec] window.
 */
export function computeSegmentStats(hrSession, startOffsetSec, endOffsetSec, hrZones) {
  const z = resolveHrZones(hrZones);
  const step = Math.max(1, Number((hrSession && hrSession.sample_step_sec) || DEFAULT_SAMPLE_STEP_SEC));
  const samples = Array.isArray(hrSession && hrSession.hr_samples) ? hrSession.hr_samples : [];
  const totalSec = samples.length > 0 ? samples.length * step : Number((hrSession && hrSession.duration_sec) || 0);

  const clampedStart = Math.max(0, Math.min(Math.round(Number(startOffsetSec || 0)), Math.max(0, totalSec - step)));
  const clampedEnd = Math.max(clampedStart + step, Math.min(Math.round(Number(endOffsetSec || 0)), totalSec || clampedStart + step));

  const startIdx = Math.max(0, Math.floor(clampedStart / step));
  const endIdx = Math.min(samples.length, Math.ceil(clampedEnd / step));

  const vals = [];
  const zones = { z1: 0, z2: 0, z3: 0, z4: 0, z5: 0 };
  for (let i = startIdx; i < endIdx; i++) {
    const v = samples[i];
    if (v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) > 0) {
      const bpm = Number(v);
      vals.push(bpm);
      const zone = classifyHrZone(bpm, z);
      if (zone) zones[zone] += step;
    }
  }

  const avgHr = vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
  const maxHr = vals.length ? Math.round(Math.max(...vals)) : null;
  const minHr = vals.length ? Math.round(Math.min(...vals)) : null;
  const pctHrmaxAvg = avgHr !== null && z.hr_max > 0 ? Math.round((avgHr / z.hr_max) * 100) : null;

  return {
    start_offset_sec: clampedStart,
    end_offset_sec: clampedEnd,
    duration_sec: Math.max(0, clampedEnd - clampedStart),
    avg_hr: avgHr,
    max_hr: maxHr,
    min_hr: minHr,
    pct_hrmax_avg: pctHrmaxAvg,
    z4_z5_sec: zones.z4 + zones.z5,
    zones_sec: zones,
  };
}

/**
 * Extract prescribed conditioning blocks and optional duration (minutes) from a day's PlanBundle.
 */
export function extractConditioningBlocks(dayPlan) {
  if (!dayPlan || !Array.isArray(dayPlan.blocks)) return [];
  const out = [];
  for (const blk of dayPlan.blocks) {
    if (!blk || typeof blk !== "object") continue;
    const fmt = String(blk.format || "").toLowerCase();
    const title = String(blk.title || blk.raw_block || "");
    const itemText = Array.isArray(blk.items)
      ? blk.items.map((it) => `${it.exercise || ""} ${it.display_title || ""} ${it.rest || ""}`).join(" ")
      : "";
    const combined = `${title} ${itemText}`;
    if (!CONDITIONING_FORMATS.has(fmt) && !CONDITIONING_TITLE_RE.test(combined)) {
      continue;
    }
    const prescribedMin = parsePrescribedDurationMin(title) || parsePrescribedDurationMin(itemText) || null;
    out.push({
      block_key: String(blk.block_key || ""),
      title: String(blk.title || ""),
      format: fmt || "metcon",
      prescribed_min: prescribedMin,
    });
  }
  return out;
}

/**
 * Parse a workout clock duration in minutes from block titles or descriptions:
 * e.g. "(16m)", "16:00 EMOM", "12-min AMRAP", "14 min cap".
 */
export function parsePrescribedDurationMin(text) {
  const s = String(text || "");
  if (!s) return null;
  // Prefer explicit MM:00 clock strings like "16:00 EMOM" or "12:00 AMRAP"
  const clockMatch = s.match(/\b(\d{1,2}):00\s*(?:emom|amrap|for\s+time|cap|clock|min)?/i);
  if (clockMatch) {
    const mins = parseInt(clockMatch[1], 10);
    if (mins >= 3 && mins <= 45) return mins;
  }
  // Parenthetical block duration like "(16m)" or "(15 min)"
  const parenMatch = s.match(/\((\d{1,2})\s*(?:m|min|mins)\)/i);
  if (parenMatch) {
    const mins = parseInt(parenMatch[1], 10);
    if (mins >= 3 && mins <= 45) return mins;
  }
  // Inline "12 min AMRAP" or "15-min EMOM"
  const inlineMatch = s.match(/\b(\d{1,2})[\s-]*(?:min|mins|minute|minutes)\b/i);
  if (inlineMatch) {
    const mins = parseInt(inlineMatch[1], 10);
    if (mins >= 3 && mins <= 45) return mins;
  }
  return null;
}

/**
 * Compute 3-bin (45s) rolling median over an array of numbers/nulls.
 */
function smoothRollingMedian(samples, radius = 1) {
  const n = samples.length;
  const out = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const win = [];
    for (let j = Math.max(0, i - radius); j <= Math.min(n - 1, i + radius); j++) {
      const v = samples[j];
      if (v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) > 0) {
        win.push(Number(v));
      }
    }
    if (!win.length) continue;
    win.sort((a, b) => a - b);
    out[i] = win[Math.floor(win.length / 2)];
  }
  return out;
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return null;
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.floor((sortedNums.length - 1) * p)));
  return sortedNums[idx];
}

/**
 * Collect optional log completion anchors (offset seconds from workout start) for conditioning blocks.
 */
function extractLogAnchors(hrSession, dayLogs, condBlocks) {
  const startMs = Date.parse(String((hrSession && hrSession.start_iso) || ""));
  const endMs = Date.parse(String((hrSession && hrSession.end_iso) || ""));
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !Array.isArray(dayLogs)) {
    return [];
  }
  const condKeys = new Set(condBlocks.map((b) => b.block_key).filter(Boolean));
  const anchors = [];
  for (const rec of dayLogs) {
    if (!rec || !rec.updated_at || !rec.block_key) continue;
    if (condKeys.size > 0 && !condKeys.has(String(rec.block_key))) continue;
    const ts = Date.parse(String(rec.updated_at));
    if (!Number.isFinite(ts)) continue;
    // Allow check-off logged during workout or up to 15 min after stopping Apple Watch
    if (ts >= startMs && ts <= endMs + 15 * 60 * 1000) {
      anchors.push({
        block_key: String(rec.block_key),
        offset_sec: Math.round((ts - startMs) / 1000),
      });
    }
  }
  return anchors;
}

/**
 * Automatically detect the primary Metcon / Conditioning segment (if any) inside an HR session.
 * Returns an array of segment objects (currently 0 or 1 primary `metcon` segment).
 */
export function detectWorkoutSegments(hrSession, { dayPlan = null, dayLogs = [], hrZones = null } = {}) {
  const samples = Array.isArray(hrSession && hrSession.hr_samples) ? hrSession.hr_samples : [];
  const step = Math.max(1, Number((hrSession && hrSession.sample_step_sec) || DEFAULT_SAMPLE_STEP_SEC));
  if (samples.length < Math.ceil(240 / step)) {
    return [];
  }

  const z = resolveHrZones(hrZones);
  const smoothed = smoothRollingMedian(samples, 1);
  const validSorted = smoothed.filter((v) => v !== null).sort((a, b) => a - b);
  if (validSorted.length < Math.ceil(240 / step)) {
    return [];
  }

  const condBlocks = extractConditioningBlocks(dayPlan);
  const hasPlanConditioning = condBlocks.length > 0;
  const hasPlanObject = Boolean(dayPlan && Array.isArray(dayPlan.blocks) && dayPlan.blocks.length > 0);
  const hasIntervalBlock = condBlocks.some((b) => b.format === "interval");

  const p25 = percentile(validSorted, 0.25);
  const baselineHr = Math.max(z.hr_max * 0.5, Math.min(p25, z.hr_max * 0.72));

  // If a day plan is known and has ZERO conditioning blocks (e.g. pure lifting/hypertrophy day),
  // require higher sustained intensity to avoid false positives while still catching surprise metcons.
  const pureStrengthGuard = hasPlanObject && !hasPlanConditioning;
  const condFloor = pureStrengthGuard
    ? Math.max(z.hr_max * 0.76, baselineHr + 18)
    : Math.max(z.hr_max * 0.68, baselineHr + 12);

  const minDurSec = pureStrengthGuard ? 360 : 240; // 6m pure strength guard vs 4m standard
  const maxDurSec = 35 * 60;
  const maxGapBins = hasIntervalBlock ? Math.round(90 / step) : Math.round(60 / step);

  // Build binary active mask and bridge short valleys <= maxGapBins
  const active = smoothed.map((v) => v !== null && v >= condFloor);
  const bridged = [...active];
  let idx = 0;
  while (idx < bridged.length) {
    if (bridged[idx]) {
      idx += 1;
      continue;
    }
    let j = idx;
    while (j < bridged.length && !bridged[j]) j += 1;
    const gapLen = j - idx;
    if (gapLen <= maxGapBins && idx > 0 && j < bridged.length) {
      // Only bridge longer gaps (>45s) if surrounding peaks are genuinely intense
      const leftPeak = Math.max(...smoothed.slice(Math.max(0, idx - 4), idx).filter((v) => v !== null), 0);
      const rightPeak = Math.max(...smoothed.slice(j, Math.min(smoothed.length, j + 4)).filter((v) => v !== null), 0);
      const allowBridge = gapLen <= Math.round(45 / step) || Math.max(leftPeak, rightPeak) >= z.hr_max * 0.75;
      if (allowBridge) {
        for (let k = idx; k < j; k++) bridged[k] = true;
      }
    }
    idx = j;
  }

  // Extract contiguous spans
  const rawSpans = [];
  let s = 0;
  while (s < bridged.length) {
    if (!bridged[s]) {
      s += 1;
      continue;
    }
    let e = s;
    while (e < bridged.length && bridged[e]) e += 1;
    // Trim leading/trailing bins that fell below condFloor
    let trimS = s;
    let trimE = e;
    while (trimS < trimE && !active[trimS]) trimS += 1;
    while (trimE > trimS && !active[trimE - 1]) trimE -= 1;

    const durSec = (trimE - trimS) * step;
    if (durSec >= minDurSec && durSec <= maxDurSec) {
      rawSpans.push({ startIdx: trimS, endIdx: trimE, startSec: trimS * step, endSec: trimE * step, durSec });
    }
    s = e;
  }

  if (!rawSpans.length) {
    return [];
  }

  const totalSec = samples.length * step;
  const anchors = extractLogAnchors(hrSession, dayLogs, condBlocks);

  let best = null;
  for (const span of rawSpans) {
    const winVals = smoothed.slice(span.startIdx, span.endIdx).filter((v) => v !== null);
    if (!winVals.length) continue;
    const sortedWin = [...winVals].sort((a, b) => a - b);
    const meanHr = winVals.reduce((a, b) => a + b, 0) / winVals.length;
    const peakHr = sortedWin[sortedWin.length - 1];
    const p20Hr = percentile(sortedWin, 0.2);
    const activeRatio =
      active.slice(span.startIdx, span.endIdx).filter(Boolean).length / Math.max(1, span.endIdx - span.startIdx);

    const elevAboveBaseline = meanHr - baselineHr;
    const floorAboveBaseline = p20Hr - baselineHr;
    const isHighIntensityInterval = peakHr >= z.hr_max * 0.8 && elevAboveBaseline >= 20;

    // Reject noisy spans that are mostly valleys or barely above baseline
    // (allow 1:1 work:rest interval density >= 0.40 when interval peaks clearly enter Z4-Z5)
    if (activeRatio < (isHighIntensityInterval ? 0.4 : 0.6)) continue;
    if (elevAboveBaseline < (pureStrengthGuard ? 20 : 13)) continue;
    if (floorAboveBaseline < (pureStrengthGuard ? 14 : 7)) continue;

    const durMin = span.durSec / 60;
    // Base physiological score
    let score =
      elevAboveBaseline * 1.4 +
      floorAboveBaseline * 1.1 +
      (meanHr / z.hr_max) * 40 +
      Math.min(durMin, 20) * 1.2 +
      activeRatio * 10;

    // Slight preference for conditioning blocks occurring after initial 20% warm-up
    const midFrac = ((span.startSec + span.endSec) / 2) / Math.max(1, totalSec);
    if (midFrac >= 0.25 && midFrac <= 0.95) {
      score += 8;
    }

    // Signal 2: Fuse PlanBundle conditioning blocks & AppLogs check-off timestamps
    let matchedBlockKey = "";
    let planBoost = 0;
    for (const blk of condBlocks) {
      let bBoost = 6; // Day genuinely has conditioning
      if (blk.prescribed_min) {
        const diffFrac = Math.abs(durMin - blk.prescribed_min) / blk.prescribed_min;
        if (diffFrac <= 0.25) bBoost += 22;
        else if (diffFrac <= 0.45) bBoost += 12;
      }
      // Check timestamp anchor for this block
      for (const anc of anchors) {
        if (anc.block_key === blk.block_key) {
          // Check-off usually happens right after finishing the conditioning block (0..8m after endSec)
          const endDiffMin = (anc.offset_sec - span.endSec) / 60;
          if (endDiffMin >= -2 && endDiffMin <= 10) {
            bBoost += 24;
          }
        }
      }
      if (bBoost > planBoost) {
        planBoost = bBoost;
        matchedBlockKey = blk.block_key;
      }
    }
    score += planBoost;

    if (!best || score > best.score) {
      best = { span, score, matchedBlockKey, elevAboveBaseline, floorAboveBaseline, activeRatio };
    }
  }

  if (!best) return [];

  const stats = computeSegmentStats(hrSession, best.span.startSec, best.span.endSec, z);
  let confidence = "low";
  if (best.score >= 82 || (best.elevAboveBaseline >= 20 && stats.duration_sec >= 420)) {
    confidence = "high";
  } else if (best.score >= 64) {
    confidence = "medium";
  }

  if (pureStrengthGuard && confidence === "low") {
    return [];
  }

  return [
    {
      kind: "metcon",
      ...stats,
      confidence,
      linked_block_key: best.matchedBlockKey || "",
      method: "auto",
      user_confirmed: false,
    },
  ];
}

/**
 * Apply a manual start/end minute override for the Metcon segment and mark user_confirmed = true.
 */
export function applyManualMetconSegment(hrSession, { startMin, endMin, linkedBlockKey = "", hrZones = null } = {}) {
  const startSec = Math.max(0, Math.round(Number(startMin || 0) * 60));
  const endSec = Math.max(startSec + 60, Math.round(Number(endMin || 0) * 60));
  const stats = computeSegmentStats(hrSession, startSec, endSec, hrZones);
  const existingNonMetcon = Array.isArray(hrSession && hrSession.segments)
    ? hrSession.segments.filter((s) => s && s.kind !== "metcon")
    : [];

  return [
    ...existingNonMetcon,
    {
      kind: "metcon",
      ...stats,
      confidence: "high",
      linked_block_key: String(linkedBlockKey || ""),
      method: "manual",
      user_confirmed: true,
    },
  ];
}
