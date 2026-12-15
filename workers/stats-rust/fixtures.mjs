// Offline benchmark utilities; not imported by the Worker.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const BASE = "bc13c5dbd983e310a29c46054fe4399e716f8bc7";
export const SINCE = "2026-12-14T09:00:00.000Z";

export function originalSource() {
  const source = process.env.ORIGINAL_WORKER
    ? readFileSync(process.env.ORIGINAL_WORKER, "utf8")
    : execFileSync("git", ["show", BASE + ":workers/api-worker.js"],
      { cwd: import.meta.dirname, encoding: "utf8" });
  // Fail closed if the source differs from the reviewed baseline.
  assert.equal(createHash("sha256").update(source).digest("hex"),
    "176ec4f79adc9972808433e51ce4005aeb0a432e176eca3ac8ec46510131f207");
  return source;
}

export function reducerFromBaseline() {
  const original = originalSource();
  const stats = original.indexOf("async function handleApiStats(");
  const helpers = original.slice(original.indexOf("function statsSuccessRate("), stats);
  const reduce = original.slice(original.indexOf("  const servers = new Map();", stats),
    original.indexOf("  const response = jsonResponse(payload", stats));
  return Function("usageRows", "errorRows", "since", "hours", "usageFailed", "errorsFailed",
    '"use strict";\n' + helpers + reduce + "\nreturn payload;");
}

export function fixture(n, perServer = 32, models = n, nErrors = 100, seed = 20261215) {
  const random = () => seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  const usage = Array.from({length: n}, (_, i) => ({
    server: "server-" + String(Math.floor(i / perServer)).padStart(5, "0"),
    model: "model-" + String(i % models).padStart(5, "0"),
    requests: 1 + random() % 1300,
    tokens: random() % 123456
  }));
  const errors = Array.from({length: Math.min(nErrors, n)}, (_, i) => ({
    server: usage[i].server, model: usage[i].model, errors: 1 + random() % 14
  }));
  return [usage, errors, SINCE, 24, false];
}

export function mockBindings([usage, errors]) {
  const raw = JSON.stringify(errors.map(r => ({
    timestamp: "2026-12-14T09:01:00.000Z",
    context: { server: r.server, model: r.model }, count: r.errors
  })));
  return {
    USAGE_DB: { prepare() { return { bind() { return { async all() { return {results: usage}; } }; } }; } },
    MEMBERS_KV: { async get(key) { return key === "error_logs_index" ? raw : null; } }
  };
}

export function offline() {
  globalThis.fetch = async () => { throw new Error("Unexpected outbound fetch"); };
  globalThis.caches = { default: { async match() { return undefined; }, async put() {} } };
}

export async function route(worker, env) {
  const pending = [];
  const response = await worker.fetch(new Request("https://g4f.space/api/stats?since=" + SINCE),
    env, { waitUntil(promise) { pending.push(promise); } });
  const text = await response.text();
  for (const p of pending) await p;
  assert.equal(response.status, 200);
  return text;
}
