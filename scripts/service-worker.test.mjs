// chat/sw.js: a new ?v= must reach the page on the first load.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const source = readFileSync(join(import.meta.dirname, "..", "chat/sw.js"), "utf8");
const ORIGIN = "https://g4f.test";

function worker() {
    const stores = new Map();
    const open = async (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        const store = stores.get(name);
        return { match: async (key) => store.get(key), put: async (key, value) => { store.set(key, value); } };
    };
    const listeners = {};
    const env = { network: null };
    const file = (url, body, ok = true) => ({ url, body, ok, clone() { return this; } });
    vm.runInNewContext(source, {
        URL, Set, Promise, Response, Request,
        self: { location: { origin: ORIGIN }, addEventListener: (type, fn) => { listeners[type] = fn; } },
        caches: {
            open,
            match: async (key) => [...stores.values()].map((store) => store.get(key)).find(Boolean),
        },
        fetch: async (request) => env.network(request.url),
    });
    env.file = file;
    env.precache = async (path, body) => {
        const name = source.match(/const VERSION = '(\w+)'/)[1];
        await (await open(`g4f-chat-core-${name}`)).put(ORIGIN + path, file(ORIGIN + path, body));
    };
    env.get = async (path) => {
        let answer;
        const waits = [];
        listeners.fetch({
            request: { method: "GET", url: ORIGIN + path, headers: new Map(), destination: "script", mode: "cors" },
            respondWith: (value) => { answer = value; },
            waitUntil: (value) => waits.push(value),
        });
        const response = await answer;
        await Promise.all(waits);
        return response.body;
    };
    return env;
}

test("a new version replaces the cached and the precached file at once", async () => {
    const sw = worker();
    await sw.precache("/dist/js/v2.js", "old");
    sw.network = (url) => sw.file(url, "one");
    assert.equal(await sw.get("/dist/js/v2.js?v=1"), "one");
    sw.network = (url) => sw.file(url, "two");
    assert.equal(await sw.get("/dist/js/v2.js?v=2"), "two");
});

test("the same version comes from the cache and is refreshed behind it", async () => {
    const sw = worker();
    sw.network = (url) => sw.file(url, "one");
    await sw.get("/dist/js/a.js?v=1");
    sw.network = (url) => sw.file(url, "one, edited");
    assert.equal(await sw.get("/dist/js/a.js?v=1"), "one");
    assert.equal(await sw.get("/dist/js/a.js?v=1"), "one, edited");
});

test("offline or on a server error the old version is still used", async () => {
    const sw = worker();
    await sw.precache("/dist/js/a.js", "old");
    sw.network = () => { throw new Error("offline"); };
    assert.equal(await sw.get("/dist/js/a.js?v=2"), "old");
    sw.network = (url) => sw.file(url, "broken", false);
    assert.equal(await sw.get("/dist/js/a.js?v=2"), "old");
});
