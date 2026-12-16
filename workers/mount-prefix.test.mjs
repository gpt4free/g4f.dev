// Smoke test for the g4f.space provider workers.
//
// Every provider worker must answer its health endpoint both on the main host
// (`/api/<provider>`) and on its dedicated subdomain (`<provider>.g4f.space`).
// This exercises the mount-prefix stripping used when the workers share
// `g4f.space` with the API worker, without calling any upstream service.
//
// Run with: node workers/mount-prefix.test.mjs

import assert from "node:assert/strict";

import puter from "./puter-worker.js";
import pollinations from "./pollinations.js";
import ollama from "./ollama.js";
import router, { workerHopHeaders } from "./g4f-space-router.js";

globalThis.caches = {
  default: {
    async match() { return undefined; },
    async put() {}
  }
};

const ctx = { waitUntil() {} };
// Static-site paths on the API apex are redirected to the website instead of
// being routed to a worker.
for (const path of ["/", "/apix", "/unknown/path?x=1"]) {
  const response = await router.fetch(new Request(`https://g4f.space${path}`), {}, ctx);
  assert.equal(response.status, 301, `${path} should not be routed to a worker`);
  assert.equal(response.headers.get("Location"), `https://g4f.dev${path}`, `${path} should redirect to g4f.dev`);
}
console.log("Router redirects paths outside the g4f.space API allowlist to g4f.dev.");

// Unknown API-looking paths outside the allowlist get a JSON 404.
for (const path of ["/v1x/models", "/.env", "/debug/vars"]) {
  const response = await router.fetch(new Request(`https://g4f.space${path}`), {}, ctx);
  assert.ok([301, 404].includes(response.status), `${path} must not reach a worker`);
}

// The version probe is answered by the router itself.
for (const path of ["/version", "/api/version"]) {
  const response = await router.fetch(new Request(`https://g4f.space${path}`), {}, ctx);
  assert.equal(response.status, 200, `${path} should return the router version`);
  const body = await response.json();
  assert.equal(body.worker, "g4f.space-router");
}
console.log("Router answers /version without redirecting.");

// /country-ip must not crash when request.cf is unavailable.
{
  const response = await router.fetch(new Request("https://g4f.space/country-ip"), {}, ctx);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { country: null, colo: null });
}

const workers = [
  ["puter", puter, /puter/i],
  ["pollinations", pollinations, /pollinations/i],
  ["ollama", ollama, /ollama/i],
];

for (const [name, worker, servicePattern] of workers) {
  const urls = [`https://g4f.space/api/${name}`, `https://${name}.g4f.space/`];
  if (name === "pollinations") {
    urls.push(
      "https://pollinations.g4f.space/free/",
      "https://pollinations.g4f.space/community/",
      "https://g4f.space/api/pollinations/free/"
    );
  }
  for (const url of urls) {
    for (const [label, entry] of [["worker", worker], ["router", router]]) {
      const response = await entry.fetch(new Request(url), {}, ctx);
      assert.equal(response.status, 200, `${label}: ${url} should return 200`);
      const body = await response.json();
      assert.equal(body.status, "ok", `${label}: ${url} should report ok`);
      assert.match(body.service, servicePattern, `${label}: ${url} should identify the ${name} service`);
    }
  }
}

console.log("Worker mount-prefix and router smoke test passed (puter, pollinations, ollama).");

// Community is a Pollinations tier, not a separate provider module.
for (const url of ["https://g4f.space/api/community", "https://community.g4f.space/"]) {
  const response = await router.fetch(new Request(url), {}, ctx);
  assert.equal(response.status, 200, `community: ${url} should return 200`);
  const body = await response.json();
  assert.equal(body.status, "ok", `community: ${url} should report ok`);
  assert.match(body.service, /pollinations/i, `community: ${url} should identify Pollinations`);
}
console.log("Community tier smoke test passed (api/community and community.g4f.space).");

// Version endpoint lets operators verify which Worker build is live.
const version = await router.fetch(new Request("https://g4f.space/api/version"), {}, ctx);
assert.equal(version.status, 200);
const versionBody = await version.json();
assert.equal(versionBody.worker, "g4f.space-router");
assert.ok(versionBody.version);
console.log(`Router version smoke test passed (${versionBody.version}).`);

// A second pass through the router is a provider self-fetch loop. It must
// return a clear 508 JSON error instead of timing out as Cloudflare 522.
// Only router-signed hop counters count; see router-worker-hop.test.mjs.
const hopEnv = { ROUTER_HOP_SECRET: "test-hop-secret" };
const loop = await router.fetch(
  new Request("https://g4f.space/v1", { headers: await workerHopHeaders(hopEnv, 3) }),
  hopEnv,
  ctx
);
assert.equal(loop.status, 508, "router loop guard should return 508");
const loopBody = await loop.json();
assert.equal(loopBody.error.type, "routing_loop");
console.log("Router loop guard smoke test passed (508 instead of 522).");

// At the loop limit, provider requests still fall back to their module rather
// than surfacing 508 to the caller.
const recovered = await router.fetch(
  new Request("https://pollinations.g4f.space/", { headers: await workerHopHeaders(hopEnv, 3) }),
  hopEnv,
  ctx
);
assert.equal(recovered.status, 200, "provider loop fallback should serve health");
const recoveredBody = await recovered.json();
assert.equal(recoveredBody.status, "ok");
console.log("Router provider loop fallback smoke test passed.");
