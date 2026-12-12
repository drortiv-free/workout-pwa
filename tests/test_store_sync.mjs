import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createStore, inferWorkoutDayMatch, mergeRemoteHrSessions, mergeRemoteLogs, STORAGE_KEY } from "../docs/src/store.js";

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

const SAMPLE_BUNDLE = JSON.parse(fs.readFileSync(path.resolve("templates/starter-plan.json"), "utf8"));

test("mergeRemoteLogs preserves pending outbox edits over older or newer remote logs", () => {
  const local = {
    "W1|day_1|checkin": { log_key: "W1|day_1|checkin", updated_at: "2026-12-12T10:00:00Z", notes: "Local unsynced" },
    "W1|day_1|block|1": { log_key: "W1|day_1|block|1", updated_at: "2026-12-12T09:00:00Z", done: false },
  };
  const outbox = {
    "W1|day_1|checkin": local["W1|day_1|checkin"],
  };
  const remote = [
    { log_key: "W1|day_1|checkin", updated_at: "2026-12-12T11:00:00Z", notes: "Server older or competing" },
    { log_key: "W1|day_1|block|1", updated_at: "2026-12-12T10:30:00Z", done: true },
  ];

  const merged = mergeRemoteLogs(local, outbox, remote);
  assert.equal(merged["W1|day_1|checkin"].notes, "Local unsynced");
  assert.equal(merged["W1|day_1|block|1"].done, true);
});

test("store persists drafts immediately to localStorage, queues offline writes, and flushes on retry", async () => {
  const storage = makeMemoryStorage();
  let failPush = true;
  let pushedBatches = [];

  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.action === "pull") {
      return {
        text: async () =>
          JSON.stringify({
            ok: true,
            bundle: SAMPLE_BUNDLE,
            logs: [],
            serverTime: "2026-12-12T12:00:00Z",
          }),
      };
    }
    if (body.action === "push") {
      if (failPush) throw new Error("Network offline");
      pushedBatches.push(body.records);
      return {
        text: async () =>
          JSON.stringify({
            ok: true,
            synced: body.records.length,
            warnings: [],
            serverTime: "2026-12-12T12:05:00Z",
          }),
      };
    }
    throw new Error("Unexpected action");
  };

  const store = createStore({ storage, fetchImpl: mockFetch, debounceMs: 0 });
  await store.connect("google-sheets-gas", {
    scriptUrl: "https://script.google.com/macros/s/test/exec",
    pin: "4829",
  });

  store.upsertLocalLog(
    {
      log_key: "W1|day_1|block|2",
      week: 1,
      day_key: "day_1",
      record_type: "block",
      block_key: "2",
      done: true,
    },
    { immediate: true }
  );
  // Wait microtask for rejected push
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(Object.keys(store.getState().outbox).length, 1);
  assert.equal(store.getState().syncState, "pending");

  // Simulate iOS app eviction & reopen from localStorage
  const reopened = createStore({ storage, fetchImpl: mockFetch, debounceMs: 0 });
  assert.equal(reopened.getState().bundle.meta.app_title, "Hybrid Strength Demo");
  assert.equal(reopened.getState().logsByKey["W1|day_1|block|2"].done, true);
  assert.equal(Object.keys(reopened.getState().outbox).length, 1);

  // Back online -> flush outbox succeeds and clears queue
  failPush = false;
  const flushRes = await reopened.flushOutbox();
  assert.equal(flushRes.ok, true);
  assert.equal(pushedBatches.length, 1);
  assert.equal(Object.keys(reopened.getState().outbox).length, 0);
  assert.equal(reopened.getState().syncState, "synced");

  // Disconnect clears localStorage completely
  reopened.disconnect();
  assert.equal(storage.getItem(STORAGE_KEY), null);
  assert.equal(reopened.getState().bundle, null);
});

test("store merges HR sessions, preserves manual links & user_confirmed segments, flushes hrOutbox, and includes HR config in quick-pair URL", async () => {
  const storage = makeMemoryStorage();
  const pushedHrBatches = [];

  const bundleWithDates = {
    ...SAMPLE_BUNDLE,
    meta: { ...SAMPLE_BUNDLE.meta, hr_zones: { hr_max: 176 } },
    weeks: [
      {
        week: 2,
        label: "Week 2",
        date_range: "2026-12-06 to 2026-12-12",
        days: [
          {
            day_key: "thursday",
            label: "Thursday",
            short_label: "THU",
            weekdays: [4],
            blocks: [{ block_key: "5", title: "5. FBB Aerobic EMOM (16m)", format: "emom", items: [] }],
          },
          {
            day_key: "wed",
            label: "Wed AM / Tue PM",
            short_label: "WED/TUE",
            weekdays: [2, 3],
            blocks: [],
          },
        ],
      },
    ],
  };

  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.action === "pull") {
      return {
        text: async () =>
          JSON.stringify({
            ok: true,
            bundle: bundleWithDates,
            logs: [],
            hrSessions: [],
            serverTime: "2026-12-12T12:00:00Z",
          }),
      };
    }
    if (body.action === "push_hr") {
      pushedHrBatches.push(body.sessions);
      return {
        text: async () =>
          JSON.stringify({ ok: true, synced: body.sessions.length, warnings: [], serverTime: "2026-12-12T12:05:00Z" }),
      };
    }
    throw new Error("Unexpected action " + body.action);
  };

  const store = createStore({ storage, fetchImpl: mockFetch, debounceMs: 0 });
  await store.connect("google-sheets-gas", {
    scriptUrl: "https://script.google.com/macros/s/test/exec",
    pin: "4829",
  });

  store.setHrConfig("google-health-v4", {
    clientId: "example-123.apps.googleusercontent.com",
    lookbackDays: 14,
  });

  // Quick-pair URL includes HR config cleanly
  const pairUrl = store.buildQuickPairUrl("https://example.github.io/pwa/");
  const parsedPair = store.parseQuickPairHash(pairUrl.slice(pairUrl.indexOf("#")));
  assert.equal(parsedPair.hrProviderId, "google-health-v4");
  assert.equal(parsedPair.hrConfig.clientId, "example-123.apps.googleusercontent.com");

  // Auto-match Thursday Dec 10 (weekday 4 inside 2026-12-06..2026-12-12)
  const match = inferWorkoutDayMatch({ date_iso: "2026-12-10", end_iso: "2026-12-10T14:53:00Z" }, bundleWithDates, {});
  assert.deepEqual(match, { week: 2, dayKey: "thursday" });

  store.upsertLocalHrSessions(
    [
      {
        hr_workout_id: "gh:thu10",
        source: "google-health-v4",
        activity_type: "WORKOUT",
        display_name: "Workout",
        date_iso: "2026-12-10",
        start_iso: "2026-12-10T13:35:00Z",
        end_iso: "2026-12-10T14:53:00Z",
        duration_sec: 4680,
        avg_hr: 115,
        max_hr: 144,
        sample_step_sec: 15,
        hr_samples: Array(240).fill(110),
        zones_sec: { z1: 600, z2: 2400, z3: 600, z4: 0, z5: 0 },
        segments: [],
      },
    ],
    { immediate: false }
  );

  assert.equal(store.getHrSessionForDay(2, "thursday").hr_workout_id, "gh:thu10");
  assert.equal(Object.keys(store.getState().hrOutbox).length, 1);

  // Merge remote HR never clobbers pending hrOutbox item
  const merged = mergeRemoteHrSessions(store.getState().hrSessionsById, store.getState().hrOutbox, [
    { hr_workout_id: "gh:thu10", updated_at: "2026-12-12T23:59:59Z", avg_hr: 99 },
  ]);
  assert.equal(merged["gh:thu10"].avg_hr, 115);

  // Manual reassign to Wed/Tue + manual confirmed segment survives re-fetch
  store.matchHrSessionToDay("gh:thu10", 2, "wed");
  store.updateHrSessionSegments("gh:thu10", [
    { kind: "metcon", start_offset_sec: 1200, end_offset_sec: 2100, user_confirmed: true },
  ]);
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(pushedHrBatches.length >= 1);

  store.upsertLocalHrSessions(
    [
      {
        hr_workout_id: "gh:thu10",
        source: "google-health-v4",
        activity_type: "WORKOUT",
        date_iso: "2026-12-10",
        linked_week: null,
        linked_day_key: "",
        link_status: "unlinked",
        hr_samples: Array(240).fill(112),
        segments: [],
      },
    ],
    { immediate: false }
  );
  const kept = store.getState().hrSessionsById["gh:thu10"];
  assert.equal(kept.link_status, "manual");
  assert.equal(kept.linked_day_key, "wed");
  assert.equal(kept.segments[0].user_confirmed, true);
});
