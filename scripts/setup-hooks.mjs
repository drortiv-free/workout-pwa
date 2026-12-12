#!/usr/bin/env node
/**
 * Configure versioned Git hooks (.githooks/) for this repository.
 * Run once after cloning: `npm run setup:hooks` or `node scripts/setup-hooks.mjs`.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const major = parseInt(process.versions.node.split(".")[0], 10);
if (!Number.isFinite(major) || major < 20) {
  console.error(`[setup-hooks] ERROR: Node.js >=20 required (found ${process.versions.node}).`);
  process.exit(1);
}

const hooksDir = path.join(REPO_ROOT, ".githooks");
const hookFiles = ["_common.sh", "pre-commit", "pre-push"];
for (const name of hookFiles) {
  const full = path.join(hooksDir, name);
  if (!fs.existsSync(full)) {
    console.error(`[setup-hooks] ERROR: Missing hook file ${full}`);
    process.exit(1);
  }
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(full, 0o755);
    } catch {
      // ignore chmod failures on non-POSIX filesystems
    }
  }
}

const res = spawnSync("git", ["config", "core.hooksPath", ".githooks"], {
  cwd: REPO_ROOT,
  encoding: "utf8",
  stdio: "pipe",
});

if (res.error || res.status !== 0) {
  const detail = (res.stderr || res.stdout || (res.error && res.error.message) || "").trim();
  console.error(`[setup-hooks] ERROR: Failed to configure git core.hooksPath: ${detail}`);
  process.exit(1);
}

console.log("[setup-hooks] Configured git core.hooksPath = .githooks");
console.log(`[setup-hooks] Node.js ${process.version} verified.`);
console.log("[setup-hooks] Active hooks: pre-commit (<3s fast gate), pre-push (full test & spec gate).");
