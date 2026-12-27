// Prompt Library addon: opt-in/hidden, local-only custom prompts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const addon = read("dist/js/addons/addon-prompt-library.js");
const v2 = read("dist/js/v2.js");

test("prompt library is hidden until enabled in the addon manager", () => {
    assert.match(addon, /builtin:prompt-library/);
    assert.match(addon, /defaultEnabled: false/);
    assert.match(v2, /"prompt-library"/);
    assert.match(addon, /sidebar\.register\(\{\s*\n?\s*id: 'prompt-library-btn'/);
    assert.match(addon, /function unload\(\)/);
    // Local only: no network calls in this addon.
    assert.doesNotMatch(addon, /\bfetch\s*\(|XMLHttpRequest|WebSocket/);
    // Inserting must never send: no send-button / submit triggering.
    assert.doesNotMatch(addon, /sendButton|\.submit\(\)|handle_ask/);
});

test("built-in prompts, filtering and placeholders", async () => {
    const { BUILTIN_PROMPTS, filterPrompts, placeholders, mergeLibrary } =
        await import("../dist/js/addons/addon-prompt-library.js");
    assert.ok(BUILTIN_PROMPTS.length >= 10);
    assert.equal(new Set(BUILTIN_PROMPTS.map((p) => p.id)).size, BUILTIN_PROMPTS.length);
    for (const p of BUILTIN_PROMPTS) assert.ok(p.title && p.body && p.category);

    assert.ok(filterPrompts(BUILTIN_PROMPTS, "debug").some((p) => p.id === "builtin:debug"));
    assert.ok(filterPrompts(BUILTIN_PROMPTS, "", "Coding")
        .every((p) => p.category === "Coding"));
    assert.deepEqual(filterPrompts(BUILTIN_PROMPTS, "no-such-prompt-xyz"), []);
    assert.deepEqual(placeholders("Hi {{name}}, about {{ topic }}"), ["name", "topic"]);
    assert.deepEqual(placeholders("plain"), []);

    const merged = mergeLibrary([{ id: "custom:1", title: "Mine", body: "Do {{thing}}" }]);
    assert.equal(merged.length, BUILTIN_PROMPTS.length + 1);
    assert.equal(merged.at(-1).custom, true);
});

test("custom prompts are sanitized, capped, deduped; export/import round-trips", async () => {
    const { sanitizeLibrary, exportJson, parseImport } =
        await import("../dist/js/addons/addon-prompt-library.js");
    const dirty = sanitizeLibrary([
        { id: "custom:a", title: "  Keep  ", body: "Body" },
        { id: "custom:a", title: "Dupe", body: "Body" },
        { title: "", body: "no title" },
        { title: "No body", body: "  " },
        null, "junk",
        { id: "custom:b", title: "x".repeat(200), body: "y".repeat(20000) },
    ]);
    assert.equal(dirty.length, 2);
    assert.equal(dirty[0].title, "Keep");
    assert.equal(dirty[1].title.length, 80);
    assert.equal(dirty[1].body.length, 8000);

    const many = sanitizeLibrary(Array.from({ length: 500 },
        (_, i) => ({ id: `custom:${i}`, title: `T${i}`, body: "B" })));
    assert.equal(many.length, 200);

    const round = parseImport(exportJson(dirty));
    assert.deepEqual(round.map((p) => p.id), dirty.map((p) => p.id));
    assert.throws(() => parseImport('{"app":"other","prompts":[]}'),
        /Not a g4f prompt library export/);
    assert.throws(() => parseImport("not json"));
});
