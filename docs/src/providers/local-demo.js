import { normalizePlanBundle } from "./provider-interface.js";

/**
 * Built-in zero-PII local preview provider backed by ./starter-plan.json.
 * Lets new users preview all PWA capabilities offline before setting up a cloud backend.
 */
export const localDemoProvider = {
  id: "local-demo",
  label: "Local Demo (Offline Sample)",
  description: "Preview the app offline using a generic 3-day sample program (saved locally on this device only).",
  configFields: [],

  validateConfig() {
    return { ok: true };
  },

  parsePairPayload() {
    return {};
  },

  async pull(config, fetchImpl = globalThis.fetch) {
    if (config && config.inlineBundle) {
      return {
        bundle: normalizePlanBundle(config.inlineBundle),
        logs: [],
        serverTime: new Date().toISOString(),
      };
    }
    const url = (config && config.planUrl) || "./starter-plan.json";
    const res = await fetchImpl(url);
    if (!res.ok) {
      throw new Error(`Could not load sample plan (${res.status}).`);
    }
    const raw = await res.json();
    return {
      bundle: normalizePlanBundle(raw),
      logs: [],
      serverTime: new Date().toISOString(),
    };
  },

  async push(_config, records) {
    return {
      ok: true,
      synced: Array.isArray(records) ? records.length : 0,
      skippedStale: 0,
      warnings: [],
      serverTime: new Date().toISOString(),
    };
  },
};
