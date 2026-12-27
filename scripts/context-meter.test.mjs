// Context Meter addon: opt-in/hidden, local estimate only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const addon = read("dist/js/addons/addon-context-meter.js");
const settings = read("dist/js/addons/addon-settings.js");
const v2 = read("dist/js/v2.js");

test("context meter is hidden until enabled in the addon manager", () => {
    assert.match(addon, /builtin:context-meter/);
    assert.match(addon, /defaultEnabled: false/);
    assert.match(v2, /"context-meter"/);
    assert.match(addon, /sidebar\.register\(\{\s*\n?\s*id: 'context-meter-btn'/);
    assert.match(addon, /function unload\(\)/);
    // Local only, and honest about being an estimate (no price claims).
    assert.doesNotMatch(addon, /\bfetch\s*\(|XMLHttpRequest|WebSocket/);
    assert.match(addon, /Estimates only/);
    assert.doesNotMatch(addon, /\$\s?\d|cost per/i);
    // Same wide-glyph heuristic as the existing composer counter.
    const wide = /\\u2E80-\\u9FFF\\uAC00-\\uD7AF\\uF900-\\uFAFF/;
    assert.match(addon, wide);
    assert.match(settings, wide);
});

test("token estimate, analysis and usage levels", async () => {
    const { estimateTokens, analyzeMessages, contextUsage, formatCount, summaryText } =
        await import("../dist/js/addons/addon-context-meter.js");
    assert.equal(estimateTokens(""), 0);
    assert.equal(estimateTokens("abcd"), 1);
    assert.equal(estimateTokens("a".repeat(41)), 11);
    assert.equal(estimateTokens("你好世界"), 4); // wide glyphs ~1 token each

    const stats = analyzeMessages([
        { role: "user", text: "Hello there friend" },
        { role: "assistant", text: "General Kenobi, hello there" },
        { role: "system", text: "Be brief" },
        { role: "weird", text: "" },
        null,
    ]);
    assert.equal(stats.messages, 5);
    assert.equal(stats.byRole.user.messages, 1);
    assert.equal(stats.byRole.assistant.messages, 1);
    assert.equal(stats.byRole.other.messages, 2);
    assert.ok(stats.tokens > 0 && stats.longest >= stats.byRole.user.tokens);
    assert.equal(stats.words, 3 + 4 + 2);
    assert.equal(stats.readingMinutes, 1);
    assert.deepEqual(analyzeMessages([]).byRole, {});
    assert.equal(analyzeMessages("junk").messages, 0);

    assert.deepEqual(contextUsage(16000, 32000),
        { limit: 32000, used: 16000, remaining: 16000, percent: 50, level: "ok" });
    assert.equal(contextUsage(24000, 32000).level, "warn");
    assert.equal(contextUsage(999999, 32000).level, "full");
    assert.equal(contextUsage(999999, 32000).percent, 100);
    assert.equal(contextUsage(10, 12345).limit, 32000); // unknown size -> default

    assert.equal(formatCount(999), "999");
    assert.equal(formatCount(1500), "1.5k");
    assert.equal(formatCount(128000), "128k");
    assert.match(summaryText(stats, contextUsage(stats.tokens, 32000)),
        /Estimate only\./);
});
