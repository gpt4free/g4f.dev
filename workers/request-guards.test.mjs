// Shared-key rate limiting + CSRF origin guard tests.
//
// The limiter must count only requests that spend a shared credential
// (env fallback key or X-G4F-Server-Key), never the caller's own key, and
// never safe methods. The CSRF guard must block cross-site
// cookie-authenticated mutations while leaving Bearer clients, first-party
// origins and non-browser callers alone.
import assert from "node:assert/strict";
import test from "node:test";

import {
  createSharedKeyRateLimiter,
  hasSessionCookie,
  isCsrfBlocked,
} from "./request-guards.js";
import geminiWorker from "./gemini.js";
import nvidiaWorker from "./nvidia-worker.js";
import cfAiWorker from "./cf-ai-worker.js";
import authWorker from "./auth-worker.js";
import apiWorker from "./api-worker.js";

const ctx = { waitUntil() {} };
const post = (url, headers = {}) => new Request(url, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
});

function mockFetch(t, handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  t.after(() => { globalThis.fetch = original; });
}

test("limiter counts shared-key mutations per IP and honours the env override", () => {
  const limiter = createSharedKeyRateLimiter();
  const env = { RATE_LIMIT_PER_MINUTE: "2" };
  const req = () => post("https://x.example/v1/chat/completions", { "CF-Connecting-IP": "203.0.113.1" });
  assert.equal(limiter.check(req(), env, true).allowed, true);
  assert.equal(limiter.check(req(), env, true).allowed, true);
  const blocked = limiter.check(req(), env, true);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfter >= 1);
  assert.equal(blocked.remaining, 0);
  // A different IP has its own bucket.
  const other = post("https://x.example/v1/chat/completions", { "CF-Connecting-IP": "203.0.113.2" });
  assert.equal(limiter.check(other, env, true).allowed, true);
});

test("limiter ignores own-key requests, safe methods and the 0 disable", () => {
  const limiter = createSharedKeyRateLimiter();
  const env = { RATE_LIMIT_PER_MINUTE: "1" };
  const req = () => post("https://x.example/v1/chat/completions", { "CF-Connecting-IP": "203.0.113.3" });
  assert.equal(limiter.check(req(), env, false), null);
  assert.equal(limiter.check(new Request("https://x.example/v1/models"), env, true), null);
  assert.equal(limiter.check(req(), { RATE_LIMIT_PER_MINUTE: "0" }, true), null);
  // None of the above consumed the single slot.
  assert.equal(limiter.check(req(), env, true).allowed, true);
  assert.equal(limiter.check(req(), env, true).allowed, false);
});

test("gemini worker 429s shared-key chat beyond the cap, own key bypasses", async (t) => {
  let upstream = 0;
  mockFetch(t, async () => {
    upstream += 1;
    return Response.json({ choices: [{ message: { content: "ok" } }] });
  });
  const env = { GEMINI_API_KEY: "shared", RATE_LIMIT_PER_MINUTE: "2" };
  const shared = () => post("https://gemini.g4f.space/v1/chat/completions",
    { "CF-Connecting-IP": "198.51.100.1" });
  assert.equal((await geminiWorker.fetch(shared(), env, ctx)).status, 200);
  assert.equal((await geminiWorker.fetch(shared(), env, ctx)).status, 200);
  const blocked = await geminiWorker.fetch(shared(), env, ctx);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("Retry-After")) >= 1);
  assert.equal(blocked.headers.get("X-RateLimit-Limit"), "2");
  assert.equal(upstream, 2, "blocked request must not reach upstream");

  // Same IP, caller's own key: not counted, not blocked.
  const own = () => post("https://gemini.g4f.space/v1/chat/completions",
    { "CF-Connecting-IP": "198.51.100.1", Authorization: "Bearer user-key" });
  assert.equal((await geminiWorker.fetch(own(), env, ctx)).status, 200);
});

test("nvidia worker caps its env-only key", async (t) => {
  mockFetch(t, async (url) => String(url).endsWith("/models")
    ? Response.json({ data: [{ id: "deepseek-ai/deepseek-v4.1-flash" }] })
    : Response.json({ choices: [{ message: { content: "ok" } }] }));
  const env = { NVIDIA_API_KEY: "shared", RATE_LIMIT_PER_MINUTE: "1" };
  const req = () => post("https://nvidia.g4f.space/v1/chat/completions",
    { "CF-Connecting-IP": "198.51.100.2" });
  assert.equal((await nvidiaWorker.fetch(req(), env, ctx)).status, 200);
  assert.equal((await nvidiaWorker.fetch(req(), env, ctx)).status, 429);
  // Model listing stays free.
  const models = await nvidiaWorker.fetch(
    new Request("https://nvidia.g4f.space/v1/models",
      { headers: { "CF-Connecting-IP": "198.51.100.2" } }), env, ctx);
  assert.equal(models.status, 200);
});

test("cf-ai worker caps server-key-marked requests even with Authorization", async (t) => {
  let upstream = 0;
  mockFetch(t, async () => { upstream += 1; return Response.json({ result: "ok" }); });
  const env = { CLOUDFLARE_ACCOUNT_ID: "acct", RATE_LIMIT_PER_MINUTE: "1" };
  const req = () => post("https://cf-ai.g4f.space/v1/chat/completions", {
    "CF-Connecting-IP": "198.51.100.3",
    Authorization: "Bearer stored-key",
    "X-G4F-Server-Key": "1",
  });
  assert.equal((await cfAiWorker.fetch(req(), env, ctx)).status, 200);
  assert.equal((await cfAiWorker.fetch(req(), env, ctx)).status, 429);
  assert.equal(upstream, 1);
});

test("csrf predicate: origin allowlist, fetch metadata, safe methods", () => {
  const allow = (origin) => origin === "https://g4f.dev";
  const req = (headers, method = "POST") =>
    new Request("https://auth.g4f.space/members/api/keys/generate", { method, headers });
  assert.equal(isCsrfBlocked(req({ Origin: "https://evil.example" }), allow), true);
  assert.equal(isCsrfBlocked(req({ Origin: "https://g4f.dev" }), allow), false);
  assert.equal(isCsrfBlocked(req({}), allow), false);
  assert.equal(isCsrfBlocked(req({ "Sec-Fetch-Site": "cross-site" }), allow), true);
  assert.equal(isCsrfBlocked(req({ "Sec-Fetch-Site": "same-site" }), allow), false);
  assert.equal(isCsrfBlocked(req({ Origin: "https://evil.example" }, "GET"), allow), false);
  assert.equal(hasSessionCookie(req({ Cookie: "a=1; g4f_session=gfs_x" })), true);
  assert.equal(hasSessionCookie(req({ Cookie: "a=1" })), false);
});

test("auth worker blocks cross-site cookie mutations, allows first-party/Bearer", async () => {
  const url = "https://auth.g4f.space/members/api/keys/generate";
  const env = { MEMBERS_KV: { async get() { return null; }, async put() {}, async delete() {} } };
  const cookie = { Cookie: "g4f_session=gfs_test" };
  const blocked = await authWorker.fetch(
    post(url, { ...cookie, Origin: "https://evil.example" }), env, ctx);
  assert.equal(blocked.status, 403);

  const fetchMeta = await authWorker.fetch(
    post(url, { ...cookie, "Sec-Fetch-Site": "cross-site" }), env, ctx);
  assert.equal(fetchMeta.status, 403);

  // First-party origin and Bearer clients pass the guard (they then fail
  // auth/KV in this bare env, but must not be CSRF-blocked).
  for (const headers of [
    { ...cookie, Origin: "https://g4f.dev" },
    { ...cookie, Origin: "https://evil.example", Authorization: "Bearer gfs_test" },
    { ...cookie },
    { Origin: "https://evil.example" },
  ]) {
    const response = await authWorker.fetch(post(url, headers), env, ctx);
    assert.notEqual(response.status, 403, JSON.stringify(headers));
  }
});

test("api worker blocks cross-site requests riding the session cookie", async (t) => {
  globalThis.caches = { default: { async match() { return undefined; }, async put() {} } };
  mockFetch(t, async () => Response.json({
    ok: true, providers: {}, autoProviders: {}, serverDefaultModels: {},
    hiddenServers: {}, checkUrls: {},
  }));
  const url = "https://g4f.space/v1/chat/completions";
  const cookie = { Cookie: "g4f_session=gfs_test" };
  const blocked = await apiWorker.fetch(
    post(url, { ...cookie, Origin: "https://evil.example" }), {}, ctx);
  assert.equal(blocked.status, 403);
  assert.match(await blocked.text(), /Cross-site request blocked/);

  const firstParty = await apiWorker.fetch(
    post(url, { ...cookie, Origin: "https://g4f.dev" }), {}, ctx);
  assert.doesNotMatch(await firstParty.text(), /Cross-site request blocked/);

  // Bearer clients (e.g. third-party apps on /proxy) cannot be forged
  // cross-site — the header needs a preflight — so they pass the guard.
  const bearer = await apiWorker.fetch(
    post(url, { ...cookie, Origin: "https://evil.example", Authorization: "Bearer own-key" }), {}, ctx);
  assert.doesNotMatch(await bearer.text(), /Cross-site request blocked/);

  const noCookie = await apiWorker.fetch(
    post(url, { Origin: "https://evil.example" }), {}, ctx);
  assert.doesNotMatch(await noCookie.text(), /Cross-site request blocked/);
});
