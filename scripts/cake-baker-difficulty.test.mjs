// The /bake reply announces next_difficulty: it applies to newly issued
// cakes, while queued cakes keep the difficulty they were issued with.
// Every accepted cake is broadcast to the other tabs with the real balance.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createContext, runInContext } from "node:vm";

const source = readFileSync(join(import.meta.dirname, "../dist/js/cake-baker.js"), "utf8");
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

function element() {
    return {
        children: [], dataset: {}, style: {}, isConnected: true, value: "0", classList: { toggle() {}, add() {}, remove() {} },
        querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, setAttribute() {},
        appendChild(child) { this.children.push(child); return child; },
    };
}

test("next_difficulty is applied without changing queued cakes", async () => {
    const storage = new Map([["g4f_cake_settings", JSON.stringify({ enabled: true, workers: 1, throttleMs: 0 })]]);
    const localStorage = {
        getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k),
    };
    const workers = [], timers = [], snapshots = [], listeners = {};
    let issues = 0;
    const replies = {
        "/status": () => ({ credit_cents: 100, baked_today: 19 }),
        // The second batch omits difficulty: the announced one is used.
        "/issue": () => (issues++ ? { uuids: ["c"] } : { uuids: ["a", "b"], difficulty: 4 }),
        "/bake": () => ({ ok: true, credit: 5, total_credits: 105, baked_today: 20, next_difficulty: 5 }),
    };
    const document = {
        ...element(), body: element(), head: element(), readyState: "complete",
        getElementById: () => null, createElement: element, dispatchEvent() {},
    };
    const window = { location: { pathname: "/chat", hostname: "g4f.space" }, document, localStorage, 
        addEventListener: (type, fn) => { listeners[type] = fn; },
        dispatchEvent: (event) => listeners[event.type]?.(event),
    };
    const context = createContext({
        window, document, localStorage, navigator: { hardwareConcurrency: 2 },
        console: { log() {}, info() {}, warn() {} },
        Worker: class { constructor() { this.sent = []; workers.push(this); } postMessage(m) { this.sent.push(m); } terminate() {} },
        Blob: class {}, URL: { createObjectURL: () => "blob:x", revokeObjectURL() {} },
        CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
        BroadcastChannel: class { postMessage(m) { if (m.type === "g4f-cake-status") snapshots.push(m); } },
        crypto: {}, TextEncoder, performance,
        setTimeout: (fn) => timers.push(fn), clearTimeout() {}, setInterval: () => 1, clearInterval() {},
        fetch: async (url) => {
            const path = Object.keys(replies).find((key) => String(url).includes(key));
            return { ok: !!path, status: path ? 200 : 404, headers: { get: () => null }, json: async () => (path ? replies[path]() : {}) };
        },
    });
    runInContext(source, context);
    const api = window.G4FCakeBaker;
    if (!api.status().running) api.start();
    await settle();

    const sent = () => workers.flatMap((w) => w.sent).map((m) => [m.uuid, m.difficulty]).filter(([uuid]) => uuid);
    const finish = async (uuid) => {
        const worker = workers.find((w) => w.sent.some((m) => m.uuid === uuid));
        worker.onmessage({ data: { ok: true, uuid, salt: "s", nonce: "1", hash: "0", workerId: 0 } });
        await settle();
    };
    assert.deepEqual(sent(), [["a", 4]]);
    assert.equal(snapshots.at(-1).credits, 100); // balance, not session credits
    const before = snapshots.length;
    api.setWorkers(1);
    await finish("a");
    assert.equal(api.status().difficulty, 5);
    assert.equal(snapshots.length, before + 1);
    const { credits, dailyBaked, difficulty } = snapshots.at(-1);
    assert.deepEqual({ credits, dailyBaked, difficulty }, { credits: 105, dailyBaked: 20, difficulty: 5 });
    assert.equal(api.status().session.credits, 5);
    assert.deepEqual(sent(), [["a", 4], ["b", 4]]);

    // Rise again while "b" is baking, then fetch a new batch.
    await finish("b");
    for (const fn of timers.splice(0)) await fn();
    await settle();
    assert.deepEqual(sent().at(-1), ["c", 5]);
});
