// A provider token is renewed before it expires, in every open tab.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(join(import.meta.dirname, "../dist/js/provider-oauth.js"), "utf8");
const KEY = "Kilo-api_key";

function browser() {
    const store = new Map(), timers = [], used = new Set();
    const env = { now: 1e12, store, reply: null, requests: 0 };
    let lock = Promise.resolve();
    const locks = { request: (name, run) => (lock = lock.then(run, run)) };
    const saved = () => JSON.parse(store.get("g4f.provider_oauth:" + KEY) || "null");
    // The server accepts every refresh token once.
    env.server = async (body) => {
        env.requests += 1;
        const token = body.get("refresh_token");
        if (used.has(token)) return { ok: false, status: 400, json: async () => ({ error: "invalid_grant" }) };
        used.add(token);
        const n = used.size + 1;
        return { ok: true, status: 200, json: async () => ({ access_token: "token" + n, refresh_token: "refresh" + n, expires_in: 3600 }) };
    };
    env.tab = () => runInNewContext(source, {
        window: { dispatchEvent() {} }, URL, URLSearchParams, console: { warn() {} }, Date: { now: () => env.now },
        navigator: { onLine: true, locks }, document: { getElementById: () => null },
        setTimeout: (run, wait) => timers.push({ run, at: env.now + wait }), clearTimeout: (id) => { if (id) timers[id - 1] = null; },
        location: { origin: "https://g4f.dev", pathname: "/chat/", search: "" }, sessionStorage: { getItem: () => null },
        localStorage: {
            getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k),
            get length() { return store.size; }, key: (i) => [...store.keys()][i],
        },
        fetch: async (url, { body }) => (env.reply || env.server)(body),
    });
    env.pass = async (ms) => {
        env.now += ms;
        for (let i = 0; i < timers.length; i++) {
            if (!timers[i] || timers[i].at > env.now) continue;
            const { run } = timers[i];
            timers[i] = null;
            run();
        }
        for (let i = 0; i < 50; i++) await null;
    };
    store.set(KEY, "token1");
    store.set("g4f.provider_oauth:" + KEY, JSON.stringify({
        issuer: "i", token_endpoint: "https://x.example/t", client_id: "c", refresh_token: "refresh1", token_value: "token1", expires_at: env.now + 3600e3,
    }));
    return Object.assign(env, { saved });
}

test("two tabs renew the token once and both go on", async () => {
    const env = browser();
    env.tab();
    env.tab();
    await env.pass(3550e3);
    assert.equal(env.requests, 1);
    assert.equal(env.store.get(KEY), "token2");
    assert.equal(env.saved().refresh_token, "refresh2");
    await env.pass(3550e3);
    assert.equal(env.requests, 2);
    assert.equal(env.store.get(KEY), "token3");
});

test("without a network the sign-in is kept and tried again", async () => {
    const env = browser();
    env.tab();
    env.reply = async () => { throw new TypeError("Failed to fetch"); };
    await env.pass(5000e3);
    assert.equal(env.saved().refresh_token, "refresh1");
    env.reply = async () => ({ ok: false, status: 503, json: async () => ({}) });
    await env.pass(61e3);
    assert.equal(env.saved().refresh_token, "refresh1");
    env.reply = null;
    await env.pass(61e3);
    assert.equal(env.store.get(KEY), "token2");
});

test("a refused refresh token ends the renewal", async () => {
    const env = browser();
    env.tab();
    env.reply = async () => ({ ok: false, status: 400, json: async () => ({ error: "invalid_grant" }) });
    await env.pass(3550e3);
    assert.equal(env.saved(), null);
});
