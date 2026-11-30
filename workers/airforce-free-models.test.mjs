// Airforce servers list only free-tier models. Also verifies that a saved
// base_url ending in /v1/models is normalized before the upstream request.
//
// Run with: node workers/airforce-free-models.test.mjs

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
      { id: "llama-instant", tier: "free" },
      { id: "codestral-2508", tier: "free", pricepermilliontokens: 20 },
      { id: "gpt-5", tier: "paid", pricepermilliontokens: 131 },
      { id: "image-1", tier: "paid", access_tiers: ["free"] }
    ]
  });
};

const servers = [{
  id: "srv_airforce_fixture",
  label: "airforce-fixture",
  base_url: "https://api.airforce/v1/models",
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
  new Request("https://g4f.space/api/airforce-fixture/models"),
  env,
  ctx
);

assert.equal(response.status, 200);
assert.deepEqual(upstreamCalls, ["https://api.airforce/v1/models"]);

const body = await response.json();
assert.deepEqual(body.data.map((model) => model.id), ["llama-instant", "codestral-2508"]);
console.log("PASS: Airforce /models normalizes base_url and hides paid-tier models");
