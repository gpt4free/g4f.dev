// Tests for what the API worker tells pass.g4f.space about the caller, and
// for the loop guard between the two.
//
// - Requests proxied to pass.g4f.space carry the caller's credits
//   (x-credits / x-credits-used / x-credits-unit) for the server's /logs.
// - Clients cannot spoof those headers.
// - Every pass request is marked with x-g4f-pass-hop. The pass server copies
//   it onto its own g4f.space calls (a provider's backup_url); such a request
//   must get a 508 instead of being proxied back to pass.g4f.space again.
//
// Run with: node workers/pass-credits-loop.test.mjs

import assert from "node:assert/strict";

import worker from "./api-worker.js";

const cacheStore = new Map();
globalThis.caches = {
  default: {
    async match(request) { return cacheStore.get(request.url); },
    async put(request, response) { cacheStore.set(request.url, response.clone()); }
  }
};

const SESSION = "gfs_pass-credits-session";
const USER = { id: "user_pc", username: "creditor", tier: "pro", custom_servers: [] };
const IP = "203.0.113.7";

let lastCakes;
function makeEnv(extra = {}) {
  const kv = new Map();
  kv.set(`session:${SESSION}`, JSON.stringify({
    user_id: USER.id,
    expires_at: new Date(Date.now() + 3600e3).toISOString()
  }));
  kv.set(`user:${USER.id}`, JSON.stringify(USER));
  const cakes = new Map([[`cakes:credit:${IP}`, "5"]]);
  lastCakes = cakes;
  const store = (map) => ({
    async get(key) { return map.has(key) ? map.get(key) : null; },
    async put(key, value) { map.set(key, String(value)); },
    async delete(key) { map.delete(key); }
  });
  return { PASS_API_KEY: "pass-secret", MEMBERS_KV: store(kv), CAKE_KV: store(cakes), ...extra };
}

const pending = [];
const ctx = { waitUntil(promise) { pending.push(Promise.resolve(promise).catch(() => {})); } };

let calls = [];
globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  if (target.includes("providers.json")) {
    return Response.json({ providers: {}, serverDefaultModels: {}, hiddenServers: [], autoProviders: {} });
  }
  calls.push({ url: target, init });
  if (target.startsWith("https://pass.g4f.space/")) {
    return Response.json({ choices: [{ message: { role: "assistant", content: "from pass" } }] });
  }
  return Response.json({ error: { message: `unexpected fetch ${target}` } }, { status: 404 });
};

async function chat({ signedIn = false, headers = {}, env: extraEnv = {} } = {}) {
  calls = [];
  const response = await worker.fetch(
    new Request("https://g4f.space/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "cf-connecting-ip": IP,
        ...(signedIn ? { "Authorization": `Bearer ${SESSION}` } : {}),
        ...headers
      },
      body: JSON.stringify({ model: "someprovider:some-model", messages: [{ role: "user", content: "hi" }] })
    }),
    makeEnv(extraEnv),
    ctx
  );
  await Promise.all(pending.splice(0));
  return response;
}

const passHeaders = () => {
  const passCalls = calls.filter((c) => c.url.startsWith("https://pass.g4f.space/"));
  assert.equal(passCalls.length, 1, "exactly one pass request");
  return passCalls[0].init.headers;
};

// 1. Anonymous, cake gate disabled by default: balance reported for the
// log, but nothing charged and the balance is untouched.
let response = await chat({ headers: { "x-credits": "999", "x-credits-used": "0" } });
assert.equal(response.status, 200);
let headers = passHeaders();
assert.equal(headers.get("x-g4f-pass-hop"), "1");
assert.equal(headers.get("x-credits-unit"), "cents");
assert.equal(headers.get("x-credits"), "5", "the real balance, not the client's 999");
assert.equal(headers.get("x-credits-used"), "0", "gate off: nothing charged");
assert.equal(lastCakes.get(`cakes:credit:${IP}`), "5", "balance unchanged");
console.log("PASS: anonymous pass request is not cake-charged by default");

// 1b. CAKE_CREDIT_GATE_ENABLED=1 re-enables charging.
response = await chat({ env: { CAKE_CREDIT_GATE_ENABLED: "1" } });
assert.equal(response.status, 200);
headers = passHeaders();
assert.equal(headers.get("x-credits-unit"), "cents");
assert.equal(headers.get("x-credits"), "5");
assert.ok(Number(headers.get("x-credits-used")) > 0, "gate on: the prompt is charged");
console.log("PASS: CAKE_CREDIT_GATE_ENABLED=1 re-enables cake charging");

// 2. Signed in: tier tokens left in the day window and used in it (a fresh
//    pro user: the full 2e7 left, none used), never the client's values.
response = await chat({ signedIn: true, headers: { "x-credits": "999", "x-credits-unit": "cents" } });
assert.equal(response.status, 200);
headers = passHeaders();
assert.equal(headers.get("x-g4f-pass-hop"), "1");
assert.equal(headers.get("x-credits-unit"), "tokens");
assert.equal(headers.get("x-credits"), "20000000");
assert.equal(headers.get("x-credits-used"), "0");
console.log("PASS: signed-in pass request carries tier token credits");

// 3. A request the pass server made (marked) is not proxied back to it.
response = await chat({ headers: { "x-g4f-pass-hop": "1" } });
assert.equal(response.status, 508);
assert.equal(calls.length, 0, "no fetch back to pass.g4f.space");
assert.equal((await response.json()).error.type, "routing_loop");
console.log("PASS: marked request gets 508 instead of looping");
