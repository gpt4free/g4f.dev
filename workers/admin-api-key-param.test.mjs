// Admin endpoints accept ADMIN_API_KEY as `?admin_api_key=` in addition to
// the preferred `Authorization: Bearer` header. The parameter form must
// never leak upstream or bypass the API auth/credit gate on non-admin paths.
//
// Run with: node --test workers/admin-api-key-param.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import cakeWorker from "./cake-worker.js";
import challengeWorker from "./challenge-worker.js";
import apiWorker from "./api-worker.js";
import router from "./g4f-space-router.js";

globalThis.caches = {
  default: {
    async match() { return undefined; },
    async put() {},
    async delete() { return false; },
  },
};
const ctx = { waitUntil() {} };
const KEY = "test-admin-key";

class MemoryKv {
  constructor(entries = {}) { this.data = new Map(Object.entries(entries)); }
  async get(key) { return this.data.has(key) ? this.data.get(key) : null; }
  async put(key, value) { this.data.set(key, String(value)); }
  async delete(key) { this.data.delete(key); }
  async list({ prefix = "" } = {}) {
    return {
      keys: [...this.data.keys()].filter((n) => n.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    };
  }
}

test("challenge translations/check accepts ?admin_api_key=, rejects wrong key", async () => {
  const primary = new MemoryKv({
    "challenge:translations:it": JSON.stringify({ Home: "Casa" }),
  });
  const env = { CAKE_KV: primary, ADMIN_API_KEY: KEY };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => String(url).includes("/dist/js/snippets/")
    ? Response.json({ Section: ["Home"] })
    : new Response("not found", { status: 404 });
  try {
    let res = await challengeWorker.fetch(
      new Request(`https://challenge.g4f.space/challenge/translations/check?lang=it&admin_api_key=${KEY}`),
      env, ctx);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Cache-Control"), "no-store");

    res = await challengeWorker.fetch(
      new Request("https://challenge.g4f.space/challenge/translations/check?lang=it&admin_api_key=wrong"),
      env, ctx);
    assert.equal(res.status, 401);

    // Header still works.
    res = await challengeWorker.fetch(
      new Request("https://challenge.g4f.space/challenge/translations/check?lang=it", {
        headers: { Authorization: `Bearer ${KEY}` },
      }), env, ctx);
    assert.equal(res.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("challenge translations DELETE accepts ?admin_api_key=", async () => {
  const primary = new MemoryKv({
    "challenge:translations:it": JSON.stringify({ Home: "Casa" }),
  });
  const env = { CAKE_KV: primary, ADMIN_API_KEY: KEY };
  let res = await challengeWorker.fetch(
    new Request("https://challenge.g4f.space/challenge/translations?lang=it&admin_api_key=wrong",
      { method: "DELETE" }), env, ctx);
  assert.equal(res.status, 401);
  assert.ok(primary.data.has("challenge:translations:it"));

  res = await challengeWorker.fetch(
    new Request(`https://challenge.g4f.space/challenge/translations?lang=it&admin_api_key=${KEY}`,
      { method: "DELETE" }), env, ctx);
  assert.equal(res.status, 200);
  assert.ok(!primary.data.has("challenge:translations:it"));
});

test("cake credit-by-IP accepts ?admin_api_key=, rejects wrong key", async () => {
  const env = { CAKE_KV: new MemoryKv(), ADMIN_API_KEY: KEY };
  let res = await cakeWorker.fetch(
    new Request(`https://cake.g4f.space/cake/credit/203.0.113.7?admin_api_key=${KEY}`), env, ctx);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "no-store");

  res = await cakeWorker.fetch(
    new Request("https://cake.g4f.space/cake/credit/203.0.113.7?admin_api_key=wrong"), env, ctx);
  assert.equal(res.status, 401);

  res = await cakeWorker.fetch(
    new Request("https://cake.g4f.space/cake/credit/203.0.113.7", {
      headers: { Authorization: `Bearer ${KEY}` },
    }), env, ctx);
  assert.equal(res.status, 200);
});

test("/api/errors accepts ?admin_api_key= and Bearer ADMIN_API_KEY", async () => {
  const env = {
    ADMIN_API_KEY: KEY,
    MEMBERS_KV: new MemoryKv({
      "error_logs_index": JSON.stringify([{
        id: "e1", timestamp: new Date().toISOString(), source: "test",
        status: 500, message: "boom", user_id: "u1", user_tier: "free",
      }]),
    }),
  };
  let res = await apiWorker.fetch(
    new Request(`https://g4f.space/api/errors?limit=10&admin_api_key=${KEY}`), env, ctx);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.equal((await res.json()).total, 1);

  res = await apiWorker.fetch(
    new Request("https://g4f.space/api/errors?limit=10&admin_api_key=wrong"), env, ctx);
  assert.equal(res.status, 401);

  res = await apiWorker.fetch(
    new Request("https://g4f.space/api/errors?limit=10", {
      headers: { Authorization: `Bearer ${KEY}` },
    }), env, ctx);
  assert.equal(res.status, 200);
});

test("admin_api_key on a non-admin path neither bypasses the gate nor leaks upstream", async () => {
  const upstream = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    upstream.push(String(url));
    return String(url).includes("providers.json")
      ? Response.json({ providers: {} })
      : Response.json({ id: "x", choices: [{ message: { role: "assistant", content: "hi" } }] });
  };
  try {
    const res = await router.fetch(new Request(
      `https://g4f.space/api/pollinations/chat/completions?admin_api_key=${KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-g4f-worker-hop": "3" },
        body: JSON.stringify({ model: "openai", messages: [{ role: "user", content: "hi" }] }),
      }), { ADMIN_API_KEY: KEY, ROUTER_HOP_SECRET: "hop-secret", CAKE_CREDITS_GATE: "1" }, ctx); // gate on: 402 proves no bypass
    assert.equal(res.status, 401, "admin param must not bypass the anonymous-usage gate");
    assert.ok(!upstream.some((url) => url.includes(KEY)), "key must not reach upstream");
    assert.ok(!upstream.some((url) => url.includes("admin_api_key")), "param must be stripped");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
