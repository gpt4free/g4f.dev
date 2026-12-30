// Anonymous usage is disabled: generation/proxy paths need a signed-in
// user. The cake-credits gate stays disabled and grants nothing; read-only
// catalog probes (models) stay public.
//
// Run with: node --test workers/anonymous-usage.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import worker from "./api-worker.js";

globalThis.caches = {
  default: {
    async match() { return undefined; },
    async put() {}
  }
};
const ctx = { waitUntil() {} };
const SESSION = "gfs_anon-usage-session";
const USER = { id: "user_anon", username: "member", tier: "pro", custom_servers: [] };

function makeEnv(extra = {}) {
  const kv = new Map([
    [`session:${SESSION}`, JSON.stringify({
      user_id: USER.id,
      expires_at: new Date(Date.now() + 3600e3).toISOString()
    })],
    [`user:${USER.id}`, JSON.stringify(USER)]
  ]);
  return {
    MEMBERS_KV: {
      async get(key) { return kv.has(key) ? kv.get(key) : null; },
      async put(key, value) { kv.set(key, String(value)); },
      async delete(key) { kv.delete(key); }
    },
    ...extra
  };
}

async function call(path, { method = "GET", signedIn = false, env = makeEnv(), body } = {}) {
  const upstream = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    upstream.push(target);
    if (target.includes("providers.json")) {
      return Response.json({ providers: {}, serverDefaultModels: {}, hiddenServers: [], autoProviders: {} });
    }
    return Response.json({ choices: [{ message: { role: "assistant", content: "hi" } }] });
  };
  try {
    const response = await worker.fetch(new Request(`https://g4f.space${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(signedIn ? { Authorization: `Bearer ${SESSION}` } : {})
      },
      body
    }), env, ctx);
    return { response, upstream };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const CHAT = JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] });

for (const [name, path, options] of [
  ["chat completions", "/v1/chat/completions", { method: "POST", body: CHAT }],
  ["provider chat", "/api/pollinations/chat/completions", { method: "POST", body: CHAT }],
  ["backend conversation", "/backend-api/v2/conversation", { method: "POST", body: CHAT }],
  ["images", "/v1/images/generations", { method: "POST", body: JSON.stringify({ prompt: "cat" }) }],
  ["cors proxy", "/proxy/https://example.com/v1/chat/completions", { method: "POST", body: CHAT }],
  // /audio/{text} stays public on main (PUBLIC_READ_PATHS).
  ["provider GET generation", "/api/pollinations/text/hello", {}],
  // /media/* stays public on main (PUBLIC_READ_PATHS).
  ["mcp", "/mcp", { method: "POST", body: "{}" }]
]) {
  test(`anonymous ${name} is 401 and never reaches upstream`, async () => {
    const { response, upstream } = await call(path, options);
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.type, "authentication_required");
    assert.deepEqual(upstream.filter((url) => !url.includes("providers.json")), []);
  });
}

test("cake credits do not grant anonymous usage (gate stays disabled)", async () => {
  const { response } = await call("/v1/chat/completions", {
    method: "POST",
    body: CHAT,
    env: makeEnv({ CAKE_CREDITS_GATE: "1" })
  });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error.type, "authentication_required");
});

test("read-only catalog stays public", async () => {
  const { response } = await call("/api/audio/models");
  assert.equal(response.status, 200);
});

test("signed-in chat is not blocked by the anonymous gate", async () => {
  const { response } = await call("/api/pollinations/chat/completions", {
    method: "POST",
    body: CHAT,
    signedIn: true
  });
  assert.notEqual(response.status, 401);
});
