// Provider boilerplate is removed from error messages, and /api/huggingface/*
// goes straight to router.huggingface.co.
//
// Run with: node workers/error-cleanup.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import worker from "./api-worker.js";
import { LOGIN, signedIn } from "./test-login.mjs";

globalThis.caches = { default: { async match() { return undefined; }, async put() {} } };
const ctx = { waitUntil() {} };
const SESSION = "gfs_fixture-session";
const memberKv = {
  async get(key) {
    if (key === `session:${SESSION}`) return JSON.stringify({ user_id: "user_fixture", expires_at: new Date(Date.now() + 3600e3).toISOString() });
    if (key === "user:user_fixture") return JSON.stringify({ id: "user_fixture", username: "fixture", tier: "pro", custom_servers: [] });
    return null;
  },
  async put() {}, async delete() {}
};


const CURL = "Failed to perform, curl: (28) Operation timed out after 30000 milliseconds. See https://curl.se/libcurl/c/libcurl-errors.html first for more details.";
const GROQ = "Rate limit reached for model `llama-3.3-70b` in organization `org_01m8a1qv91es4ayeqey462reaf` service tier `on_demand` on tokens per minute (TPM): Limit 6000. Need more tokens? Upgrade to Dev Tier today at https://console.groq.com/settings/billing";

let upstream = () => Response.json({ ok: true });
const calls = [];
globalThis.fetch = async (url, init) => {
  const target = String(url instanceof Request ? url.url : url);
  if (target.includes("providers.json")) return Response.json({ providers: {}, checkUrls: {} });
  calls.push({ url: target, init });
  return upstream(target, init);
};

const server = { id: "srv_groq_fixture", label: "groq-fixture", base_url: "https://api.groq.example/openai/v1",
  api_key: "server-key", allowed_models: [], is_public: true, is_valid: true };
const env = signedIn({
  MEMBERS_KV: {
    async get(key) { if (key.startsWith("session:") || key.startsWith("user:")) return memberKv.get(key);
      return key === "public_servers_index" ? JSON.stringify([server]) : null; },
    async put() {},
    async delete() {}
  },
  HUGGINGFACE_API_KEY: "hf_server_key"
});

function chat(label, body = {}, headers = {}) {
  return worker.fetch(new Request(`https://g4f.space/api/${label}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...LOGIN, ...headers },
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], ...body })
  }), env, ctx);
}

test("upstream JSON error messages lose the boilerplate", async () => {
  upstream = () => Response.json({ error: { message: GROQ, type: "tokens" } }, { status: 413 });
  const response = await chat("groq-fixture");
  assert.equal(response.status, 413);
  const body = await response.json();
  assert.equal(body.error.message,
    "Rate limit reached for model `llama-3.3-70b` on tokens per minute (TPM): Limit 6000.");
  assert.doesNotMatch(JSON.stringify(body), /org_01m8|console\.groq\.com/);
});

test("error events inside streams are cleaned too", async () => {
  upstream = () => new Response(
    `data: {"choices":[{"delta":{"content":"a"}}]}\n\ndata: {"error":{"message":${JSON.stringify(CURL)}}}\n\ndata: [DONE]\n\n`,
    { headers: { "Content-Type": "text/event-stream" } });
  const response = await chat("groq-fixture", { stream: true });
  const text = await response.text();
  assert.doesNotMatch(text, /curl\.se/);
  assert.match(text, /Operation timed out after 30000 milliseconds\./);
  assert.match(text, /"content":"a"/);
  assert.match(text, /data: \[DONE\]/);
});

test("/api/huggingface/* goes to router.huggingface.co", async () => {
  upstream = () => Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
  calls.length = 0;
  let response = await chat("huggingface");
  assert.equal(response.status, 200);
  assert.equal(calls.at(-1).url, "https://router.huggingface.co/v1/chat/completions");
  assert.equal(new Headers(calls.at(-1).init.headers).get("authorization"), "Bearer hf_server_key");

  calls.length = 0;
  response = await worker.fetch(new Request("https://g4f.space/api/huggingface/v1/chat/completions", {
    method: "POST",
    headers: { ...LOGIN, "Content-Type": "application/json", Authorization: "Bearer hf_AbCdEfGhIjKlMnOpQrStUvWxYz0123456" },
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] })
  }), env, ctx);
  assert.equal(response.status, 200);
  assert.equal(calls.at(-1).url, "https://router.huggingface.co/v1/chat/completions");
  assert.equal(new Headers(calls.at(-1).init.headers).get("authorization"), "Bearer hf_AbCdEfGhIjKlMnOpQrStUvWxYz0123456",
    "the caller's own HF token is used instead of the server key");
});
