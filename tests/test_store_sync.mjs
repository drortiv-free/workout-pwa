import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createStore, mergeRemoteLogs, STORAGE_KEY } from "../docs/src/store.js";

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
