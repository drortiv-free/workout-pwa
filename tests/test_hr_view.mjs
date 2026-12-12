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
  assert.equal(model.width, 600);
  assert.equal(model.height, 220);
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
  assert.ok(svg.includes('viewBox="0 0 600 220"'));
  assert.ok(svg.includes("hr-metcon-band"));

  // Hidden completely when unconfigured & no session
  assert.equal(renderHrCard({ session: null, hrConfigured: false, totalSyncedCount: 0 }), "");

  // Calm empty state when configured but unrecorded day
  const emptyHtml = renderHrCard({ session: null, hrConfigured: true, totalSyncedCount: 1 });
  assert.ok(emptyHtml.includes("No heart-rate workout matched"));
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
});
