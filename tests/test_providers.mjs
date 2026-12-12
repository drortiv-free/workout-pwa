import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  assertValidProvider,
  decodePairFragment,
  encodePairFragment,
  normalizePlanBundle,
} from "../docs/src/providers/provider-interface.js";
import { getProvider, listProviders, registerProvider } from "../docs/src/providers/provider-registry.js";
import { googleSheetsGasProvider } from "../docs/src/providers/google-sheets-gas.js";
import { localDemoProvider } from "../docs/src/providers/local-demo.js";

test("starter-plan.json validates cleanly against canonical PlanBundle v1.0", () => {
  const raw = JSON.parse(fs.readFileSync(path.resolve("templates/starter-plan.json"), "utf8"));
  const norm = normalizePlanBundle(raw);
  assert.equal(norm.schema_version, "1.0");
  assert.equal(norm.weeks.length, 1);
  assert.equal(norm.weeks[0].days.length, 3);
  assert.equal(norm.meta.unit, "kg");
  assert.equal(norm.benchmarks.length, 3);
});

test("google-sheets-gas provider validates config and sends text/plain POST with redirect follow", async () => {
  assertValidProvider(googleSheetsGasProvider);
  assert.equal(googleSheetsGasProvider.validateConfig({ scriptUrl: "http://bad", pin: "1234" }).ok, false);
  assert.equal(googleSheetsGasProvider.validateConfig({ scriptUrl: "https://script.google.com/macros/s/abc/exec", pin: "12" }).ok, false);
  assert.equal(googleSheetsGasProvider.validateConfig({ scriptUrl: "https://script.google.com/macros/s/abc/exec", pin: "1234" }).ok, true);

  let captured = null;
  const mockFetch = async (url, opts) => {
    captured = { url, opts };
    return {
      text: async () =>
        JSON.stringify({
          ok: true,
          bundle: { schema_version: "1.0", meta: { app_title: "My App" }, benchmarks: [], weeks: [{ week: 1, days: [] }] },
          logs: [],
          serverTime: "2026-12-12T12:00:00Z",
        }),
    };
  };

  const res = await googleSheetsGasProvider.pull(
    { scriptUrl: "https://script.google.com/macros/s/test/exec", pin: "4829" },
    mockFetch
  );
  assert.equal(captured.opts.method, "POST");
  assert.equal(captured.opts.headers["Content-Type"], "text/plain;charset=utf-8");
  assert.equal(captured.opts.redirect, "follow");
  assert.deepEqual(JSON.parse(captured.opts.body), { pin: "4829", action: "pull" });
  assert.equal(res.bundle.meta.app_title, "My App");
});

test("google-sheets-gas provider surfaces clear error on wrong PIN", async () => {
  const mockFetch = async () => ({
    text: async () => JSON.stringify({ ok: false, error: "unauthorized" }),
  });

  await assert.rejects(
    () =>
      googleSheetsGasProvider.pull(
        { scriptUrl: "https://script.google.com/macros/s/test/exec", pin: "0000" },
        mockFetch
      ),
    /Invalid PIN/
  );
});

test("pair fragment round-trip encodes and decodes provider config cleanly", () => {
  const frag = encodePairFragment("google-sheets-gas", {
    scriptUrl: "https://script.google.com/macros/s/demo/exec",
    pin: "7788",
  });
  assert.ok(frag.startsWith("#pair="));
  const decoded = decodePairFragment(frag);
  assert.deepEqual(decoded, {
    providerId: "google-sheets-gas",
    config: {
      scriptUrl: "https://script.google.com/macros/s/demo/exec",
      pin: "7788",
    },
  });
});

test("custom third-party SyncProvider can be registered without modifying core app", () => {
  const custom = {
    id: "custom-rest-test",
    label: "Custom REST API",
    description: "Test provider",
    configFields: [{ key: "apiUrl", label: "API URL", type: "url", required: true }],
    validateConfig: () => ({ ok: true }),
    parsePairPayload: (o) => o,
    pull: async () => ({ bundle: { schema_version: "1.0", meta: {}, weeks: [] }, logs: [], serverTime: "" }),
    push: async (_c, r) => ({ ok: true, synced: r.length, serverTime: "" }),
  };
  registerProvider(custom);
  assert.equal(getProvider("custom-rest-test").label, "Custom REST API");
  assert.ok(listProviders().some((p) => p.id === "custom-rest-test"));
  assertValidProvider(localDemoProvider);
});

test("pair fragment supports optional hrProviderId + hrConfig while preserving backward compatibility", () => {
  const fragWithHr = encodePairFragment(
    "google-sheets-gas",
    { scriptUrl: "https://script.google.com/macros/s/demo/exec", pin: "7788" },
    { hrProviderId: "google-health-v4", hrConfig: { clientId: "sample-id.apps.googleusercontent.com", lookbackDays: 14 } }
  );
  const decoded = decodePairFragment(fragWithHr);
  assert.equal(decoded.providerId, "google-sheets-gas");
  assert.equal(decoded.hrProviderId, "google-health-v4");
  assert.equal(decoded.hrConfig.clientId, "sample-id.apps.googleusercontent.com");

  const normWithZones = normalizePlanBundle({
    schema_version: "1.0",
    meta: { app_title: "Zones", hr_zones: { hr_max: 176, hr_rest: 52 } },
    weeks: [],
  });
  assert.deepEqual(normWithZones.meta.hr_zones, { hr_max: 176, hr_rest: 52 });
});

test("local-demo provider supplies a synthetic HR session with auto-detected Metcon segment", async () => {
  const raw = JSON.parse(fs.readFileSync(path.resolve("templates/starter-plan.json"), "utf8"));
  const res = await localDemoProvider.pull({ inlineBundle: raw });
  assert.ok(Array.isArray(res.hrSessions) && res.hrSessions.length === 1);
  assert.equal(res.hrSessions[0].linked_day_key, "day_1");
  assert.ok(res.hrSessions[0].hr_samples.length === 240);
  assert.ok(res.hrSessions[0].segments.some((s) => s.kind === "metcon"));
});

test("google-sheets-gas pushHr sends action push_hr with sessions", async () => {
  let bodySent = null;
  const mockFetch = async (_url, opts) => {
    bodySent = JSON.parse(opts.body);
    return {
      text: async () => JSON.stringify({ ok: true, synced: 1, skipped_stale: 0, warnings: [], serverTime: "2026-12-12T12:00:00Z" }),
    };
  };
  const res = await googleSheetsGasProvider.pushHr(
    { scriptUrl: "https://script.google.com/macros/s/test/exec", pin: "4829" },
    [{ hr_workout_id: "gh:1", avg_hr: 120 }],
    mockFetch
  );
  assert.equal(bodySent.action, "push_hr");
  assert.equal(bodySent.sessions.length, 1);
  assert.equal(res.synced, 1);
});
