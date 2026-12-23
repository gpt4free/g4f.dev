// A custom server whose upstream no longer serves the requested model id
// (Kilo removed "nvidia/nemotron-3-super-120b-a12b:free" and
// "reflection/beam-free") retries once with a live model instead of
// returning the upstream 404, and prunes the stale id from the server's
// stored allowed_models.
//
// Run with: node workers/stale-model-remap.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import worker from "./api-worker.js";

globalThis.caches = { default: { async match() { return undefined; }, async put() {} } };

const STALE = "nvidia/nemotron-3-super-120b-a12b:free";
const kv = new Map();
const pending = [];
const ctx = { waitUntil(promise) { pending.push(promise); } };
const owner = {
  id: "user_stale",
  username: "stale",
  tier: "pro",
  custom_servers: [{
    id: "srv_stale",
    label: "stale-fixture",
    base_url: "https://api.kilo.ai/api/gateway",
    api_keys: "kilo-key",
    allowed_models: [STALE, "kilo-auto/free", "nvidia/nemotron-3.5-lightning:free"],
    is_public: false
  }, {
    id: "srv_plain",
    label: "plain-fixture",
    base_url: "https://upstream.example/v1",
    api_keys: "plain-key",
    allowed_models: [],
    is_public: false
  }]
};
kv.set(`user:${owner.id}`, JSON.stringify(owner));
kv.set("session:gfs_stale", JSON.stringify({
  user_id: owner.id,
  expires_at: new Date(Date.now() + 3600e3).toISOString()
}));
const env = {
  MEMBERS_KV: {
    async get(key) { return kv.has(key) ? kv.get(key) : null; },
    async put(key, value) { kv.set(key, value); },
    async delete(key) { kv.delete(key); }
  }
};

const LIVE = {
  data: [
    { id: "kilo-auto/free", isFree: true },
    { id: "nvidia/nemotron-3-super-120b-a12b", pricing: { prompt: "0.1", completion: "0.4" } },
    { id: "nvidia/nemotron-3.5-lightning:free", isFree: true },
    { id: "reflection/beam-1.0-501b-a23b", pricing: { prompt: "1", completion: "2" } }
  ]
};
const known = new Set(LIVE.data.map((m) => m.id));
const chats = [];
let modelCalls = 0;
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  if (url.includes("providers.json")) return Response.json({ providers: {}, checkUrls: {} });
  if (url.endsWith("/models")) {
    modelCalls++;
    return Response.json(LIVE);
  }
  const body = init.body ? JSON.parse(init.body) : null;
  chats.push({ url, model: body && body.model });
  if (body && !known.has(body.model)) {
    const message = `The requested model '${body.model}' does not exist. Please use an exact model id as listed on /api/gateway/models.`;
    return Response.json({ error: message, error_type: "model_not_found", message }, { status: 404 });
  }
  return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
};

function chat(label, model) {
  return worker.fetch(new Request(`https://g4f.space/api/${label}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer gfs_stale" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] })
  }), env, ctx);
}

test("stale free model is retried with the live default and pruned", async () => {
  chats.length = 0;
  const response = await chat("stale-fixture", STALE);
  assert.equal(response.status, 200);
  assert.deepEqual(chats.map((c) => c.model), [STALE, "kilo-auto/free"]);
  await Promise.all(pending.splice(0));
  const stored = JSON.parse(kv.get(`user:${owner.id}`)).custom_servers[0].allowed_models;
  assert.equal(stored.includes(STALE), false);
  assert.ok(stored.includes("kilo-auto/free"));
});

test("removed model on a server without allowlist never falls back to a paid Kilo model", async () => {
  chats.length = 0;
  const response = await chat("stale-fixture", "reflection/beam-free");
  assert.equal(response.status, 200);
  const retried = chats.at(-1).model;
  assert.ok(["kilo-auto/free", "nvidia/nemotron-3.5-lightning:free"].includes(retried), retried);
});

test("live model list is cached between stale requests", async () => {
  const before = modelCalls;
  await chat("stale-fixture", "reflection/beam-free");
  await chat("stale-fixture", "other/gone:free");
  assert.equal(modelCalls, before);
});

test("other upstream 404s are returned unchanged", async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = async (url) => String(url).includes("providers.json")
    ? Response.json({ providers: {}, checkUrls: {} })
    : Response.json({ error: { message: "route missing" } }, { status: 404 });
  try {
    const response = await chat("plain-fixture", "m");
    assert.equal(response.status, 404);
  } finally {
    globalThis.fetch = saved;
  }
});
