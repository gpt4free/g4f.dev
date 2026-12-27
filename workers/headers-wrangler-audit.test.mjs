// Regression tests for the headers/wrangler audit:
//
// 1. /api/headers used to reflect every request header verbatim (plus the
//    whole request.cf object). With CORS on the response, that handed
//    Authorization/Cookie/API-key values — and the signed worker-hop
//    header — to any script able to read the echo. Sensitive values are
//    redacted now (presence stays visible), and cf is allowlisted to
//    geo/network fields (no bot scores, JA3/JA4 fingerprints or client
//    certificate fields).
// 2. workers/wrangler-huggingface.toml and wrangler-torrent.toml pointed
//    at worker files that do not exist (huggingface-worker.js,
//    torrent-worker.js), so `wrangler deploy --config ...` could only
//    fail. They are removed; the guard below keeps every wrangler
//    config's `main` pointing at a real file.
//
// Run with: node --test workers/headers-wrangler-audit.test.mjs

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import router from "./g4f-space-router.js";

globalThis.caches = {
  default: {
    async match() { return undefined; },
    async put() {}
  }
};

const ctx = { waitUntil() {} };
const env = {};

async function fetchHeaders(headers, cf) {
  const request = new Request("https://g4f.space/api/headers", { headers });
  if (cf) Object.defineProperty(request, "cf", { value: cf });
  const response = await router.fetch(request, env, ctx);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  return response.json();
}

test("/api/headers redacts credential headers but keeps presence visible", async () => {
  const body = await fetchHeaders({
    Authorization: "Bearer super-secret-session",
    Cookie: "g4f_session=super-secret-cookie",
    "X-API-Key": "sk-super-secret-key",
    "x-workspace-secret": "workspace-secret-value",
    "x-secret": "secret-store-value",
    "x-raw-blob": "encrypted-blob-value",
    "x-g4f-worker-hop": "3",
    "x-g4f-worker-hop-sig": "deadbeefsignature",
    "x-future-auth-token": "future-token-value",
    "User-Agent": "audit-test-agent",
    "Accept-Language": "en"
  });
  const serialized = JSON.stringify(body);
  for (const secret of [
    "super-secret-session", "super-secret-cookie", "sk-super-secret-key",
    "workspace-secret-value", "secret-store-value", "encrypted-blob-value",
    "deadbeefsignature", "future-token-value"
  ]) {
    assert.ok(!serialized.includes(secret), `response must not contain ${secret}`);
  }
  for (const name of [
    "authorization", "cookie", "x-api-key", "x-workspace-secret",
    "x-secret", "x-raw-blob", "x-g4f-worker-hop", "x-g4f-worker-hop-sig",
    "x-future-auth-token"
  ]) {
    assert.equal(body[name], "[redacted]", `${name} should be redacted`);
  }
  // Non-sensitive diagnostics still echo verbatim.
  assert.equal(body["user-agent"], "audit-test-agent");
  assert.equal(body["accept-language"], "en");
});

test("/api/headers allowlists cf to geo/network fields", async () => {
  const body = await fetchHeaders({ "User-Agent": "audit-test-agent" }, {
    country: "DE",
    colo: "FRA",
    asn: 12345,
    httpProtocol: "HTTP/2",
    botManagement: { score: 42, ja3Hash: "ja3-fingerprint" },
    tlsClientAuth: { certSubjectDN: "CN=someone" },
    clientTrustScore: 99
  });
  assert.deepEqual(body.cf, {
    asn: 12345,
    colo: "FRA",
    country: "DE",
    httpProtocol: "HTTP/2"
  });
  const serialized = JSON.stringify(body);
  assert.ok(!serialized.includes("ja3-fingerprint"));
  assert.ok(!serialized.includes("CN=someone"));
});

test("/api/headers without cf returns an empty cf object", async () => {
  const body = await fetchHeaders({ "User-Agent": "audit-test-agent" });
  assert.deepEqual(body.cf, {});
});

test("every wrangler config points at an existing worker file", () => {
  const workersDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = dirname(workersDir);
  const configs = [
    ...readdirSync(workersDir)
      .filter((name) => /^wrangler.*\.toml$/.test(name))
      .map((name) => join(workersDir, name)),
    join(repoRoot, "wrangler.toml")
  ];
  assert.ok(configs.length > 1, "expected wrangler configs to check");
  for (const config of configs) {
    const main = readFileSync(config, "utf8").match(/^main\s*=\s*"([^"]+)"/m);
    assert.ok(main, `${config} should declare a main worker`);
    const target = join(dirname(config), main[1]);
    assert.ok(existsSync(target), `${config} main=${main[1]} does not exist`);
  }
});
