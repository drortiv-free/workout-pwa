import { assertValidProvider } from "./provider-interface.js";
import { googleSheetsGasProvider } from "./google-sheets-gas.js";
import { localDemoProvider } from "./local-demo.js";

const providers = new Map();

export function registerProvider(provider) {
  assertValidProvider(provider);
  providers.set(provider.id, provider);
}

export function getProvider(id) {
  return providers.get(id) || null;
}

export function listProviders({ includeDemo = false } = {}) {
  const all = Array.from(providers.values());
  return includeDemo ? all : all.filter((p) => p.id !== "local-demo");
}

export function getDefaultProviderId() {
  return googleSheetsGasProvider.id;
}

// Register built-in providers
registerProvider(googleSheetsGasProvider);
registerProvider(localDemoProvider);
