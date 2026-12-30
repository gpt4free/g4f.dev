// API worker behavior for Gemini servers: reasoning_effort cap on server keys,
// array error bodies normalized to one OpenAI-style object, and upstream
// streams cancelled when the client disconnects.
//
// Run with: node workers/gemini-proxy.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import worker from "./api-worker.js";
import { LOGIN, signedIn } from "./test-login.mjs";

globalThis.caches = { default: { async match() { return undefined; }, async put() {} } };
globalThis.fetch = async (url) => {
  if (String(url).includes("providers.json")) return Response.json({ providers: {}, checkUrls: {} });
  return Response.json({ ok: true });
};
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


const server = {
  id: "srv_gemini_fixture",
  label: "gemini-fixture",
  base_url: "https://gemini.g4f.space/v1",
  api_key: "server-key",
  allowed_models: [],
  is_public: true,
  is_valid: true
};
let upstream = async () => Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
const sent = [];
const env = signedIn({
  MEMBERS_KV: {
    async get(key) { if (key.startsWith("session:") || key.startsWith("user:")) return memberKv.get(key);
      return key === "public_servers_index" ? JSON.stringify([server]) : null; },
    async put() {},
    async delete() {}
  },
  PROVIDER_WORKERS: {
    gemini: {
      async fetch(request) {
        sent.push(await request.clone().json().catch(() => null));
        return upstream(request);
      }
    }
  }
});

function chat(body, headers = {}) {
  return worker.fetch(new Request("https://g4f.space/api/gemini-fixture/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...LOGIN, ...headers },
    body: JSON.stringify({ model: "gemini-3.5-flash", messages: [{ role: "user", content: "hi" }], ...body })
  }), env, ctx);
}

test("xhigh reasoning effort is sent as high with the server key", async () => {
  sent.length = 0;
  const response = await chat({ reasoning_effort: "xhigh" });
  assert.equal(response.status, 200);
  assert.equal(sent.at(-1).reasoning_effort, "high");
  await chat({ reasoning_effort: "medium" });
  assert.equal(sent.at(-1).reasoning_effort, "medium");
});

test("Gemini error arrays become one error object", async () => {
  upstream = async () => new Response(JSON.stringify([{
    error: { code: 400, message: "Invalid reasoning effort", status: "INVALID_ARGUMENT" }
  }]), { status: 400, headers: { "Content-Type": "application/json" } });
  const response = await chat({});
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.ok(!Array.isArray(body));
  assert.equal(body.error.message, "Invalid reasoning effort");
  assert.equal(body.error.type, "INVALID_ARGUMENT");
  assert.equal(body.error.code, 400);
});

test("closing the client stream cancels the upstream stream", async () => {
  let cancelled = false;
  let pulls = 0;
  upstream = async () => new Response(new ReadableStream({
    pull(controller) {
      pulls++;
      controller.enqueue(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"x"}}]}\n\n`));
      if (pulls > 1000) controller.close();
    },
    cancel() { cancelled = true; }
  }), { headers: { "Content-Type": "text/event-stream" } });
  const response = await chat({ stream: true });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  await reader.read();
  await reader.cancel();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(cancelled, "upstream stream must be cancelled");
  assert.ok(pulls < 1000, `upstream kept being read (${pulls} pulls)`);
});
