// Smoke tests for mounting the cake and challenge services on the g4f.space
// router Worker. They used to run on Vercel / a separate Worker; the router
// must expose both path prefixes and both dedicated hostnames.
//
// Run with: node --test workers/cake-challenge-route.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import router from "./g4f-space-router.js";
import cakeWorker from "./cake-worker.js";
import challengeWorker from "./challenge-worker.js";

globalThis.caches = {
  default: {
    async match() { return undefined; },
    async put() {},
    async delete() { return false; },
  },
};

const pendingWaitUntil = [];
const ctx = {
  waitUntil(promise) { pendingWaitUntil.push(promise); },
};

async function settleBufferedWrites() {
  while (pendingWaitUntil.length) {
    const pending = pendingWaitUntil.splice(0);
    await Promise.all(pending);
  }
}

class MemoryKv {
  constructor() {
    this.data = new Map();
  }
  async get(key) { return this.data.has(key) ? this.data.get(key) : null; }
  async put(key, value) { this.data.set(key, value); }
  async delete(key) { this.data.delete(key); }
  async list({ prefix = "" } = {}) {
    return {
      keys: [...this.data.keys()]
        .filter((name) => name.startsWith(prefix))
        .map((name) => ({ name })),
      list_complete: true,
    };
  }
}

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

function utcDayKey() {
  const now = new Date();
  return `${now.getUTCFullYear()}-${now.getUTCMonth() + 1}-${now.getUTCDate()}`;
}

async function signJwt(payload, secret) {
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64url(JSON.stringify(payload));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${header}.${body}`)
  );
  return `${header}.${body}.${base64url(new Uint8Array(signature))}`;
}

const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** Build a request that looks like a real browser: the header count and
 *  values, TLS/HTTP metadata, and fetch metadata all matter to the starter
 *  challenge. */
function browserRequest(url, init = {}) {
  const { headers: extraHeaders = {}, cf: extraCf = {}, ...rest } = init;
  const headers = new Headers({
    "User-Agent": BROWSER_UA,
    "Accept": "application/json",
    "Accept-Language": "en-US,en;q=0.9",
    "Accept-Encoding": "gzip, deflate, br, zstd",
    "Sec-Fetch-Site": "cross-site",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty",
    ...extraHeaders,
  });
  const request = new Request(url, { ...rest, headers });
  request.cf = {
    tlsVersion: "TLSv1.3",
    tlsCipher: "AEAD-AES128-GCM-SHA256",
    httpProtocol: "HTTP/2",
    verifiedBot: false,
    ...extraCf,
  };
  return request;
}

const env = {
  CAKE_CREDITS_GATE: "1",
  CAKE_KV: new MemoryKv(),
};

const cases = [
  ["https://g4f.space/challenge/health", /challenge/i],
  ["https://challenge.g4f.space/health", /challenge/i],
  ["https://g4f.space/cake/health", /cake/i],
  ["https://cake.g4f.space/health", /cake/i],
];

for (const [url, servicePattern] of cases) {
  test(`${url} is served by the router`, async () => {
    const response = await router.fetch(new Request(url), env, ctx);
    assert.equal(response.status, 200, `${url} should return 200`);
    const body = await response.json();
    assert.match(body.service, servicePattern);
  });
}

test("the apex challenge path is not redirected to g4f.dev", async () => {
  const response = await router.fetch(
    new Request("https://g4f.space/challenge/health"),
    env,
    ctx
  );
  assert.notEqual(response.status, 301);
  assert.match(response.headers.get("x-g4f-worker") || "", /router\//);
});

test("cake and challenge workers accept bare dedicated-host paths", async () => {
  const cakeResponse = await cakeWorker.fetch(
    new Request("https://cake.g4f.space/health"),
    { CAKE_KV: new MemoryKv() },
    ctx
  );
  assert.equal(cakeResponse.status, 200);
  assert.match((await cakeResponse.json()).service, /cake/i);
  assert.equal(cakeResponse.headers.get("cache-control"), "no-store");

  const challengeResponse = await challengeWorker.fetch(
    new Request("https://challenge.g4f.space/health"),
    { CAKE_KV: new MemoryKv() },
    ctx
  );
  assert.equal(challengeResponse.status, 200);
  assert.match((await challengeResponse.json()).service, /challenge/i);
});

test("per-IP cake responses are not cacheable", async () => {
  const response = await cakeWorker.fetch(
    new Request("https://cake.g4f.space/status", {
      headers: { "CF-Connecting-IP": "198.51.100.9" },
    }),
    { CAKE_KV: new MemoryKv() },
    ctx
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("challenge redemption calls the cake module without a network hop", async () => {
  const kv = new MemoryKv();
  const secret = "test-jwt-secret";
  const ip = "203.0.113.7";
  const token = await signJwt({
    sub: `challenge:${ip}`,
    credit_cents: 5,
    challenge_id: "route-test-challenge",
    exp: Math.floor(Date.now() / 1000) + 600,
  }, secret);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    throw new Error(`unexpected network fetch: ${url}`);
  };
  try {
    const response = await challengeWorker.fetch(
      new Request("https://g4f.space/challenge/redeem", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": ip,
        },
        body: JSON.stringify({ token }),
      }),
      {
        CAKE_KV: kv,
        CAKE_CREDITS_GATE: "1",
        CAKE_KV_BUFFER_FLUSH_MS: "0",
        CHALLENGE_JWT_SECRET: secret,
        CAKE_CREDIT_CENTS: "5",
        CAKE_WORKER: cakeWorker,
      },
      ctx
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.credited, 5);
    await settleBufferedWrites();
    assert.equal(await kv.get(`cakes:credit:${ip}`), "5");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cake credits are buffered into one KV write per key", async () => {
  await settleBufferedWrites();
  const kv = new MemoryKv();
  const puts = [];
  const originalPut = kv.put.bind(kv);
  kv.put = async (key, value, options) => {
    puts.push(key);
    return originalPut(key, value, options);
  };
  const secret = "test-jwt-secret";
  const ip = "203.0.113.8";
  const tokenFor = (challengeId) => signJwt({
    sub: `challenge:${ip}`,
    credit_cents: 5,
    challenge_id: challengeId,
    exp: Math.floor(Date.now() / 1000) + 600,
  }, secret);
  const [firstToken, secondToken] = await Promise.all([
    tokenFor("buffer-test-1"),
    tokenFor("buffer-test-2"),
  ]);

  const redeem = (token) => cakeWorker.fetch(
    new Request("https://cake.g4f.space/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": ip,
      },
      body: JSON.stringify({ token }),
    }),
    {
      CAKE_KV: kv,
      CAKE_CREDITS_GATE: "1",
      CHALLENGE_JWT_SECRET: secret,
      CAKE_CREDIT_CENTS: "5",
      CAKE_KV_BUFFER_FLUSH_MS: "50",
    },
    ctx
  );

  const responses = await Promise.all([redeem(firstToken), redeem(secondToken)]);
  assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  await settleBufferedWrites();
  assert.equal(await kv.get(`cakes:credit:${ip}`), "10");
  assert.equal(puts.filter((key) => key === `cakes:credit:${ip}`).length, 1);
});

test("the router preserves cf metadata for dedicated-host bare paths", async () => {
  const kv = new MemoryKv();
  const request = browserRequest("https://cake.g4f.space/start", {
    headers: { "CF-Connecting-IP": "198.51.100.30" },
  });
  const response = await router.fetch(request, {
    CAKE_KV: kv,
    CAKE_CREDITS_GATE: "1",
    CAKE_KV_BUFFER_FLUSH_MS: "0",
    CAKE_START_MIN_DELAY_MS: "0",
    CAKE_START_CREDIT_CENTS: "10",
  }, ctx);
  assert.equal(response.status, 200);
  assert.ok((await response.json()).id);
});

test("the starter challenge awards one small credit per IP per day", async () => {
  const kv = new MemoryKv();
  const env = {
    CAKE_KV: kv,
    CAKE_CREDITS_GATE: "1",
    CAKE_KV_BUFFER_FLUSH_MS: "0",
    CAKE_START_MIN_DELAY_MS: "0",
    CAKE_START_CREDIT_CENTS: "10",
  };
  const ip = "198.51.100.21";

  const issueResponse = await cakeWorker.fetch(
    browserRequest("https://cake.g4f.space/start", {
      headers: { "CF-Connecting-IP": ip },
    }),
    env,
    ctx
  );
  assert.equal(issueResponse.status, 200);
  const challenge = await issueResponse.json();
  assert.ok(challenge.id);
  assert.equal(challenge.credit_cents, 10);

  const claimResponse = await cakeWorker.fetch(
    browserRequest("https://cake.g4f.space/start", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": ip,
        "Origin": "https://g4f.dev",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        id: challenge.id,
        elapsed_ms: 30,
        signals: {
          webdriver: false,
          languages: ["en-US", "en"],
          hardwareConcurrency: 8,
        },
      }),
    }),
    env,
    ctx
  );
  assert.equal(claimResponse.status, 200);
  const claimed = await claimResponse.json();
  assert.equal(claimed.credited, 10);
  await settleBufferedWrites();
  assert.equal(await kv.get(`cakes:credit:${ip}`), "10");

  // A second claim on the same IP/day is a no-op.
  const again = await cakeWorker.fetch(
    browserRequest("https://cake.g4f.space/start", {
      headers: { "CF-Connecting-IP": ip },
    }),
    env,
    ctx
  );
  assert.equal(again.status, 200);
  assert.equal((await again.json()).already_claimed, true);
  assert.equal(await kv.get(`cakes:credit:${ip}`), "10");

  // Once the credit is booked, bot detection is no longer evaluated for this
  // IP/day: even an automation-looking retry simply gets already_claimed.
  const botAfterClaim = await cakeWorker.fetch(
    browserRequest("https://cake.g4f.space/start", {
      headers: {
        "CF-Connecting-IP": ip,
        "User-Agent": "curl/8.5.0",
      },
    }),
    env,
    ctx
  );
  assert.equal(botAfterClaim.status, 200);
  assert.equal((await botAfterClaim.json()).already_claimed, true);
});

test("the starter challenge rejects obvious automation", async () => {
  const kv = new MemoryKv();
  const env = {
    CAKE_KV: kv,
    CAKE_CREDITS_GATE: "1",
    CAKE_KV_BUFFER_FLUSH_MS: "0",
    CAKE_START_MIN_DELAY_MS: "0",
    CAKE_START_CREDIT_CENTS: "10",
  };

  const bot = await cakeWorker.fetch(
    browserRequest("https://cake.g4f.space/start", {
      headers: {
        "CF-Connecting-IP": "198.51.100.22",
        "User-Agent": "curl/8.5.0",
      },
    }),
    env,
    ctx
  );
  assert.equal(bot.status, 403);
  const body = await bot.json();
  assert.equal(body.error, "bot_detected");
  assert.ok(body.reasons.includes("automation_user_agent"));

  // The detection is sticky for the IP/day: a later browser-like retry cannot
  // reopen the starter credit.
  assert.ok(await kv.get(`cake:start:blocked:198.51.100.22:${utcDayKey()}`));
  const retry = await cakeWorker.fetch(
    browserRequest("https://cake.g4f.space/start", {
      headers: { "CF-Connecting-IP": "198.51.100.22" },
    }),
    env,
    ctx
  );
  assert.equal(retry.status, 403);
  assert.equal((await retry.json()).error, "start_blocked");

  const noTls = await cakeWorker.fetch(
    browserRequest("https://cake.g4f.space/start", {
      headers: { "CF-Connecting-IP": "198.51.100.23" },
      cf: { tlsVersion: "", tlsCipher: "", httpProtocol: "HTTP/1.1" },
    }),
    env,
    ctx
  );
  assert.equal(noTls.status, 403);
  assert.equal((await noTls.json()).error, "bot_detected");
});

test("the starter challenge enforces the human delay", async () => {
  const kv = new MemoryKv();
  const env = {
    CAKE_KV: kv,
    CAKE_CREDITS_GATE: "1",
    CAKE_KV_BUFFER_FLUSH_MS: "0",
    CAKE_START_MIN_DELAY_MS: "1200",
    CAKE_START_CREDIT_CENTS: "10",
  };
  const ip = "198.51.100.24";

  const issueResponse = await cakeWorker.fetch(
    browserRequest("https://cake.g4f.space/start", {
      headers: { "CF-Connecting-IP": ip },
    }),
    env,
    ctx
  );
  const challenge = await issueResponse.json();
  const claimResponse = await cakeWorker.fetch(
    browserRequest("https://cake.g4f.space/start", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": ip,
        "Origin": "https://g4f.dev",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: challenge.id, elapsed_ms: 10 }),
    }),
    env,
    ctx
  );
  assert.equal(claimResponse.status, 425);
  assert.equal((await claimResponse.json()).error, "too_fast");
});

test("no credits can be earned while cake credits are disabled (default)", async () => {
  const kv = new MemoryKv();
  await kv.put("cakes:credit:198.51.100.40", "7");
  const headers = { "CF-Connecting-IP": "198.51.100.40", "Content-Type": "application/json" };
  for (const flag of [undefined, "0"]) {
    const off = { CAKE_KV: kv, CAKE_CREDITS_GATE: flag, CHALLENGE_JWT_SECRET: "s" };
    for (const [method, url] of [
      ["GET", "https://cake.g4f.space/issue?n=1"],
      ["GET", "https://g4f.space/cake/start"],
      ["POST", "https://cake.g4f.space/start"],
      ["POST", "https://cake.g4f.space/bake"],
      ["POST", "https://g4f.space/cake/redeem"],
    ]) {
      const response = await router.fetch(new Request(url, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) }), off, ctx);
      assert.equal(response.status, 410, `${method} ${url}`);
      assert.equal((await response.json()).error, "cake_credits_disabled");
    }
    const status = await router.fetch(new Request("https://cake.g4f.space/status", { headers }), off, ctx);
    assert.equal(status.status, 200, "the balance stays readable");
  }
  assert.equal(await kv.get("cakes:credit:198.51.100.40"), "7");
});
