import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const IGNORED_DIRS = new Set([".git", "openspec", ".agents", "node_modules"]);
const TEXT_EXT_RE = /\.(?:html|css|js|mjs|cjs|json|gs|md|sh|txt|yml|yaml)$/i;
const EXTRA_TEXT_BASENAMES = new Set([".gitignore", ".gitattributes", "pre-commit", "pre-push"]);

function walkPublicTextFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      results.push(...walkPublicTextFiles(path.join(dir, entry.name)));
      continue;
    }
    const full = path.join(dir, entry.name);
    if (
      TEXT_EXT_RE.test(entry.name) ||
      EXTRA_TEXT_BASENAMES.has(entry.name) ||
      path.basename(dir) === ".githooks"
    ) {
      results.push(full);
    }
  }
  return results.sort();
}

function walkAllFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkAllFiles(full));
    } else {
      results.push(full);
    }
  }
  return results.sort();
}

test("all public repo files contain zero PII, personal names, secrets, local user paths, or real cloud endpoints", () => {
  // Patterns built without literal sensitive prefixes/names so this file scans itself cleanly too
  const forbiddenPatterns = [
    { label: "email address", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
    { label: "Google Sheet URL ID", re: /spreadsheets\/d\/[A-Za-z0-9_-]{20,}/ },
    {
      label: "bare Sheet/Drive ID assignment",
      re: /(?:sheet_id|spreadsheet_id|folder_id|tracker_sheet_id)\s*[:=]\s*["'][A-Za-z0-9_-]{25,}["']/i,
    },
    { label: "Apps Script deployment URL", re: /script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,}/ },
    { label: "Google OAuth Client ID", re: /\b\d{10,}-[A-Za-z0-9]{10,}\.apps\.googleusercontent\.com\b/i },
    { label: "Google OAuth Client Secret", re: new RegExp("\\bGO" + "CSPX-[A-Za-z0-9_-]{16,}\\b") },
    { label: "Google API Key", re: new RegExp("\\bAI" + "za[0-9A-Za-z_-]{35}\\b") },
    { label: "Google OAuth Access Token", re: new RegExp("\\bya" + "29\\.[0-9A-Za-z._-]{20,}\\b") },
    { label: "Google OAuth Refresh Token", re: /\b1\/\/[0-9A-Za-z_-]{20,}\b/ },
    {
      label: "GitHub Token",
      re: new RegExp("\\b(?:gh" + "[pousr]_[A-Za-z0-9]{30,}|github_" + "pat_[A-Za-z0-9_]{20,})\\b"),
    },
    { label: "Private Key block", re: new RegExp("-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRI" + "VATE KEY-----") },
    { label: "Quick-Pair fragment payload", re: /#pair=[A-Za-z0-9_-]{40,}/ },
    { label: "Windows user path", re: new RegExp("[A-Za-z]:[\\\\/]Use" + "rs[\\\\/]", "i") },
    { label: "Local GoogleDrive path", re: new RegExp("[A-Za-z]:[\\\\/]Google" + "Drive", "i") },
    {
      label: "POSIX user home path",
      re: new RegExp("(?:^|[\\s\"'`(])\\/(?:Use" + "rs|ho" + "me)\\/[A-Za-z0-9._-]+\\/"),
    },
    { label: "Personal athlete name", re: new RegExp("\\bDr" + "or\\b", "i") },
  ];

  const repoRoot = path.resolve(".");
  const files = walkPublicTextFiles(repoRoot);
  assert.ok(files.length >= 25, `Expected public repo files (docs, tests, scripts, hooks, gas, README) to be scanned, got ${files.length}`);

  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    const rel = path.relative(repoRoot, file).replace(/\\/g, "/");
    for (const { label, re } of forbiddenPatterns) {
      assert.equal(
        re.test(content),
        false,
        `Forbidden ${label} (${re}) found in public file ${rel}`
      );
    }
  }
});

test("Service Worker PRECACHE_ASSETS is in exact bidirectional sync with docs/ static files", () => {
  const docsDir = path.resolve("docs");
  const swSrc = fs.readFileSync(path.join(docsDir, "sw.js"), "utf8");
  const match = swSrc.match(/PRECACHE_ASSETS\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(match, "PRECACHE_ASSETS array should exist in docs/sw.js");

  const assetMatches = [...match[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
  assert.ok(assetMatches.includes("./"), "PRECACHE_ASSETS should include './'");

  const precacheSet = new Set(assetMatches.filter((rel) => rel !== "./"));
  const diskFiles = walkAllFiles(docsDir)
    .map((abs) => "./" + path.relative(docsDir, abs).replace(/\\/g, "/"))
    .filter((rel) => rel !== "./sw.js");
  const diskSet = new Set(diskFiles);

  const missingOnDisk = [...precacheSet].filter((rel) => !diskSet.has(rel));
  const missingFromPrecache = [...diskSet].filter((rel) => !precacheSet.has(rel));

  assert.deepEqual(missingOnDisk, [], `Precached assets missing on disk: ${missingOnDisk.join(", ")}`);
  assert.deepEqual(
    missingFromPrecache,
    [],
    `Static files in docs/ missing from docs/sw.js PRECACHE_ASSETS: ${missingFromPrecache.join(", ")}`
  );
});

test("docs/starter-plan.json and templates/starter-plan.json stay in exact parity", () => {
  const docsPlan = fs.readFileSync(path.resolve("docs/starter-plan.json"), "utf8").replace(/\r\n/g, "\n");
  const tplPlan = fs.readFileSync(path.resolve("templates/starter-plan.json"), "utf8").replace(/\r\n/g, "\n");
  assert.equal(docsPlan, tplPlan, "docs/starter-plan.json and templates/starter-plan.json must remain identical");
});

test("docs/manifest.json icons exist on disk and .githooks use LF line endings", () => {
  const docsDir = path.resolve("docs");
  const manifest = JSON.parse(fs.readFileSync(path.join(docsDir, "manifest.json"), "utf8"));
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0, "manifest.json should declare icons");
  for (const icon of manifest.icons) {
    const abs = path.resolve(docsDir, String(icon.src || ""));
    assert.equal(fs.existsSync(abs), true, `Manifest icon missing on disk: ${icon.src}`);
  }

  const hooksDir = path.resolve(".githooks");
  if (fs.existsSync(hooksDir)) {
    for (const entry of fs.readdirSync(hooksDir)) {
      const content = fs.readFileSync(path.join(hooksDir, entry), "utf8");
      assert.equal(content.includes("\r\n"), false, `.githooks/${entry} must use LF line endings`);
    }
  }
});
