/**
 * Registry of pluggable HrAcquisitionAdapter implementations.
 * Adding a new HR source (e.g., Health Auto Export Drive JSON, Intervals.icu, iOS Shortcut)
 * only requires implementing HrAcquisitionAdapter and registering it here.
 */

import { assertValidHrAdapter } from "./hr-interface.js";
import { googleHealthV4Adapter } from "./google-health-v4.js";

const adapters = new Map();

export function registerHrAdapter(adapter) {
  assertValidHrAdapter(adapter);
  adapters.set(String(adapter.id).trim(), adapter);
  return adapter;
}

export function getHrAdapter(id) {
  return adapters.get(String(id || "").trim()) || null;
}

export function listHrAdapters() {
  return [...adapters.values()];
}

export function getDefaultHrAdapterId() {
  return "google-health-v4";
}

registerHrAdapter(googleHealthV4Adapter);
