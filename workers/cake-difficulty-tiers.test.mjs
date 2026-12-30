// Busy bakers get harder cakes worth more: every CAKE_DIFFICULTY_STEP cakes
// per IP and day add one leading zero bit and double the cake's credit. A
// cake keeps the difficulty it was issued with.
//
// Run with: node workers/cake-difficulty-tiers.test.mjs

import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import cakeWorker from "./cake-worker.js";

globalThis.caches = { default: { async match() {}, async put() {}, async delete() { return false; } } };
const pending = [];
const ctx = { waitUntil(p) { pending.push(p); } };

class MemoryKv {
  constructor() { this.data = new Map(); }
  async get(key) { return this.data.has(key) ? this.data.get(key) : null; }
  async put(key, value) { this.data.set(key, value); }
  async delete(key) { this.data.delete(key); }
  async list({ prefix = "" } = {}) {
    return { keys: [...this.data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
  }
}

const env = { CAKE_CREDITS_GATE: "1", CAKE_KV: new MemoryKv(), CAKE_DIFFICULTY: "4", CAKE_CREDIT_CENTS: "5", CAKE_DIFFICULTY_STEP: "3", CAKE_DIFFICULTY_MAX_EXTRA: "2" };
const headers = { "CF-Connecting-IP": "203.0.113.9", "Content-Type": "application/json" };

function zeroBits(hex) {
  let bits = 0;
  for (const c of hex) {
    const v = parseInt(c, 16);
    if (v === 0) { bits += 4; continue; }
    return bits + Math.clz32(v) - 28;
  }
  return bits;
}

function bake(uuid, difficulty) {
  for (let nonce = 0; ; nonce++) {
    const hash = createHash("sha256").update(`${uuid}:salt:${nonce}`).digest("hex");
    if (zeroBits(hash) >= difficulty) return { uuid, salt: "salt", nonce: String(nonce), hash };
  }
}

async function call(path, init = {}) {
  const response = await cakeWorker.fetch(new Request(`https://cake.g4f.space${path}`, { headers, ...init }), env, ctx);
  return { status: response.status, body: await response.json() };
}

const seen = [];
for (let i = 0; i < 9; i++) {
  const issued = await call("/issue?n=1");
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  const { uuids: [uuid], difficulty, credit_cents } = issued.body;
  const baked = await call("/bake", { method: "POST", body: JSON.stringify(bake(uuid, difficulty)) });
  assert.equal(baked.status, 200, JSON.stringify(baked.body));
  assert.equal(baked.body.credit_cents, credit_cents, "credited what /issue announced");
  seen.push([difficulty, credit_cents]);
}
assert.deepEqual(seen, [[4, 5], [4, 5], [4, 5], [5, 10], [5, 10], [5, 10], [6, 20], [6, 20], [6, 20]]);

// Capped at MAX_EXTRA.
const capped = await call("/issue?n=1");
assert.equal(capped.body.difficulty, 6);

// A cake keeps its issue difficulty: too few bits for it are refused.
const weak = await call("/bake", { method: "POST", body: JSON.stringify(bake(capped.body.uuids[0], 0)) });
if (zeroBits(bake(capped.body.uuids[0], 0).hash) < 6) {
  assert.equal(weak.status, 400);
  assert.equal(weak.body.error, "insufficient_difficulty");
}

const status = await call("/status");
assert.equal(status.body.difficulty, 6);
assert.equal(status.body.cake_credit_cents, 20);
await Promise.all(pending);
console.log("PASS: cake difficulty rises with baked cakes and so does the credit");
