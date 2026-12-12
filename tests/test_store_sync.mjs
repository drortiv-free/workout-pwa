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

test("flushOutbox coalesces mid-flight edits into an immediate second pass and waits before resolving concurrent callers", async () => {
  const storage = makeMemoryStorage();
  const pushBatches = [];
  let releaseFirstPush = null;

  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.action === "pull") {
      return {
        text: async () =>
          JSON.stringify({ ok: true, bundle: SAMPLE_BUNDLE, logs: [], hrSessions: [], serverTime: "2026-12-12T12:00:00Z" }),
      };
    }
    if (body.action === "push") {
      pushBatches.push(body.records.map((r) => r.log_key));
      if (pushBatches.length === 1) {
        await new Promise((r) => {
          releaseFirstPush = r;
        });
      }
      return {
        text: async () =>
          JSON.stringify({ ok: true, synced: body.records.length, serverTime: "2026-12-12T12:01:00Z" }),
      };
    }
    throw new Error("Unexpected action " + body.action);
  };

  const store = createStore({ storage, fetchImpl: mockFetch, debounceMs: 0 });
  await store.connect("google-sheets-gas", { scriptUrl: "https://script.google.com/macros/s/test/exec", pin: "4829" });

  // Kick off push #1 (held open mid-flight)
  store.upsertLocalLog({ log_key: "W1|day_1|block|1", week: 1, day_key: "day_1", record_type: "block", done: true });
  const p1 = store.flushOutbox();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pushBatches.length, 1);

  // Edit #2 arrives mid-flight while push #1 is still running
  store.upsertLocalLog({ log_key: "W1|day_1|checkin", week: 1, day_key: "day_1", record_type: "checkin", day_status: "done" });
  let p2Resolved = false;
  const p2 = store.flushOutbox().then((res) => {
    p2Resolved = true;
    return res;
  });

  // p2 must NOT resolve early before push #2 completes
  assert.equal(p2Resolved, false);
  releaseFirstPush();

  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(res1.ok, true);
  assert.equal(res2.ok, true);
  assert.equal(res2.pendingLeft, 0);
  assert.equal(pushBatches.length, 2);
  assert.deepEqual(pushBatches[0], ["W1|day_1|block|1"]);
  assert.deepEqual(pushBatches[1], ["W1|day_1|checkin"]);
  assert.equal(store.getPendingCount(), 0);
  assert.equal(store.getState().syncState, "synced");
});

test("flushOutbox clears succeeded logs immediately even when pushHr fails with unknown_action (stale Code.gs)", async () => {
  const storage = makeMemoryStorage();
  let logPushCount = 0;

  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.action === "pull") {
      return {
        text: async () =>
          JSON.stringify({ ok: true, bundle: SAMPLE_BUNDLE, logs: [], hrSessions: [], serverTime: "2026-12-12T12:00:00Z" }),
      };
    }
    if (body.action === "push") {
      logPushCount += 1;
      return {
        text: async () => JSON.stringify({ ok: true, synced: body.records.length, serverTime: "2026-12-12T12:02:00Z" }),
      };
    }
    if (body.action === "push_hr") {
      return {
        text: async () => JSON.stringify({ ok: false, error: "unknown_action" }),
      };
    }
    throw new Error("Unexpected action");
  };

  const store = createStore({ storage, fetchImpl: mockFetch, debounceMs: 0 });
  await store.connect("google-sheets-gas", { scriptUrl: "https://script.google.com/macros/s/test/exec", pin: "4829" });

  store.upsertLocalLog({ log_key: "W1|day_1|block|1", week: 1, day_key: "day_1", record_type: "block", done: true });
  store.upsertLocalHrSessions(
    [{ hr_workout_id: "gh:hr1", date_iso: "2026-12-12", avg_hr: 130, hr_samples: [120, 130], segments: [] }],
    { immediate: false }
  );

  const res = await store.flushOutbox();
  assert.equal(res.ok, false);
  assert.equal(logPushCount, 1);
  assert.equal(Object.keys(store.getState().outbox).length, 0); // Logs cleared immediately!
  assert.equal(Object.keys(store.getState().hrOutbox).length, 1); // Only HR remains queued
  assert.match(store.getState().syncError, /Update & redeploy Code\.gs \(New version\)/);

  // Subsequent flush does NOT re-send the already-cleared log
  await store.flushOutbox();
  assert.equal(logPushCount, 1);
});

test("HR unlink (dismissed), clear segments, unchanged re-fetch, and mergeRemoteHrSessions protection", async () => {
  const storage = makeMemoryStorage();
  const pushedHr = [];
  const bundleWithWeek = {
    ...SAMPLE_BUNDLE,
    weeks: [
      {
        week: 2,
        label: "Week 2",
        date_range: "2026-12-06 to 2026-12-12",
        days: [{ day_key: "thursday", label: "Thursday", weekdays: [4], blocks: [] }],
      },
    ],
  };

  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.action === "pull") {
      return {
        text: async () =>
          JSON.stringify({ ok: true, bundle: bundleWithWeek, logs: [], hrSessions: [], serverTime: "2026-12-12T12:00:00Z" }),
      };
    }
    if (body.action === "push_hr") {
      pushedHr.push(...body.sessions);
      return {
        text: async () => JSON.stringify({ ok: true, synced: body.sessions.length, serverTime: "2026-12-12T12:05:00Z" }),
      };
    }
    throw new Error("Unexpected action");
  };

  let clockMs = Date.parse("2026-12-12T12:00:00Z");
  const store = createStore({ storage, fetchImpl: mockFetch, debounceMs: 0, nowFn: () => new Date(clockMs) });
  await store.connect("google-sheets-gas", { scriptUrl: "https://script.google.com/macros/s/test/exec", pin: "4829" });

  const baseWorkout = {
    hr_workout_id: "gh:w1",
    source: "google-health-v4",
    activity_type: "WORKOUT",
    display_name: "Workout",
    date_iso: "2026-12-10",
    start_iso: "2026-12-10T13:00:00Z",
    end_iso: "2026-12-10T14:00:00Z",
    duration_sec: 3600,
    avg_hr: 120,
    max_hr: 155,
    sample_step_sec: 15,
    hr_samples: Array(240).fill(120),
    zones_sec: { z1: 600, z2: 2400, z3: 600, z4: 0, z5: 0 },
    segments: [],
  };

  const u1 = store.upsertLocalHrSessions([baseWorkout], { immediate: false });
  assert.equal(u1.length, 1);
  assert.equal(store.getHrSessionForDay(2, "thursday").hr_workout_id, "gh:w1");
  await store.flushOutbox();

  // Identical re-fetch does NOT bump updated_at or re-queue hrOutbox
  clockMs += 60_000;
  const uSame = store.upsertLocalHrSessions([baseWorkout], { immediate: false });
  assert.equal(uSame.length, 0);
  assert.equal(Object.keys(store.getState().hrOutbox).length, 0);

  // User unlinks -> link_status: "dismissed" + link_intent: "user"
  clockMs += 60_000;
  store.unlinkHrSession("gh:w1");
  await store.flushOutbox();
  assert.equal(store.getHrSessionForDay(2, "thursday"), null);
  assert.equal(store.getState().hrSessionsById["gh:w1"].link_status, "dismissed");
  assert.equal(pushedHr.at(-1).link_status, "dismissed");
  assert.equal(pushedHr.at(-1).link_intent, "user");

  // Re-fetch with updated metrics STILL respects dismissed link (never auto-relinks!)
  clockMs += 60_000;
  store.upsertLocalHrSessions([{ ...baseWorkout, avg_hr: 121 }], { immediate: false });
  assert.equal(store.getState().hrSessionsById["gh:w1"].link_status, "dismissed");
  assert.equal(store.getHrSessionForDay(2, "thursday"), null);
  await store.flushOutbox();

  // User explicitly clears segments -> segments_cleared: true + segments_intent: "user"
  clockMs += 60_000;
  store.updateHrSessionSegments("gh:w1", []);
  await store.flushOutbox();
  assert.equal(store.getState().hrSessionsById["gh:w1"].segments_cleared, true);
  assert.equal(pushedHr.at(-1).segments_intent, "user");

  // mergeRemoteHrSessions protects local dismissed link + segments_cleared against non-user remote auto-sync
  const merged = mergeRemoteHrSessions(store.getState().hrSessionsById, {}, [
    {
      ...baseWorkout,
      updated_at: "2026-12-12T23:00:00Z",
      linked_week: 2,
      linked_day_key: "thursday",
      link_status: "auto",
      segments: [{ kind: "metcon", start_offset_sec: 1200, end_offset_sec: 2100, user_confirmed: false }],
    },
  ]);
  assert.equal(merged["gh:w1"].link_status, "dismissed");
  assert.equal(merged["gh:w1"].linked_week, null);
  assert.deepEqual(merged["gh:w1"].segments, []);
  assert.equal(merged["gh:w1"].segments_cleared, true);
});

test("date_iso preserved across edits, activeWeek advances on new calendar day, and PIN rotation keeps outbox", async () => {
  const storage = makeMemoryStorage();
  let publishedActiveWeek = 1;
  let currentNow = new Date("2026-12-10T10:00:00Z");

  const makeBundle = () => ({
    ...SAMPLE_BUNDLE,
    meta: { ...SAMPLE_BUNDLE.meta, active_week: publishedActiveWeek },
    weeks: [
      { week: 1, label: "Week 1", date_range: "2026-12-06 to 2026-12-12", days: SAMPLE_BUNDLE.weeks[0].days },
      { week: 2, label: "Week 2", date_range: "2026-12-13 to 2026-12-19", days: SAMPLE_BUNDLE.weeks[0].days },
    ],
  });

  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.action === "pull") {
      return {
        text: async () =>
          JSON.stringify({ ok: true, bundle: makeBundle(), logs: [], hrSessions: [], serverTime: currentNow.toISOString() }),
      };
    }
    return { text: async () => JSON.stringify({ ok: true, synced: 0, serverTime: currentNow.toISOString() }) };
  };

  const store = createStore({ storage, fetchImpl: mockFetch, debounceMs: 0, nowFn: () => currentNow });
  await store.connect("google-sheets-gas", { scriptUrl: "https://script.google.com/macros/s/test/exec", pin: "4829" });

  // Log on Dec 10, then edit on Dec 12 -> original date_iso ("2026-12-10") must be preserved!
  store.upsertLocalLog({ log_key: "W1|day_1|checkin", week: 1, day_key: "day_1", record_type: "checkin", notes: "Initial" });
  assert.equal(store.getState().logsByKey["W1|day_1|checkin"].date_iso, "2026-12-10");

  currentNow = new Date("2026-12-12T10:00:00Z");
  store.upsertLocalLog({ log_key: "W1|day_1|checkin", week: 1, day_key: "day_1", record_type: "checkin", notes: "Edited later" });
  assert.equal(store.getState().logsByKey["W1|day_1|checkin"].date_iso, "2026-12-10");

  // Re-pairing with rotated PIN on the SAME normalized scriptUrl preserves outbox!
  await store.connect("google-sheets-gas", { scriptUrl: "https://script.google.com/macros/s/test/exec/", pin: "9999" });
  assert.equal(Object.keys(store.getState().outbox).length, 1);

  // Manual week pick sticks on the same day (Dec 12) even when Week 2 is published
  store.setActiveWeek(1);
  publishedActiveWeek = 2;
  await store.refresh();
  assert.equal(store.getState().activeWeek, 1);

  // On a new calendar day (Dec 13), refresh advances automatically to meta.active_week (2)!
  currentNow = new Date("2026-12-13T09:00:00Z");
  await store.refresh();
  assert.equal(store.getState().activeWeek, 2);
});

test("persist handles QuotaExceededError gracefully by evicting oldest unlinked hr_samples without crashing or losing outbox", async () => {
  const rawMap = new Map();
  let maxBytes = Infinity;
  const quotaStorage = {
    getItem: (k) => (rawMap.has(k) ? rawMap.get(k) : null),
    setItem: (k, v) => {
      const s = String(v);
      if (s.length > maxBytes) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      rawMap.set(k, s);
    },
    removeItem: (k) => rawMap.delete(k),
  };

  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.action === "pull") {
      return {
        text: async () =>
          JSON.stringify({
            ok: true,
            bundle: SAMPLE_BUNDLE,
            logs: [],
            hrSessions: [
              {
                hr_workout_id: "gh:old_unlinked",
                updated_at: "2026-12-01T12:00:00Z",
                start_iso: "2026-12-01T12:00:00Z",
                link_status: "unlinked",
                linked_week: null,
                linked_day_key: "",
                hr_samples: Array(2000).fill(115), // ~8KB
              },
            ],
            serverTime: "2026-12-12T12:00:00Z",
          }),
      };
    }
    return { text: async () => JSON.stringify({ ok: true, synced: 1, serverTime: "2026-12-12T12:05:00Z" }) };
  };

  const store = createStore({ storage: quotaStorage, fetchImpl: mockFetch, debounceMs: 0 });
  await store.connect("google-sheets-gas", { scriptUrl: "https://script.google.com/macros/s/test/exec", pin: "4829" });
  const beforeLen = rawMap.get(STORAGE_KEY).length;

  // Set quota cap just below current size so next log edit triggers QuotaExceededError
  maxBytes = beforeLen - 100;
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });

  // Must NOT throw, MUST notify subscribers, MUST keep outbox intact, and MUST evict old unlinked hr_samples
  store.upsertLocalLog({ log_key: "W1|day_1|block|1", week: 1, day_key: "day_1", record_type: "block", done: true });
  assert.equal(notified, 1);
  assert.equal(Object.keys(store.getState().outbox).length, 1);
  assert.deepEqual(store.getState().hrSessionsById["gh:old_unlinked"].hr_samples, []);
  assert.equal(store.getState().syncError, "");

  // Even when quota is impossibly tiny (10 bytes), setState still notifies instead of throwing
  maxBytes = 10;
  store.upsertLocalLog({ log_key: "W1|day_1|block|2", week: 1, day_key: "day_1", record_type: "block", done: true });
  assert.equal(notified, 2);
  assert.match(store.getState().syncError, /Local storage full/i);
});

test("local-demo provider never transitions syncState to pending on local log or HR edits", async () => {
  const storage = makeMemoryStorage();
  const store = createStore({ storage, debounceMs: 500 });
  await store.connect("local-demo", { inlineBundle: SAMPLE_BUNDLE });
  assert.equal(store.getState().syncState, "synced");

  store.upsertLocalLog({ log_key: "W1|day_1|block|1", week: 1, day_key: "day_1", record_type: "block", done: true });
  assert.equal(store.getState().syncState, "synced");
  assert.equal(store.getPendingCount(), 0);
});
