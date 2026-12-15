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
 * Extract a clean default load for the one-tap "= Target" fill helper.
 * Examples: "58 (opt 60)" -> "58", "65–70" -> "65", "+15–20" -> "+15",
 *           "Bar+12.5" -> "Bar+12.5", "BW" -> "".
 */
export function extractTargetFillValue(targetLoad) {
  const s = String(targetLoad || "").trim();
  if (!s) return "";
  if (/^(bw|erg|band|class|light|mod|heavy)/i.test(s)) return "";
  const barPlus = s.match(/^bar\s*\+\s*(\d+(?:\.\d+)?)/i);
  if (barPlus) return `Bar+${barPlus[1]}`;
  const pair = s.match(/^\d+\s*[x×]\s*(\d+(?:\.\d+)?)/i);
  if (pair) return pair[1];
  const match = s.match(/^([+]?\d+(?:\.\d+)?)/);
  if (match) return match[1];
  return "";
}

/**
 * Determine optimal mobile keyboard mode, visual prefix/suffix, placeholder, and
 * one-tap fill behavior for an exercise's `actual_load` input:
 *  - "Bar+12.5" -> fixed visual prefix "Bar +", numeric decimal keypad, stores "Bar+12.5"
 *  - "+20–22.5" -> fixed visual prefix "+", numeric decimal keypad, stores "+20"
 *  - "72.5–75" / "20–22.5/hand" -> numeric decimal keypad, unit suffix ("kg" / "kg/hand")
 *  - "Mod (+1 pin)" / "BW" / "Band" -> full text keyboard (`inputmode="text"`)
 */
export function parseLoadInputConfig(targetLoad, unit = "kg") {
  const raw = String(targetLoad || "").trim();
  const cleanUnit = String(unit || "kg").trim();

  // "Bar+12.5" / "Bar + 10–12.5" -> put "Bar +" outside the box, keep fast decimal keypad
  const mBar = raw.match(/^bar\s*\+\s*(.+)$/i);
  if (mBar) {
    const rest = mBar[1].trim();
    const num = rest.match(/^(\d+(?:\.\d+)?)/);
    return {
      inputMode: "decimal",
      prefix: "Bar +",
      storePrefix: "Bar+",
      suffix: cleanUnit,
      placeholder: rest,
      fillDisplay: num ? num[1] : "",
      fillStore: num ? `Bar+${num[1]}` : "",
    };
  }

  // "+20–22.5" -> put "+" outside the box, keep fast decimal keypad (iOS decimal pad has no '+')
  const mPlus = raw.match(/^\+\s*(\d+(?:\.\d+)?.*)$/);
  if (mPlus) {
    const rest = mPlus[1].trim();
    const num = rest.match(/^(\d+(?:\.\d+)?)/);
    return {
      inputMode: "decimal",
      prefix: "+",
      storePrefix: "+",
      suffix: cleanUnit,
      placeholder: rest,
      fillDisplay: num ? num[1] : "",
      fillStore: num ? `+${num[1]}` : "",
    };
  }

  // Pair loads like "2x15" or "2×16–20" -> numeric keypad for per-hand load
  const mPair = raw.match(/^\d+\s*[x×]\s*(\d+(?:\.\d+)?.*)$/i);
  if (mPair) {
    const rest = mPair[1].trim();
    const num = rest.match(/^(\d+(?:\.\d+)?)/);
    return {
      inputMode: "decimal",
      prefix: "",
      storePrefix: "",
      suffix: `${cleanUnit}/hand`,
      placeholder: rest,
      fillDisplay: num ? num[1] : "",
      fillStore: num ? num[1] : "",
    };
  }

  // Pure numeric / range loads like "72.5–75", "85–87.5", "20–22.5/hand", "60 (50 scale)"
  const mNum = raw.match(/^(\d+(?:\.\d+)?)/);
  if (mNum) {
    const perMatch = raw.match(/\/(hand|side|arm)\b/i);
    const suffix = perMatch ? `${cleanUnit}/${perMatch[1].toLowerCase()}` : cleanUnit;
    const cleanPlaceholder = raw.replace(/\/(hand|side|arm)\b/i, "").trim();
    return {
      inputMode: "decimal",
      prefix: "",
      storePrefix: "",
      suffix,
      placeholder: cleanPlaceholder || cleanUnit,
      fillDisplay: mNum[1],
      fillStore: mNum[1],
    };
  }

  // Non-numeric / text loads ("Mod (+1 pin)", "Light–Mod", "BW", "Band", "BW/Erg", etc.) -> full text keyboard!
  return {
    inputMode: "text",
    prefix: "",
    storePrefix: "",
    suffix: "",
    placeholder: raw || cleanUnit,
    fillDisplay: "",
    fillStore: "",
  };
}

/**
 * Strip a fixed visual storePrefix (e.g. "Bar+" or "+") when populating the input box.
 */
export function displayLoadInputValue(storedValue, storePrefix = "") {
  const val = String(storedValue ?? "").trim();
  if (!val || !storePrefix) return val;
  if (storePrefix === "Bar+") {
    return val.replace(/^bar\s*\+\s*/i, "");
  }
  if (storePrefix === "+") {
    return val.replace(/^\+\s*/, "");
  }
  return val;
}

/**
 * Re-attach a fixed storePrefix (e.g. "Bar+" or "+") when persisting typed input,
 * while keeping empty input strictly empty ("").
 */
export function formatStoredLoad(typedValue, storePrefix = "") {
  const val = String(typedValue ?? "").trim();
  if (!val) return "";
  if (!storePrefix) return val;
  if (storePrefix === "Bar+") {
    if (/^bar\s*\+/i.test(val)) return val.replace(/^bar\s*\+\s*/i, "Bar+");
    return `Bar+${val}`;
  }
  if (storePrefix === "+") {
    return val.startsWith("+") ? val : `+${val}`;
  }
  return val;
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
