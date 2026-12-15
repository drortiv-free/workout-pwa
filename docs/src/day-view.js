import { localDateIso } from "./store.js";
import { blockLogKey } from "./logging.js";

/**
 * Determine which day_key should be displayed when opening the app:
 * 1. Honor an explicit manual day selection made earlier on the same local calendar date.
 * 2. Otherwise match today's weekday (0=Sun..6=Sat) against each day's declared `weekdays[]`:
 *    a. an exact single-weekday slot (`weekdays: [dow]`) wins outright;
 *    b. then the first flexible multi-weekday slot covering today that is not yet core-complete
 *       (so a Tue/Wed slot already finished on Tuesday doesn't reopen on Wednesday when another
 *       incomplete slot also covers Wednesday);
 *    c. then the first slot of any kind covering today (same order inferWorkoutDayMatch uses).
 * 3. Otherwise pick the first incomplete day (ideal for sequential non-weekday splits).
 * 4. Fallback to the first day in the week.
 */
export function resolveDefaultDayKey(weekObj, logsByKey = {}, dayOverride = null, now = new Date()) {
  const days = (weekObj && Array.isArray(weekObj.days) ? weekObj.days : []);
  if (!days.length) return null;

  const todayIso = localDateIso(now);
  if (
    dayOverride &&
    dayOverride.dateIso === todayIso &&
    days.some((d) => d.day_key === dayOverride.dayKey)
  ) {
    return dayOverride.dayKey;
  }

  const dow = now.getDay();
  const coversToday = (d) => Array.isArray(d.weekdays) && d.weekdays.map(Number).includes(dow);
  const exactMatch = days.find(
    (d) => Array.isArray(d.weekdays) && d.weekdays.length === 1 && Number(d.weekdays[0]) === dow
  );
  if (exactMatch) {
    return exactMatch.day_key;
  }

  const flexIncomplete = days.find(
    (d) => coversToday(d) && !isDayCoreComplete(weekObj.week, d, logsByKey || {})
  );
  if (flexIncomplete) {
    return flexIncomplete.day_key;
  }

  const weekdayMatch = days.find(coversToday);
  if (weekdayMatch) {
    return weekdayMatch.day_key;
  }

  const firstIncomplete = days.find((d) => !isDayCoreComplete(weekObj.week, d, logsByKey || {}));
  if (firstIncomplete) {
    return firstIncomplete.day_key;
  }

  return days[0].day_key;
}

export function isDayCoreComplete(weekNum, dayObj, logsByKey = {}) {
  const blocks = Array.isArray(dayObj && dayObj.blocks) ? dayObj.blocks : [];
  const coreBlocks = blocks.filter((b) => String(b.tag || "CORE").toUpperCase() !== "OPT");
  const target = coreBlocks.length ? coreBlocks : blocks;
  if (!target.length) return false;
  return target.every((blk) => {
    const rec = logsByKey[blockLogKey(weekNum, dayObj.day_key, blk.block_key)];
    return Boolean(rec && rec.done === true);
  });
}

export function computeDayKpi(weekNum, dayObj, logsByKey = {}, { expressMode = false } = {}) {
  const blocks = Array.isArray(dayObj && dayObj.blocks) ? dayObj.blocks : [];
  let total = 0;
  let done = 0;
  let coreTotal = 0;
  let coreDone = 0;

  for (const blk of blocks) {
    const isOpt = String(blk.tag || "CORE").toUpperCase() === "OPT";
    const isDone = Boolean(
      logsByKey[blockLogKey(weekNum, dayObj.day_key, blk.block_key)]?.done === true
    );
    if (!isOpt) {
      coreTotal += 1;
      if (isDone) coreDone += 1;
    }
    if (!expressMode || !isOpt) {
      total += 1;
      if (isDone) done += 1;
    }
  }

  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return { total, done, coreTotal, coreDone, pct };
}

export function shouldShowExpressToggle(weekObj) {
  const days = Array.isArray(weekObj && weekObj.days) ? weekObj.days : [];
  return days.some(
    (d) =>
      Boolean(d.express_tip) ||
      (Array.isArray(d.blocks) && d.blocks.some((b) => String(b.tag || "").toUpperCase() === "OPT"))
  );
}

export function shouldShowAltToggle(meta, weekObj) {
  if (meta && meta.alt_mode && meta.alt_mode.enabled) return true;
  const days = Array.isArray(weekObj && weekObj.days) ? weekObj.days : [];
  return days.some(
    (d) =>
      Array.isArray(d.blocks) &&
      d.blocks.some(
        (b) =>
          Boolean(b.alt_swap) ||
          (Array.isArray(b.items) && b.items.some((it) => Boolean(it.alt_swap)))
      )
  );
}

export const DEFAULT_PCT_STEPS = [0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95, 1.0];

export function computeBenchmarkPercentages(benchmark, steps = DEFAULT_PCT_STEPS) {
  const wm = Number(benchmark && benchmark.working_max);
  const step = benchmark && benchmark.round_step ? Number(benchmark.round_step) : null;
  if (!Number.isFinite(wm) || wm <= 0 || !step || !Number.isFinite(step)) {
    return [];
  }
  return steps.map((pct) => {
    const raw = wm * pct;
    const rounded = Math.round(raw / step) * step;
    const formatted = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace(/\.0$/, "");
    return {
      pct: Math.round(pct * 100),
      value: rounded,
      label: formatted,
    };
  });
}

/**
 * Group items within a block so consecutive wave items render under one header.
 */
export function groupBlockItems(items) {
  const groups = [];
  let i = 0;
  const list = Array.isArray(items) ? items : [];
  while (i < list.length) {
    const it = list[i];
    if (it.wave_group) {
      const wg = it.wave_group;
      const members = [it];
      let j = i + 1;
      while (j < list.length && list[j].wave_group === wg) {
        members.push(list[j]);
        j += 1;
      }
      groups.push({ type: "wave", wave_group: wg, items: members });
      i = j;
    } else {
      groups.push({ type: "single", items: [it] });
      i += 1;
    }
  }
  return groups;
}

const SKIP_INLINE_LOADS = new Set([
  "",
  "bw / bar",
  "bw/bar",
  "bw / erg",
  "bw/erg",
  "bw/erg/kb",
  "bw / erg/kb",
  "class",
  "bw/band",
  "bw / band",
  "band / bw",
  "band/bw",
  "bw/2-4",
  "bw/8-12",
  "bw/2–4",
  "bw/8–12",
]);

const META_DETAIL_PATTERNS = [
  /^(?:meso\s+\d+\s+)?fbb\s+track\b/i,
  /^express\s*:/i,
  /^progressed\s+from\b/i,
  /^calibrated\s+to\b/i,
  /^swapped\s+from\b/i,
  /^rotated\s+from\b/i,
  /^addresses\s+w\d+/i,
  /^superset\s+w\//i,
  /^giant-?set\b/i,
  /^priority\s+w\d+/i,
  /^stagger\s+step\b/i,
  /^replaces\b/i,
  /^direct\s+priority\b/i,
  /^distinct\s+vertical\b/i,
  /^status\s*:/i,
];

function cleanExplanationText(raw) {
  return String(raw || "")
    .replace(/;\s*status:\s*done\s*\|.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Split a full coaching explanation into:
 *  - `shortCue`: compact 1-line gym-floor cue (tempo, rest, key form/fallback)
 *  - `extraDetails`: meta/history/express notes tucked cleanly into the block-level Details drawer
 */
export function splitCueSummaryAndDetails(explanation) {
  const full = cleanExplanationText(explanation);
  if (!full) return { shortCue: "", extraDetails: "" };

  const tokens = full
    .split(/\s*(?:·|;)\s*/)
    .map((t) => t.trim())
    .filter(Boolean);

  if (tokens.length <= 1) {
    return { shortCue: full, extraDetails: "" };
  }

  const keep = [];
  const restTokens = [];
  const extra = [];
  for (const tok of tokens) {
    if (META_DETAIL_PATTERNS.some((re) => re.test(tok))) {
      extra.push(tok);
    } else if (/^rest\b/i.test(tok) || /^e\d/i.test(tok)) {
      restTokens.push(tok);
    } else {
      keep.push(tok);
    }
  }

  // Keep the visible line concise (1 line on mobile), ALWAYS preserving Rest/tempo essentials
  const visible = [];
  let charBudget = 0;
  const prioritized = [...keep.slice(0, 2), ...restTokens, ...keep.slice(2)];
  for (const tok of prioritized) {
    const nextLen = charBudget + (visible.length ? 3 : 0) + tok.length;
    const isRest = /^rest\b/i.test(tok) || /^e\d/i.test(tok);
    if (visible.length === 0 || (visible.length < 3 && nextLen <= 92) || (isRest && nextLen <= 105)) {
      visible.push(tok);
      charBudget = nextLen;
    } else {
      extra.push(tok);
    }
  }

  return {
    shortCue: visible.join(" · "),
    extraDetails: extra.join(" · "),
  };
}

/**
 * Format an exercise item into scannable visual hierarchy:
 *  - optional `condition` (small eyebrow above exercise name)
 *  - bold `name` + inline `rxInline` (`sets×reps @ weight`) + compact `rpeLabel`
 *  - `shortCue` (1-line small muted gym cue) + `extraDetails` (for block-level Details drawer)
 * Supports both explicit PlanBundle fields (`condition`, `clean_name`, `rx_line`, `explanation`)
 * and legacy PlanBundle items (`display_lines`, `sets`, `reps`, `target_load`, `cues`, `rest`).
 */
export function formatExerciseDisplay(item, meta = {}) {
  const unit = String((meta && meta.unit) || "kg").trim();
  const effortLabel = String((meta && meta.effort_label) || "RPE").trim();
  const lines = Array.isArray(item && item.display_lines) && item.display_lines.length
    ? item.display_lines.map((l) => String(l || "").trim()).filter(Boolean)
    : [String((item && (item.display_title || item.exercise)) || "").trim()].filter(Boolean);

  const isBulletFlow = lines.length > 1 || (lines.length === 1 && lines[0].startsWith("•"));

  // Extract condition & body from explicit fields or legacy "Cond: ... | ..." cue prefix
  let condition = String((item && item.condition) || "").trim();
  let rawExpl = String((item && item.explanation) || "").trim();
  if (!rawExpl) {
    const rawCues = String((item && item.cues) || "").trim();
    const mCond = rawCues.match(/^\s*Cond:\s*(.+?)\s*\|\s*(.*)$/i);
    if (mCond) {
      if (!condition) condition = mCond[1].trim();
      rawExpl = mCond[2].trim();
    } else {
      rawExpl = rawCues;
    }
    const rest = String((item && item.rest) || "").trim();
    if (
      rest &&
      !/^(0s?|none|-|class|emom)$/i.test(rest) &&
      !rawExpl.toLowerCase().includes(rest.toLowerCase()) &&
      !rawExpl.toLowerCase().includes("rest")
    ) {
      const restTxt = /^\d/.test(rest) ? `Rest ${rest}` : rest;
      rawExpl = rawExpl ? `${rawExpl} · ${restTxt}` : restTxt;
    }
  }
  const explanation = cleanExplanationText(rawExpl);
  const { shortCue, extraDetails } = splitCueSummaryAndDetails(explanation);

  // Clean exercise name (strips trailing '· Rest ...' / '· E2MOM' clutter)
  let name = String((item && item.clean_name) || "").trim();
  if (!name) {
    const first = lines[0] || String((item && item.exercise) || "").trim();
    name = first.replace(/\s*·\s*(?:Rest\b.*|E\d.*|EMOM|Class pace|inside .*)$/i, "").trim();
  }

  // Crisp inline 'sets×reps @ weight'
  let rxInline = String((item && item.rx_line) || "").trim();
  if (!rxInline) {
    const setsStr = item && item.sets !== "" && item.sets !== null && item.sets !== undefined
      ? String(item.sets).trim()
      : "";
    const repsStr = String((item && item.reps) || "").trim();
    let sr = "";
    if (setsStr && repsStr) {
      sr = setsStr === "1" && (repsStr.includes(":") || /cap/i.test(repsStr))
        ? repsStr
        : `${setsStr}×${repsStr}`;
    } else if (repsStr) {
      sr = repsStr;
    }
    const loadRaw = String((item && item.target_load) || "").trim();
    let loadDisp = loadRaw;
    if (loadRaw && /^[+-]?\d/.test(loadRaw)) {
      if (/\/(hand|side|arm)\b/i.test(loadRaw) && !/(kg|lb)/i.test(loadRaw)) {
        loadDisp = loadRaw.replace(/\/(hand|side|arm)\b/i, ` ${unit}/$1`);
      } else if (!/(kg|lb|%|cal|\bm\b|\bs\b|min|\/)/i.test(loadRaw)) {
        loadDisp = `${loadRaw} ${unit}`;
      }
    }
    const skipLoad = SKIP_INLINE_LOADS.has(loadDisp.toLowerCase());
    if (sr && loadDisp && !skipLoad) {
      rxInline = `${sr} @ ${loadDisp}`;
    } else if (sr) {
      rxInline = sr;
    } else {
      rxInline = loadDisp;
    }
  }

  const eff = String((item && item.target_effort) || "").trim();
  const rpeLabel = eff ? `${effortLabel} ${eff}` : "";

  return {
    isBulletFlow,
    condition,
    name,
    rxInline,
    rpeLabel,
    explanation,
    shortCue,
    extraDetails,
    lines,
  };
}

/**
 * Classify a bullet line inside a multi-line flow/metcon/branch card so section
 * headers (e.g. "Branch A (...) — Title:" or "For Time (7:00 cap):") stand out cleanly.
 */
export function classifyDisplayBullet(line) {
  const s = String(line || "");
  const trimmed = s.trim();
  if (trimmed.startsWith("◦") || /^\s{2,}/.test(s)) {
    return { kind: "sub", text: trimmed.replace(/^◦\s*/, "") };
  }
  const body = trimmed.replace(/^•\s*/, "");
  // Branch / Option header with parenthetical condition + em-dash title
  const mBranch = body.match(/^(Branch\s+[A-Z0-9+]+|Option\s+\d+)\s*\(([^)]+)\)\s*[—–-]\s*(.+?):?$/i);
  if (mBranch) {
    return {
      kind: "branch",
      condition: `${mBranch[1]} · ${mBranch[2]}`,
      title: mBranch[3].trim(),
    };
  }
  if (body.endsWith(":")) {
    return { kind: "head", text: body.slice(0, -1).trim() };
  }
  return { kind: "item", text: body };
}
