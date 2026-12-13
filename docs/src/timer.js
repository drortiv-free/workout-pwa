/**
 * Wall-clock (Date.now()) Workout Timer engine supporting Rest, EMOM, Multi-Phase
 * Work/Rest Intervals, AMRAP, and For-Time (count-up with optional cap).
 * Immune to iOS background/screen-lock setInterval throttling, and includes pure
 * workout-to-timer preset derivation from canonical PlanBundle v1.0 blocks.
 */

export function formatClock(ms) {
  const clamped = Math.max(0, Math.ceil(ms / 1000));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function formatClockUp(ms) {
  const clamped = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function formatCompactSec(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  if (s === 90) return "90s";
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

function formatRatioPart(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

/**
 * Build an alternating Work/Rest phase schedule (omitting trailing dead rest by default).
 */
export function buildWorkRestPhases(rounds, workSec, restSec, { restAfterLast = false } = {}) {
  const rCount = Math.max(1, Math.round(Number(rounds) || 1));
  const wSec = Math.max(5, Math.round(Number(workSec) || 30));
  const rSec = Math.max(0, Math.round(Number(restSec) || 0));
  const phases = [];
  for (let r = 1; r <= rCount; r++) {
    phases.push({ kind: "work", durationSec: wSec, round: r, totalRounds: rCount, label: "WORK" });
    if (rSec > 0 && (r < rCount || restAfterLast)) {
      phases.push({ kind: "rest", durationSec: rSec, round: r, totalRounds: rCount, label: "REST" });
    }
  }
  return phases;
}

/**
 * Build a variable-duration Pyramid / Escalating Work/Rest phase schedule.
 */
export function buildPyramidPhases(workSecList, restSec) {
  const valid = (Array.isArray(workSecList) ? workSecList : [])
    .map((v) => Math.round(Number(v) || 0))
    .filter((v) => v >= 5);
  const rSec = Math.max(0, Math.round(Number(restSec) || 0));
  const totalRounds = valid.length;
  const phases = [];
  for (let i = 0; i < totalRounds; i++) {
    phases.push({ kind: "work", durationSec: valid[i], round: i + 1, totalRounds, label: "WORK" });
    if (rSec > 0 && i < totalRounds - 1) {
      phases.push({ kind: "rest", durationSec: rSec, round: i + 1, totalRounds, label: "REST" });
    }
  }
  return phases;
}

/**
 * Build a multi-block short-interval schedule (e.g. 2 Blocks x 6 x 0:40/0:20 with 2:00 between blocks).
 */
export function buildMultiBlockPhases(blocks, roundsPerBlock, workSec, intraRestSec, interBlockRestSec) {
  const bCount = Math.max(1, Math.round(Number(blocks) || 1));
  const rPerBlock = Math.max(1, Math.round(Number(roundsPerBlock) || 1));
  const wSec = Math.max(5, Math.round(Number(workSec) || 30));
  const intraSec = Math.max(0, Math.round(Number(intraRestSec) || 0));
  const interSec = Math.max(0, Math.round(Number(interBlockRestSec) || 0));
  const totalRounds = bCount * rPerBlock;
  const phases = [];
  let globalRd = 0;
  for (let b = 1; b <= bCount; b++) {
    for (let r = 1; r <= rPerBlock; r++) {
      globalRd += 1;
      phases.push({
        kind: "work",
        durationSec: wSec,
        round: globalRd,
        totalRounds,
        label: `WORK · Blk ${b}/${bCount}`,
      });
      if (r < rPerBlock && intraSec > 0) {
        phases.push({
          kind: "rest",
          durationSec: intraSec,
          round: globalRd,
          totalRounds,
          label: `EASY · Blk ${b}/${bCount}`,
        });
      }
    }
    if (b < bCount && interSec > 0) {
      phases.push({
        kind: "rest",
        durationSec: interSec,
        round: globalRd,
        totalRounds,
        label: `BLOCK REST`,
      });
    }
  }
  return phases;
}

/**
 * Build a Fight Gone Style multi-station round schedule (e.g. 3 rounds x 5 x 1:00 stations + 1:00 rest).
 */
export function buildFightGonePhases(rounds, stationsPerRound = 5, stationSec = 60, restBetweenSec = 60) {
  const rCount = Math.max(1, Math.round(Number(rounds) || 3));
  const sCount = Math.max(2, Math.round(Number(stationsPerRound) || 5));
  const wSec = Math.max(15, Math.round(Number(stationSec) || 60));
  const rSec = Math.max(0, Math.round(Number(restBetweenSec) || 60));
  const phases = [];
  for (let r = 1; r <= rCount; r++) {
    for (let s = 1; s <= sCount; s++) {
      phases.push({
        kind: "work",
        durationSec: wSec,
        round: r,
        totalRounds: rCount,
        label: `Station ${s}/${sCount}`,
      });
    }
    if (r < rCount && rSec > 0) {
      phases.push({
        kind: "rest",
        durationSec: rSec,
        round: r,
        totalRounds: rCount,
        label: "ROUND REST",
      });
    }
  }
  return phases;
}

function sumPhasesSec(phases) {
  return (Array.isArray(phases) ? phases : []).reduce((acc, p) => acc + Math.max(0, Number(p.durationSec || 0)), 0);
}

function makeIntervalPreset(id, label, phases, extra = {}) {
  const totalSec = sumPhasesSec(phases);
  return {
    id,
    mode: "interval",
    label,
    totalSec,
    intervalSec: phases[0] ? phases[0].durationSec : 60,
    phases,
    ...extra,
  };
}

export const TIMER_PRESETS = {
  rest: [
    { id: "r45", mode: "rest", label: "45s", totalSec: 45, intervalSec: 45 },
    { id: "r60", mode: "rest", label: "60s", totalSec: 60, intervalSec: 60 },
    { id: "r90", mode: "rest", label: "90s", totalSec: 90, intervalSec: 90 },
    { id: "r120", mode: "rest", label: "2:00", totalSec: 120, intervalSec: 120 },
    { id: "r150", mode: "rest", label: "2:30", totalSec: 150, intervalSec: 150 },
    { id: "r180", mode: "rest", label: "3:00", totalSec: 180, intervalSec: 180 },
  ],
  emom: [
    { id: "e12", mode: "emom", label: "EMOM 12m", totalSec: 720, intervalSec: 60 },
    { id: "e16", mode: "emom", label: "EMOM 16m", totalSec: 960, intervalSec: 60 },
    { id: "e2_14", mode: "emom", label: "E2MOM ×7", totalSec: 840, intervalSec: 120 },
    { id: "e230_5", mode: "emom", label: "E2:30 ×5", totalSec: 750, intervalSec: 150 },
    { id: "e3_4", mode: "emom", label: "E3MOM ×4", totalSec: 720, intervalSec: 180 },
    { id: "e4_4", mode: "emom", label: "E4MOM ×4", totalSec: 960, intervalSec: 240 },
  ],
  interval: [
    makeIntervalPreset("iv_90_45", "4× 1:30/0:45", buildWorkRestPhases(4, 90, 45)),
    makeIntervalPreset("iv_120_60", "4× 2:00/1:00", buildWorkRestPhases(4, 120, 60)),
    makeIntervalPreset("iv_240_90", "3× 4:00/1:30", buildWorkRestPhases(3, 240, 90)),
    makeIntervalPreset("iv_420_180", "2× 7:00/3:00", buildWorkRestPhases(2, 420, 180)),
    makeIntervalPreset("iv_40_20", "6× 40/20", buildWorkRestPhases(6, 40, 20)),
    makeIntervalPreset("iv_tabata", "Tabata 20/10", buildWorkRestPhases(8, 20, 10)),
  ],
  amrap: [
    { id: "a5", mode: "amrap", label: "5:00", totalSec: 300, intervalSec: 300 },
    { id: "a8", mode: "amrap", label: "8:00", totalSec: 480, intervalSec: 480 },
    { id: "a10", mode: "amrap", label: "10:00", totalSec: 600, intervalSec: 600 },
    { id: "a12", mode: "amrap", label: "12:00", totalSec: 720, intervalSec: 720 },
    { id: "a15", mode: "amrap", label: "15:00", totalSec: 900, intervalSec: 900 },
    { id: "a20", mode: "amrap", label: "20:00", totalSec: 1200, intervalSec: 1200 },
  ],
  for_time: [
    { id: "ft_open", mode: "for_time", label: "Stopwatch", totalSec: 0, intervalSec: 0, capSec: null },
    { id: "ft_8", mode: "for_time", label: "8:00 Cap", totalSec: 480, intervalSec: 480, capSec: 480 },
    { id: "ft_10", mode: "for_time", label: "10:00 Cap", totalSec: 600, intervalSec: 600, capSec: 600 },
    { id: "ft_12", mode: "for_time", label: "12:00 Cap", totalSec: 720, intervalSec: 720, capSec: 720 },
    { id: "ft_15", mode: "for_time", label: "15:00 Cap", totalSec: 900, intervalSec: 900, capSec: 900 },
    { id: "ft_20", mode: "for_time", label: "20:00 Cap", totalSec: 1200, intervalSec: 1200, capSec: 1200 },
  ],
};

/* ---------------- Workout-to-Timer Preset Derivation ---------------- */

const SKIP_TIMER_BLOCK_RE = /\b(warm[\s-]*up|morning\s+flow|pre[\s-]*class|cool[\s-]*down|mobility|wl\s+group\s+class)\b/i;

function parseClockTokenSec(token) {
  const s = String(token || "").trim();
  if (!s) return null;
  const mmss = s.match(/^(\d{1,2}):([0-5]\d)$/);
  if (mmss) {
    return parseInt(mmss[1], 10) * 60 + parseInt(mmss[2], 10);
  }
  const unit = s.match(/^(\d{1,3}(?:\.\d+)?)\s*(s|sec|secs|m|min|mins|minute|minutes)$/i);
  if (unit) {
    const val = Number(unit[1]);
    if (!Number.isFinite(val)) return null;
    return unit[2].toLowerCase().startsWith("s") ? Math.round(val) : Math.round(val * 60);
  }
  return null;
}

function parseUpperRestSec(restStr) {
  const raw = String(restStr || "").trim();
  if (!raw || /\b(inside|class|after|none)\b/i.test(raw)) return null;
  const leading = raw.split("(")[0].trim();
  if (!leading || /^0s?$/i.test(leading)) return null;

  // Range like "60-75s", "30-40s", "90s-2:00", "2:00-2:30"
  const rangeMatch = leading.match(
    /^(\d{1,3}(?::[0-5]\d|\s*(?:s|sec|secs|m|min|mins))?)\s*[-–]\s*(\d{1,3}(?::[0-5]\d|\s*(?:s|sec|secs|m|min|mins)))$/i
  );
  if (rangeMatch) {
    const hi = parseClockTokenSec(rangeMatch[2]);
    if (hi !== null && hi >= 20 && hi <= 600) return hi;
  }

  const single = parseClockTokenSec(leading);
  if (single !== null && single >= 20 && single <= 600) return single;
  return null;
}

function parseEmomIntervalSec(text) {
  const s = String(text || "");
  const exactColon = s.match(/\be(\d{1,2}):([0-5]\d)(?:mom)?\b/i);
  if (exactColon) {
    return parseInt(exactColon[1], 10) * 60 + parseInt(exactColon[2], 10);
  }
  const everyColon = s.match(/\bevery\s+(\d{1,2}):([0-5]\d)\b/i);
  if (everyColon) {
    return parseInt(everyColon[1], 10) * 60 + parseInt(everyColon[2], 10);
  }
  const eNum = s.match(/\be([2-9])mom\b/i);
  if (eNum) {
    return parseInt(eNum[1], 10) * 60;
  }
  if (/\bemom\b/i.test(s)) {
    return 60;
  }
  return null;
}

function parseTotalClockSec(text) {
  const raw = String(text || "");
  if (!raw) return null;
  const s = raw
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
    .replace(/\b\d{1,2}\s*[x×]\s*\d{1,2}(?::\d{2}|\s*(?:m|min|mins))\b/gi, " ");

  // Explicit cap / clock / = MM:SS
  const explicit = s.match(
    /(?:=\s*~?\s*(\d{1,2}):([0-5]\d)\b|\b(\d{1,2}):([0-5]\d)(?!\s*(?:am|pm|\/)\b)\s*(?:clock|cap|emom|amrap|for\s+time|continuous)\b)/i
  );
  if (explicit) {
    const mins = parseInt(explicit[1] ?? explicit[3], 10);
    const secs = parseInt(explicit[2] ?? explicit[4], 10);
    const total = mins * 60 + secs;
    if (total >= 180 && total <= 3600) return total;
  }

  // Bare MM:00 (not 10:00 AM)
  const bareColon = s.match(/\b(\d{1,2}):([0-5]\d)(?!\s*(?:am|pm|\/)\b)/i);
  if (bareColon) {
    const mins = parseInt(bareColon[1], 10);
    const secs = parseInt(bareColon[2], 10);
    const total = mins * 60 + secs;
    if (total >= 180 && total <= 3600 && (secs === 0 || /\bcap\b/i.test(s))) return total;
  }

  // Parenthetical "(16m)" or "(15 min)"
  const paren = s.match(/\((\d{1,2})\s*(?:m|min|mins)\)/i);
  if (paren) {
    const mins = parseInt(paren[1], 10);
    if (mins >= 3 && mins <= 60) return mins * 60;
  }

  // "16m AMRAP" / "EMOM 16" / "12 min AMRAP"
  const compact = s.match(/\b(\d{1,2})\s*m\s+(?:emom|e[2-9]mom|amrap|for\s+time|metcon|cap|clock|ladder)\b/i);
  if (compact) {
    const mins = parseInt(compact[1], 10);
    if (mins >= 3 && mins <= 60) return mins * 60;
  }
  const suffix = s.match(/\b(?:emom|amrap|ladder)\s+(\d{1,2})\b/i);
  if (suffix) {
    const mins = parseInt(suffix[1], 10);
    if (mins >= 3 && mins <= 60) return mins * 60;
  }
  const inline = s.match(/\b(\d{1,2})[\s-]*(?:min|mins|minute|minutes)\b/i);
  if (inline) {
    const mins = parseInt(inline[1], 10);
    if (mins >= 3 && mins <= 60) return mins * 60;
  }
  return null;
}

function sumBlockItemSets(items) {
  let total = 0;
  for (const it of Array.isArray(items) ? items : []) {
    const n = Number(it && it.sets);
    if (Number.isFinite(n) && n > 0) total += Math.round(n);
  }
  return total;
}

function formatBlockPrefix(blockKey) {
  const k = String(blockKey || "").trim();
  if (!k) return "";
  return `B${k.toUpperCase()}`;
}

/**
 * Derive a ready-to-run timer preset from a canonical PlanBundle v1.0 block (or null if untimed).
 */
export function deriveBlockTimerPreset(blk) {
  if (!blk || typeof blk !== "object") return null;
  const blockKey = String(blk.block_key || "").trim();
  const title = String(blk.title || blk.raw_block || "").trim();
  const fmt = String(blk.format || "").toLowerCase();
  const items = Array.isArray(blk.items) ? blk.items : [];

  const itemBlob = items
    .map((it) => `${it.exercise || ""} ${it.display_title || ""} ${it.reps || ""}`)
    .join(" ");
  const restBlob = items.map((it) => String((it && it.rest) || "")).join(" ");
  const combined = `${title} ${itemBlob}`;

  if (SKIP_TIMER_BLOCK_RE.test(title) || SKIP_TIMER_BLOCK_RE.test(itemBlob)) {
    return null;
  }

  const baseMeta = {
    id: `blk:${blockKey || title.slice(0, 20)}`,
    sourceBlockKey: blockKey,
    shortPrefix: formatBlockPrefix(blockKey),
    blockTitle: title,
  };

  // 1. Multi-block short intervals (e.g. "2 Blocks (2:00 Rest between blocks): Each 6:00 block = 6 x (0:40 Hard / 0:20 Easy)")
  const multiBlockMatch = combined.match(
    /\b(\d{1,2})\s*blocks?\b[\s\S]{0,60}?\b(\d{1,2}:[0-5]\d)\s*rest\s+between[\s\S]{0,80}?\b(\d{1,2})\s*[x×]\s*\(\s*(\d{1,2}:[0-5]\d)\s*[^/)]*\/\s*(\d{1,2}:[0-5]\d)/i
  );
  if (multiBlockMatch) {
    const blocks = parseInt(multiBlockMatch[1], 10);
    const interRestSec = parseClockTokenSec(multiBlockMatch[2]);
    const rPerBlock = parseInt(multiBlockMatch[3], 10);
    const workSec = parseClockTokenSec(multiBlockMatch[4]);
    const intraRestSec = parseClockTokenSec(multiBlockMatch[5]);
    if (blocks >= 1 && rPerBlock >= 2 && workSec >= 10 && interRestSec !== null) {
      const phases = buildMultiBlockPhases(blocks, rPerBlock, workSec, intraRestSec || 0, interRestSec);
      const wLbl = workSec < 60 ? `${workSec}` : formatRatioPart(workSec);
      const rLbl = (intraRestSec || 0) < 60 ? `${intraRestSec || 0}` : formatRatioPart(intraRestSec || 0);
      return makeIntervalPreset(baseMeta.id, `${blocks}×${rPerBlock} ${wLbl}/${rLbl}`, phases, baseMeta);
    }
  }

  // 2. Pyramid / Escalating intervals (e.g. "1:00 - 2:00 - 3:00 - 2:00 - 1:00 ON / 1:00 Rest")
  const pyramidMatch = combined.match(
    /\b((?:\d{1,2}:[0-5]\d\s*[-–]\s*){2,}\d{1,2}:[0-5]\d)\s*(?:on|work)\s*(?:[/\-]|and)\s*(\d{1,2}:[0-5]\d|\d{1,2}\s*(?:m|min|mins|s|sec))\s*(?:off|rest)\b/i
  );
  if (pyramidMatch) {
    const workSecs = pyramidMatch[1]
      .split(/[-–]/)
      .map((t) => parseClockTokenSec(t))
      .filter((v) => v !== null && v >= 10);
    const restSec = parseClockTokenSec(pyramidMatch[2]);
    if (workSecs.length >= 3 && restSec !== null) {
      const phases = buildPyramidPhases(workSecs, restSec);
      const totMin = Math.round(sumPhasesSec(phases) / 60);
      return makeIntervalPreset(baseMeta.id, `Pyramid ${totMin}m`, phases, baseMeta);
    }
  }

  // 3. Fight Gone Style (e.g. "Fight Gone Smart: 3 Rounds (17:00 clock: 1:00 each station, 1:00 Rest between rounds)")
  if (/\bfight\s+gone\b/i.test(combined)) {
    const rdsMatch = combined.match(/\b(\d{1,2})\s*(?:rounds?|rds?)\b/i);
    const rounds = rdsMatch ? parseInt(rdsMatch[1], 10) : 3;
    const restMatch = combined.match(/\b(\d{1,2}:[0-5]\d)\s*rest\s+between\b/i);
    const restSec = (restMatch ? parseClockTokenSec(restMatch[1]) : 60) || 60;
    const minTokens = (combined.match(/\bMin\s+\d+\b/gi) || []).length;
    let stationCount = minTokens >= 3 ? Math.min(6, minTokens) : 5;
    if (minTokens < 3) {
      const explicitTotal = parseTotalClockSec(combined);
      if (explicitTotal && rounds >= 1) {
        const inferred = Math.round((explicitTotal - (rounds - 1) * restSec) / (rounds * 60));
        if (inferred >= 3 && inferred <= 6) stationCount = inferred;
      }
    }
    const phases = buildFightGonePhases(rounds, stationCount, 60, restSec);
    const totMin = Math.round(sumPhasesSec(phases) / 60);
    return makeIntervalPreset(baseMeta.id, `FGB ${totMin}m`, phases, baseMeta);
  }

  // 4. Work / Rest Intervals ("4 Rds (1:30 ON / 0:45 Rest)", "2 x (5:00 ON / 2:30 Rest)", "2:00 on / 2:00 off x5")
  // Strictly requires "ON" (not "~1:25 work / 0:35 rest" duty-cycle comments inside E2MOM/E3MOM/E4MOM clocks)
  const workRestPrefix = combined.match(
    /\b(\d{1,2})\s*(?:rounds?|rds?|sets?|intervals?|[x×])\s*\(?\s*(\d{1,2}:[0-5]\d|\d{1,2}\s*(?:m|min|mins|s|sec))\s*on\s*(?:[/\-]|and)\s*(\d{1,2}:[0-5]\d|\d{1,2}\s*(?:m|min|mins|s|sec))\s*(?:off|rest)\b/i
  );
  const workRestSuffix = !workRestPrefix
    ? combined.match(
        /\b(\d{1,2}:[0-5]\d|\d{1,2}\s*(?:m|min|mins|s|sec))\s*on\s*(?:[/\-]|and)\s*(\d{1,2}:[0-5]\d|\d{1,2}\s*(?:m|min|mins|s|sec))\s*(?:off|rest)\s*(?:[x×]\s*(\d{1,2}))?\b/i
      )
    : null;
  if (workRestPrefix || workRestSuffix) {
    const rounds = workRestPrefix
      ? parseInt(workRestPrefix[1], 10)
      : parseInt(workRestSuffix[3] || (items[0] && items[0].sets) || "4", 10);
    const workSec = parseClockTokenSec(workRestPrefix ? workRestPrefix[2] : workRestSuffix[1]);
    const restSec = parseClockTokenSec(workRestPrefix ? workRestPrefix[3] : workRestSuffix[2]);
    if (rounds >= 1 && workSec >= 10 && restSec !== null) {
      const phases = buildWorkRestPhases(rounds, workSec, restSec);
      const label = `${rounds}× ${formatRatioPart(workSec)}/${formatRatioPart(restSec)}`;
      return makeIntervalPreset(baseMeta.id, label, phases, baseMeta);
    }
  }

  // 5. Multi-AMRAP Intervals ("2 x 7:00 AMRAP (3:00 Rest between)", "3 x 4:00 AMRAP / 1:00 Rest")
  const multiAmrap = combined.match(
    /\b(\d{1,2})\s*[x×]\s*(\d{1,2}:[0-5]\d|\d{1,2}\s*(?:m|min|mins))\s*(?:amrap)?[\s\S]{0,25}?(?:\/\s*(\d{1,2}:[0-5]\d|\d{1,2}\s*(?:m|min|mins))\s*(?:rest|off)\b|\(\s*(\d{1,2}:[0-5]\d|\d{1,2}\s*(?:m|min|mins))\s*rest\b)/i
  );
  if (multiAmrap) {
    const rounds = parseInt(multiAmrap[1], 10);
    const workSec = parseClockTokenSec(multiAmrap[2]);
    const restSec = parseClockTokenSec(multiAmrap[3] || multiAmrap[4]);
    if (rounds >= 2 && workSec >= 60 && restSec !== null && restSec > 0) {
      const phases = buildWorkRestPhases(rounds, workSec, restSec);
      const label = `${rounds}× ${formatRatioPart(workSec)}/${formatRatioPart(restSec)}`;
      return makeIntervalPreset(baseMeta.id, label, phases, baseMeta);
    }
  }

  // 6. Tabata
  if (/\btabata\b/i.test(combined)) {
    const phases = buildWorkRestPhases(8, 20, 10);
    return makeIntervalPreset(baseMeta.id, "Tabata 20/10", phases, baseMeta);
  }

  // 7. EMOM / E2MOM / E2:15MOM / E2:30MOM / E3MOM / E3:30MOM / E4MOM (incl. WL waves on a clock!)
  const emomIntervalSec = parseEmomIntervalSec(`${combined} ${restBlob}`);
  if (emomIntervalSec !== null && emomIntervalSec >= 30 && emomIntervalSec <= 600) {
    // Check explicit "E3MOM x 4" / "E2:30MOM x 4" / "E4MOM x 4"
    const multMatch = `${combined} ${restBlob}`.match(/\be\d{1,2}(?::\d{2})?(?:mom)?\s*[x×]\s*(\d{1,2})\b/i);
    let rounds = multMatch ? parseInt(multMatch[1], 10) : 0;

    if (!rounds && (fmt === "wave" || fmt === "straight_sets")) {
      rounds = sumBlockItemSets(items);
    }

    let totalSec = rounds > 0 ? rounds * emomIntervalSec : parseTotalClockSec(combined);
    if (!totalSec && items.length > 0) {
      const sumSets = sumBlockItemSets(items);
      if (sumSets >= 2) {
        // Multi-station EMOM (e.g. 4 rows with sets=4 -> 16 rounds!) vs single-lift wave
        const allSameSets = items.length > 1 && items.every((it) => Number(it.sets) === Number(items[0].sets));
        rounds = allSameSets && emomIntervalSec === 60 ? sumSets : sumSets;
        totalSec = rounds * emomIntervalSec;
      }
    }

    if (totalSec && totalSec >= emomIntervalSec) {
      const finalRounds = Math.max(1, Math.round(totalSec / emomIntervalSec));
      const cleanTotal = finalRounds * emomIntervalSec;
      let label;
      if (emomIntervalSec === 60) {
        label = `EMOM ${finalRounds}m`;
      } else if (emomIntervalSec % 60 === 0) {
        label = `E${emomIntervalSec / 60}MOM ×${finalRounds}`;
      } else {
        label = `E${formatRatioPart(emomIntervalSec)} ×${finalRounds}`;
      }
      return {
        ...baseMeta,
        mode: "emom",
        label,
        totalSec: cleanTotal,
        intervalSec: emomIntervalSec,
      };
    }
  }

  // 8. Repeat For-Time with explicit inter-round rest (e.g. "4 Rounds For Time (1:30 Rest between rounds)")
  const repeatBetweenRest = combined.match(/\b(\d{1,2}:[0-5]\d|\d{1,2}\s*(?:m|min|mins|s|sec))\s*rest\s+between\s+(?:rounds?|sets?|blocks?)\b/i);
  if (repeatBetweenRest && !/\bamrap\b/i.test(combined)) {
    const restSec = parseClockTokenSec(repeatBetweenRest[1]);
    if (restSec !== null && restSec >= 20 && restSec <= 600) {
      return {
        ...baseMeta,
        mode: "rest",
        label: `Rest ${formatCompactSec(restSec)}`,
        totalSec: restSec,
        intervalSec: restSec,
      };
    }
  }

  // 9. Continuous AMRAP / Ladder / Continuous Clock
  if (fmt === "amrap" || /\b(amrap|ladder|continuous\s+clock)\b/i.test(combined)) {
    const totalSec = parseTotalClockSec(combined);
    if (totalSec && totalSec >= 180) {
      const mins = Math.round(totalSec / 60);
      return {
        ...baseMeta,
        mode: "amrap",
        label: `AMRAP ${mins}m`,
        totalSec,
        intervalSec: totalSec,
      };
    }
  }

  // 10. Continuous For Time / Chipper -> count-up stopwatch with optional cap
  if (fmt === "for_time" || /\b(for\s+time|chipper)\b/i.test(combined)) {
    const capSec = parseTotalClockSec(combined);
    const label = capSec
      ? capSec % 60 === 0
        ? `For Time ${capSec / 60}m`
        : `For Time ${formatRatioPart(capSec)}`
      : "For Time";
    return {
      ...baseMeta,
      mode: "for_time",
      label,
      totalSec: capSec || 0,
      intervalSec: capSec || 0,
      capSec: capSec || null,
    };
  }

  // 11. Standard Strength / Superset / Gymnastics / Circuit rest countdown (from item.rest)
  let bestRestSec = null;
  for (const it of items) {
    const rSec = parseUpperRestSec(it && it.rest);
    if (rSec !== null) {
      bestRestSec = bestRestSec === null ? rSec : Math.max(bestRestSec, rSec);
    }
  }
  if (bestRestSec !== null) {
    return {
      ...baseMeta,
      mode: "rest",
      label: `Rest ${formatCompactSec(bestRestSec)}`,
      totalSec: bestRestSec,
      intervalSec: bestRestSec,
    };
  }

  return null;
}

/**
 * Derive all coordinated block timer presets for a given day object.
 */
export function deriveDayTimerPresets(dayObj) {
  if (!dayObj || !Array.isArray(dayObj.blocks)) return [];
  const out = [];
  for (const blk of dayObj.blocks) {
    const p = deriveBlockTimerPreset(blk);
    if (p) out.push(p);
  }
  return out;
}

/* ---------------- Wall-Clock Timer Engine ---------------- */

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

  function loadPreset(customPreset) {
    if (!customPreset || typeof customPreset !== "object") return;
    if (!TIMER_PRESETS[customPreset.mode]) return;
    mode = customPreset.mode;
    preset = { ...customPreset };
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
    const elapsedMs = running
      ? elapsedBeforePauseMs + Math.max(0, atMs - startedAtMs)
      : elapsedBeforePauseMs;

    if (mode === "for_time") {
      const capSec = Number(preset.capSec) > 0 ? Number(preset.capSec) : null;
      const capMs = capSec ? capSec * 1000 : null;
      const finished = capMs !== null && elapsedMs >= capMs;
      const clampedElapsed = capMs !== null ? Math.min(elapsedMs, capMs) : elapsedMs;
      const remainingMs = capMs !== null ? Math.max(0, capMs - clampedElapsed) : 0;
      const capText = capSec ? `Cap ${formatRatioPart(capSec)}` : "Stopwatch";

      return {
        mode,
        preset,
        running: running && !finished,
        finished,
        elapsedMs: clampedElapsed,
        remainingMs,
        totalRounds: 1,
        currentRound: 1,
        roundRemainingMs: remainingMs,
        phaseKind: finished ? null : running ? "work" : null,
        phaseIndex: 0,
        phaseLabel: finished ? "TIME CAP" : "FOR TIME",
        phaseRemainingMs: remainingMs,
        capSec,
        displayClock: formatClockUp(clampedElapsed),
        subtitle: finished
          ? `Time Cap Reached (${formatRatioPart(capSec)})`
          : running
            ? `For Time · ${capText}`
            : elapsedBeforePauseMs > 0
              ? `Paused · ${capText}`
              : `Ready · ${capText}`,
      };
    }

    if (mode === "interval" && Array.isArray(preset.phases) && preset.phases.length > 0) {
      const phases = preset.phases;
      const totalSec = Number(preset.totalSec) > 0 ? Number(preset.totalSec) : sumPhasesSec(phases);
      const totalMs = totalSec * 1000;
      const clampedElapsed = Math.min(elapsedMs, totalMs);
      const remainingMs = Math.max(0, totalMs - clampedElapsed);
      const finished = elapsedMs >= totalMs;
      const totalRounds = phases.reduce((max, p) => Math.max(max, Number(p.totalRounds || p.round || 1)), 1);

      let phaseIndex = phases.length - 1;
      let activePhase = phases[phaseIndex];
      let phaseRemainingMs = 0;

      if (!finished) {
        let cursorMs = 0;
        for (let i = 0; i < phases.length; i++) {
          const durMs = Math.max(1000, Number(phases[i].durationSec || 0) * 1000);
          if (clampedElapsed < cursorMs + durMs) {
            phaseIndex = i;
            activePhase = phases[i];
            phaseRemainingMs = cursorMs + durMs - clampedElapsed;
            break;
          }
          cursorMs += durMs;
        }
      }

      const currentRound = Number(activePhase.round || 1);
      const phaseKind = finished ? null : activePhase.kind === "rest" ? "rest" : "work";
      const phaseLabel = finished ? "COMPLETE" : activePhase.label || (phaseKind === "rest" ? "REST" : "WORK");

      return {
        mode,
        preset,
        running: running && !finished,
        finished,
        elapsedMs: clampedElapsed,
        remainingMs,
        totalRounds,
        currentRound,
        roundRemainingMs: phaseRemainingMs,
        phaseKind,
        phaseIndex,
        phaseLabel,
        phaseRemainingMs,
        capSec: null,
        displayClock: formatClock(finished ? 0 : phaseRemainingMs),
        subtitle: finished
          ? "Complete!"
          : `Rd ${currentRound}/${totalRounds} · Total left ${formatClock(remainingMs)}`,
      };
    }

    // Standard countdown modes: rest, emom, amrap
    const totalMs = Number(preset.totalSec || 0) * 1000;
    const intervalMs = Math.max(1000, Number(preset.intervalSec || preset.totalSec || 1) * 1000);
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
      phaseKind: null,
      phaseIndex: mode === "emom" ? currentRound - 1 : 0,
      phaseLabel: "",
      phaseRemainingMs: mode === "emom" ? roundRemainingMs : remainingMs,
      capSec: null,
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
    loadPreset,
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
