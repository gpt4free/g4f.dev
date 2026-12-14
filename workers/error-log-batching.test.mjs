// Upstream error bodies that are not JSON (HTML pages, Cloudflare's
// "error code: 1033") are logged without JSON parse errors, and concurrent
// failures are written to the error log in batches by the request that
// started the batch instead of a promise chain shared between requests
// (Workers cancel continuations on another request's promises).
//
// Run with: node workers/error-log-batching.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import worker from "./api-worker.js";

globalThis.caches = { default: { async match() { return undefined; }, async put() {} } };

const kv = new Map();
let puts = 0;
const owner = {
  id: "user_errors",
  username: "errors",
  tier: "pro",
  custom_servers: [{
    id: "srv_errors",
    label: "errors-fixture",
    base_url: "https://upstream.example/v1",
    api_keys: "key",
    allowed_models: [],
    is_public: false
  }]
};
kv.set(`user:${owner.id}`, JSON.stringify(owner));
kv.set("session:gfs_errors", JSON.stringify({
  user_id: owner.id,
  expires_at: new Date(Date.now() + 3600e3).toISOString()
}));
const env = {
  MEMBERS_KV: {
    async get(key) { return kv.has(key) ? kv.get(key) : null; },
    async put(key, value) {
      if (key === "error_logs_index") {
        puts += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      kv.set(key, value);
    },
    async delete(key) { kv.delete(key); }
  }
};

let upstream;
globalThis.fetch = async (url, init = {}) => {
  if (String(url).includes("providers.json")) return Response.json({ providers: {}, checkUrls: {} });
  return upstream(init.body ? JSON.parse(init.body) : null);
};

const errorConsole = [];
const originalError = console.error;
console.error = (...args) => { errorConsole.push(args.map(String).join(" ")); };
test.after(() => { console.error = originalError; });

async function chat(content, pending) {
  const ctx = { waitUntil(promise) { pending.push(promise); } };
  const response = await worker.fetch(new Request("https://g4f.space/api/errors-fixture/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer gfs_errors" },
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content }] })
  }), env, ctx);
  await response.text();
  return response;
}

function logged() {
  return JSON.parse(kv.get("error_logs_index") || "[]");
}

test("non-JSON upstream errors are logged without parse errors", async () => {
  const pending = [];
  upstream = () => new Response("<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head></html>",
    { status: 502, headers: { "Content-Type": "text/plain" } });
  await chat("first", pending);
  upstream = () => new Response("error code: 1033", { status: 530, headers: { "Content-Type": "text/plain" } });
  await chat("second", pending);
  await Promise.all(pending);
  const messages = logged().map((entry) => entry.message);
  assert.ok(messages.includes("Upstream 502: HTML page: 502 Bad Gateway"), messages.join("\n"));
  assert.ok(messages.includes("Upstream 530: error code: 1033"), messages.join("\n"));
  assert.ok(!errorConsole.some((line) => line.includes("JSON")), errorConsole.join("\n"));
});

test("concurrent failures are batched by the first request", async () => {
  kv.delete("error_logs_index");
  puts = 0;
  const first = [];
  const second = [];
  upstream = (body) => Response.json({ error: { message: `boom ${body.messages.at(-1).content}` } }, { status: 500 });
  const a = chat("one", first);
  const b = chat("two", second);
  await Promise.all([a, b]);
  // only the request that started the batch writes (and waits for) it
  await Promise.all(first);
  await Promise.all(second);
  const messages = logged().map((entry) => entry.message).sort();
  assert.deepEqual(messages, ["Upstream 500: boom one", "Upstream 500: boom two"]);
  assert.ok(puts <= 2, `expected batched writes, got ${puts}`);
});
