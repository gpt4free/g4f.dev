// Message Search addon: opt-in/hidden, local only, XSS-safe highlights.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const addon = read("dist/js/addons/addon-message-search.js");
const v2 = read("dist/js/v2.js");

test("message search is hidden until enabled in the addon manager", () => {
    assert.match(addon, /builtin:message-search/);
    assert.match(addon, /defaultEnabled: false/);
    assert.match(v2, /"message-search"/);
    assert.match(addon, /sidebar\.register\(\{\s*\n?\s*id: 'message-search-btn'/);
    assert.match(addon, /function unload\(\)/);
    // Local only, never touches the composer or sends anything.
    assert.doesNotMatch(addon, /\bfetch\s*\(|XMLHttpRequest|WebSocket/);
    assert.doesNotMatch(addon, /userInput|sendButton|\.submit\(/);
    // Highlights split text nodes into <mark>; no innerHTML at all,
    // so message content cannot inject markup through the search.
    assert.doesNotMatch(addon, /innerHTML|insertAdjacentHTML|document\.write/);
    assert.match(addon, /createTreeWalker/);
    assert.match(addon, /scrollIntoView/);
    // Keyboard shortcut does not hijack the browser's own Ctrl+F.
    assert.match(addon, /event\.shiftKey/);
    assert.match(addon, /Ctrl\/Cmd\+Shift\+F/);
});

test("findMatches: case, whole word, literal query, overlap, cap", async () => {
    const { findMatches, MAX_HIGHLIGHTS } =
        await import("../dist/js/addons/addon-message-search.js");
    assert.deepEqual(findMatches("Hello hello HELLO", "hello"),
        [{ start: 0, end: 5 }, { start: 6, end: 11 }, { start: 12, end: 17 }]);
    assert.deepEqual(findMatches("Hello hello", "hello", { caseSensitive: true }),
        [{ start: 6, end: 11 }]);
    assert.deepEqual(findMatches("cat scatter cat", "cat", { wholeWord: true }),
        [{ start: 0, end: 3 }, { start: 12, end: 15 }]);
    assert.equal(findMatches("cat scatter", "cat").length, 2);
    // Query is literal text, never a regex.
    assert.deepEqual(findMatches("a.b axb", "a.b"), [{ start: 0, end: 3 }]);
    assert.deepEqual(findMatches("f(x) = (x)", "("),
        [{ start: 1, end: 2 }, { start: 7, end: 8 }]);
    assert.deepEqual(findMatches("<img src=x onerror=alert(1)>", "<img"),
        [{ start: 0, end: 4 }]);
    // Non-overlapping, empty inputs, and the highlight cap.
    assert.deepEqual(findMatches("aaa", "aa"), [{ start: 0, end: 2 }]);
    assert.deepEqual(findMatches("anything", ""), []);
    assert.deepEqual(findMatches("", "x"), []);
    assert.deepEqual(findMatches(null, "x"), []);
    assert.equal(findMatches("a".repeat(50), "a", { limit: 10 }).length, 10);
    assert.ok(MAX_HIGHLIGHTS > 0);
    // Unicode whole-word boundaries.
    assert.deepEqual(findMatches("über überall", "über", { wholeWord: true }),
        [{ start: 0, end: 4 }]);
});

test("searchMessages, snippets and wrap-around navigation", async () => {
    const { searchMessages, makeSnippet, nextIndex } =
        await import("../dist/js/addons/addon-message-search.js");
    const messages = [
        { role: "user", text: "Where is the needle?" },
        { role: "assistant", text: "The needle is here, needle twice." },
        { role: "assistant", text: "Nothing relevant." },
        { role: "weird", text: "needle" },
        null,
    ];
    const all = searchMessages(messages, "needle");
    assert.equal(all.total, 4);
    assert.deepEqual(all.results.map((r) => r.index), [0, 1, 3]);
    assert.equal(all.results[1].matches.length, 2);
    assert.equal(all.results[2].role, "other");
    assert.equal(searchMessages(messages, "needle", { role: "user" }).total, 1);
    assert.equal(searchMessages(messages, "needle", { role: "assistant" }).total, 2);
    assert.equal(searchMessages(messages, "").total, 0);
    assert.equal(searchMessages("junk", "needle").total, 0);

    const long = `${"x ".repeat(80)}needle${" y".repeat(80)}`;
    const snippet = makeSnippet(long, { start: 160, end: 166 });
    assert.equal(snippet.match, "needle");
    assert.ok(snippet.before.startsWith("…") && snippet.after.endsWith("…"));
    assert.ok(snippet.before.length < 80 && snippet.after.length < 80);
    assert.deepEqual(makeSnippet("short text", null),
        { before: "short text", match: "", after: "" });

    assert.equal(nextIndex(-1, 3, 1), 0);
    assert.equal(nextIndex(-1, 3, -1), 2);
    assert.equal(nextIndex(2, 3, 1), 0);   // wraps forward
    assert.equal(nextIndex(0, 3, -1), 2);  // wraps backward
    assert.equal(nextIndex(1, 3, 1), 2);
    assert.equal(nextIndex(0, 0, 1), -1);
});
