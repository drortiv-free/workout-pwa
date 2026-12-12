import test from "node:test";
import assert from "node:assert/strict";

import {
  assertValidHrAdapter,
  computeHrRecovery1m,
  deriveLocalDateIso,
  HR_SCHEMA_VERSION,
  normalizeHeartRateSession,
  parseUtcOffsetSeconds,
  resolveHrZones,
} from "../docs/src/hr/hr-interface.js";
import { getHrAdapter, listHrAdapters, registerHrAdapter } from "../docs/src/hr/hr-registry.js";
import {
  buildGoogleHealthAuthUrl,
  GOOGLE_HEALTH_SCOPES,
  googleHealthV4Adapter,
} from "../docs/src/hr/google-health-v4.js";

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

test("hr-registry registers google-health-v4 and validates custom adapters", () => {
  const gh = getHrAdapter("google-health-v4");
  assert.ok(gh, "google-health-v4 should be pre-registered");
  assert.ok(listHrAdapters().some((a) => a.id === "google-health-v4"));

  assert.throws(() => assertValidHrAdapter({ id: "broken" }), /missing non-empty string field/i);

  const custom = {
    id: "test-mock-hr",
    label: "Test Mock HR",
    description: "Synthetic test adapter",
    configFields: [],
    validateConfig: () => ({ ok: true }),
    hasValidSession: () => true,
    beginAuth: () => {},
    completeAuthFromUrl: () => ({ ok: false, handled: false }),
    clearSession: () => {},
    fetchWorkouts: async () => [],
  };
  registerHrAdapter(custom);
  assert.equal(getHrAdapter("test-mock-hr").label, "Test Mock HR");
});

test("deriveLocalDateIso respects UTC offset across midnight boundaries", () => {
  assert.equal(parseUtcOffsetSeconds("7200s"), 7200);
  assert.equal(parseUtcOffsetSeconds("-18000s"), -18000);
  assert.equal(parseUtcOffsetSeconds("+02:00"), 7200);

  // 2026-12-09 22:30Z + 2h = 2026-12-10 00:30 local -> must be 2026-12-10!
  assert.equal(deriveLocalDateIso("2026-12-09T22:30:00Z", 7200), "2026-12-10");
  // Early morning 04:43Z + 2h = 06:43 local
  assert.equal(deriveLocalDateIso("2026-12-06T04:43:29Z", 7200), "2026-12-06");
});

test("normalizeHeartRateSession sorts reverse-chronological ~5s points, bins to 15s, and computes recovery & zones", () => {
  const startMs = Date.parse("2026-12-10T13:35:00Z");
  // Build 3 minutes of reverse-chronological 5-second points:
  // min 0..1: 120 bpm, min 1..2: 160 bpm (peak), min 2..3: drops to 130 bpm (1m HRR = 30 bpm)
  const rawSamples = [];
  for (let sec = 0; sec < 180; sec += 5) {
    const bpm = sec < 60 ? 120 : sec < 120 ? 160 : 130;
    rawSamples.push({
      time_iso: new Date(startMs + sec * 1000).toISOString(),
      bpm,
    });
  }
  rawSamples.reverse(); // Mirror Google Health API reverse-chronological order

  const zones = resolveHrZones({ hr_max: 176 });
  assert.equal(zones.hr_max, 176);

  const session = normalizeHeartRateSession(
    {
      hr_workout_id: "gh:999",
      source: "google-health-v4",
      activity_type: "WORKOUT",
      display_name: "Workout",
      start_iso: "2026-12-10T13:35:00Z",
      end_iso: "2026-12-10T13:38:00Z",
      utc_offset_sec: 7200,
      active_kcal: 85,
      raw_samples: rawSamples,
    },
    zones
  );

  assert.equal(session.schema_version, HR_SCHEMA_VERSION);
  assert.equal(session.date_iso, "2026-12-10");
  assert.equal(session.sample_step_sec, 15);
  assert.equal(session.hr_samples.length, 12); // 180s / 15s
  assert.equal(session.hr_samples[0], 120);
  assert.equal(session.hr_samples[5], 160);
  assert.equal(session.hr_samples[10], 130);
  assert.equal(session.min_hr, 120);
  assert.equal(session.max_hr, 160);
  assert.equal(session.hr_recovery_1m, 30);
  assert.equal(session.zones_sec.z5, 60); // 160 >= 90% of 176 (158)
  assert.equal(computeHrRecovery1m([120, 125]), null); // too short

  // Peak mid-metcon (170), finish 1 min later at 165, then recover to 135 over next 60s -> HRR-1m = 30 bpm
  const rampCurve = [
    150, 155, 170, 170, // mid-metcon peak
    166, 166, 165, 165, // final working minute
    152, 144, 138, 135, 135, // post-metcon recovery
  ];
  const hrr = computeHrRecovery1m(rampCurve, 15);
  assert.ok(hrr >= 26 && hrr <= 32, `Expected post-metcon HRR ~30 bpm, got ${hrr}`);
});

test("google-health-v4 OAuth URL uses health-only scopes without prompt=consent and completes callback cleanly", () => {
  const url = buildGoogleHealthAuthUrl({
    clientId: "example-client.apps.googleusercontent.com",
    redirectUri: "https://example.github.io/app/",
    state: "nonce-abc",
  });
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get("response_type"), "token");
  assert.equal(parsed.searchParams.get("prompt"), null);
  assert.equal(parsed.searchParams.get("scope"), GOOGLE_HEALTH_SCOPES.join(" "));
  assert.equal(parsed.searchParams.get("state"), "nonce-abc");

  const storage = makeMemoryStorage();
  const mismatch = googleHealthV4Adapter.completeAuthFromUrl(
    "https://example.github.io/app/#access_token=tok123&expires_in=3600&state=wrong",
    "nonce-abc",
    { storage }
  );
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.handled, true);

  const ok = googleHealthV4Adapter.completeAuthFromUrl(
    "https://example.github.io/app/#access_token=tok123&expires_in=3600&state=nonce-abc",
    "nonce-abc",
    { storage, nowMs: 1_000_000 }
  );
  assert.equal(ok.ok, true);
  assert.equal(googleHealthV4Adapter.hasValidSession({}, { storage, nowMs: 1_100_000 }), true);
  assert.equal(googleHealthV4Adapter.hasValidSession({}, { storage, nowMs: 5_000_000 }), false);
});

test("google-health-v4 fetches paginated exercises & reverse-sorted HR points, filtering WALKING by default", async () => {
  const storage = makeMemoryStorage();
  googleHealthV4Adapter.completeAuthFromUrl(
    "https://example.github.io/app/#access_token=live_tok&expires_in=3600&state=st1",
    "st1",
    { storage }
  );

  const requestedUrls = [];
  const mockFetch = async (url, opts) => {
    requestedUrls.push({ url, auth: opts.headers.Authorization });
    if (url.includes("/exercise/dataPoints")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          dataPoints: [
            {
              name: "users/1/dataTypes/exercise/dataPoints/walk1",
              exercise: {
                interval: {
                  startTime: "2026-12-09T09:00:00Z",
                  startUtcOffset: "7200s",
                  endTime: "2026-12-09T10:00:00Z",
                },
                exerciseType: "WALKING",
                displayName: "Walk",
                metricsSummary: { caloriesKcal: 180 },
              },
            },
            {
              name: "users/1/dataTypes/exercise/dataPoints/gym1",
              exercise: {
                interval: {
                  startTime: "2026-12-10T13:35:00Z",
                  startUtcOffset: "7200s",
                  endTime: "2026-12-10T13:37:00Z",
                },
                exerciseType: "WORKOUT",
                displayName: "Workout",
                metricsSummary: { caloriesKcal: 412, averageHeartRateBeatsPerMinute: "115" },
              },
            },
          ],
        }),
      };
    }
    if (url.includes("/heart-rate/dataPoints") && !url.includes("pageToken=p2")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          dataPoints: [
            { heartRate: { sampleTime: { physicalTime: "2026-12-10T13:36:55Z" }, beatsPerMinute: "140" } },
            { heartRate: { sampleTime: { physicalTime: "2026-12-10T13:36:30Z" }, beatsPerMinute: "136" } },
          ],
          nextPageToken: "p2",
        }),
      };
    }
    if (url.includes("pageToken=p2")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          dataPoints: [
            { heartRate: { sampleTime: { physicalTime: "2026-12-10T13:35:30Z" }, beatsPerMinute: "104" } },
            { heartRate: { sampleTime: { physicalTime: "2026-12-10T13:35:05Z" }, beatsPerMinute: "100" } },
          ],
        }),
      };
    }
    throw new Error("Unexpected URL " + url);
  };

  const cfg = { clientId: "demo-123.apps.googleusercontent.com", lookbackDays: 14 };
  const workouts = await googleHealthV4Adapter.fetchWorkouts(
    cfg,
    { startDateIso: "2026-12-01", includeAllTypes: false, hrZones: { hr_max: 176 }, storage },
    mockFetch
  );

  assert.equal(workouts.length, 1); // WALKING filtered out
  assert.equal(workouts[0].hr_workout_id, "gh:gym1");
  assert.equal(workouts[0].date_iso, "2026-12-10");
  assert.equal(workouts[0].min_hr, 100);
  assert.equal(workouts[0].max_hr, 140);
  assert.equal(workouts[0].hr_samples[0], 100); // Sorted chronologically!
  assert.equal(workouts[0].hr_samples[workouts[0].hr_samples.length - 1], 140);
  assert.ok(requestedUrls.some((r) => r.url.includes("civil_start_time")));
  assert.ok(requestedUrls.some((r) => r.url.includes("pageToken=p2")));
});

test("google-health-v4 clears cached token on HTTP 401/403 auth error", async () => {
  const storage = makeMemoryStorage();
  googleHealthV4Adapter.completeAuthFromUrl(
    "https://example.github.io/app/#access_token=bad_tok&expires_in=3600&state=s",
    "s",
    { storage }
  );
  assert.equal(googleHealthV4Adapter.hasValidSession({}, { storage }), true);

  const mock401 = async () => ({
    ok: false,
    status: 401,
    json: async () => ({ error: { message: "Invalid Credentials" } }),
  });

  await assert.rejects(
    () =>
      googleHealthV4Adapter.fetchWorkouts(
        { clientId: "demo-123.apps.googleusercontent.com" },
        { startDateIso: "2026-12-01", storage },
        mock401
      ),
    /expired/i
  );
  assert.equal(googleHealthV4Adapter.hasValidSession({}, { storage }), false);
});
