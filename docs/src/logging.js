/**
 * Pure gym-floor logging, check-in readiness evaluation, and quick-tag helpers.
 */

export function blockLogKey(weekNum, dayKey, blockKey) {
  return `W${weekNum}|${dayKey}|block|${blockKey}`;
}

export function exerciseLogKey(weekNum, dayKey, blockKey, rowIdx) {
  return `W${weekNum}|${dayKey}|ex|${blockKey}|${rowIdx}`;
}

export function checkinLogKey(weekNum, dayKey) {
  return `W${weekNum}|${dayKey}|checkin`;
}

export function buildModeFlags({ expressMode = false, altMode = false } = {}) {
  const flags = [];
  if (expressMode) flags.push("express");
  if (altMode) flags.push("alt_swap");
  return flags.join(",");
}

export function buildBlockLogRecord({
  week,
  dayKey,
  blockKey,
  blockTitle,
  done,
  visualRow = null,
  visualTab = "",
  expressMode = false,
  altMode = false,
}) {
  return {
    log_key: blockLogKey(week, dayKey, blockKey),
    week: Number(week),
    day_key: String(dayKey),
    record_type: "block",
    block_key: String(blockKey),
    exercise: String(blockTitle || ""),
    done: Boolean(done),
    actual_load: "",
    actual_effort: "",
    notes: "",
    day_status: "",
    metrics: {},
    feeling: null,
    mode_flags: buildModeFlags({ expressMode, altMode }),
    visual_row: visualRow || undefined,
    visual_tab: visualTab || undefined,
  };
}

export function buildExerciseLogRecord({
  week,
  dayKey,
  blockKey,
  rowIdx,
  exercise,
  actualLoad = "",
  actualEffort = "",
  notes = "",
  visualRow = null,
  visualNotesRow = null,
  visualTab = "",
  expressMode = false,
  altMode = false,
}) {
  return {
    log_key: exerciseLogKey(week, dayKey, blockKey, rowIdx),
    week: Number(week),
    day_key: String(dayKey),
    record_type: "exercise",
    block_key: String(blockKey),
    exercise: String(exercise || ""),
    done: null,
    actual_load: String(actualLoad ?? ""),
    actual_effort: String(actualEffort ?? ""),
    notes: String(notes ?? ""),
    day_status: "",
    metrics: {},
    feeling: null,
    mode_flags: buildModeFlags({ expressMode, altMode }),
    visual_row: visualRow || undefined,
    visual_notes_row: visualNotesRow || visualRow || undefined,
    visual_tab: visualTab || undefined,
  };
}

/**
 * Build a Daily Check-In LogRecord strictly omitting blank/null metrics
 * so unlogged scores stay UNKNOWN rather than being coerced to 0 (GREEN).
 */
export function buildCheckinLogRecord({
  week,
  dayKey,
  dayStatus = "",
  metrics = {},
  feeling = null,
  notes = "",
  visualRow = null,
  visualTab = "",
  expressMode = false,
  altMode = false,
}) {
  const cleanMetrics = {};
  if (metrics && typeof metrics === "object") {
    for (const [k, v] of Object.entries(metrics)) {
      if (v !== "" && v !== null && v !== undefined && Number.isFinite(Number(v))) {
        cleanMetrics[k] = Number(v);
      }
    }
  }
  const cleanFeeling =
    feeling !== "" && feeling !== null && feeling !== undefined && Number.isFinite(Number(feeling))
      ? Number(feeling)
      : null;

  return {
    log_key: checkinLogKey(week, dayKey),
    week: Number(week),
    day_key: String(dayKey),
    record_type: "checkin",
    block_key: "",
    exercise: "",
    done: null,
    actual_load: "",
    actual_effort: "",
    notes: String(notes ?? ""),
    day_status: String(dayStatus || ""),
    metrics: cleanMetrics,
    feeling: cleanFeeling,
    mode_flags: buildModeFlags({ expressMode, altMode }),
    visual_row: visualRow || undefined,
    visual_tab: visualTab || undefined,
  };
}

/**
 * Compute readiness badge dynamically from checkin_schema thresholds.
 * Unlogged metrics remain UNKNOWN (never coerced to GREEN).
 */
export function computeReadinessBadge(metricsMap, checkinSchema) {
  const defs = (checkinSchema && Array.isArray(checkinSchema.metrics) ? checkinSchema.metrics : []).filter(
    (m) => m.amber_at !== undefined || m.red_at !== undefined
  );
  if (!defs.length) {
    return { level: "unknown", label: "Check-In" };
  }

  let hasAnyScore = false;
  let maxLevel = "green";

  for (const def of defs) {
    const raw = metricsMap ? metricsMap[def.key] : undefined;
    if (raw === undefined || raw === null || raw === "") continue;
    const val = Number(raw);
    if (!Number.isFinite(val)) continue;
    hasAnyScore = true;

    if (def.red_at !== undefined && val >= Number(def.red_at)) {
      return { level: "red", label: "RED" };
    }
    if (def.amber_at !== undefined && val >= Number(def.amber_at)) {
      maxLevel = "amber";
    }
  }

  if (!hasAnyScore) {
    return { level: "unknown", label: "Unlogged" };
  }
  return maxLevel === "amber"
    ? { level: "amber", label: "AMBER" }
    : { level: "green", label: "GREEN" };
}

/**
 * Extract a clean numeric default load for the one-tap "= Target" fill helper.
 * Examples: "58 (opt 60)" -> "58", "65–70" -> "65", "+15–20" -> "+15", "BW" -> "".
 */
export function extractTargetFillValue(targetLoad) {
  const s = String(targetLoad || "").trim();
  if (!s) return "";
  if (/^(bw|erg|band|class|light|mod|heavy)/i.test(s)) return "";
  const pair = s.match(/^\d+\s*[x×]\s*(\d+(?:\.\d+)?)/i);
  if (pair) return pair[1];
  const match = s.match(/^([+]?\d+(?:\.\d+)?)/);
  if (match) return match[1];
  return "";
}

/**
 * Append a quick-tag token cleanly into multi-line session notes without duplicating.
 * Dedupe matches whole tokens only: the tag must be bounded by start/end of notes or a
 * separator (whitespace, `|`, `,`, `;`), so "OH" is still appended when only "OHP" exists.
 */
export function hasQuickTagToken(currentNotes, tagText) {
  const tag = String(tagText || "").trim();
  if (!tag) return false;
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s|,;])${escaped}(?=$|[\\s|,;])`).test(String(currentNotes || ""));
}

export function appendQuickTag(currentNotes, tagText) {
  const tag = String(tagText || "").trim();
  if (!tag) return String(currentNotes || "");
  const cur = String(currentNotes || "");
  if (hasQuickTagToken(cur, tag)) return cur;
  if (!cur.trim()) return tag;
  const sep = cur.endsWith("\n") || cur.endsWith(" ") ? "" : " | ";
  return cur + sep + tag;
}
