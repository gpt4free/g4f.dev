// Exercise the page scripts offline. Only replace the browser import boundary.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

function evaluate(script, context) {
    const source = readFileSync(new URL("../dist/js/" + script, import.meta.url), "utf8");
    runInNewContext(source.replaceAll("import(", "fetchModule("), context, { filename: script });
}

function consoleFixture(create) {
    const writes = [];
    let frames = 0;
    const element = () => ({
        append() {}, setAttribute(key, value) { this[key] = value; },
        classList: { add() {}, remove() {} },
        querySelector() { return null; },
        scrollHeight: 50, clientHeight: 50, scrollTop: 0
    });
    const ids = new Map(["live-output", "live-submit", "live-status", "live-status-text"].map(id => [id, element()]));
    class Pollinations { chat = { completions: { create } }; }
    const context = {
        document: {
            getElementById: id => ids.get(id), querySelectorAll: () => [],
            createElement: element, createTextNode: () => ({ appendData: text => writes.push(text) })
        },
        fetchModule: async () => ({ Pollinations }), navigator: {}, window: {},
        fetch: async () => ({ ok: false }), performance, AbortController,
        // Background tabs can stop delivering animation frames indefinitely.
        requestAnimationFrame: () => ++frames, cancelAnimationFrame: () => {}
    };
    evaluate("landing.js", context);
    return { run: context.run, ids, writes, frames: () => frames };
}
const chunk = content => ({ choices: [{ delta: { content } }] });

test("the demo batches deltas and flushes the final answer with frames paused", async () => {
    const page = consoleFixture(async function* () {
        for (let n = 0; n < 100; n++) yield chunk("hello ");
        yield chunk("Привіт");
    });
    await page.run("hello");
    assert.equal(page.frames(), 1);
    assert.deepEqual(page.writes, ["hello ".repeat(100) + "Привіт"]);
    assert.equal(page.ids.get("live-output")["aria-busy"], "false");
    assert.equal(page.ids.get("live-submit").disabled, false);
});

test("an interrupted answer stays legible but does not enter the next prompt", async () => {
    const lengths = [];
    const page = consoleFixture(async function* ({ messages }) {
        lengths.push(messages.length);
        yield chunk("partial");
        throw new Error("offline");
    });
    await page.run("a");
    await page.run("b");
    assert.deepEqual(page.writes, ["partial", "partial"]);
    assert.deepEqual(lengths, [1, 1]);
    assert.equal(page.ids.get("live-status-text").textContent, "Request failed");
    assert.equal(page.ids.get("live-submit").disabled, false);
});

test("a superseded request cannot write into the next turn", async () => {
    const page = consoleFixture(async function* ({ messages }) { yield chunk(messages.at(-1).content); });
    await Promise.all([page.run("stale"), page.run("current")]);
    assert.deepEqual(page.writes, ["current"]);
});

for (const supported of [true, false]) {
    test("chat imports once, in dependency groups, with modulepreload " + (supported ? "on" : "off"), async () => {
        const listeners = {}, hints = new Set(), requests = [], errors = [];
        let rendering = false;
        const window = {
            addEventListener(type, callback) { listeners[type] = callback; },
            removeEventListener() {},
            async loadRenderLibs() { rendering = true; }
        };
        const document = {
            readyState: "interactive", head: { append() {} },
            createDocumentFragment: () => ({ append: el => hints.add(el) }),
            createElement: () => ({
                relList: { supports: () => supported }, setAttribute() {}, remove() { hints.delete(this); }
            })
        };
        const fetchModule = async url => {
            assert.ok(rendering);
            if (supported) assert.ok([...hints].some(h => h.href === url));
            requests.push(url);
            const name = url.match(/addon-(.+)\.js\?/)[1];
            if (name === "init") assert.ok(window.addon_core);
            if (name === "manager") assert.ok(window.addon_init);
            if (name === "voice-preview") throw new Error("optional module missing");
            return { default: { ["loaded_" + name]: true } };
        };
        evaluate("v2.js", {
            window, document, fetchModule, setTimeout, clearTimeout,
            console: { warn: () => {}, error: message => errors.push(message) }
        });
        assert.equal(hints.size, 0);
        assert.deepEqual(requests, []);
        listeners.pointerdown();
        listeners.keydown();
        await window.addonsLoaded;
        assert.ok(requests.length > 1);
        assert.equal(new Set(requests).size, requests.length);
        assert.equal(hints.size, 0);
        assert.equal(window["loaded_select-menu"], true);
        assert.ok(window.addon_select_menu);
        assert.deepEqual(errors, ["[addons] failed to load addon-voice-preview"]);
    });
}
