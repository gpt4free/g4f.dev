// API worker request rewrites and server-update propagation:
// models/gemini-4-argon is forwarded as models/gemini-4-carbon,
// enable_thinking never reaches the upstream, 422 errors are logged with
// the request body (like 400), and a server's new api_keys are used by an
// isolate that memoized the owner before the update.
//
// Run with: node workers/request-rewrites.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import worker from "./api-worker.js";

globalThis.caches = { default: { async match() { return undefined; }, async put() {} } };

const kv = new Map();
const pending = [];
const ctx = { waitUntil(promise) { pending.push(promise); } };
const owner = {
  id: "user_rewrites",
  username: "rewrites",
  tier: "pro",
  custom_servers: [{
    id: "srv_rewrites",
    label: "rewrites-fixture",
    base_url: "https://upstream.example/v1",
    api_keys: "old-key",
    allowed_models: [],
    is_public: false
  }]
};
kv.set(`user:${owner.id}`, JSON.stringify(owner));
kv.set("session:gfs_rewrites", JSON.stringify({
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

const sent = [];
let upstream = () => Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
globalThis.fetch = async (url, init = {}) => {
  if (String(url).includes("providers.json")) return Response.json({ providers: {}, checkUrls: {} });
  const headers = new Headers(init.headers);
  sent.push({
    url: String(url),
    authorization: headers.get("authorization"),
    body: init.body ? JSON.parse(init.body) : null
  });
  return upstream();
};

function chat(body) {
  return worker.fetch(new Request("https://g4f.space/api/rewrites-fixture/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer gfs_rewrites" },
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], ...body })
  }), env, ctx);
}

test("gemini-4-argon is forwarded as gemini-4-carbon", async () => {
  const response = await chat({ model: "models/gemini-4-argon" });
  assert.equal(response.status, 200);
  assert.equal(sent.at(-1).body.model, "models/gemini-4-carbon");
});

test("enable_thinking is removed from the forwarded body", async () => {
  const response = await chat({ model: "m", enable_thinking: true });
  assert.equal(response.status, 200);
  assert.equal("enable_thinking" in sent.at(-1).body, false);
});

test("422 upstream errors are logged with the request body", async () => {
  upstream = () => Response.json({ error: { message: "bad field", type: "invalid" } }, { status: 422 });
  try {
    const response = await chat({ model: "m", top_k: 7 });
    assert.equal(response.status, 422);
    await Promise.all(pending.splice(0));
  } finally {
    upstream = () => Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
  }
  const [entry] = JSON.parse(kv.get("error_logs_index"));
  assert.equal(entry.status, 422);
  assert.match(entry.message, /^Upstream 422: Unprocessable Entity: bad field with \{/);
  assert.match(entry.message, /"top_k":7/);
});

test("a server's new api_keys apply in an isolate that memoized the owner", async () => {
  await chat({ model: "m" });
  assert.equal(sent.at(-1).authorization, "Bearer old-key");
  // Another isolate updates the server: KV gets the new owner record and
  // the servers revision stamp, this isolate's memo still holds the old one.
  const updated = structuredClone(owner);
  updated.custom_servers[0].api_keys = "new-key";
  kv.set(`user:${owner.id}`, JSON.stringify(updated));
  kv.set("servers_rev", String(Date.now()));
  // isolates re-check the revision stamp every 30 seconds
  const realNow = Date.now;
  Date.now = () => realNow() + 31e3;
  try {
    await chat({ model: "m" });
  } finally {
    Date.now = realNow;
  }
  assert.equal(sent.at(-1).authorization, "Bearer new-key");
});
