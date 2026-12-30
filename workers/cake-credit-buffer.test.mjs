// Credits are collected and written to KV a few seconds later. Nothing may
// get lost when another credit arrives while they are being written.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import cakeWorker from "./cake-worker.js";
import challengeWorker from "./challenge-worker.js";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function setup() {
  const values = new Map();
  const writes = { delay: 0, failing: 0, credit: 0 };
  const CAKE_KV = {
    async get(key) { return values.get(key) ?? null; },
    async put(key, value) {
      if (key.startsWith("cakes:credit:")) writes.credit += 1;
      await pause(writes.delay);
      if (key.startsWith("cakes:credit:") && writes.failing-- > 0) throw new Error("429");
      values.set(key, value);
    },
    async delete(key) { values.delete(key); },
    async list() { return { keys: [], list_complete: true }; }
  };
  const env = { CAKE_CREDITS_GATE: "1", CAKE_KV, CAKE_KV_BUFFER_FLUSH_MS: "5", CHALLENGE_JWT_SECRET: "test" };
  const pending = [];
  const ctx = { waitUntil: (promise) => pending.push(promise) };
  let ids = 0;
  const credit = async (cents) => {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const claims = { sub: "challenge:1.2.3.4", credit_cents: cents, challenge_id: `c${++ids}`, exp: Date.now() / 1000 + 60 };
    const unsigned = `${encode({ alg: "HS256", typ: "JWT" })}.${encode(claims)}`;
    const token = `${unsigned}.${createHmac("sha256", "test").update(unsigned).digest("base64url")}`;
    const response = await cakeWorker.fetch(new Request("https://cake.g4f.space/redeem", {
      method: "POST", body: JSON.stringify({ token })
    }), env, ctx);
    return (await response.json()).total_credit_cents;
  };
  const settle = async () => { while (pending.length) await pending.shift(); };
  return { env, ctx, values, writes, credit, settle };
}

test("a credit during a write is added to the one being written", async () => {
  const { values, writes, credit, settle } = setup();
  assert.equal(await credit(5), 5);
  writes.delay = 30;
  while (!writes.credit) await pause(1);
  assert.equal(await credit(7), 12);
  await settle();
  assert.equal(values.get("cakes:credit:1.2.3.4"), "12");
});

test("a failed write does not replace a newer credit", async () => {
  const { values, writes, credit, settle } = setup();
  writes.failing = 1;
  assert.equal(await credit(5), 5);
  writes.delay = 20;
  while (!writes.credit) await pause(1);
  assert.equal(await credit(7), 12);
  await settle();
  assert.equal(values.get("cakes:credit:1.2.3.4"), "12");
});

test("a repeated answer costs neither the challenge nor a daily slot", async () => {
  const { env, ctx, values } = setup();
  const ask = async (path, body) => {
    const response = await challengeWorker.fetch(new Request(`https://g4f.space/challenge/${path}`, {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body)
    }), env, ctx);
    return { status: response.status, body: await response.json() };
  };
  const random = Math.random;
  Math.random = () => 0; // the same topic twice
  try {
    const seal = async ({ keySalt }, answer) => {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(keySalt));
      const key = await crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt"]);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(answer)));
      return { ciphertext: Buffer.from(data).toString("base64url"), iv: Buffer.from(iv).toString("base64url") };
    };
    const answer = { q: ["What should I read?", "Which book is short?"] };
    const first = (await ask("issue?kind=followup&lang=de")).body;
    assert.equal((await ask("solve", { id: first.id, ...await seal(first, answer) })).body.solved_today, 1);
    const second = (await ask("issue?kind=followup&lang=de")).body;
    const repeated = await ask("solve", { id: second.id, ...await seal(second, answer) });
    assert.equal(repeated.body.error, "duplicate_answer");
    assert.ok(values.has(`challenge:${second.id}`));
    const other = { q: ["Is it a novel?", "Who wrote it?"] };
    assert.equal((await ask("solve", { id: second.id, ...await seal(second, other) })).body.solved_today, 2);
  } finally {
    Math.random = random;
  }
});
