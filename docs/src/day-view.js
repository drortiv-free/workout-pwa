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
