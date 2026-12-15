/** Optional real Worker + Wasm + local bindings. No credentials required. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const tools = createRequire(resolve(process.env.MF_ROOT || process.cwd(), "package.json"));
const { Miniflare, convertV4MiniflareOptions } = tools("miniflare");
let outbound = 0;
const mf = new Miniflare(convertV4MiniflareOptions({
  host: "127.0.0.1",
  compatibilityDate: "2025-05-30",
  cf: {},
  modulesRoot: root,
  modules: [
    ...["stats-rust/entry.mjs", "stats-rust/bridge.mjs", "stats-aggregate.js", "g4f-space-router.js",
      ...Array.from(readFileSync(resolve(root, "g4f-space-router.js"), "utf8")
        .matchAll(/^import .* from "(.+)";/gm), m => m[1])
    ].map(name => ({ type: "ESModule", path: resolve(root, name) })),
    { type: "CompiledWasm", path: resolve(root, "stats-rust/rank.wasm") }
  ],
  d1Databases: ["USAGE_DB"],
  kvNamespaces: ["MEMBERS_KV"],
  outboundService() {
    outbound++;
    throw new Error("Unexpected outbound fetch");
  }
}));

try {
  const db = await mf.getD1Database("USAGE_DB");
  const kv = await mf.getKVNamespace("MEMBERS_KV");
  await db.exec("CREATE TABLE usage_logs(provider TEXT, model TEXT, tokens_total INTEGER, timestamp TEXT)");
  // Multiple rows per group exercise D1, not just an in-memory mock.
  await db.exec("WITH RECURSIVE rows(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM rows WHERE i < 8191) INSERT INTO usage_logs SELECT printf('service-%04d', i%512), printf('model-%04d',i%1024), 10, '2026-12-14T09:00:00.000Z' FROM rows");
  await kv.put("error_logs_index", JSON.stringify([
    { timestamp: "2026-12-14T09:10:00.000Z", context: { server: "service-0511", model: "model-1023" }, count: 7 },
    { timestamp: "2026-12-14T09:08:00.000Z", context: JSON.stringify({ server: "service-0000", model: "model-0000" }), count: 2 },
    { timestamp: "2026-12-14T09:10:00.000Z", context: { server: "error-only", model: "error-only" }, count: 4 }
  ]));
  const request = async (since) => {
    const response = await mf.dispatchFetch("https://g4f.space/api/stats?since=" + since);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /public, max-age=60/);
    return response.json();
  };
  const since = "2026-12-14T08:59:00.000Z";
  const first = await request(since);
  assert.equal(first.since, since);
  assert.equal(first.kv, undefined);
  assert.equal(first.partial, false);
  assert.equal(first.servers.length, 512);
  assert.equal(first.models.length, 1024);
  assert.deepEqual(first.totals, {
    requests: 8192, errors: 13, error_count: 13, tokens: 81920, success_rate: 0.9984
  });
  assert.deepEqual(first.servers.slice(0, 3).map(row => row.server),
    ["service-0511", "service-0000", "service-0001"]);
  assert.deepEqual(first.models.slice(0, 3).map(row => row.model),
    ["model-1023", "model-0000", "model-0512"]);
  assert.equal(first.models[0].success_rate, 0.5333);
  const second = await request(since);
  assert.deepEqual(second, first);
  const newer = await request("2026-12-14T09:05:00.000Z");
  assert.equal(newer.totals.requests, 0);
  assert.equal(newer.totals.errors, 13);
  assert.equal(newer.models.length, 0);
  assert.equal(outbound, 0);
  console.log("PASS: opt-in router + compiled Rust/Wasm + local D1, KV and Cache API");
} finally {
  await mf.dispose();
}
