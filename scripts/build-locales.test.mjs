import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  ALL_LOCALES,
  LOCALES,
  collectMetaSnippets,
  escapeAttribute,
  localize,
  normalizeText,
  readBundledTranslation,
  rewriteRelativeUrls,
  translateHtml,
  translateText,
} from "./build-locales.mjs";

const translations = {
  "Backend Tools & Modules": "Backend-Werkzeuge & Module",
  Home: "Startseite",
  "Send message": "Nachricht senden",
  "Search the web...": "Das Web durchsuchen...",
  "Tools & Modules": "Werkzeuge & Module",
  "Explore free AI tools.": "Entdecke kostenlose KI-Werkzeuge.",
};

test("normalizeText collapses whitespace like the runtime", () => {
  assert.equal(normalizeText("  Hello\n   world  "), "Hello world");
});

test("translateText preserves surrounding whitespace", () => {
  assert.equal(translateText("\n  Home\n", translations), "\n  Startseite\n");
  assert.equal(translateText("  ", translations), "  ");
  assert.equal(translateText("https://example.com", { "https://example.com": "x" }), "https://example.com");
  assert.equal(translateText("G4F", { G4F: "GPT4Free" }), "GPT4Free");
});

test("translateHtml translates text nodes", () => {
  const html = "<h1>Backend Tools &amp; Modules</h1><p>\n  Home\n</p>";
  const result = translateHtml(html, translations);
  assert.match(result, /^<h1>Backend-Werkzeuge &amp; Module<\/h1>/);
  assert.match(result, /\n  Startseite\n/);
});

test("translateHtml translates visible attributes", () => {
  const html = [
    '<a title="Send message" aria-label="Send message" href="/send">',
    '<button title="Send message">Send message</button>',
    '<input type="button" value="Send message">',
    '<input placeholder="Search the web...">',
    '<meta name="description" content="Explore free AI tools.">',
  ].join("");
  const result = translateHtml(html, translations);
  assert.match(result, /title="Nachricht senden"/);
  assert.match(result, /aria-label="Nachricht senden"/);
  assert.match(result, /value="Nachricht senden"/);
  assert.match(result, /placeholder="Das Web durchsuchen..."/);
  assert.match(result, /content="Entdecke kostenlose KI-Werkzeuge."/);
});

test("translateHtml translates title and every SEO meta tag", () => {
  const html = [
    "<title>Explore free AI tools.</title>",
    '<meta name="description" content="Explore free AI tools.">',
    '<meta property="og:title" content="Explore free AI tools.">',
    '<meta property="og:description" content="Explore free AI tools.">',
    '<meta name="twitter:title" content="Explore free AI tools.">',
    '<meta name="twitter:description" content="Explore free AI tools.">',
    '<meta name="keywords" content="Explore free AI tools.">',
  ].join("");
  const result = translateHtml(html, translations);
  assert.equal((result.match(/Entdecke kostenlose KI-Werkzeuge\./g) || []).length, 7);
  assert.doesNotMatch(result, /Explore free AI tools\./);
});

test("collectMetaSnippets feeds the community catalog from title and meta", () => {
  const html = [
    "<title>Explore free AI tools. &amp; more</title>",
    '<meta name="description" content="Explore free&nbsp;AI tools. &amp; more">',
    '<meta property="og:title" content="Explore free AI tools. &amp; more">',
    '<meta name="twitter:description" content="Explore free AI tools. &amp; more">',
    '<meta name="keywords" content="free AI, open source">',
    '<meta property="og:url" content="https://g4f.dev/">',
    '<meta name="viewport" content="width=device-width">',
  ].join("");
  assert.deepEqual(collectMetaSnippets(html), [
    "Explore free AI tools. & more",
    "free AI, open source",
  ]);
});

test("translateHtml leaves scripts, styles and comments alone", () => {
  const html = [
    "<script>const Home = 'Home';</script>",
    "<style>.Home{content:'Home'}</style>",
    "<!-- Home -->",
    "<p>Home</p>",
  ].join("");
  const result = translateHtml(html, translations);
  assert.match(result, /<script>const Home = 'Home';<\/script>/);
  assert.match(result, /<style>\.Home\{content:'Home'\}<\/style>/);
  assert.match(result, /<!-- Home -->/);
  assert.match(result, /<p>Startseite<\/p>/);
});

test("translateHtml escapes translated markup", () => {
  const result = translateHtml("<p>Home</p>", { Home: '<b>Start</b> & "done"' });
  assert.equal(result, "<p>&lt;b&gt;Start&lt;/b&gt; &amp; \"done\"</p>");
});

test("localize injects all locale alternates and the runtime bootstrap", () => {
  const result = localize(
    '<!doctype html><html lang="en"><head><title>Home</title></head><body><p>Home</p></body></html>',
    "chat/index.html",
    "de",
    translations,
  );
  assert.match(result, /<html lang="de" dir="ltr">/);
  assert.doesNotMatch(result, /<base\b/i);
  assert.match(result, /<p>Startseite<\/p>/);
  for (const locale of ALL_LOCALES) {
    assert.match(result, new RegExp(`hreflang="${locale}"`));
  }
  assert.match(result, /const supported = \[[\s\S]*"zh"[\s\S]*\]/);
  assert.match(result, /data-g4f-locale-runtime="1"/);
});

test("localize gives the page a locale-specific og:url and og:locale", () => {
  const result = localize(
    '<!doctype html><html lang="en"><head>'
      + '<meta property="og:url" content="https://g4f.dev/chat/">'
      + '<meta property="og:locale" content="en_US">'
      + "</head><body></body></html>",
    "chat/index.html",
    "de",
    translations,
  );
  assert.match(result, /<meta property="og:url" content="https:\/\/g4f\.dev\/de\/chat\/">/);
  assert.match(result, /<meta property="og:locale" content="de">/);
  assert.equal((result.match(/og:url/g) || []).length, 1);
  assert.equal((result.match(/og:locale/g) || []).length, 1);
});

test("localize keeps fragment links on the localized page", () => {
  const result = localize(
    '<!doctype html><html lang="en"><body><a href="#login">Login</a><a href="#">Menu</a></body></html>',
    "chat/index.html",
    "de",
  );
  // A <base> element or an absolute rewrite would drop the locale prefix and
  // send #login to /chat/ instead of /de/chat/.
  assert.match(result, /href="#login"/);
  assert.match(result, /href="#"/);
});

test("rewriteRelativeUrls makes relative assets root-absolute", () => {
  const html = [
    '<link rel="manifest" href="./manifest.webmanifest">',
    '<a href="sr.html">Screen reader</a>',
    '<a href="../chat/pro.html">Pro</a>',
    '<img src="images/strawberry.jpg">',
    '<a href="https://example.com/x">external</a>',
    '<a href="/already/absolute">absolute</a>',
  ].join("");
  const result = rewriteRelativeUrls(html, "docs/image_editing.html");
  assert.match(result, /href="\/docs\/manifest.webmanifest"/);
  assert.match(result, /href="\/docs\/sr.html"/);
  assert.match(result, /href="\/chat\/pro.html"/);
  assert.match(result, /src="\/docs\/images\/strawberry.jpg"/);
  assert.match(result, /href="https:\/\/example.com\/x"/);
  assert.match(result, /href="\/already\/absolute"/);
});

test("rewriteRelativeUrls ignores script and style content", () => {
  const html = '<script>const a = \'<a href="x">\';</script><a href="x">x</a>';
  const result = rewriteRelativeUrls(html, "docs/guide.html");
  assert.match(result, /const a = '<a href="x">'/);
  assert.match(result, /<a href="\/docs\/x">x<\/a>/);
});

test("the generated metadata catalog covers the landing pages", () => {
  const catalog = JSON.parse(
    readFileSync(new URL("../dist/js/snippets/meta.json", import.meta.url), "utf8"),
  );
  assert.ok(Array.isArray(catalog.Metadata));
  assert.ok(catalog.Metadata.includes("GPT4Free — the open gateway to frontier AI"));
  assert.ok(catalog.Metadata.includes("Chat · GPT4Free"));
  assert.ok(catalog.Metadata.some((text) => text.startsWith("GPT4Free routes requests across dozens")));
});

test("restored translation stores are available as a build fallback", () => {
  const root = new URL("..", import.meta.url).pathname;
  const german = readBundledTranslation(root, "de");
  assert.ok(Object.keys(german).length > 100);
  assert.equal(typeof german.with, "string");
  // Unknown languages fall back to an empty catalog instead of throwing.
  assert.deepEqual(readBundledTranslation(root, "xx"), {});
});

test("all API locales are unique and include the wider catalog", () => {
  assert.equal(new Set(LOCALES).size, LOCALES.length);
  assert.ok(LOCALES.includes("ja"));
  assert.ok(LOCALES.includes("kk"));
  assert.ok(LOCALES.includes("uz"));
  assert.equal(escapeAttribute('<a href="x">'), "&lt;a href=&quot;x&quot;&gt;");
});

test("legal pages are not translated: locale routes redirect to English", async () => {
  const { mkdtempSync, writeFileSync: write, readFileSync: read } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const { main } = await import("./build-locales.mjs");
  const root = mkdtempSync(joinPath(tmpdir(), "g4f-locales-"));
  write(joinPath(root, "terms.html"), '<!DOCTYPE html><html lang="en"><head><title>Terms of Service</title></head><body><p>Hello</p></body></html>');
  write(joinPath(root, "about.html"), '<!DOCTYPE html><html lang="en"><head><title>About</title></head><body><p>Hello</p></body></html>');
  await main(["--root", root, "--no-translations"]);
  const terms = read(joinPath(root, "de", "terms.html"), "utf8");
  assert.match(terms, /location\.replace\("\/terms\.html"/);
  assert.doesNotMatch(terms, /Terms of Service/);
  assert.match(read(joinPath(root, "de", "about.html"), "utf8"), /lang="de"/);
  const catalog = JSON.parse(read(joinPath(root, "dist/js/snippets/meta.json"), "utf8"));
  assert.ok(!catalog.Metadata.includes("Terms of Service"));
  assert.ok(catalog.Metadata.includes("About"));
});
