// The API needs an account. Only /audio/{text} and read-only listings answer
// anonymous callers.
//
// Run with: node --test workers/anonymous-access.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import router from "./g4f-space-router.js";
import { LOGIN, signedIn } from "./test-login.mjs";

const cached = [];
globalThis.caches = {
  default: {
    async match(request) { cached.push(request.url ?? request); return undefined; },
    async put() {}
  }
};
const ctx = { waitUntil() {} };
const env = signedIn({ PASS_API_KEY: "pass-key" });

let calls = [];
globalThis.fetch = async (input) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes("providers.json")) {
    // A server with its own subdomain (SERVER_MAP).
    return Response.json({ providers: { groq: { id: "srv_groq" } } });
  }
  calls.push(url);
  if (url.includes("/audio/")) return new Response("mp3", { headers: { "Content-Type": "audio/mpeg" } });
  return Response.json({ data: [], choices: [{ message: { role: "assistant", content: "hi" } }] });
};

const CHAT = JSON.stringify({ model: "openai", messages: [{ role: "user", content: "hi" }] });
function call(method, url, headers = {}) {
  calls = [];
  cached.length = 0;
  if (url.startsWith("/")) url = `https://g4f.space${url}`;
  return router.fetch(new Request(url, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    ...(method === "POST" ? { body: CHAT } : {})
  }), env, ctx);
}

const BLOCKED = [
  ["POST", "/v1/chat/completions"],
  ["POST", "/v1"],
  ["POST", "/v1/images/generations"],
  ["POST", "/v1/audio/speech"],
  ["POST", "/api/pollinations/chat/completions"],
  ["POST", "/api/auto/chat/completions"],
  ["POST", "/custom/srv_x/chat/completions"],
  ["POST", "/srv_x/chat/completions"],
  ["POST", "https://pollinations.g4f.space/v1/chat/completions"],
  ["POST", "https://groq.g4f.space/chat/completions"],
  ["POST", "/backend-api/v2/conversation"],
  ["POST", "/pa/chat/completions"],
  ["POST", "/mcp"],
  // A listing path is only open for reading.
  ["POST", "/api/pollinations/models"],
  ["GET", "/backend-api/v2/create?prompt=hi"],
  ["GET", "/backend-api/v2/synthesize/Gemini?text=hi"],
  ["GET", "/api/pollinations/text/hi"],
  ["GET", "/api/pollinations/image/cat"],
  // Generations that merely end like a listing.
  ["GET", "/api/pollinations/text/hi/models"],
  ["GET", "/custom/srv_x/text/hi/models"],
  ["GET", "/api/pollinations/text/audio/hi"],
  ["GET", "/custom/srv_x/validate"],
  ["GET", "/search/cats"],
  ["GET", "/proxy/https://example.com/v1/models"],
  ["GET", "/proxy?url=https://example.com/"]
];

test("anonymous API usage gets a 401 before any cache or upstream", async () => {
  for (const [method, url] of BLOCKED) {
    const response = await call(method, url, { Origin: "https://g4f.dev" });
    if (response.status === 301) {
      // Not an API path on this host: sent to the website, never to a worker.
      assert.match(response.headers.get("Location"), /^https:\/\/g4f\.dev\//);
    } else {
      assert.equal(response.status, 401, `${method} ${url}`);
      const { error } = await response.json();
      assert.equal(error.type, "authentication_required");
      assert.match(error.message, /members\.html/);
      assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://g4f.dev", "the browser may read it");
    }
    assert.deepEqual(calls, [], `${method} ${url} must not reach an upstream`);
    assert.deepEqual(cached, [], `${method} ${url} must not be answered from the cache`);
  }
});

test("unknown, shared and foreign keys are no account", async () => {
  for (const key of ["g4f-local-free", "sk-keyle", "sk-own-upstream-key", "g4f_unknown", "gfs_unknown", "none"]) {
    const response = await call("POST", "/api/pollinations/chat/completions", { Authorization: `Bearer ${key}` });
    assert.equal(response.status, 401, key);
    assert.deepEqual(calls, []);
  }
  // Nor can a client claim an internal pass.
  const forged = await call("POST", "/api/pollinations/chat/completions", {
    "x-g4f-worker-hop": "1", "x-g4f-worker-hop-sig": "00", "x-g4f-pass-hop": "1", INTERNAL_PASS: "true"
  });
  assert.equal(forged.status, 401);
});

test("/audio/{text} stays open to everyone", async () => {
  let response = await call("GET", "/audio/hello%20world?voice=alloy");
  assert.equal(response.status, 200);
  assert.match(calls[0], /^https:\/\/gen\.pollinations\.ai\/audio\/hello%20world\?/);
  // On a server's own subdomain it is still text-to-speech and never a way
  // to that server and its key.
  response = await call("GET", "https://groq.g4f.space/audio/models");
  assert.match(calls[0], /^https:\/\/gen\.pollinations\.ai\/audio\/models\?/);
  response = await call("POST", "https://groq.g4f.space/audio/transcriptions");
  assert.equal(response.status, 405);
  assert.deepEqual(calls, []);
});

test("listings needed by the pages stay open", async () => {
  for (const path of [
    "/api/audio/models", "/v1/models", "/api/pollinations/models", "/custom/api/servers/public",
    "/backend-api/v2/version", "/backend-api/v2/providers", "/backend-api/v2/models/Groq",
    "/backend-api/v2/public-key", "/backend-api/v2/chat/abc", "/pa/providers", "/media/a.png", "/api/stats"
  ]) {
    const response = await call("GET", path);
    assert.notEqual(response.status, 401, path);
  }
  assert.equal((await call("OPTIONS", "/v1/chat/completions", { Origin: "https://g4f.dev" })).status, 200);
});

test("signed-in callers are served", async () => {
  const response = await call("POST", "/backend-api/v2/conversation", LOGIN);
  assert.equal(response.status, 200);
  assert.ok(calls.length > 0);
});
