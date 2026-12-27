// Public live chat room: optional addon, off by default on every chat page.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");

// Just enough DOM for chat/live-chat.js; `attached` holds mounted elements.
function stubDom() {
    const attached = new Set();
    const sockets = [];
    const element = (tag) => ({
        tag, style: {}, dataset: {}, children: [],
        listeners: {},
        classList: { toggle() {} },
        setAttribute() {},
        focus() {},
        addEventListener(type, fn) { this.listeners[type] = fn; },
        appendChild(child) { this.children.push(child); },
        append(...nodes) { this.children.push(...nodes); },
        get isConnected() { return attached.has(this); },
        remove() { attached.delete(this); },
    });
    const root = { appendChild: (el) => attached.add(el), append: (...els) => els.forEach((el) => attached.add(el)) };
    class WebSocket {
        constructor(url) { this.url = url; this.readyState = 0; this.closed = false; sockets.push(this); }
        addEventListener() {}
        close() { this.closed = true; }
    }
    const window = {};
    const context = {
        window, WebSocket, location: { hostname: "g4f.dev" },
        document: { createElement: element, createTextNode: (text) => ({ text }), head: root, body: root },
        localStorage: { getItem: () => null, setItem() {} },
        setTimeout, clearTimeout, setInterval, clearInterval,
    };
    return { attached, sockets, window, context };
}

test("no chat page loads the public room directly", () => {
    for (const page of ["chat/index.html", "chat/rust.html", "chat/sr.html", "chat/sw.js"]) {
        assert.doesNotMatch(read(page), /\/chat\/live-chat\.js/, page);
    }
});

test("room script is inert until mounted; unmount removes it and disconnects", () => {
    const { attached, sockets, window, context } = stubDom();
    runInNewContext(read("chat/live-chat.js"), context);
    assert.equal(attached.size, 0);
    assert.equal(sockets.length, 0);

    window.G4FPublicChat.mount();
    window.G4FPublicChat.mount();
    assert.equal(attached.size, 3); // style, toggle, panel
    assert.equal(sockets.length, 0); // connects only when opened

    [...attached].find((el) => el.id === "g4f-livechat-toggle").listeners.click();
    assert.equal(sockets.length, 1);

    window.G4FPublicChat.unmount();
    assert.equal(attached.size, 0);
    assert.equal(sockets[0].closed, true);
});

test("index addon: off by default, loads the room only when enabled", async () => {
    assert.match(read("dist/js/v2.js"), /"public-chat"/);
    const store = new Map();
    globalThis.localStorage = {
        getItem: (k) => store.get(k) ?? null,
        setItem: (k, v) => store.set(k, String(v)),
    };
    globalThis.window = {};
    const scripts = [];
    const calls = [];
    globalThis.document = {
        createElement: () => ({ remove() {} }),
        head: { append: (el) => scripts.push(el) },
    };
    const core = await import("../dist/js/addons/addon-core.js?case=public-chat");
    const { ChatAddons } = core.default;
    window.ChatAddons = ChatAddons;
    await import("../dist/js/addons/addon-public-chat.js");
    await ChatAddons.boot();
    await ChatAddons.enableAll();
    assert.equal(ChatAddons.isEnabled("builtin:public-chat"), false);
    assert.equal(scripts.length, 0);

    const enabling = ChatAddons.enable("builtin:public-chat");
    assert.equal(scripts.length, 1);
    window.G4FPublicChat = { mount: () => calls.push("mount"), unmount: () => calls.push("unmount") };
    scripts[0].onload();
    await enabling;
    await ChatAddons.disable("builtin:public-chat");
    assert.deepEqual(calls, ["mount", "unmount"]);
    assert.equal(ChatAddons.isEnabled("builtin:public-chat"), false);
});

test("rust page: switch in the Addons panel, off by default", () => {
    const rust = read("chat/rust-features.js");
    assert.match(rust, /\["Public live chat room", "public_chat"\]/);
    assert.match(rust, /if \(!R\(\)\.settings\.public_chat\)/);
    // Never switched on by the shipped defaults.
    assert.doesNotMatch(read("chat/app.js"), /public_chat:\s*true/);
});
