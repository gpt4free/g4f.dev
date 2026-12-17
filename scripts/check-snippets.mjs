// Validates snippet catalog coverage for the static pages.
//
// The challenge worker offers the strings in dist/js/snippets/*.json to
// community translators; a page string that is in no catalog can never be
// translated, and a catalog that is not listed in the worker's
// SNIPPET_PAGES is never offered. This check fails when:
//   - a catalog file is missing from SNIPPET_PAGES (or vice versa),
//   - a translatable string on a root *.html page (text node, visible
//     attribute, or dynamic t("...") call) is in no catalog,
//   - a catalog or bundled translation file is invalid JSON.
// Translation coverage per language is reported but not enforced: missing
// entries fall back to English until the community translates them.
//
// Usage: node scripts/check-snippets.mjs
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { normalizeText } from "./build-locales.mjs";

// G4F_SNIPPETS_ROOT overrides the tree to check (used by the negative
// test in check-snippets.test.mjs with a fixture tree).
const ROOT = process.env.G4F_SNIPPETS_ROOT || join(import.meta.dirname, "..");
const SNIPPETS_DIR = join(ROOT, "dist/js/snippets");
const TRANSLATIONS_DIR = join(ROOT, "dist/js/translations");

// Strings that are not UI copy: code samples, brands, key names, fragments
// of sentences split by inline markup that are translated as part of the
// surrounding catalog entries.
const ALLOWLIST = new Set([
    "GPT4Free", "Discord", "Ctrl", "Enter", "code", "&copy;", "&middot;",
    "&rsaquo;", "github", "gpt4free/g4f.dev", "discord.gg/qXA4Wf4Fsm",
    // Redirect stubs (api_key.html, manifest.html, rust.html) and the 404
    // page, which the locale build skips, are not localized.
    "Redirecting to", "members area", "manifesto", "chat",
    "Page not found · GPT4Free", "This page does not exist.",
    "The link may be outdated, or the page moved during a redesign.",
    "Go home", "loading web-llm from esm.run …",
    // chat/rust.html: model name, CLI command and API-key format placeholder.
    "auto", "g4f api", "g4f_...",
]);
const isCodeLike = (text) =>
    !/[A-Za-z]/.test(text) ||
    /[{};=<>]|\(\)|https?:\/\/|^\S+@\S+$/.test(text) ||
    /^[a-z]+([A-Z][a-z]+)+$/.test(text) ||
    /^(pip|npm|curl|from|import|const|await|new|print|true|false|openai|OpenAI)\b/.test(text) ||
    text.includes("client.chat.completions") ||
    text.includes("g4f.dev/dist/js/client.js") ||
    text.includes("g4f.space/api/") ||
    // Code-sample fragments from index.html (syntax-highlighted spans).
    /^[\[\]().,\\#"]/.test(text) || text.endsWith('"') ||
    text.includes("choices[") || text.includes("?.") ||
    ["create", "chunk", "of", "append", "for await", "g4f.client"].includes(text);

const decode = (value) => value.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi,
    (match, entity) => {
        const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
            nbsp: "\u00a0", copy: "©", middot: "·", rsaquo: "›",
            hellip: "…", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘",
            rdquo: "”", ldquo: "“" };
        if (named[entity]) return named[entity];
        const code = entity[0] === "#"
            ? (entity[1] === "x" ? parseInt(entity.slice(2), 16)
                                 : parseInt(entity.slice(1), 10))
            : NaN;
        try {
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        } catch {
            return match;
        }
    },
);

let failed = false;
const fail = (message) => { failed = true; console.error(`✘ ${message}`); };

// --- Catalogs vs worker SNIPPET_PAGES --------------------------------------
const catalogFiles = readdirSync(SNIPPETS_DIR)
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length))
    .sort();
const worker = readFileSync(join(ROOT, "workers/challenge-worker.js"), "utf8");
const pagesMatch = /const SNIPPET_PAGES = \[([\s\S]*?)\];/.exec(worker);
const snippetPages = pagesMatch
    ? [...pagesMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort()
    : [];
for (const page of catalogFiles) {
    if (!snippetPages.includes(page)) {
        fail(`dist/js/snippets/${page}.json is not in SNIPPET_PAGES ` +
             "(workers/challenge-worker.js) — its strings are never offered " +
             "for translation");
    }
}
for (const page of snippetPages) {
    if (!catalogFiles.includes(page)) {
        fail(`SNIPPET_PAGES lists "${page}" but dist/js/snippets/${page}.json ` +
             "does not exist");
    }
}

// --- Snippet union ----------------------------------------------------------
const union = new Set();
for (const page of catalogFiles) {
    let catalog;
    try {
        catalog = JSON.parse(
            readFileSync(join(SNIPPETS_DIR, `${page}.json`), "utf8"));
    } catch (error) {
        fail(`dist/js/snippets/${page}.json: ${error.message}`);
        continue;
    }
    for (const [group, texts] of Object.entries(catalog)) {
        if (group.startsWith("_") || !Array.isArray(texts)) continue;
        for (const text of texts) union.add(normalizeText(text));
    }
}

// --- Page string coverage ---------------------------------------------------
const pageFiles = [
    ...readdirSync(ROOT).filter((file) => file.endsWith(".html")),
    "chat/index.html",
    "chat/rust.html",
].sort();
for (const file of pageFiles) {
    const raw = readFileSync(join(ROOT, file), "utf8");
    const html = raw.replace(
        /<script\b[\s\S]*?<\/script\s*>|<style\b[\s\S]*?<\/style\s*>|<!--[\s\S]*?-->/gi,
        (match) => " ".repeat(match.length));
    const strings = new Set();
    const add = (value) => {
        const text = normalizeText(decode(value || ""));
        if (text && text.length <= 2000) strings.add(text);
    };
    for (const match of html.matchAll(/>([^<]+)</g)) add(match[1]);
    for (const match of html.matchAll(
        /\s(alt|title|placeholder|aria-label|data-tooltip|data-title)\s*=\s*(["'])([\s\S]*?)\2/gi)) {
        add(match[3]);
    }
    for (const match of raw.matchAll(/\bt\(\s*"([^"]+)"/g)) add(match[1]);
    const missing = [...strings].filter(
        (text) => !union.has(text) && !ALLOWLIST.has(text) && !isCodeLike(text));
    if (missing.length) {
        fail(`${file}: ${missing.length} string(s) in no snippet catalog:`);
        for (const text of missing.slice(0, 20)) {
            console.error(`    ${JSON.stringify(text)}`);
        }
        if (missing.length > 20) {
            console.error(`    … and ${missing.length - 20} more`);
        }
    }
}

// --- Bundled translation coverage (report only) -----------------------------
const coverage = [];
for (const file of readdirSync(TRANSLATIONS_DIR).sort()) {
    if (!file.endsWith(".json") || file === "index.json") continue;
    let translations;
    try {
        translations = JSON.parse(
            readFileSync(join(TRANSLATIONS_DIR, file), "utf8"));
    } catch (error) {
        fail(`dist/js/translations/${file}: ${error.message}`);
        continue;
    }
    const missing = [...union].filter(
        (text) => !(text in translations) || translations[text] === text);
    coverage.push(`${file.slice(0, -5)}: ${union.size - missing.length}/${union.size}`);
}
console.log(`Snippet catalogs: ${catalogFiles.length} files, ${union.size} strings`);
console.log(`Translation coverage: ${coverage.join(", ")}`);

if (failed) {
    console.error("\nSnippet check failed.");
    process.exit(1);
}
console.log("Snippet check passed.");
