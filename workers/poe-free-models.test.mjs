// Poe servers list only free models. Also verifies that a saved base_url
// ending in /v1/models is normalized before the upstream request is built.
//
// Run with: node workers/poe-free-models.test.mjs

import assert from "node:assert/strict";

import worker from "./api-worker.js";

globalThis.caches = {
  default: {
    async match() { return undefined; },
    async put() {}
  }
};

const ctx = { waitUntil() {} };
const PROVIDERS_URL = "https://g4f.dev/dist/js/providers.json";

let upstreamCalls = [];
globalThis.fetch = async (url) => {
  const target = String(url);
  if (target === PROVIDERS_URL) {
    return Response.json({ providers: {}, checkUrls: {} });
  }
  upstreamCalls.push(target);
  return Response.json({
    data: [
      { id: "assistant", pricing: null },
      { id: "gemma-4-31b", pricing: { prompt: null, completion: null, request: "0.00" } },
      { id: "grok-4.7", pricing: { prompt: "0.0000020202", completion: "0.0000060606" } }
    ]
  });
};

const servers = [{
  id: "srv_poe_fixture",
  label: "poe-fixture",
  base_url: "https://api.poe.com/v1/models",
  allowed_models: [],
  is_public: true,
  is_valid: true
}];

const env = {
  MEMBERS_KV: {
    async get(key) {
      if (key === "public_servers_index") return JSON.stringify(servers);
      return null;
    },
    async put() {},
    async delete() {}
  }
};

const response = await worker.fetch(
  new Request("https://g4f.space/api/poe-fixture/models"),
  env,
  ctx
);

assert.equal(response.status, 200);
assert.deepEqual(upstreamCalls, ["https://api.poe.com/v1/models"]);

const body = await response.json();
assert.deepEqual(body.data.map((model) => model.id), ["assistant", "gemma-4-31b"]);
console.log("PASS: Poe /models normalizes base_url and hides priced models");
