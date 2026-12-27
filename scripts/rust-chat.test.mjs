// Guards for the rust.html breakage after the index.html feature port:
// root URL 404, phone-width composer squeezed to a 1-char column, cake
// credits pill covering the topbar/drawer, empty model/provider picker on
// the hosted site, "🎂 undefined baked", and the challenge client crashing
// on an empty network-provider list.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");

test("/rust.html redirects to /chat/rust.html", () => {
    const stub = read("rust.html");
    assert.match(stub, /url=\/chat\/rust\.html/);
    assert.match(stub, /location\.replace\("\/chat\/rust\.html"/);
});

test("mobile composer gives the textarea its own full-width row", () => {
    const css = read("chat/styles.css");
    assert.match(css, /#input \{ min-width: 0; \}/);
    const mobile = css.slice(css.indexOf("@media (max-width: 640px) {\n  .composer-inner"));
    assert.match(mobile, /\.composer-inner \{ flex-wrap: wrap;/);
    assert.match(mobile, /\.composer-inner #input \{ order: -1; flex: 1 1 100%;/);
});

test("cake credits pill sits below the rust header and under the drawer", () => {
    const css = read("chat/styles.css");
    assert.match(css, /body #g4f-cake-panel \{ z-index: 24; \}/);
    assert.match(css, /body #g4f-cake-panel \{ top: 124px;/);
});

test("hosted rust chat defaults to the g4f.space backend, not the Pages origin", () => {
    const app = read("chat/app.js");
    assert.match(app, /HOSTED \? "https:\/\/g4f\.space" : location\.origin/);
    // Settings saved with the Pages origin are migrated to the default.
    assert.match(app, /settings\.server_url\.replace\(\/\\\/\+\$\/, ""\) === location\.origin/);
});

test("provider lists fall back to the static catalog", () => {
    const app = read("chat/app.js");
    assert.match(app, /async function fallbackProviders\(\)/);
    assert.match(app, /if \(!list\.length\) \{ try \{ list = await fallbackProviders\(\); \}/);
    // /v1/providers failures (g4f.space: 530) must reject, not parse as data.
    assert.match(app, /if \(!r\.ok\) throw new Error\("HTTP " \+ r\.status\);\n        const list = await r\.json\(\);/);
    const features = read("chat/rust-features.js");
    assert.match(features, /providers = await R\(\)\.fallbackProviders\(\);/);
});

test("cake credits read the session/total status shape", () => {
    const features = read("chat/rust-features.js");
    assert.match(features, /st\.session && st\.session\.credits/);
    assert.doesNotMatch(features, /st\.accepted \+ " baked"/);
});

test("framework stub does not break getRoutedUrl feature detection", () => {
    const features = read("chat/rust-features.js");
    assert.match(features, /window\.framework\.getRoutedUrl = \(url\) =>/);
    const client = read("dist/js/client.js");
    assert.match(client, /window\.framework\?\.getRoutedUrl\?\.\(url\)/);
});

test("challenge client guards the empty network-provider list", () => {
    const challenge = read("dist/js/challenge-client.js");
    assert.match(challenge, /if \(!network\.length\) return null;/);
});

test("report_error toggle gates backend error reporting like index.html", () => {
    const app = read("chat/app.js");
    // Wired, not dead: generation errors post to /backend-api/v2/log
    // (index.html's api("log", ...)) only when the setting is on, and a
    // user-initiated stop is not an error report.
    assert.match(app, /settings\.report_error\) reportError\(/);
    assert.match(app, /msg\.error !== "Stopped\."/);
    assert.match(app, /"\/backend-api\/v2\/log"/);
    // Payload is error text + provider/model only, never message content.
    assert.doesNotMatch(app, /reportError\([^)]*messages/);
});

test("service worker precaches the rust shell and serves it offline", () => {
    const sw = read("chat/sw.js");
    for (const asset of ["/chat/rust.html", "/chat/styles.css", "/chat/app.js",
        "/chat/rust-features.js", "/chat/markdown.js", "/chat/g4f-browsing.js"]) {
        assert.ok(sw.includes(`'${asset}'`), `precache misses ${asset}`);
    }
    // Offline rust navigation returns the rust shell, not the index shell.
    assert.match(sw, /url\.pathname === '\/chat\/rust\.html'/);
    // Precached (CORE) assets must be matchable by the static handler,
    // and versioned /chat/ URLs must hit the unversioned precache entry.
    assert.match(sw, /await caches\.match\(key\)/);
    assert.match(sw, /url\.pathname\.startsWith\('\/chat\/'\)/);
});

test("rust chat carries i18n markers and a working translator", () => {
    const rust = read("chat/rust.html");
    const index = read("chat/index.html");
    const count = (html) => (html.match(/data-translate="true"/g) || []).length;
    assert.ok(count(rust) >= count(index),
        `rust markers ${count(rust)} < index markers ${count(index)}`);
    const features = read("chat/rust-features.js");
    // framework.js is not loaded on rust.html; the stub must provide the
    // translation entry points the Translate UI button calls.
    assert.match(features, /window\.framework\.translateAll = async/);
    assert.match(features, /window\.framework\.translateMarked =/);
    assert.match(features, /selectedTranslationLanguage/);
    // Picking a language must not delete the selection before reload.
    assert.doesNotMatch(features, /deleteTranslations = \(\) => \{\s*Object\.keys\(localStorage\)\.filter\(\(k\) => \/translat\/i/);
});

test("provider health panel uses the health/fallback endpoints, gracefully absent", () => {
    const app = read("chat/app.js");
    const rust = read("chat/rust.html");
    assert.match(rust, /id="provider-health-btn"/);
    assert.match(rust, /id="provider-health-panel"[^>]*hidden/);
    assert.match(app, /"\/v1\/providers\/health"/);
    assert.match(app, /"\/v1\/models\/" \+ modelPath \+ "\/fallback"/);
    // Model ids with slashes keep them (route is {model:path}).
    assert.match(app, /model\.split\("\/"\)\.map\(encodeURIComponent\)\.join\("\/"\)/);
    // Disabled providers / tools are part of the explanation request.
    assert.match(app, /query\.set\("ignored", settings\.disabled_providers\.join\(","\)\)/);
    // Absent endpoints (old server, proxy error) are a panel note, and
    // server text never goes through innerHTML.
    assert.match(app, /does not expose provider health or fallback info yet/);
    const block = app.slice(app.indexOf("function renderProviderHealth"),
        app.indexOf("async function fetchHealthJson"));
    assert.doesNotMatch(block, /innerHTML/);
});

test("provider health rendering explains the chain and survives absent data", async () => {
    const { createContext, runInContext } = await import("node:vm");
    const app = read("chat/app.js");
    const start = app.indexOf("const healthPct");
    const end = app.indexOf("async function fetchHealthJson");
    assert.ok(start > 0 && end > start);
    const makeEl = (tag) => ({
        tag, children: [], className: "", _text: "",
        set textContent(v) { this._text = String(v); this.children = []; },
        get textContent() { return this._text + this.children.map((c) => c.textContent).join(" "); },
        appendChild(c) { this.children.push(c); return c; },
    });
    const ctx = createContext({ document: { createElement: makeEl } });
    runInContext(app.slice(start, end) + "\nthis.render = renderProviderHealth;", ctx);

    const panel = makeEl("div");
    ctx.render(panel, null, null);
    assert.match(panel.textContent, /does not expose provider health/);

    ctx.render(panel, {
        resolved_model: "auto", summary: "Pollinations is tried first.",
        chain: [{ provider: "<img src=x>", status: "selected", provider_model: "openai",
            reasons: ["healthy"], health: { score: 0.9, success_rate: 0.5, latency_ms: 200, attempts: 2 },
            circuit_breaker: { available: true } }],
        skipped: [{ provider: "ChatGPT", reasons: ["needs auth"] }],
    }, { data: [] });
    const text = panel.textContent;
    assert.match(text, /Pollinations is tried first/);
    assert.match(text, /<img src=x> \(selected\)/); // kept as text, not markup
    assert.match(text, /score 0\.90 · 50% success · 200 ms · 2 attempts/);
    assert.match(text, /ChatGPT — needs auth/);
    assert.match(text, /No measured provider traffic yet/);
});
