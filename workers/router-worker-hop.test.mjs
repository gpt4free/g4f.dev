// Regression test: the router hop counter must not be client-controlled.
//
// `x-g4f-worker-hop: 3` used to make the g4f.space router dispatch straight
// to a provider module, skipping the API worker's auth/credit gate
// (anonymous requests were served). Only router-signed counters count as internal
// passes now; unsigned/bogus ones are stripped and the request is gated.
// The 401 for anonymous callers is the observable gate signal.
//
// Run with: node --test workers/router-worker-hop.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import router, { workerHopHeaders } from "./g4f-space-router.js";

globalThis.caches = {
  default: {
    async match() { return undefined; },
    async put() {}
  }
};

const ctx = { waitUntil() {} };
const env = { ROUTER_HOP_SECRET: "test-hop-secret" };
const CHAT_URL = "https://g4f.space/api/pollinations/chat/completions";
const CHAT_BODY = JSON.stringify({
  model: "openai",
  messages: [{ role: "user", content: "hi" }]
});

async function postChat(headers) {
  const upstream = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    upstream.push(target);
    if (target.includes("providers.json")) {
      return Response.json({ providers: {} });
    }
    return Response.json({
      id: "chatcmpl-test",
      choices: [{ message: { role: "assistant", content: "hi" } }]
    });
  };
  try {
    const response = await router.fetch(new Request(CHAT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: CHAT_BODY
    }), env, ctx);
    return { response, upstream };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("anonymous hop=3 without a signature is still refused", async () => {
  const { response, upstream } = await postChat({ "x-g4f-worker-hop": "3" });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error.type, "authentication_required");
  assert.ok(
    !upstream.some((url) => url.includes("pollinations.ai")),
    "provider upstream must not be called for a gated request"
  );
});

test("anonymous hop=3 with a bogus signature is still refused", async () => {
  const { response } = await postChat({
    "x-g4f-worker-hop": "3",
    "x-g4f-worker-hop-sig": "00".repeat(32)
  });
  assert.equal(response.status, 401);
});

test("a signature for a different hop count does not verify", async () => {
  const signedForOne = await workerHopHeaders(env, 1);
  const { response } = await postChat({
    ...signedForOne,
    "x-g4f-worker-hop": "3"
  });
  assert.equal(response.status, 401);
});

test("signed internal hop=3 still reaches the provider directly", async () => {
  const { response } = await postChat(await workerHopHeaders(env, 3));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, "hi");
});

test("signed internal hop=1 passes the API worker without a login", async () => {
  // Its first pass was authenticated already.
  const { response } = await postChat(await workerHopHeaders(env, 1));
  assert.equal(response.status, 200);
});

test("signed hop=3 on a non-provider path still returns the 508 loop error", async () => {
  const response = await router.fetch(
    new Request("https://g4f.space/v1", { headers: await workerHopHeaders(env, 3) }),
    env,
    ctx
  );
  assert.equal(response.status, 508);
  assert.equal((await response.json()).error.type, "routing_loop");
});

test("unsigned hop=3 on a non-provider path is not treated as a loop", async () => {
  const response = await router.fetch(
    new Request("https://g4f.space/api/version", {
      headers: { "x-g4f-worker-hop": "3" }
    }),
    env,
    ctx
  );
  assert.equal(response.status, 200);
});

test("signed hop below the limit is incremented through the API worker", async () => {
  const response = await router.fetch(
    new Request("https://pollinations.g4f.space/", {
      headers: await workerHopHeaders(env, 1)
    }),
    env,
    ctx
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, "ok");
});
