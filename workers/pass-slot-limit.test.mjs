// pass.g4f.space requests share a per-isolate concurrency limit. Requests that
// hold every slot and never finish (canceled mid-fetch, or a hung upstream)
// must not block later requests: the old queue made each one wait forever,
// and the Workers runtime then canceled it as "hung" (an empty 500, as seen on
// g4f.space/backend-api/v2/version).
//
// Run with: node workers/pass-slot-limit.test.mjs

import assert from "node:assert/strict";

import router from "./g4f-space-router.js";
import { LOGIN, signedIn } from "./test-login.mjs";

globalThis.caches = { default: { async match() { return undefined; }, async put() {} } };
const ctx = { waitUntil() {} };
const env = signedIn({ PASS_API_KEY: "pass-key" });

let passCalls = 0;
globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input.url;
  if (url.includes("providers.json")) {
    return Response.json({ providers: {} });
  }
  if (url.startsWith("https://pass.g4f.space/")) {
    passCalls++;
    if (url.includes("hang")) return new Promise(() => {}); // never settles
    return Response.json({ version: "test" });
  }
  throw new Error(`unexpected fetch ${url}`);
};

const request = (path) => router.fetch(new Request(`https://g4f.space${path}`, { headers: LOGIN }), env, ctx);

// Occupy every slot with requests whose upstream never answers.
for (let i = 0; i < 4; i++) request(`/backend-api/v2/hang-${i}`);
await new Promise((resolve) => setTimeout(resolve, 50));

const started = Date.now();
const result = await Promise.race([
  request("/backend-api/v2/version?cache=true"),
  new Promise((resolve) => setTimeout(() => resolve("timeout"), 8000)),
]);
assert.notEqual(result, "timeout", "request waited forever behind stuck pass slots");
assert.equal(result.status, 200);
assert.deepEqual(await result.json(), { version: "test" });
assert.ok(Date.now() - started < 8000);
assert.equal(passCalls, 5);

console.log("pass slot limit test passed");
process.exit(0);
