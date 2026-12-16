// Guards: backend-absent / optional-UI failures must warn, not error.
//
// Without a backend (static hosting, CI, g4f.space refusing a request) the
// public-key, voice-model, quota, model-list and client-init paths fail in
// expected ways. Reporting those via console.error/add_error trips the
// chat-js-errors workflow and ErrorTracker for a normal state, so these
// sites use console.warn (with the HTTP status where one exists). Genuine
// failures (e.g. JSEncrypt itself throwing) stay console.error.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");

const framework = read("dist/js/framework.js");
const voicePreview = read("dist/js/addons/addon-voice-preview.js");
const providersModels = read("dist/js/addons/addon-providers-models.js");
const initAddon = read("dist/js/addons/addon-init.js");
const providers = read("dist/js/providers.js");

// Source between two markers; fails loudly if a marker disappears so the
// guards below cannot silently pass on an empty slice.
function slice(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.ok(start > -1, `missing start marker: ${startMarker}`);
    const end = source.indexOf(endMarker, start + startMarker.length);
    assert.ok(end > start, `missing end marker: ${endMarker}`);
    return source.slice(start, end);
}

// Error-reporting calls that must not appear at backend-absent sites.
function errorReports(source) {
    return source.match(/console\.error\s*\(|add_error\s*\(/g) || [];
}

test("guard can fail: errorReports detects console.error and add_error", () => {
    // Negative proof — the same helper used by every guard below must flag
    // the pre-fix shape and stay silent on the warn shape.
    assert.equal(errorReports("console.error('x', e); add_error(e, true);").length, 2);
    assert.equal(errorReports("console.warn('x', e);").length, 0);
});

test("getPublicKey warns on fetch/parse failure and caches 403 like 404", () => {
    const body = slice(framework, "async function getPublicKey", "async function getHeaders");
    assert.deepEqual(errorReports(body), []);
    assert.match(body, /console\.warn\(`Public key fetch failed:/);
    assert.match(body, /console\.warn\(`Public key parse failed:/);
    // 403 (e.g. g4f.space refusing runner IPs) is "no key available", not
    // an error to retry on every request.
    assert.match(body, /response\.status === 404 \|\| response\.status === 403/);
    assert.match(body, /noPublicKey\.add\(base\)/);
    assert.match(body, /Failed to load public key: HTTP \$\{response\.status\}/);
});

test("getHeaders warns when encryption is unavailable, errors on JSEncrypt failure", () => {
    const body = slice(framework, "async function getHeaders", "async function includeAdsense");
    // Public-key class (absent/403/404/unparsable) warns...
    assert.match(body, /\/public key\/i\.test\(_0x4b7f\?\.message/);
    assert.match(body, /console\.warn\("Encryption unavailable:", _0x4b7f\)/);
    // ...while a genuine JSEncrypt failure stays an error — exactly one
    // console.error, in the else branch, and no add_error.
    assert.deepEqual(errorReports(body), ["console.error("]);
    assert.match(body, /\} else \{\s*console\.error\("Encryption failed:", _0x4b7f\);/);
});

test("loadVoiceModels warns with HTTP status instead of erroring", () => {
    const body = slice(
        voicePreview,
        "window.loadVoiceModels = async function loadVoiceModels",
        "window.playVoicePreview = async function playVoicePreview",
    );
    assert.deepEqual(errorReports(body), []);
    assert.match(body, /Failed to fetch voice models: HTTP \$\{response\.status\}/);
    assert.match(body, /console\.warn\('Error loading voice models:', error\)/);
});

test("get_quota guards fetch, content-type and ok, and only warns", () => {
    const body = slice(providersModels, "async function get_quota", "async function refreshModels");
    assert.deepEqual(errorReports(body), []);
    // fetch itself is wrapped (backend unreachable rejects).
    assert.match(body, /try \{\s*response = await fetch\(url,/);
    assert.match(body, /console\.warn\(`Quota check failed for provider/);
    // HTML error page from a backend-less host is not parsed as JSON.
    assert.match(body, /response\.headers\.get\("content-type"\)/);
    assert.match(body, /!contentType\.includes\("json"\)/);
    // Non-ok (after the 401 invalid-key handling) warns with the status.
    assert.match(body, /if \(!response\.ok\) \{\s*console\.warn\(`Quota check unavailable for provider \$\{provider\} \(HTTP \$\{response\.status\}\)`\);/);
    // The 401 invalid-API-key clearing behaviour is preserved.
    assert.match(body, /response\.status == 401/);
    assert.match(body, /Invalid API key/);
});

test("refreshModels does not double-report via add_error", () => {
    const body = slice(providersModels, "async function refreshModels", "async function loadClientModels");
    assert.deepEqual(errorReports(body), []);
    assert.match(body, /console\.warn\("Models API failed for provider:", provider, e\)/);
});

test("loadClientModels warns on model load failure", () => {
    const body = slice(providersModels, "async function loadClientModels", "async function loadProviderModels");
    assert.deepEqual(errorReports(body), []);
    assert.match(body, /console\.warn\('Model load failed:', err\)/);
});

test("initClient warns when client creation fails", () => {
    const body = slice(initAddon, "window.client = await window.createClient", "await loadClientModels();");
    assert.deepEqual(errorReports(body), []);
    assert.match(body, /console\.warn\('Failed to create client:', error\)/);
});

test("loadProviders treats IPv4/IPv6 loopback as local and checks res.ok", () => {
    const body = slice(providers, "async function loadProviders", "async function createClient");
    assert.match(body, /"127\.0\.0\.1"/);
    assert.match(body, /"\[::1\]"/);
    // res.ok is checked before res.json() so an HTML 404 surfaces as a
    // clear HTTP error instead of a JSON SyntaxError.
    const okIndex = body.indexOf("if (!res.ok)");
    const jsonIndex = body.indexOf("return res.json()");
    assert.ok(okIndex > -1 && jsonIndex > okIndex, "res.ok guard precedes res.json()");
    assert.match(body, /Failed to load providers\.json: HTTP \$\{res\.status\}/);
});
