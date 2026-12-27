// Drift test: sitemap.xml must list exactly the pages sitemap.py would
// generate from the current tree — no missing pages, no stale entries.
//
// sitemap.xml is a committed artifact that nothing regenerated or checked:
// /models.html, /chat/rust.html and /platform/ shipped without ever being
// added to it (132 URLs listed vs 135 generated). Regenerating alone would
// drift again with the next new page, so this test recomputes the expected
// set with the same rules as sitemap.py and fails until `npm run sitemap`
// is run. Keep SKIP_DIRS / SKIP_FILES / REDIRECT in sync with sitemap.py.
//
// Run with: node --test scripts/sitemap.test.mjs

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const BASE_URL = "https://g4f.dev";

// Mirrors sitemap.py.
const SKIP_DIRS = new Set([
  ".git", ".github", "node_modules", "private", "dist", "unfinished",
  "workers", "scripts", "etc", "cmd", "api", "background",
]);
const SKIP_FILES = new Set([
  "404.html", "template.html", "error-popup.html", "test-webgpu-models.html",
  "background.html",
]);
// Pages that only redirect elsewhere are not indexed.
const REDIRECT = /<meta[^>]+http-equiv=["']refresh["']/i;
// Locale-prefixed copies are generated at deploy time and listed via hreflang.
const LOCALE_DIR = /^[a-z]{2}$/;

// Python urllib.parse.quote(rel_path) with its default safe="/": everything
// except unreserved characters and "/" is percent-encoded. encodeURIComponent
// additionally leaves !'()* unescaped, so encode those too.
function quotePath(relPath) {
  return encodeURIComponent(relPath)
    .replaceAll("%2F", "/")
    .replace(/[!\'()*]/g, (ch) =>
      "%" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
}

function expectedUrls() {
  const urls = [];
  const walk = (dir) => {
    const relDir = relative(ROOT, dir);
    const top = relDir.split(sep)[0];
    if (top && SKIP_DIRS.has(top)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (relDir === "" && LOCALE_DIR.test(entry.name)) continue;
        walk(path);
      } else if (entry.name.endsWith(".html") && !SKIP_FILES.has(entry.name)) {
        // sitemap.py only scans the first 4096 bytes for the redirect meta.
        const head = readFileSync(path, "utf8").slice(0, 4096);
        if (REDIRECT.test(head)) continue;
        let relPath = relative(ROOT, path).split(sep).join("/");
        if (relPath.endsWith("index.html")) {
          relPath = relPath.slice(0, -"index.html".length);
        }
        urls.push(`${BASE_URL}/${quotePath(relPath)}`);
      }
    }
  };
  walk(ROOT);
  // sitemap.py sorts by (slash count, URL) and dedupes.
  return [...new Set(urls)].sort(
    (a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
}

function listedUrls() {
  const xml = readFileSync(join(ROOT, "sitemap.xml"), "utf8");
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
}

test("sitemap.xml matches the pages sitemap.py generates", () => {
  const expected = expectedUrls();
  const listed = listedUrls();
  const missing = expected.filter((url) => !listed.includes(url));
  const stale = listed.filter((url) => !expected.includes(url));
  assert.deepEqual(
    { missing, stale },
    { missing: [], stale: [] },
    "sitemap.xml is out of date — run `npm run sitemap` and commit the result");
  assert.deepEqual(listed, expected, "sitemap.xml order differs from sitemap.py output");
});

test("every sitemap URL maps to a file in the tree", () => {
  for (const url of listedUrls()) {
    assert.ok(url.startsWith(`${BASE_URL}/`), `unexpected sitemap URL: ${url}`);
    let relPath = decodeURIComponent(url.slice(BASE_URL.length + 1));
    if (relPath === "" || relPath.endsWith("/")) relPath += "index.html";
    assert.ok(existsSync(join(ROOT, relPath)), `${url} -> missing file ${relPath}`);
  }
});
