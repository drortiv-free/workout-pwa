import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

function walkFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (/\.(html|css|js|mjs|json|gs|md)$/i.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

test("public repo files contain zero personal emails, Windows user paths, sheet IDs, or Apps Script endpoints", () => {
  const forbiddenPatterns = [
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
    /spreadsheets\/d\/[A-Za-z0-9_-]{20,}/,
    /script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,}/,
    /\b\d{10,}-[A-Za-z0-9]{10,}\.apps\.googleusercontent\.com\b/i,
    /[A-Za-z]:\\Users\\/i,
    /[A-Za-z]:\\GoogleDrive/i,
  ];

  const files = [
    ...walkFiles(path.resolve("docs")),
    ...walkFiles(path.resolve("templates")),
    ...walkFiles(path.resolve("gas")),
    path.resolve("README.md"),
  ];
  assert.ok(files.length >= 12, "Expected static PWA, template, GAS, and README files to be scanned");

  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    for (const pat of forbiddenPatterns) {
      assert.equal(
        pat.test(content),
        false,
        `Forbidden personal/secret pattern ${pat} found in public file ${file}`
      );
    }
  }
});

test("Service Worker precache asset list matches existing files in docs/", () => {
  const swSrc = fs.readFileSync(path.resolve("docs/sw.js"), "utf8");
  const match = swSrc.match(/PRECACHE_ASSETS\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(match, "PRECACHE_ASSETS array should exist in sw.js");

  const assetMatches = [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(assetMatches.length >= 10);

  for (const rel of assetMatches) {
    if (rel === "./") continue;
    const abs = path.resolve("docs", rel);
    assert.equal(fs.existsSync(abs), true, `Precached asset missing on disk: ${rel}`);
  }
});
