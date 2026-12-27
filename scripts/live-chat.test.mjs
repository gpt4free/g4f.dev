// Live chat addon: opt-in/hidden, local STT, multi-bot, websocket kept.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const live = read("dist/js/addons/addon-live-chat.js");
const core = read("dist/js/addons/addon-core.js");
const v2 = read("dist/js/v2.js");
const framework = read("dist/js/framework.js");

test("live chat is hidden until enabled in the addon manager", () => {
    assert.match(live, /id: LIVE_CHAT_ID/);
    assert.match(live, /builtin:live-chat/);
    assert.match(live, /defaultEnabled: false/);
    // One-time reset forces it off for users who had it enabled before.
    assert.match(live, /defaultOffReset: 'live-chat-default-off-2026-12-27'/);
    assert.match(core, /applyDefaultOffReset\(addon\)/);
    assert.match(core, /state\.enabled\.delete\(addon\.id\)/);
    // Core must not auto-enable opt-in builtins on first run or merge-in,
    // and must never re-enable an addon the user disabled (seen-tracking).
    assert.match(core, /defaultEnabled: descriptor\.defaultEnabled !== false/);
    assert.match(core, /state\.seen\.has\(addon\.id\)/);
    assert.match(core, /!state\.legacy && addon\.defaultEnabled/);
    assert.doesNotMatch(core, /if \(addon\.builtin\) state\.enabled\.add/);
    // No widget by default: no floating fallback button/panel injection.
    assert.doesNotMatch(live, /fallbackBtn/);
    assert.doesNotMatch(live, /bottom:16px;right:16px/);
    assert.match(live, /window\.ChatAddonHost\?\.sidebar\?\.register/);
    // Registered through the normal addon loader, UI only built on load().
    assert.match(v2, /"live-chat"/);
    assert.match(live, /sidebar\?\.register\(\{\s*\n?\s*id: 'live-chat-btn'/);
    assert.match(live, /function unload\(\)/);
});

test("speech input: local Whisper WebGPU with browser fallback", async () => {
    assert.match(live, /automatic-speech-recognition/);
    assert.match(live, /onnx-community\/whisper-tiny/);
    assert.match(live, /navigator\.gpu \? 'webgpu' : 'wasm'/);
    assert.match(live, /getUserMedia\(\{ audio: true \}\)/);
    assert.match(live, /SpeechRecognition \|\| window\.webkitSpeechRecognition/);
    assert.match(live, /interimResults = true/);
    // Honest labelling: browser speech may leave the device.
    assert.match(live, /browser speech may use your browser vendor service/);
});

test("multiple bots talk together, replies over backend websocket", async () => {
    const { buildBotMessages, sseContent, clampBots } =
        await import("../dist/js/addons/addon-live-chat.js");
    const bots = clampBots([
        { name: "Ada", persona: "Curious" },
        { name: "Ben", persona: "Dry" },
        { name: "Cleo" }, { name: "Dario" }, { name: "Extra" },
    ]);
    assert.equal(bots.length, 4); // capped
    assert.equal(bots[0].model, "auto");

    const transcript = [
        { speaker: "You", content: "Talk about space" },
        { speaker: "Ada", content: "Space is big." },
        { speaker: "Ben", content: "Understatement." },
    ];
    const forBen = buildBotMessages(bots[1], transcript, "space");
    assert.equal(forBen[0].role, "system");
    assert.match(forBen[0].content, /You are Ben/);
    assert.deepEqual(forBen.slice(1), [
        { role: "user", content: "You: Talk about space" },
        { role: "user", content: "Ada: Space is big." },
        { role: "assistant", content: "Understatement." },
    ]);
    // Empty transcript still seeds a first turn from the topic.
    assert.match(buildBotMessages(bots[0], [], "robots").at(-1).content, /robots/);

    assert.equal(sseContent({ type: "content", content: "hi" }), "hi");
    assert.equal(sseContent({ type: "provider", provider: {} }), "");
    assert.throws(() => sseContent({ type: "error", message: "boom" }), /boom/);

    // Bot turns stream via framework.backendFetch (websocket when up),
    // and the websocket implementation itself is untouched.
    assert.match(live, /framework\.backendFetch/);
    assert.match(live, /framework\?\.backendSocket\?\.connect/);
    assert.match(live, /backend-api\/v2\/conversation/);
    assert.match(framework, /backendSocket/);
    assert.match(framework, /new WebSocket\(socketUrl\(base\)\)/);
    // Sequential rounds + spoken replies with per-bot voice.
    assert.match(live, /for \(let round = 0; round < rounds/);
    assert.match(live, /SpeechSynthesisUtterance/);
    assert.match(live, /utterance\.pitch = bot\.pitch/);
});

test("core: live chat stays off by default, reset once, opt-in sticks", async () => {
    // Functional check of addon-core against a stubbed localStorage/window:
    // fresh user, returning user with live-chat enabled, and re-enable.
    const run = async (stored) => {
        const store = new Map(Object.entries(stored));
        globalThis.localStorage = {
            getItem: (k) => (store.has(k) ? store.get(k) : null),
            setItem: (k, v) => store.set(k, String(v)),
        };
        globalThis.window = {};
        const core = await import(
            `../dist/js/addons/addon-core.js?case=${Math.random()}`);
        const { ChatAddons } = core.default;
        const loaded = [];
        const desc = (id, extra = {}) => ({
            id, builtin: true, load: () => loaded.push(id), ...extra,
        });
        ChatAddons.register(desc("builtin:live-chat", {
            defaultEnabled: false,
            defaultOffReset: "live-chat-default-off-2026-12-27",
        }));
        ChatAddons.register(desc("builtin:other"));
        await ChatAddons.boot();
        await ChatAddons.enableAll();
        return { ChatAddons, loaded, store };
    };

    // Fresh user: default addon on, live chat off and never loaded.
    let r = await run({});
    assert.equal(r.ChatAddons.isEnabled("builtin:other"), true);
    assert.equal(r.ChatAddons.isEnabled("builtin:live-chat"), false);
    assert.deepEqual(r.loaded, ["builtin:other"]);

    // Returning user who had live chat enabled: reset forces it off,
    // and the disabled default addon is not re-enabled either.
    r = await run({
        "chat.addons.enabled.v1": JSON.stringify(["builtin:live-chat"]),
    });
    assert.equal(r.ChatAddons.isEnabled("builtin:live-chat"), false);
    assert.equal(r.ChatAddons.isEnabled("builtin:other"), false);
    assert.deepEqual(r.loaded, []);

    // After the reset, explicitly enabling live chat sticks next boot.
    await r.ChatAddons.enable("builtin:live-chat");
    const persisted = Object.fromEntries(r.store);
    r = await run(persisted);
    assert.equal(r.ChatAddons.isEnabled("builtin:live-chat"), true);
    assert.deepEqual(r.loaded, ["builtin:live-chat"]);
});
