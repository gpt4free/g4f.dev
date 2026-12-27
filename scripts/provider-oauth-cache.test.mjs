// Provider OAuth discovery is cached across page loads, misses only briefly.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(join(import.meta.dirname, "../dist/js/provider-oauth.js"), "utf8");
const ISSUER = "https://api.example.com";
const metadata = { issuer: ISSUER, authorization_endpoint: ISSUER + "/a", token_endpoint: ISSUER + "/t", registration_endpoint: ISSUER + "/r" };

function browser() {
    const store = new Map(), requests = [];
    const env = { now: 1e12, online: true, reachable: true, requests, store };
    // Every call is a new page load sharing the same localStorage.
    env.page = () => {
        const window = { dispatchEvent() {} };
        runInNewContext(source, {
            window, URL, URLSearchParams, setTimeout, clearTimeout, console,
            Date: { now: () => env.now }, navigator: { get onLine() { return env.online; } },
            location: { origin: "https://g4f.dev", pathname: "/chat/", search: "" }, sessionStorage: { getItem: () => null },
            localStorage: {
                getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k),
                get length() { return store.size; }, key: (i) => [...store.keys()][i],
            },
            fetch: async (url) => {
                requests.push(url);
                if (!env.reachable) throw new TypeError("Failed to fetch");
                const ok = url === ISSUER + "/.well-known/oauth-authorization-server";
                return { ok, headers: { get: () => "application/json" }, json: async () => metadata };
            },
        });
        return window.G4FProviderOAuth;
    };
    return env;
}

test("found metadata is reused after a reload and expires after a day", async () => {
    const env = browser();
    const first = await env.page().discover(ISSUER);
    assert.equal(first.login, "dcr");
    const count = env.requests.length;
    assert.ok(count > 0);
    const again = await env.page().discover(ISSUER);
    assert.equal(again.meta.token_endpoint, metadata.token_endpoint);
    assert.equal(env.requests.length, count);
    env.now += 25 * 3600 * 1000;
    await env.page().discover(ISSUER);
    assert.equal(env.requests.length, 2 * count);
});

test("concurrent lookups through different URLs share one probe", async () => {
    const env = browser();
    const oauth = env.page();
    await Promise.all([oauth.discover(ISSUER), oauth.discover("https://eu.api.example.com")]);
    const probes = env.requests.filter((u) => u === ISSUER + "/.well-known/oauth-authorization-server");
    assert.equal(probes.length, 1);
});

test("a miss is retried after ten minutes, and never stored while offline", async () => {
    const env = browser();
    env.reachable = false;
    assert.equal(await env.page().discover(ISSUER), null);
    env.reachable = true;
    assert.equal(await env.page().discover(ISSUER), null);
    env.now += 11 * 60 * 1000;
    assert.ok(await env.page().discover(ISSUER));

    const offline = browser();
    offline.reachable = offline.online = false;
    assert.equal(await offline.page().discover(ISSUER), null);
    assert.equal(offline.store.size, 0);
});

test("a damaged cache entry is ignored", async () => {
    const env = browser();
    env.store.set("g4f.oauth_discovery", "{broken");
    assert.ok(await env.page().discover(ISSUER));
});
