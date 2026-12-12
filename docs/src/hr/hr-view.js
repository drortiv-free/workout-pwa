/**
 * Zero-dependency Heart Rate Progress UI & inline SVG chart renderer.
 * All geometry and HTML builders are pure functions so they can be unit-tested in Node.
 */

import { classifyHrZone, DEFAULT_SAMPLE_STEP_SEC, resolveHrZones } from "./hr-interface.js";

const ZONE_META = [
  { key: "z1", label: "Z1", name: "Recovery", colorVar: "var(--hr-z1)" },
  { key: "z2", label: "Z2", name: "Aerobic", colorVar: "var(--hr-z2)" },
  { key: "z3", label: "Z3", name: "Tempo", colorVar: "var(--hr-z3)" },
  { key: "z4", label: "Z4", name: "Threshold", colorVar: "var(--hr-z4)" },
  { key: "z5", label: "Z5", name: "Peak", colorVar: "var(--hr-z5)" },
];

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatDurationMinSec(sec) {
  const s = Math.max(0, Math.round(Number(sec || 0)));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  if (mins >= 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return `${h}h ${String(m).padStart(2, "0")}m`;
  }
  return rem === 0 ? `${mins}m` : `${mins}:${String(rem).padStart(2, "0")}`;
}

export function formatLocalTimeFromIso(isoStr, utcOffsetSec = 0) {
  const ms = Date.parse(String(isoStr || ""));
  if (!Number.isFinite(ms)) return "";
  const shifted = new Date(ms + Number(utcOffsetSec || 0) * 1000);
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mm = String(shifted.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function getPrimaryMetconSegment(session) {
  if (!session || !Array.isArray(session.segments)) return null;
  return session.segments.find((s) => s && s.kind === "metcon") || null;
}

export function formatZoneBreakdown(zonesSec) {
  const obj = zonesSec && typeof zonesSec === "object" ? zonesSec : {};
  const total = ZONE_META.reduce((acc, z) => acc + Math.max(0, Number(obj[z.key] || 0)), 0);
  return ZONE_META.map((z) => {
    const sec = Math.max(0, Number(obj[z.key] || 0));
    const rawPct = total > 0 ? (sec / total) * 100 : 0;
    const pct = Math.round(rawPct);
    const mins = Math.round(sec / 60);
    return { ...z, sec, mins, pct, rawPct };
  });
}

function formatXAxisTick(mins, totalMin) {
  if (totalMin > 120 && mins >= 60) {
    if (mins % 60 === 0) return `${mins / 60}h`;
    const h = Math.floor(mins / 60);
    const rem = mins % 60;
    return `${h}h${String(rem).padStart(2, "0")}`;
  }
  return `${mins}m`;
}

/**
 * Pure chart geometry model for a HeartRateSession v1.0.
 */
export function buildHrChartModel(hrSession, hrZones) {
  const width = 400;
  const height = 185;
  const pad = { top: 16, right: 16, bottom: 24, left: 32 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const z = resolveHrZones(hrZones);
  const step = Math.max(1, Number((hrSession && hrSession.sample_step_sec) || DEFAULT_SAMPLE_STEP_SEC));
  const samples = Array.isArray(hrSession && hrSession.hr_samples) ? hrSession.hr_samples : [];

  let dataMin = Infinity;
  let dataMax = -Infinity;
  let validCount = 0;
  for (const v of samples) {
    if (v === null || v === undefined || v === "") continue;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) continue;
    if (n < dataMin) dataMin = n;
    if (n > dataMax) dataMax = n;
    validCount += 1;
  }
  const hasSamples = validCount > 0;
  if (!hasSamples) {
    dataMin = 80;
    dataMax = z.hr_max;
  }

  const minY = Math.max(35, Math.floor((Math.min(dataMin, z.bounds.z1_max - 10) - 5) / 10) * 10);
  const maxY = Math.min(250, Math.ceil((Math.max(dataMax, z.bounds.z4_max + 8) + 5) / 10) * 10);
  const ySpan = Math.max(20, maxY - minY);

  const sessionDurSec = Number((hrSession && hrSession.duration_sec) || 0);
  const totalSec =
    samples.length > 0
      ? samples.length * step
      : Math.max(step, Number.isFinite(sessionDurSec) && sessionDurSec > 0 ? sessionDurSec : step);
  const totalMin = totalSec / 60;

  const xForSec = (sec) => pad.left + (Math.max(0, Math.min(sec, totalSec)) / totalSec) * plotW;
  const yForBpm = (bpm) => pad.top + ((maxY - Math.max(minY, Math.min(bpm, maxY))) / ySpan) * plotH;

  // Zone background bands clipped to [minY, maxY]
  const rawBands = [
    { key: "z1", lo: minY, hi: z.bounds.z1_max, fill: "var(--hr-z1-bg)" },
    { key: "z2", lo: z.bounds.z1_max, hi: z.bounds.z2_max, fill: "var(--hr-z2-bg)" },
    { key: "z3", lo: z.bounds.z2_max, hi: z.bounds.z3_max, fill: "var(--hr-z3-bg)" },
    { key: "z4", lo: z.bounds.z3_max, hi: z.bounds.z4_max, fill: "var(--hr-z4-bg)" },
    { key: "z5", lo: z.bounds.z4_max, hi: maxY, fill: "var(--hr-z5-bg)" },
  ];
  const zoneBands = rawBands
    .map((b) => {
      const lo = Math.max(minY, b.lo);
      const hi = Math.min(maxY, b.hi);
      if (hi <= lo) return null;
      const yTop = yForBpm(hi);
      const yBot = yForBpm(lo);
      return { key: b.key, x: pad.left, y: yTop, width: plotW, height: Math.max(0, yBot - yTop), fill: b.fill };
    })
    .filter(Boolean);

  // Build SVG line & area paths split cleanly across null gaps
  const linePaths = [];
  const areaPaths = [];
  const baselineY = pad.top + plotH;
  let curPts = [];

  const flushRun = () => {
    if (!curPts.length) return;
    if (curPts.length === 1) {
      const p = curPts[0];
      linePaths.push(`M${p.x.toFixed(1)},${p.y.toFixed(1)} L${(p.x + 1).toFixed(1)},${p.y.toFixed(1)}`);
    } else {
      const dLine = curPts
        .map((p, idx) => `${idx === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`)
        .join(" ");
      linePaths.push(dLine);
      const first = curPts[0];
      const last = curPts[curPts.length - 1];
      areaPaths.push(`${dLine} L${last.x.toFixed(1)},${baselineY.toFixed(1)} L${first.x.toFixed(1)},${baselineY.toFixed(1)} Z`);
    }
    curPts = [];
  };

  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    if (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) || Number(v) <= 0) {
      flushRun();
      continue;
    }
    const sec = (i + 0.5) * step;
    curPts.push({ x: xForSec(sec), y: yForBpm(Number(v)), idx: i, bpm: Number(v), sec });
  }
  flushRun();

  // Metcon segment highlight rectangle (clamped label X & NaN-safe bounds)
  const metcon = getPrimaryMetconSegment(hrSession);
  let metconRect = null;
  if (metcon) {
    const rawStart = Number(metcon.start_offset_sec);
    const rawEnd = Number(metcon.end_offset_sec);
    if (Number.isFinite(rawStart) && Number.isFinite(rawEnd) && rawEnd > rawStart) {
      const x1 = xForSec(rawStart);
      const x2 = xForSec(rawEnd);
      const rectW = Math.max(4, x2 - x1);
      const rawDur = Number(metcon.duration_sec);
      const effDur = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : rawEnd - rawStart;
      const labelMins = Math.max(1, Math.round(effDur / 60));
      const labelX = Math.max(pad.left + 34, Math.min(pad.left + plotW - 34, x1 + rectW / 2));
      metconRect = {
        x: x1,
        y: pad.top,
        width: rectW,
        height: plotH,
        labelX,
        label: `Metcon ${labelMins}m`,
      };
    }
  }

  // Dynamic X-axis ticks (~4-6 evenly spaced ticks across short sprints through >3h endurance sessions)
  let tickStepMin;
  if (totalMin <= 20) tickStepMin = 5;
  else if (totalMin <= 45) tickStepMin = 10;
  else if (totalMin <= 90) tickStepMin = 15;
  else if (totalMin <= 150) tickStepMin = 30;
  else if (totalMin <= 360) tickStepMin = 60;
  else tickStepMin = Math.max(60, Math.ceil(totalMin / 5 / 60) * 60);

  const xTicks = [];
  let lastTickMin = 0;
  for (let m = 0; m <= Math.floor(totalMin); m += tickStepMin) {
    xTicks.push({ x: xForSec(m * 60), min: m, label: formatXAxisTick(m, totalMin) });
    lastTickMin = m;
  }
  if (xTicks.length && totalMin - lastTickMin >= tickStepMin * 0.45) {
    const endM = Math.round(totalMin);
    xTicks.push({ x: xForSec(totalSec), min: endM, label: formatXAxisTick(endM, totalMin) });
  }

  // Y-axis ticks (3-4 clean BPM labels)
  const yTicks = [];
  const yTickStep = ySpan <= 60 ? 20 : 30;
  const firstTick = Math.ceil(minY / yTickStep) * yTickStep;
  for (let bpm = firstTick; bpm <= maxY; bpm += yTickStep) {
    yTicks.push({ y: yForBpm(bpm), label: String(bpm) });
  }

  function sampleAtRatio(ratio) {
    if (!samples.length) return null;
    const r = Math.max(0, Math.min(1, Number(ratio || 0)));
    const idx = Math.min(samples.length - 1, Math.max(0, Math.round(r * (samples.length - 1))));
    const rawBpm = samples[idx];
    const parsedBpm = rawBpm !== null && rawBpm !== undefined && rawBpm !== "" ? Number(rawBpm) : NaN;
    const validBpm = Number.isFinite(parsedBpm) && parsedBpm > 0 ? parsedBpm : null;
    const exactSec = (idx + 0.5) * step;
    const displaySec = Math.round(exactSec);
    const mins = Math.floor(displaySec / 60);
    const remSec = displaySec % 60;
    const zone = validBpm !== null ? classifyHrZone(validBpm, z) : null;
    const metStart = metcon && Number.isFinite(Number(metcon.start_offset_sec)) ? Number(metcon.start_offset_sec) : null;
    const metEnd = metcon && Number.isFinite(Number(metcon.end_offset_sec)) ? Number(metcon.end_offset_sec) : null;
    const inMetcon = Boolean(
      metStart !== null && metEnd !== null && metEnd > metStart && exactSec >= metStart && exactSec <= metEnd
    );
    return {
      index: idx,
      x: xForSec(exactSec),
      y: validBpm !== null ? yForBpm(validBpm) : null,
      offsetSec: displaySec,
      offsetLabel: `${mins}:${String(remSec).padStart(2, "0")}`,
      bpm: validBpm,
      zone: zone ? zone.toUpperCase() : "—",
      inMetcon,
    };
  }

  return {
    width,
    height,
    pad,
    plotW,
    plotH,
    minY,
    maxY,
    totalSec,
    hasSamples,
    zoneBands,
    linePaths,
    areaPaths,
    metconRect,
    xTicks,
    yTicks,
    sampleAtRatio,
  };
}

/**
 * Render inline responsive SVG heart-rate chart.
 */
export function renderHrSvg(hrSession, hrZones) {
  const model = buildHrChartModel(hrSession, hrZones);
  const bandsSvg = model.zoneBands
    .map(
      (b) =>
        `<rect x="${b.x}" y="${b.y.toFixed(1)}" width="${b.width}" height="${b.height.toFixed(1)}" fill="${b.fill}" />`
    )
    .join("");

  const gridSvg = model.yTicks
    .map(
      (t) =>
        `<line x1="${model.pad.left}" y1="${t.y.toFixed(1)}" x2="${model.pad.left + model.plotW}" y2="${t.y.toFixed(1)}" class="hr-grid-line" />
         <text x="${model.pad.left - 5}" y="${(t.y + 3.5).toFixed(1)}" text-anchor="end" class="hr-axis-text">${esc(t.label)}</text>`
    )
    .join("");

  const xAxisSvg = model.xTicks
    .map(
      (t) =>
        `<text x="${t.x.toFixed(1)}" y="${model.height - 6}" text-anchor="middle" class="hr-axis-text">${esc(t.label)}</text>`
    )
    .join("");

  const metconSvg = model.metconRect
    ? `<rect x="${model.metconRect.x.toFixed(1)}" y="${model.metconRect.y}" width="${model.metconRect.width.toFixed(1)}" height="${model.metconRect.height}" class="hr-metcon-band" />
       <text x="${model.metconRect.labelX.toFixed(1)}" y="${model.metconRect.y + 12}" text-anchor="middle" class="hr-metcon-label">${esc(model.metconRect.label)}</text>`
    : "";

  const areasSvg = model.areaPaths.map((d) => `<path d="${d}" class="hr-area-path" />`).join("");
  const linesSvg = model.linePaths.map((d) => `<path d="${d}" class="hr-line-path" />`).join("");
  const emptySvg = !model.hasSamples
    ? `<text x="${(model.pad.left + model.plotW / 2).toFixed(1)}" y="${(model.pad.top + model.plotH / 2 + 4).toFixed(1)}" text-anchor="middle" class="hr-axis-text">No HR samples recorded</text>`
    : "";

  return `
    <svg
      class="hr-chart-svg"
      viewBox="0 0 ${model.width} ${model.height}"
      role="img"
      aria-label="Workout heart rate progress chart"
      preserveAspectRatio="xMidYMid meet"
    >
      ${bandsSvg}
      ${gridSvg}
      ${metconSvg}
      ${areasSvg}
      ${linesSvg}
      ${emptySvg}
      <line class="hr-scrub-line hidden" x1="0" y1="${model.pad.top}" x2="0" y2="${model.pad.top + model.plotH}" />
      <circle class="hr-scrub-dot hidden" cx="0" cy="0" r="4" />
      ${xAxisSvg}
    </svg>
  `;
}

/**
 * Render the Day View Heart Rate Progress Card.
 * Returns "" when HR is neither configured nor already attached to this day (zero clutter for non-HR users).
 */
export function renderHrCard({
  session,
  hrConfigured,
  isDemo = false,
  syncBusy = false,
  totalSyncedCount = 0,
  dayObj = null,
  hrZones = null,
  adjustOpen = false,
  adjustDraft = null,
}) {
  if (!session && !hrConfigured && !isDemo && totalSyncedCount === 0) {
    return "";
  }

  const syncBtnHtml = hrConfigured
    ? `<button type="button" class="btn btn-secondary btn-xs" data-action="hr-sync-now" ${syncBusy ? "disabled" : ""}>
         ${syncBusy ? "Syncing…" : "↻ Sync HR"}
       </button>`
    : "";

  const pickerBtnHtml =
    totalSyncedCount > 0 || hrConfigured
      ? `<button type="button" class="btn btn-ghost btn-xs" data-action="hr-open-picker">
           ${session ? "Match" : "Pick Recent Workout"}
         </button>`
      : "";

  if (!session) {
    return `
      <section class="hr-card" aria-label="Heart Rate Progress">
        <div class="hr-head">
          <div class="hr-title-wrap">
            <h2 class="hr-title">♥ Heart Rate</h2>
            <span class="hr-badge hr-badge-muted">No HR workout matched</span>
          </div>
          <div class="hr-head-actions">
            ${syncBtnHtml}
            ${pickerBtnHtml}
          </div>
        </div>
        <p class="hr-empty-note">
          No heart-rate workout matched to this day yet. Tap <strong>Sync HR</strong> after finishing your Apple Watch session or pick a recent workout manually.
        </p>
      </section>
    `;
  }

  const metcon = getPrimaryMetconSegment(session);
  const zones = formatZoneBreakdown(session.zones_sec);
  const durationMin = Math.max(1, Math.round((session.duration_sec || 0) / 60));
  const localStart = formatLocalTimeFromIso(session.start_iso, session.utc_offset_sec);
  const hasValidSamples =
    Array.isArray(session.hr_samples) &&
    session.hr_samples.some((v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) && Number(v) > 0);

  const linkChipLabel =
    session.source === "local-demo"
      ? "Sample"
      : session.link_status === "manual"
        ? "Manual link"
        : "Auto-matched";

  const kpis = [
    { label: "Duration", val: formatDurationMinSec(session.duration_sec) },
    { label: "Avg HR", val: session.avg_hr ? `${session.avg_hr} bpm` : "—" },
    { label: "Max HR", val: session.max_hr ? `${session.max_hr} bpm` : "—" },
    { label: "Calories", val: session.active_kcal ? `${session.active_kcal} kcal` : "—" },
  ];
  const hrrVal = Number(session.hr_recovery_1m);
  if (
    session.hr_recovery_1m !== null &&
    session.hr_recovery_1m !== undefined &&
    session.hr_recovery_1m !== "" &&
    Number.isFinite(hrrVal) &&
    hrrVal > 0
  ) {
    kpis.push({ label: "1m HRR", val: `-${Math.round(hrrVal)} bpm` });
  }

  const kpiHtml = kpis
    .map(
      (k) => `<div class="hr-kpi-cell">
        <span class="hr-kpi-label">${esc(k.label)}</span>
        <span class="hr-kpi-val">${esc(k.val)}</span>
      </div>`
    )
    .join("");

  const hasMetconBounds =
    Boolean(metcon) &&
    Number.isFinite(Number(metcon.start_offset_sec)) &&
    Number.isFinite(Number(metcon.end_offset_sec)) &&
    Number(metcon.end_offset_sec) > Number(metcon.start_offset_sec);

  let metconHtml = "";
  if (metcon && hasMetconBounds) {
    const startSec = Math.max(0, Number(metcon.start_offset_sec));
    const endSec = Math.max(startSec, Number(metcon.end_offset_sec));
    const mStart = Math.round(startSec / 60);
    const mEnd = Math.round(endSec / 60);
    const rawDurSec = Number(metcon.duration_sec);
    const durSec = Number.isFinite(rawDurSec) && rawDurSec > 0 ? rawDurSec : endSec - startSec;
    const mDur = Math.max(1, mEnd > mStart ? mEnd - mStart : Math.round(durSec / 60));
    const z45Min = Math.round((Number(metcon.z4_z5_sec) || 0) / 60);
    const tagText = metcon.user_confirmed ? "Confirmed" : `Auto · ${metcon.confidence || "med"}`;
    metconHtml = `
      <div class="hr-metcon-strip">
        <div class="hr-metcon-info">
          <div class="hr-metcon-top">
            <strong>Metcon Segment</strong>
            <span class="hr-badge hr-badge-metcon">${esc(tagText)}</span>
          </div>
          <div class="hr-metcon-stats">
            ${esc(mStart)}–${esc(mEnd)}m (${esc(mDur)}m) · avg <strong>${esc(metcon.avg_hr ?? "—")}</strong> / max <strong>${esc(
              metcon.max_hr ?? "—"
            )}</strong> bpm${metcon.pct_hrmax_avg ? ` (${esc(metcon.pct_hrmax_avg)}% max)` : ""}${
              z45Min > 0 ? ` · Z4–5 ${esc(z45Min)}m` : ""
            }
          </div>
        </div>
        <button type="button" class="btn btn-ghost btn-xs" data-action="hr-toggle-adjust">
          ${adjustOpen ? "Close" : "Adjust"}
        </button>
      </div>
    `;
  } else {
    metconHtml = `
      <div class="hr-metcon-strip hr-metcon-none">
        <span class="muted-sm">No sustained Metcon segment auto-detected.</span>
        <button type="button" class="btn btn-ghost btn-xs" data-action="hr-toggle-adjust">
          ${adjustOpen ? "Close" : "+ Mark Metcon"}
        </button>
      </div>
    `;
  }

  let adjustHtml = "";
  if (adjustOpen) {
    const startVal = adjustDraft
      ? adjustDraft.startMin
      : hasMetconBounds
        ? Math.round(Number(metcon.start_offset_sec) / 60)
        : Math.max(0, Math.round(durationMin * 0.6));
    const endVal = adjustDraft
      ? adjustDraft.endMin
      : hasMetconBounds
        ? Math.round(Number(metcon.end_offset_sec) / 60)
        : Math.min(durationMin, startVal + 12);
    const blockOptions = (dayObj && Array.isArray(dayObj.blocks) ? dayObj.blocks : [])
      .map((b) => {
        const sel =
          (adjustDraft ? adjustDraft.linkedBlockKey : (metcon && metcon.linked_block_key) || "") ===
          String(b.block_key);
        return `<option value="${esc(b.block_key)}" ${sel ? "selected" : ""}>${esc(b.title)}</option>`;
      })
      .join("");

    adjustHtml = `
      <div class="hr-adjust-panel">
        <div class="hr-adjust-row">
          <div class="hr-stepper">
            <span class="hr-kpi-label">Start (min)</span>
            <div class="hr-stepper-controls">
              <button type="button" class="btn btn-secondary btn-xs" data-action="hr-step-start" data-delta="-1" aria-label="Decrease Metcon start minute">−1</button>
              <span class="hr-step-val" id="hr-adj-start-val">${esc(startVal)}m</span>
              <button type="button" class="btn btn-secondary btn-xs" data-action="hr-step-start" data-delta="1" aria-label="Increase Metcon start minute">+1</button>
            </div>
          </div>
          <div class="hr-stepper">
            <span class="hr-kpi-label">End (min)</span>
            <div class="hr-stepper-controls">
              <button type="button" class="btn btn-secondary btn-xs" data-action="hr-step-end" data-delta="-1" aria-label="Decrease Metcon end minute">−1</button>
              <span class="hr-step-val" id="hr-adj-end-val">${esc(endVal)}m</span>
              <button type="button" class="btn btn-secondary btn-xs" data-action="hr-step-end" data-delta="1" aria-label="Increase Metcon end minute">+1</button>
            </div>
          </div>
        </div>
        ${
          blockOptions
            ? `<div class="hr-adjust-block">
                 <label class="hr-kpi-label" for="hr-adj-block">Linked Block (optional)</label>
                 <select id="hr-adj-block" class="input-control hr-block-select">
                   <option value="">None / General Conditioning</option>
                   ${blockOptions}
                 </select>
               </div>`
            : ""
        }
        <div class="hr-adjust-actions">
          <button type="button" class="btn btn-primary btn-xs" data-action="hr-save-segment">Save Segment</button>
          <button type="button" class="btn btn-secondary btn-xs" data-action="hr-auto-segment">Auto-Detect</button>
          ${metcon ? `<button type="button" class="btn btn-ghost btn-xs" data-action="hr-clear-segment">Clear</button>` : ""}
        </div>
      </div>
    `;
  }

  const zoneBarSegs = zones
    .filter((z) => z.sec > 0)
    .map(
      (z) =>
        `<div class="hr-zone-seg" style="width:${z.rawPct.toFixed(2)}%;background:${z.colorVar}" title="${esc(z.label)} ${esc(z.mins)}m (${esc(z.pct)}%)"></div>`
    )
    .join("");

  const zoneLegendHtml = zones
    .map(
      (z) => `<span class="hr-zone-chip">
        <span class="hr-zone-dot" style="background:${z.colorVar}"></span>
        ${esc(z.label)} ${esc(z.mins)}m
      </span>`
    )
    .join("");

  return `
    <section class="hr-card" aria-label="Heart Rate Progress" data-hr-session-id="${esc(session.hr_workout_id)}">
      <div class="hr-head">
        <div class="hr-title-wrap">
          <h2 class="hr-title">♥ Heart Rate</h2>
          <span class="hr-badge">${esc(linkChipLabel)}</span>
        </div>
        <div class="hr-head-actions">
          ${syncBtnHtml}
          ${pickerBtnHtml}
        </div>
      </div>

      <div class="hr-subline muted-sm">
        ${esc(session.display_name || session.activity_type)} · ${esc(session.date_iso)}${localStart ? ` · ${esc(localStart)}` : ""}
      </div>

      <div class="hr-kpi-grid">${kpiHtml}</div>

      ${metconHtml}
      ${adjustHtml}

      <div class="hr-chart-wrap" data-hr-chart="${esc(session.hr_workout_id)}">
        <div class="hr-scrub-readout" data-hr-scrub-readout>${
          hasValidSamples ? "Tap or drag chart to inspect HR" : "No heart-rate time-series samples recorded"
        }</div>
        ${renderHrSvg(session, hrZones)}
      </div>

      <div class="hr-zones-wrap">
        <div class="hr-zone-bar">${zoneBarSegs || '<div class="hr-zone-empty"></div>'}</div>
        <div class="hr-zone-legend">${zoneLegendHtml}</div>
      </div>

      ${
        session.source !== "local-demo"
          ? `<div class="hr-footer-actions">
               <button type="button" class="btn btn-ghost btn-xs" data-action="hr-unlink">Unlink from this day</button>
             </div>`
          : ""
      }
    </section>
  `;
}

/**
 * Render the list of synced HR workouts inside the Match Workout picker modal.
 */
export function renderHrPickerModalBody({ sessions, activeWeek, activeDayKey, showAllTypes = false, weekDaysLookup = null }) {
  const all = Array.isArray(sessions) ? sessions.slice() : [];
  all.sort((a, b) => String(b.start_iso || "").localeCompare(String(a.start_iso || "")));

  const visible = showAllTypes
    ? all
    : all.filter((s) => String(s.activity_type || "WORKOUT").toUpperCase() !== "WALKING");

  if (!visible.length) {
    return `<div class="hr-picker-empty">
      <p class="muted">No synced heart-rate workouts found${showAllTypes ? "" : " (hiding walks)"}.</p>
      <p class="muted-sm">Tap <strong>Sync Recent</strong> above to fetch from your HR source.</p>
    </div>`;
  }

  return visible
    .map((s) => {
      const isHere = Number(s.linked_week) === Number(activeWeek) && String(s.linked_day_key) === String(activeDayKey);
      const localStart = formatLocalTimeFromIso(s.start_iso, s.utc_offset_sec);
      let linkDesc = "Unlinked";
      if (isHere) {
        linkDesc = "Attached to this day";
      } else if (s.linked_week && s.linked_day_key) {
        const dayLbl =
          weekDaysLookup && weekDaysLookup[`${s.linked_week}|${s.linked_day_key}`]
            ? weekDaysLookup[`${s.linked_week}|${s.linked_day_key}`]
            : s.linked_day_key;
        linkDesc = `Linked to W${s.linked_week} · ${dayLbl}`;
      }
      return `
        <div class="hr-picker-item ${isHere ? "is-linked" : ""}">
          <div class="hr-picker-meta">
            <div class="hr-picker-top">
              <strong>${esc(s.date_iso)}${localStart ? ` · ${esc(localStart)}` : ""}</strong>
              <span class="badge badge-format">${esc(s.activity_type || "WORKOUT")}</span>
            </div>
            <div class="hr-picker-stats">
              ${esc(formatDurationMinSec(s.duration_sec))} · avg <strong>${esc(s.avg_hr ?? "—")}</strong> / max <strong>${esc(
                s.max_hr ?? "—"
              )}</strong> bpm${s.active_kcal ? ` · ${esc(s.active_kcal)} kcal` : ""}
            </div>
            <div class="muted-sm">${esc(linkDesc)}</div>
          </div>
          <button
            type="button"
            class="btn ${isHere ? "btn-secondary" : "btn-primary"} btn-xs"
            data-hr-pick-id="${esc(s.hr_workout_id)}"
            ${isHere ? "disabled" : ""}
          >
            ${isHere ? "✓ Attached" : "Attach"}
          </button>
        </div>
      `;
    })
    .join("");
}
