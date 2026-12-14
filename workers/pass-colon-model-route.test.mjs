// Tests for passing unrouted "provider:model" chat requests to
// pass.g4f.space from the API worker's /v1/chat/completions handler.
//
// A model name containing ":" that no existing route claims (model cache,
// server-id/label prefix, private/public server) is proxied to
// pass.g4f.space instead of returning model_not_found. Routed colon models
// and unknown models without a colon keep their existing behavior, and the
// pass proxy loop guard still applies when mounted on pass.g4f.space.
//
// Run with: node workers/pass-colon-model-route.test.mjs

import assert from "node:assert/strict";

import worker from "./api-worker.js";

const cacheStore = new Map();
globalThis.caches = {
  default: {
    async match(request) { return cacheStore.get(request.url); },
    async put(request, response) { cacheStore.set(request.url, response.clone()); }
  }
};

const SESSION = "gfs_colon-test-session";
const USER = {
  id: "user_1",
  username: "tester",
  tier: "pro",
  custom_servers: [
    {
      id: "srv_routed",
      label: "routedlabel",
      base_url: "https://upstream.example",
      allowed_models: ["routed-model"],
      is_public: true
    }
  ]
};

function makeEnv() {
  const kv = new Map();
  kv.set(`session:${SESSION}`, JSON.stringify({
    user_id: USER.id,
    expires_at: new Date(Date.now() + 3600e3).toISOString()
  }));
  kv.set(`user:${USER.id}`, JSON.stringify(USER));
  kv.set("public_servers_index", JSON.stringify([
    {
      id: "srv_routed",
      label: "routedlabel",
      base_url: "https://upstream.example",
      allowed_models: ["routed-model"],
      is_public: true,
      owner_id: USER.id
    }
  ]));
  return {
    PASS_API_KEY: "pass-secret",
    MEMBERS_KV: {
      async get(key) { return kv.has(key) ? kv.get(key) : null; },
      async put(key, value) { kv.set(key, String(value)); },
      async delete(key) { kv.delete(key); }
    }
  };
}

const pending = [];
const ctx = { waitUntil(promise) { pending.push(Promise.resolve(promise)); } };

let calls = [];
globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  if (target.includes("providers.json")) {
    return Response.json({
      providers: {},
      serverDefaultModels: {},
      hiddenServers: [],
      autoProviders: {}
    });
  }
  let body = null;
  if (init.body) {
    body = typeof init.body === "string"
      ? init.body
      : await new Response(init.body).text();
  }
  calls.push({ url: target, init, body });
  if (target.startsWith("https://pass.g4f.space/")) {
    return new Response('data: {"choices":[{"delta":{"content":"from pass"}}]}\n\ndata: [DONE]\n\n', {
      status: 200,
      headers: { "Content-Type": "text/event-stream" }
    });
  }
  if (target.startsWith("https://upstream.example/")) {
    return Response.json({
      id: "chatcmpl-routed",
      choices: [{ message: { role: "assistant", content: "from upstream" } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    });
  }
  return Response.json({ error: { message: `unexpected fetch ${target}` } }, { status: 404 });
};

async function chat(host, model, extra = {}) {
  calls = [];
  const response = await worker.fetch(
    new Request(`https://${host}/v1/chat/completions?x=1`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${SESSION}`,
        "Content-Type": "application/json",
        "X-Custom-Header": "keep-me"
      },
      body: JSON.stringify({
        model,
        stream: true,
        messages: [{ role: "user", content: "hello" }],
        ...extra
      })
    }),
    makeEnv(),
    ctx
  );
  await Promise.all(pending.splice(0));
  return response;
}

// 1. Colon model with no route -> proxied to pass.g4f.space, original
//    pathname+search, full model name, headers and streaming body preserved.
let response = await chat("g4f.space", "unknownprovider:some-model");
assert.equal(response.status, 200);
assert.equal(calls.length, 1, "only the pass proxy fetch happens");
assert.equal(calls[0].url, "https://pass.g4f.space/v1/chat/completions?x=1");
assert.equal(calls[0].init.method, "POST");
assert.equal(JSON.parse(calls[0].body).model, "unknownprovider:some-model");
assert.equal(calls[0].init.headers.get("Authorization"), `Bearer ${SESSION}`);
assert.equal(calls[0].init.headers.get("X-Custom-Header"), "keep-me");
assert.equal(calls[0].init.headers.get("g4f-api-key"), "pass-secret");
assert.match(calls[0].init.headers.get("x-user") || "", /tester/);
assert.equal(response.headers.get("Content-Type"), "text/event-stream");
assert.match(await response.text(), /from pass/);
console.log("PASS: unrouted colon model is passed to pass.g4f.space");

// 2. Colon model with an existing route (server-id prefix) -> routed to that
//    server as before, not proxied to pass.
response = await chat("g4f.space", "srv_routed:routed-model");
assert.equal(response.status, 200);
assert.equal(calls.length, 1);
assert.equal(calls[0].url, "https://upstream.example/chat/completions");
assert.equal(JSON.parse(calls[0].body).model, "routed-model");
console.log("PASS: routed colon model keeps its existing route");

// 3. Unknown model without a colon -> existing model_not_found, no proxying.
response = await chat("g4f.space", "no-such-model");
assert.equal(response.status, 404);
assert.equal(calls.length, 0, "no upstream or pass fetch happens");
const notFound = await response.json();
assert.equal(notFound.error.type, "model_not_found");
console.log("PASS: unknown model without colon still returns model_not_found");

// 4. Mounted on pass.g4f.space itself -> loop guard, no self-proxy fetch.
response = await chat("pass.g4f.space", "unknownprovider:some-model");
assert.equal(response.status, 508);
assert.equal(calls.length, 0, "pass must not proxy to itself");
const loop = await response.json();
assert.equal(loop.error.type, "routing_loop");
console.log("PASS: loop guard applies when mounted on pass.g4f.space");
