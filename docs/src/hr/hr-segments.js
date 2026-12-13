/**
 * Two-signal automatic Metcon / Conditioning segment detector for hybrid workouts.
 *
 * Signal 1 (HR Curve Shape — works standalone with zero plan or log metadata):
 * - 3-bin (45s) rolling median filter to suppress Apple Watch wrist-grip PPG artifacts.
 * - Adaptive session baseline (25th percentile) & conditioning floor separating sustained
 *   conditioning plateaus / rhythmic intervals from WL & strength sawtooth rest valleys.
 * - Bridges short intra-interval valleys (<= 60s; <= 120s for sustained Z4+ intervals / sensor
 *   dropouts; up to <= 180s when an interval block specifies a 2:30–3:00 inter-block rest with
 *   sustained >= 2 min flanking work bouts) while requiring >= 4 min sustained duration (3 min for
 *   Z4–Z5 sprints).
 *
 * Signal 2 (PlanBundle + AppLogs Context Fusion — optional accuracy multiplier):
 * - Detects prescribed conditioning blocks (emom / amrap / for_time / interval or keywords)
 *   and parses prescribed clock duration (e.g., "16:00 EMOM" -> 16m).
 * - Uses same-day AppLogs check-off timestamps (`updated_at`) falling inside the workout window
 *   as soft temporal anchors without requiring manual lap tapping.
 */

import { classifyHrZone, DEFAULT_SAMPLE_STEP_SEC, resolveHrZones } from "./hr-interface.js";

const CONDITIONING_FORMATS = new Set(["emom", "amrap", "for_time", "interval"]);
const CONDITIONING_TITLE_RE =
  /\b(metcon|conditioning|emom|e2mom|e3mom|e4mom|e\d+:\d+(?:mom)?|amrap|for\s+time|chipper|intervals?|cardio|aerobic\s+pump|erg\s+intervals?|finisher|wod|fran|sprint|tabata|buy-?in|ladder|fight\s+gone)\b|\b\d{1,2}(?::\d{2}|\s*(?:m|min|mins))\s*on\s*(?:[/\-]|and)\s*\d{1,2}(?::\d{2}|\s*(?:m|min|mins))(?:\s*[-–]\s*\d{1,2}(?::\d{2}|\s*(?:m|min|mins)))?\s*(?:off|rest)\b/i;
const EXCLUDED_BLOCK_TITLE_RE = /\b(warm[\s-]*up|cool[\s-]*down|mobility)\b/i;
const INTERVAL_HINT_RE =
  /\b(intervals?|tabata|e3mom|e4mom|e\d+:\d+(?:mom)?|buy-?in|fight\s+gone)\b|\b\d{1,2}(?::\d{2}|\s*(?:m|min|mins))\s*on\s*(?:[/\-]|and)\s*\d{1,2}(?::\d{2}|\s*(?:m|min|mins))(?:\s*[-–]\s*\d{1,2}(?::\d{2}|\s*(?:m|min|mins)))?\s*(?:off|rest)\b|\b\d{1,2}(?::\d{2}|\s*(?:m|min|mins))(?:\s*[-–]\s*\d{1,2}(?::\d{2}|\s*(?:m|min|mins)))?\s*rest\s+between\b|\brest\s*:?\s*\d{1,2}(?::\d{2}|\s*(?:m|min|mins))(?:\s*[-–]\s*\d{1,2}(?::\d{2}|\s*(?:m|min|mins)))?\s+between\b|\/\s*\d{1,2}(?::\d{2}|\s*(?:m|min|mins))(?:\s*[-–]\s*\d{1,2}(?::\d{2}|\s*(?:m|min|mins)))?\s*(?:off|rest)\b/i;

/**
 * Compute summary HR metrics for an arbitrary [startOffsetSec, endOffsetSec] window.
 */
export function computeSegmentStats(hrSession, startOffsetSec, endOffsetSec, hrZones) {
  const z = resolveHrZones(hrZones);
  const step = Math.max(1, Number((hrSession && hrSession.sample_step_sec) || DEFAULT_SAMPLE_STEP_SEC));
  const samples = Array.isArray(hrSession && hrSession.hr_samples) ? hrSession.hr_samples : [];
  const totalSec = samples.length > 0 ? samples.length * step : Math.max(0, Number((hrSession && hrSession.duration_sec) || 0));

  if (totalSec <= 0) {
    return {
      start_offset_sec: 0,
      end_offset_sec: 0,
      duration_sec: 0,
      avg_hr: null,
      max_hr: null,
      min_hr: null,
      pct_hrmax_avg: null,
      z4_z5_sec: 0,
      zones_sec: { z1: 0, z2: 0, z3: 0, z4: 0, z5: 0 },
    };
  }

  const minWindow = Math.min(step, totalSec);
  const clampedStart = Math.max(0, Math.min(Math.round(Number(startOffsetSec || 0)), Math.max(0, totalSec - minWindow)));
  const clampedEnd = Math.max(clampedStart + minWindow, Math.min(Math.round(Number(endOffsetSec || 0)), totalSec));

  const startIdx = Math.max(0, Math.floor(clampedStart / step));
  const endIdx = Math.min(samples.length, Math.ceil(clampedEnd / step));

  let sum = 0;
  let count = 0;
  let minVal = Infinity;
  let maxVal = -Infinity;
  const zones = { z1: 0, z2: 0, z3: 0, z4: 0, z5: 0 };
  for (let i = startIdx; i < endIdx; i++) {
    const v = samples[i];
    if (v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) > 0) {
      const bpm = Number(v);
      sum += bpm;
      count += 1;
      if (bpm < minVal) minVal = bpm;
      if (bpm > maxVal) maxVal = bpm;
      const zone = classifyHrZone(bpm, z);
      if (zone) zones[zone] += step;
    }
  }

  const avgHr = count ? Math.round(sum / count) : null;
  const maxHr = count ? Math.round(maxVal) : null;
  const minHr = count ? Math.round(minVal) : null;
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

function parseRestTokenSec(numStr, secStr, unitStr) {
  const n = Number(numStr);
  if (!Number.isFinite(n) || n < 0) return null;
  if (secStr !== undefined && secStr !== "") {
    const s = parseInt(secStr, 10);
    if (!Number.isFinite(s) || s < 0 || s >= 60) return null;
    return Math.round(n) * 60 + s;
  }
  const u = String(unitStr || "").toLowerCase();
  if (u.startsWith("s")) return Math.round(n);
  if (u.startsWith("m")) return Math.round(n * 60);
  return null;
}

/**
 * Parse prescribed inter-block / intra-interval rest duration in seconds from an interval block
 * (e.g. "5:00 ON / 2:30 Rest" -> 150, "3:00 Rest between" -> 180, "Rest 2:30-3:00 between" -> 180).
 * Ignores post-workout cooldown rest ("2:00 Rest after") and standalone strength rest ("Rest 3:00").
 */
export function parsePrescribedIntervalRestSec(text) {
  const raw = String(text || "");
  if (!raw) return null;

  const patterns = [
    /\b\d{1,2}(?::\d{2}|\s*(?:m|min|mins|s|sec|secs))\s*(?:on|work)\s*(?:[/\-]|and)\s*(\d{1,2}(?:\.\d+)?)(?::([0-5]\d)|\s*(m|min|mins|minute|minutes|s|sec|secs))(?:\s*[-–]\s*(\d{1,2}(?:\.\d+)?)(?::([0-5]\d)|\s*(m|min|mins|minute|minutes|s|sec|secs)))?\s*(?:off|rest)\b/gi,
    /\/\s*(\d{1,2}(?:\.\d+)?)(?::([0-5]\d)|\s*(m|min|mins|minute|minutes|s|sec|secs))(?:\s*[-–]\s*(\d{1,2}(?:\.\d+)?)(?::([0-5]\d)|\s*(m|min|mins|minute|minutes|s|sec|secs)))?\s*(?:off|rest)\b/gi,
    /\b(\d{1,2}(?:\.\d+)?)(?::([0-5]\d)|\s*(m|min|mins|minute|minutes|s|sec|secs))(?:\s*[-–]\s*(\d{1,2}(?:\.\d+)?)(?::([0-5]\d)|\s*(m|min|mins|minute|minutes|s|sec|secs)))?\s*rest\s+between\b/gi,
    /\brest\s*:?\s*(\d{1,2}(?:\.\d+)?)(?::([0-5]\d)|\s*(m|min|mins|minute|minutes|s|sec|secs))(?:\s*[-–]\s*(\d{1,2}(?:\.\d+)?)(?::([0-5]\d)|\s*(m|min|mins|minute|minutes|s|sec|secs)))?\s+between\b/gi,
    /\b\d{1,2}\s*[x×]\s*\d{1,2}(?::\d{2}|\s*(?:m|min|mins))[^.!?;|\n]{0,35}?(?<!\bafter\s)(\d{1,2}(?:\.\d+)?)(?::([0-5]\d)|\s*(m|min|mins|minute|minutes|s|sec|secs))(?:\s*[-–]\s*(\d{1,2}(?:\.\d+)?)(?::([0-5]\d)|\s*(m|min|mins|minute|minutes|s|sec|secs)))?\s*rest\b(?!\s*(?:after|remainder)\b)/gi,
  ];

  let maxRestSec = null;
  for (const re of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const v1 = parseRestTokenSec(m[1], m[2], m[3]);
      const v2 = m[4] ? parseRestTokenSec(m[4], m[5], m[6]) : null;
      for (const v of [v1, v2]) {
        if (v !== null && v > 0 && v <= 600) {
          maxRestSec = maxRestSec === null ? v : Math.max(maxRestSec, v);
        }
      }
    }
  }
  return maxRestSec;
}

/**
 * Extract prescribed conditioning blocks, optional duration (minutes), and inter-block rest (sec)
 * from a day's PlanBundle.
 */
export function extractConditioningBlocks(dayPlan) {
  if (!dayPlan || !Array.isArray(dayPlan.blocks)) return [];
  const out = [];
  for (const blk of dayPlan.blocks) {
    if (!blk || typeof blk !== "object") continue;
    const fmt = String(blk.format || "").toLowerCase();
    const title = String(blk.title || blk.raw_block || "");
    if (fmt === "wave" || EXCLUDED_BLOCK_TITLE_RE.test(title)) {
      continue;
    }
    const itemText = Array.isArray(blk.items)
      ? blk.items.map((it) => `${it.exercise || ""} ${it.display_title || ""}`).join(" ")
      : "";
    const combined = `${title} ${itemText}`;
    if (!CONDITIONING_FORMATS.has(fmt) && !CONDITIONING_TITLE_RE.test(combined) && !INTERVAL_HINT_RE.test(combined)) {
      continue;
    }
    const prescribedMin = parsePrescribedDurationMin(title) || parsePrescribedDurationMin(itemText) || null;
    let intervalRestSec = parsePrescribedIntervalRestSec(combined);
    if (intervalRestSec === null && fmt === "interval" && Array.isArray(blk.items)) {
      for (const it of blk.items) {
        const restStr = String((it && it.rest) || "").trim();
        if (!restStr || /\bafter\b/i.test(restStr)) continue;
        const leadingRest = restStr.split("(")[0].trim();
        const m = leadingRest.match(
          /^(\d{1,2}(?:\.\d+)?)(?::([0-5]\d)|\s*(m|min|mins|minute|minutes|s|sec|secs))(?:\s*[-–]\s*(\d{1,2}(?:\.\d+)?)(?::([0-5]\d)|\s*(m|min|mins|minute|minutes|s|sec|secs)))?$/i
        );
        if (m) {
          const v1 = parseRestTokenSec(m[1], m[2], m[3]);
          const v2 = m[4] ? parseRestTokenSec(m[4], m[5], m[6]) : null;
          for (const v of [v1, v2]) {
            if (v !== null && v > 0 && v <= 600) {
              intervalRestSec = intervalRestSec === null ? v : Math.max(intervalRestSec, v);
            }
          }
        }
      }
    }
    out.push({
      block_key: String(blk.block_key || ""),
      title: String(blk.title || ""),
      format: fmt || "metcon",
      is_interval: fmt === "interval" || INTERVAL_HINT_RE.test(combined) || intervalRestSec !== null,
      interval_rest_sec: intervalRestSec,
      prescribed_min: prescribedMin,
    });
  }
  return out;
}

/**
 * Parse a workout clock duration in minutes from block titles or descriptions:
 * e.g. "(16m)", "16:00 EMOM", "16m AMRAP", "EMOM 16", "12-min AMRAP", "14 min cap",
 * "4 Rds (1:30 ON / 0:45 Rest = 8:15)", "2 x (5:00 ON / 2:30 Rest = 12:30 clock)".
 * Explicitly ignores rest intervals ("Rest 3 min", "Rest 3:00", "2:30-3:00 Rest"),
 * work/rest ratios ("4:00 ON / 1:30 Rest", "4:00 on / 2:00 off"), and per-round multipliers ("2 x 7:00").
 */
export function parsePrescribedDurationMin(text) {
  const raw = String(text || "");
  if (!raw) return null;
  const s = raw
    // Strip X:XX ON / Y:YY (Rest|OFF) & pyramid ON / Rest specs FIRST so standalone rest stripping never breaks them
    .replace(
      /\b(?:\d{1,2}:\d{2}\s*[-–]\s*)*\d{1,2}(?::\d{2}|\s*(?:m|min|mins))\s*(?:on|work)\s*(?:[/\-]|and)\s*\d{1,2}(?::\d{2}|\s*(?:m|min|mins))(?:\s*[-–]\s*\d{1,2}(?::\d{2}|\s*(?:m|min|mins)))?\s*(?:off|rest)\b/gi,
      " "
    )
    .replace(
      /\brest\s*:?\s*\d{1,2}(?::\d{2}(?:\s*[-–]\s*\d{1,2}:\d{2})?|\s*(?:[-–]\s*\d{1,2}\s*)?(?:m|min|mins|minute|minutes))?\b/gi,
      " "
    )
    .replace(
      /\b\d{1,2}(?::\d{2}(?:\s*[-–]\s*\d{1,2}:\d{2})?|\s*(?:[-–]\s*\d{1,2}\s*)?(?:m|min|mins|minute|minutes))\s*rest\b/gi,
      " "
    )
    // Strip multi-bout per-round specs like "2 x 7:00" or distance specs like "2x5m" so they never shadow total clock
    .replace(/\b\d{1,2}\s*[x×]\s*\d{1,2}(?::\d{2}|\s*(?:m|min|mins))\b/gi, " ");

  // Prefer explicit total clock / cap strings (e.g. "= 8:15", "= 12:30 clock", "= ~15m total", "14:00 clock", "15:00 cap")
  const totalClockMatch = s.match(
    /(?:=\s*~?\s*(\d{1,2}):([0-5]\d)\b|\b(\d{1,2}):([0-5]\d)(?!\s*(?:am|pm|\/)\b)\s*(?:clock|cap)\b|=\s*~?\s*(\d{1,2})\s*(?:m\s+(?:total|clock|cap)|min|mins)\b)/i
  );
  if (totalClockMatch) {
    const mins = parseInt(totalClockMatch[1] ?? totalClockMatch[3] ?? totalClockMatch[5], 10);
    const secs = parseInt(totalClockMatch[2] ?? totalClockMatch[4] ?? "0", 10);
    const rounded = Math.round(mins + secs / 60);
    if (rounded >= 3 && rounded <= 50) return rounded;
  }

  // Prefer explicit MM:SS conditioning clocks ("8:15 Intervals", "16:00 EMOM", "12:00 AMRAP") or bare MM:00 (skip "10:00 AM")
  const clockMatch = s.match(
    /\b(\d{1,2}):([0-5]\d)(?!\s*(?:am|pm|\/)\b)\s*(?:emom|e2mom|e3mom|e4mom|amrap|for\s+time|intervals?|ladder|cap|clock|min)\b|\b(\d{1,2}):00(?!\s*(?:am|pm|\/)\b)/i
  );
  if (clockMatch) {
    const mins = parseInt(clockMatch[1] ?? clockMatch[3], 10);
    const secs = parseInt(clockMatch[2] ?? "0", 10);
    const rounded = Math.round(mins + secs / 60);
    if (rounded >= 3 && rounded <= 50) return rounded;
  }
  // Parenthetical block duration like "(16m)", "(15 min)", "(12m total)"
  const parenMatch = s.match(/\((\d{1,2})\s*(?:m|min|mins)(?:\s+total)?\)/i);
  if (parenMatch) {
    const mins = parseInt(parenMatch[1], 10);
    if (mins >= 3 && mins <= 50) return mins;
  }
  // Compact "16m AMRAP" / "12m EMOM" / "15m E3MOM" or "EMOM 16" / "E4MOM 16" / "AMRAP 12"
  const compactPrefix = s.match(
    /\b(\d{1,2})\s*m\s+(?:emom|e2mom|e3mom|e4mom|e\d+:\d+(?:mom)?|amrap|for\s+time|metcon|cap|clock|conditioning|intervals?|ladder|buy-?in)\b/i
  );
  if (compactPrefix) {
    const mins = parseInt(compactPrefix[1], 10);
    if (mins >= 3 && mins <= 50) return mins;
  }
  const compactSuffix = s.match(/\b(?:emom|e2mom|e3mom|e4mom|amrap|tabata|ladder)\s+(\d{1,2})\b/i);
  if (compactSuffix) {
    const mins = parseInt(compactSuffix[1], 10);
    if (mins >= 3 && mins <= 50) return mins;
  }
  // Inline "12 min AMRAP" or "15-min EMOM"
  const inlineMatch = s.match(/\b(\d{1,2})[\s-]*(?:min|mins|minute|minutes)\b/i);
  if (inlineMatch) {
    const mins = parseInt(inlineMatch[1], 10);
    if (mins >= 3 && mins <= 50) return mins;
  }
  // Estimated finish window fallback (e.g. "est. 18:10-19:10")
  const estMatch = s.match(/\best\.?\s*(\d{1,2}):([0-5]\d)\b/i);
  if (estMatch) {
    const rounded = Math.round(parseInt(estMatch[1], 10) + parseInt(estMatch[2], 10) / 60);
    if (rounded >= 3 && rounded <= 50) return rounded;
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

function parseTimestampWithFallbackOffset(isoStr, utcOffsetSec = 0) {
  const s = String(isoStr || "").trim();
  if (!s) return NaN;
  if (/[Zz]$|[+-]\d{2}:?\d{2}$/.test(s)) return Date.parse(s);
  const utcMs = Date.parse(`${s}Z`);
  return Number.isFinite(utcMs) ? utcMs - Number(utcOffsetSec || 0) * 1000 : Date.parse(s);
}

/**
 * Collect optional log completion anchors (offset seconds from workout start) for conditioning blocks.
 */
function extractLogAnchors(hrSession, dayLogs, condBlocks) {
  const utcOffsetSec = Number((hrSession && hrSession.utc_offset_sec) || 0);
  const startMs = parseTimestampWithFallbackOffset(hrSession && hrSession.start_iso, utcOffsetSec);
  const endMs = parseTimestampWithFallbackOffset(hrSession && hrSession.end_iso, utcOffsetSec);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !Array.isArray(dayLogs)) {
    return [];
  }
  const condKeys = new Set(condBlocks.map((b) => b.block_key).filter(Boolean));
  const anchors = [];
  for (const rec of dayLogs) {
    if (!rec || !rec.updated_at || !rec.block_key) continue;
    if (rec.done !== true) continue;
    if (condKeys.size > 0 && !condKeys.has(String(rec.block_key))) continue;
    const ts = parseTimestampWithFallbackOffset(rec.updated_at, utcOffsetSec);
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
  if (samples.length < Math.ceil(180 / step)) {
    return [];
  }

  const z = resolveHrZones(hrZones);
  const smoothed = smoothRollingMedian(samples, 1);
  const validSorted = smoothed.filter((v) => v !== null).sort((a, b) => a - b);
  if (validSorted.length < Math.ceil(180 / step)) {
    return [];
  }

  const condBlocks = extractConditioningBlocks(dayPlan);
  const hasPlanConditioning = condBlocks.length > 0;
  const hasPlanObject = Boolean(dayPlan && Array.isArray(dayPlan.blocks) && dayPlan.blocks.length > 0);
  const hasIntervalBlock = condBlocks.some((b) => b.format === "interval" || b.is_interval);
  const maxIntervalRestSec = condBlocks.reduce(
    (max, b) => (b.is_interval && b.interval_rest_sec ? Math.max(max, b.interval_rest_sec) : max),
    0
  );
  // Allow extended valley bridging up to 180s ONLY when an interval block declares a 2:30–3:00 inter-block rest
  const hasExtendedIntervalRest = hasIntervalBlock && maxIntervalRestSec >= 150;

  const p10 = percentile(validSorted, 0.1);
  const p25 = percentile(validSorted, 0.25);
  // Use min(p10, p25) clamped to <= 65% HRmax so conditioning-dominant standalone EMOMs don't self-inflate baseline
  const baselineHr = Math.max(z.hr_max * 0.5, Math.min(Math.min(p10, p25), z.hr_max * 0.65));

  // If a day plan is known and has ZERO conditioning blocks (e.g. pure lifting/hypertrophy day),
  // require higher sustained intensity to avoid false positives while still catching surprise metcons.
  const pureStrengthGuard = hasPlanObject && !hasPlanConditioning;
  const condFloor = pureStrengthGuard
    ? Math.max(z.hr_max * 0.76, baselineHr + 18)
    : Math.max(z.hr_max * 0.68, baselineHr + 12);

  const minDurSec = pureStrengthGuard ? 360 : 240; // 6m pure strength guard vs 4m standard (3m allowed for Z4-5 sprints)
  const sprintMinDurSec = 180;
  const maxDurSec = 50 * 60;
  const shortGapBins = Math.round(45 / step);
  const baseGapBins = Math.round(60 / step);
  const longIntervalGapBins = Math.round(120 / step);
  const extendedIntervalGapBins = Math.round(180 / step);
  const minWorkBoutBins = Math.max(1, Math.round(60 / step));
  const minExtendedBoutBins = Math.max(1, Math.round(120 / step));
  const extendedPeakWinBins = Math.max(8, Math.round(180 / step));

  // Pass 1: Build binary active mask and bridge short intra-interval valleys (<=120s) & sensor null dropouts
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
    if (idx > 0 && j < bridged.length) {
      let nullCount = 0;
      for (let k = idx; k < j; k++) {
        if (smoothed[k] === null) nullCount += 1;
      }
      const isPureNullDropout = nullCount === gapLen;
      let allowBridge = false;

      if (isPureNullDropout && gapLen <= longIntervalGapBins) {
        allowBridge = true;
      } else if (gapLen <= shortGapBins) {
        allowBridge = true;
      } else if (gapLen <= longIntervalGapBins) {
        let leftPeak = 0;
        for (let k = Math.max(0, idx - 8); k < idx; k++) {
          if (smoothed[k] !== null && smoothed[k] > leftPeak) leftPeak = smoothed[k];
        }
        let rightPeak = 0;
        for (let k = j; k < Math.min(smoothed.length, j + 8); k++) {
          if (smoothed[k] !== null && smoothed[k] > rightPeak) rightPeak = smoothed[k];
        }
        if (gapLen <= baseGapBins) {
          allowBridge = Math.max(leftPeak, rightPeak) >= z.hr_max * 0.75;
        } else {
          // 61-120s rest valley (e.g. 2:00 on / 2:00 off intervals): require >=60s work bouts & Z4+ peaks
          let leftWork = 0;
          for (let k = idx - 1; k >= 0 && active[k]; k--) leftWork += 1;
          let rightWork = 0;
          for (let k = j; k < active.length && active[k]; k++) rightWork += 1;
          const sustainedBouts = Math.min(leftWork, rightWork) >= minWorkBoutBins;
          if (hasIntervalBlock && sustainedBouts && Math.max(leftPeak, rightPeak) >= z.hr_max * 0.8) {
            allowBridge = true;
          } else if (!pureStrengthGuard && sustainedBouts && leftPeak >= z.hr_max * 0.82 && rightPeak >= z.hr_max * 0.82) {
            allowBridge = true;
          }
        }
      }

      if (allowBridge) {
        for (let k = idx; k < j; k++) bridged[k] = true;
      }
    }
    idx = j;
  }

  // Pass 2 (Plan-gated): Bridge 121-180s inter-block rest valleys ONLY when an interval block specifies
  // a 2:30-3:00 inter-block rest AND both flanking bouts are sustained (>=2:00) conditioning blocks (not lifting sets).
  if (hasExtendedIntervalRest) {
    let extIdx = 0;
    while (extIdx < bridged.length) {
      if (bridged[extIdx]) {
        extIdx += 1;
        continue;
      }
      let j = extIdx;
      while (j < bridged.length && !bridged[j]) j += 1;
      const gapLen = j - extIdx;
      if (extIdx > 0 && j < bridged.length && gapLen > longIntervalGapBins && gapLen <= extendedIntervalGapBins) {
        let leftWork = 0;
        for (let k = extIdx - 1; k >= 0 && bridged[k]; k--) leftWork += 1;
        let rightWork = 0;
        for (let k = j; k < bridged.length && bridged[k]; k++) rightWork += 1;

        if (Math.min(leftWork, rightWork) >= minExtendedBoutBins) {
          let leftPeak = 0;
          for (let k = extIdx - 1; k >= Math.max(0, extIdx - extendedPeakWinBins) && bridged[k]; k--) {
            if (smoothed[k] !== null && smoothed[k] > leftPeak) leftPeak = smoothed[k];
          }
          let rightPeak = 0;
          for (let k = j; k < Math.min(smoothed.length, j + extendedPeakWinBins) && bridged[k]; k++) {
            if (smoothed[k] !== null && smoothed[k] > rightPeak) rightPeak = smoothed[k];
          }
          if (Math.max(leftPeak, rightPeak) >= z.hr_max * 0.8 && Math.min(leftPeak, rightPeak) >= z.hr_max * 0.75) {
            for (let k = extIdx; k < j; k++) bridged[k] = true;
          }
        }
      }
      extIdx = j;
    }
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
    if (durSec >= sprintMinDurSec && durSec <= maxDurSec) {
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
    const spanLen = Math.max(1, span.endIdx - span.startIdx);
    const winVals = smoothed.slice(span.startIdx, span.endIdx).filter((v) => v !== null);
    if (!winVals.length) continue;
    const measuredRatio = winVals.length / spanLen;
    if (measuredRatio < 0.55) continue;

    const sortedWin = [...winVals].sort((a, b) => a - b);
    const meanHr = winVals.reduce((a, b) => a + b, 0) / winVals.length;
    const peakHr = sortedWin[sortedWin.length - 1];
    const p20Hr = percentile(sortedWin, 0.2);
    // Compute activeRatio over non-null measured bins so watch PPG dropouts don't penalize valid Metcons
    const activeCount = active.slice(span.startIdx, span.endIdx).filter(Boolean).length;
    const activeRatio = activeCount / Math.max(1, winVals.length);

    let spanZ4Z5Sec = 0;
    for (const v of winVals) {
      const zone = classifyHrZone(v, z);
      if (zone === "z4" || zone === "z5") spanZ4Z5Sec += step;
    }

    const elevAboveBaseline = meanHr - baselineHr;
    const floorAboveBaseline = p20Hr - baselineHr;
    const isHighIntensityInterval = peakHr >= z.hr_max * 0.8 && elevAboveBaseline >= 20;
    const isPlannedRestInterval = hasExtendedIntervalRest && peakHr >= z.hr_max * 0.8 && elevAboveBaseline >= 15;
    const isHighIntensitySprint = peakHr >= z.hr_max * 0.85 && meanHr >= z.hr_max * 0.8;

    const effectiveMinDur = isHighIntensitySprint ? sprintMinDurSec : minDurSec;
    if (span.durSec < effectiveMinDur) continue;

    // On pure strength/hypertrophy plans, require genuine Z4+ excursion to avoid moderate Zone-3 leg superset FPs
    if (pureStrengthGuard && peakHr < z.hr_max * 0.8 && spanZ4Z5Sec < 120) continue;

    // Reject noisy spans that are mostly valleys or barely above baseline
    // (allow 1:1 work:rest interval density >= 0.40 when interval peaks clearly enter Z4-Z5, or when bridging planned 2:30-3:00 rest)
    const allowValleyFloor = isHighIntensityInterval || isPlannedRestInterval;
    if (activeRatio < (allowValleyFloor ? 0.4 : 0.6)) continue;
    if (elevAboveBaseline < (pureStrengthGuard ? 20 : 13)) continue;
    const minFloorElev = pureStrengthGuard ? 14 : allowValleyFloor ? 0 : 7;
    if (floorAboveBaseline < minFloorElev) continue;

    const durMin = span.durSec / 60;
    // Base physiological score
    let score =
      elevAboveBaseline * 1.4 +
      Math.max(0, floorAboveBaseline) * 1.1 +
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
      // Check timestamp anchor for this block (apply at most once per block)
      for (const anc of anchors) {
        if (anc.block_key === blk.block_key) {
          // Check-off usually happens right after finishing the conditioning block (0..8m after endSec)
          const endDiffMin = (anc.offset_sec - span.endSec) / 60;
          if (endDiffMin >= -2 && endDiffMin <= 10) {
            bBoost += 24;
            break;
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
  const existingNonMetcon = Array.isArray(hrSession && hrSession.segments)
    ? hrSession.segments.filter((s) => s && s.kind !== "metcon")
    : [];
  const step = Math.max(1, Number((hrSession && hrSession.sample_step_sec) || DEFAULT_SAMPLE_STEP_SEC));
  const samples = Array.isArray(hrSession && hrSession.hr_samples) ? hrSession.hr_samples : [];
  const totalSec = samples.length > 0 ? samples.length * step : Math.max(0, Number((hrSession && hrSession.duration_sec) || 0));
  if (totalSec <= 0) {
    return existingNonMetcon;
  }

  const minDur = Math.min(60, totalSec);
  const rawStart = Math.round(Number(startMin || 0) * 60);
  const startSec = Math.max(0, Math.min(rawStart, Math.max(0, totalSec - minDur)));
  const rawEnd = Math.round(Number(endMin || 0) * 60);
  const endSec = Math.max(startSec + minDur, Math.min(rawEnd, totalSec));
  const stats = computeSegmentStats(hrSession, startSec, endSec, hrZones);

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
