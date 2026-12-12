import test from "node:test";
import assert from "node:assert/strict";

import {
  buildHrChartModel,
  formatZoneBreakdown,
  renderHrCard,
  renderHrPickerModalBody,
  renderHrSvg,
} from "../docs/src/hr/hr-view.js";

const SAMPLE_SESSION = {
  hr_workout_id: "gh:sample1",
  source: "google-health-v4",
  activity_type: "WORKOUT",
  display_name: "Workout",
  date_iso: "2026-12-10",
  start_iso: "2026-12-10T13:35:00Z",
  end_iso: "2026-12-10T14:53:00Z",
  utc_offset_sec: 7200,
  duration_sec: 4680,
  active_kcal: 412,
  avg_hr: 115,
  max_hr: 144,
  min_hr: 80,
  hr_recovery_1m: 22,
  sample_step_sec: 15,
  hr_samples: [100, 105, null, null, 130, 140, 144, 118],
  zones_sec: { z1: 600, z2: 2400, z3: 1500, z4: 180, z5: 0 },
  segments: [
    {
      kind: "metcon",
      start_offset_sec: 60,
      end_offset_sec: 105,
      duration_sec: 45,
      avg_hr: 138,
      max_hr: 144,
      pct_hrmax_avg: 78,
      z4_z5_sec: 30,
      confidence: "high",
      user_confirmed: false,
    },
  ],
  linked_week: 2,
  linked_day_key: "thursday",
  link_status: "auto",
};

test("buildHrChartModel handles null gaps, zone bands, metcon highlight, and scrub ratio lookup", () => {
  const model = buildHrChartModel(SAMPLE_SESSION, { hr_max: 176 });
  assert.equal(model.width, 400);
  assert.equal(model.height, 185);
  assert.equal(model.linePaths.length, 2); // Split cleanly around null dropout gap
  assert.ok(model.zoneBands.length >= 3);
  assert.ok(model.metconRect && model.metconRect.width >= 4);

  const mid = model.sampleAtRatio(0.75);
  assert.equal(mid.bpm, 140);
  assert.equal(mid.inMetcon, true);
  assert.ok(mid.offsetLabel.includes(":"));
});

test("renderHrSvg and renderHrCard output accessible SVG, KPI strip, zone bar, and calm empty/hidden states", () => {
  const svg = renderHrSvg(SAMPLE_SESSION, { hr_max: 176 });
  assert.ok(svg.includes('viewBox="0 0 400 185"'));
  assert.ok(svg.includes('preserveAspectRatio="xMidYMid meet"'));
  assert.ok(svg.includes("hr-metcon-band"));

  // Hidden completely when unconfigured & no session
  assert.equal(renderHrCard({ session: null, hrConfigured: false, totalSyncedCount: 0 }), "");

  // Calm empty state when configured but unrecorded day
  const emptyHtml = renderHrCard({ session: null, hrConfigured: true, totalSyncedCount: 1 });
  assert.ok(emptyHtml.includes("No HR workout matched"));
  assert.ok(emptyHtml.includes("No heart-rate workout matched"));
  assert.ok(emptyHtml.includes("Pick Recent Workout"));
  assert.ok(emptyHtml.includes('data-action="hr-sync-now"'));

  // Full attached card with Metcon strip + Adjust drawer
  const fullHtml = renderHrCard({
    session: SAMPLE_SESSION,
    hrConfigured: true,
    totalSyncedCount: 1,
    hrZones: { hr_max: 176 },
    adjustOpen: true,
    dayObj: { blocks: [{ block_key: "5", title: "5. FBB EMOM (16m)" }] },
  });
  assert.ok(fullHtml.includes("412 kcal"));
  assert.ok(fullHtml.includes("-22 bpm"));
  assert.ok(fullHtml.includes("Metcon Segment"));
  assert.ok(fullHtml.includes('data-action="hr-save-segment"'));
  assert.ok(fullHtml.includes('aria-label="Decrease Metcon start minute"'));
  assert.ok(fullHtml.includes('aria-label="Increase Metcon end minute"'));

  const zones = formatZoneBreakdown(SAMPLE_SESSION.zones_sec);
  assert.equal(zones.length, 5);
  assert.equal(zones[1].mins, 40);
});

test("renderHrPickerModalBody filters WALKING by default and shows all types when toggled", () => {
  const list = [
    SAMPLE_SESSION,
    { ...SAMPLE_SESSION, hr_workout_id: "gh:walk", activity_type: "WALKING", date_iso: "2026-12-09", linked_week: null, linked_day_key: "" },
  ];
  const filtered = renderHrPickerModalBody({ sessions: list, activeWeek: 2, activeDayKey: "thursday", showAllTypes: false });
  assert.equal(filtered.includes("gh:walk"), false);
  assert.equal(filtered.includes("✓ Attached"), true);

  const all = renderHrPickerModalBody({ sessions: list, activeWeek: 2, activeDayKey: "thursday", showAllTypes: true });
  assert.equal(all.includes("gh:walk"), true);

  const emptyPicker = renderHrPickerModalBody({ sessions: [], activeWeek: 2, activeDayKey: "thursday" });
  assert.ok(emptyPicker.includes("Sync Recent"));
});

test("buildHrChartModel and renderHrCard handle empty/all-null/1-sample/flat/>3h curves, clamped labels, XSS, and zero HRR", () => {
  // Empty hr_samples preserves duration_sec and renders calm empty chart notice
  const emptySess = {
    ...SAMPLE_SESSION,
    duration_sec: 3600,
    hr_samples: [],
    segments: [{ kind: "metcon", start_offset_sec: 1800, end_offset_sec: 2700, duration_sec: 900 }],
  };
  const mEmpty = buildHrChartModel(emptySess, { hr_max: 176 });
  assert.equal(mEmpty.totalSec, 3600);
  assert.equal(mEmpty.hasSamples, false);
  assert.ok(mEmpty.xTicks.length >= 4);
  assert.ok(mEmpty.metconRect.width > 50);
  assert.ok(renderHrSvg(emptySess, { hr_max: 176 }).includes("No HR samples recorded"));

  // All-null samples
  const mAllNull = buildHrChartModel({ ...SAMPLE_SESSION, hr_samples: [null, null, null, null] }, { hr_max: 176 });
  assert.equal(mAllNull.hasSamples, false);
  assert.equal(mAllNull.linePaths.length, 0);
  assert.equal(mAllNull.sampleAtRatio(0.5).bpm, null);

  // 1-sample session aligns plotted x and scrubbed x identically
  const mOne = buildHrChartModel({ ...SAMPLE_SESSION, duration_sec: 15, hr_samples: [140], segments: [] }, { hr_max: 176 });
  const plottedX = Number(mOne.linePaths[0].match(/^M([\d.]+),/)[1]);
  assert.equal(Number(mOne.sampleAtRatio(0.5).x.toFixed(1)), plottedX);

  // Flat HR curve keeps valid Y span and ticks
  const mFlat = buildHrChartModel({ ...SAMPLE_SESSION, hr_samples: Array(40).fill(130) }, { hr_max: 176 });
  assert.ok(mFlat.maxY > mFlat.minY);
  assert.ok(mFlat.yTicks.length >= 3);

  // >3h workout uses hour ticks without overlapping
  const mLong = buildHrChartModel({ ...SAMPLE_SESSION, duration_sec: 18000, hr_samples: Array(1200).fill(125) }, { hr_max: 176 });
  assert.ok(mLong.xTicks.length <= 7);
  assert.ok(mLong.xTicks.some((t) => t.label === "3h"));

  // Right-edge narrow Metcon clamps labelX inside plot area and floors label at 1m
  const mEdge = buildHrChartModel(
    {
      ...SAMPLE_SESSION,
      duration_sec: 5400,
      hr_samples: Array(360).fill(120),
      segments: [{ kind: "metcon", start_offset_sec: 5380, end_offset_sec: 5400, duration_sec: 20 }],
    },
    { hr_max: 176 }
  );
  assert.ok(mEdge.metconRect.labelX <= mEdge.pad.left + mEdge.plotW - 34);
  assert.equal(mEdge.metconRect.label, "Metcon 1m");

  // Zero HRR hidden, missing start_offset_sec produces no NaN, XSS escaped, and tiny Z5 stays in zone bar
  const card = renderHrCard({
    session: {
      ...SAMPLE_SESSION,
      display_name: '<img src=x onerror="alert(1)">',
      hr_recovery_1m: 0,
      zones_sec: { z1: 1000, z2: 2000, z3: 2000, z4: 385, z5: 15 },
      segments: [{ kind: "metcon", pct_hrmax_avg: '<script>x</script>' }],
    },
    hrConfigured: true,
  });
  assert.equal(card.includes("-0 bpm"), false);
  assert.equal(card.includes("NaN"), false);
  assert.equal(card.includes("<img"), false);
  assert.equal(card.includes("<script>"), false);
  assert.ok(card.includes("width:0.28%")); // Tiny 15s Z5 rendered with raw float width
});
