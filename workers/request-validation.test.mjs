// Tests for edge-side chat request validation and body-size limits in the API
// worker. Malformed payloads must be rejected before any upstream call.
//
// Run with: node workers/request-validation.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import worker from "./api-worker.js";
import { LOGIN, signedIn } from "./test-login.mjs";

const cacheStore = new Map();
globalThis.caches = {
  default: {
    async match(request) {
      return cacheStore.get(request.url);
    },
    async put(request, response) {
      cacheStore.set(request.url, response.clone());
    }
  }
};

const originalFetch = globalThis.fetch;
let upstreamCalls = [];
globalThis.fetch = async (url, init) => {
  const target = String(url);
  upstreamCalls.push({ url: target, body: init?.body });
  if (target.includes("providers.json")) return Response.json({ providers: {} });
  if (target.includes("upstream.example")) {
    return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
  }
  return Response.json({ ok: true });
};

test.after(() => {
  globalThis.fetch = originalFetch;
});

const SESSION = "gfs_validation-session";
function makeEnv(maxBodySize = null) {
  const kv = new Map();
  kv.set(`session:${SESSION}`, JSON.stringify({ user_id: "user_val", expires_at: new Date(Date.now() + 3600e3).toISOString() }));
  kv.set("user:user_val", JSON.stringify({ id: "user_val", username: "val", tier: "pro", custom_servers: [] }));
  kv.set("public_servers_index", JSON.stringify([{
    id: "srv_test",
    label: "test-server",
    base_url: "https://upstream.example",
    allowed_models: ["gpt-test"],
    is_public: true
  }]));
  return {
    MEMBERS_KV: {
      async get(key) { return kv.has(key) ? kv.get(key) : null; },
      async put(key, value) { kv.set(key, String(value)); },
      async delete(key) { kv.delete(key); }
    },
    ...(maxBodySize !== null ? { MAX_BODY_SIZE: String(maxBodySize) } : {})
  };
}

const pending = [];
const ctx = { waitUntil(promise) { pending.push(Promise.resolve(promise)); } };

async function callChat(rawBody, { env = makeEnv(), headers = {}, path = "/custom/srv_test/chat/completions" } = {}) {
  const response = await worker.fetch(new Request(`https://g4f.space${path}`, {
    method: "POST",
    headers: {
      ...LOGIN,
      Authorization: "Bearer g4f-local-free",
      "Content-Type": "application/json",
      ...headers
    },
    body: rawBody
  }), signedIn(env), ctx);
  await Promise.all(pending.splice(0));
  return response;
}
function json(body, options) {
  return callChat(JSON.stringify(body), options);
}

test("rejects malformed payloads on /v1/chat/completions before model discovery", async () => {
  upstreamCalls = [];
  const response = await json({
    messages: [{ 0: "role", 1: "content" }],
    model: "models/gemini-flash-latest"
  }, { path: "/v1/chat/completions" });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.type, "invalid_request_error");
  assert.equal(upstreamCalls.length, 0, "no provider/model lookup should happen");
});
function upstreamChatCalls() {
  return upstreamCalls.filter((call) => call.url.includes("upstream.example"));
}

test("rejects messages serialized with numeric keys instead of role/content", async () => {
  upstreamCalls = [];
  const response = await json({
    messages: [{ 0: "role", 1: "content" }],
    model: "models/gemini-flash-latest",
    temperature: 0.9,
    stream: false
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.type, "invalid_request_error");
  assert.equal(body.error.param, "messages[0]");
  assert.match(body.error.message, /numeric keys \(0, 1\)/);
  assert.equal(upstreamChatCalls().length, 0, "malformed payload must not reach the provider");
});

test("rejects an object with numeric keys in place of the messages array", async () => {
  upstreamCalls = [];
  const response = await json({
    messages: { 0: { role: "user", content: "hello" } },
    model: "gpt-test"
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.param, "messages");
  assert.match(body.error.message, /not an object with numeric keys/);
  assert.equal(upstreamChatCalls().length, 0);
});

test("rejects empty, missing and non-JSON bodies", async () => {
  let response = await json({ model: "gpt-test" });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.param, "messages");

  response = await json({ model: "gpt-test", messages: [] });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error.message, /at least one message/);

  response = await callChat("{not json");
  assert.equal(response.status, 400);
  assert.match((await response.json()).error.message, /Invalid JSON body/);

  response = await callChat("");
  assert.equal(response.status, 400);
  assert.match((await response.json()).error.message, /Request body is required/);
});

test("rejects invalid field types before proxying", async () => {
  upstreamCalls = [];
  const response = await json({
    model: "gpt-test",
    messages: [{ role: "user", content: "validation temperature check" }],
    temperature: "hot"
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.param, "temperature");
  assert.match(body.error.message, /between 0 and 2/);
  assert.equal(upstreamChatCalls().length, 0);
});

test("accepts valid chat messages and forwards them upstream", async () => {
  upstreamCalls = [];
  const payload = {
    model: "gpt-test",
    messages: [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "validation forward check" }
    ],
    temperature: 0.9,
    stream: false
  };
  const response = await json(payload);
  assert.equal(response.status, 200);
  const calls = upstreamChatCalls();
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].body).messages, payload.messages);
});

test("accepts assistant tool calls with null content", async () => {
  upstreamCalls = [];
  const response = await json({
    model: "gpt-test",
    messages: [{ role: "user", content: "read it" }, {
      role: "assistant",
      content: null,
      tool_calls: [{ type: "function", id: "call-1", function: { name: "read_file", arguments: "{}" } }]
    }]
  });
  assert.equal(response.status, 200);
  assert.equal(upstreamChatCalls().length, 1);
});

test("accepts tool results paired with the preceding assistant tool calls", async () => {
  upstreamCalls = [];
  const payload = {
    model: "gpt-test",
    messages: [
      { role: "user", content: "Read two files." },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { type: "function", id: "call-1", function: { name: "read_file", arguments: "{\"path\":\"a\"}" } },
          { type: "function", id: "call-2", function: { name: "read_file", arguments: "{\"path\":\"b\"}" } }
        ]
      },
      { role: "tool", tool_call_id: "call-1", content: "A" },
      { role: "tool", tool_call_id: "call-2", content: "B" }
    ]
  };
  const response = await json(payload);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(upstreamChatCalls()[0].body).messages, payload.messages);
});

test("rejects tool results without a preceding assistant tool call", async () => {
  upstreamCalls = [];
  const response = await json({
    model: "gpt-test",
    messages: [
      { role: "user", content: "Continue from the tool result." },
      { role: "tool", tool_call_id: "call-1", content: "result" }
    ]
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.type, "invalid_request_error");
  assert.equal(body.error.param, "messages[1].tool_call_id");
  assert.match(body.error.message, /immediately preceding assistant tool_calls/);
  assert.equal(upstreamChatCalls().length, 0);
});

test("rejects a tool result that does not match the preceding tool calls", async () => {
  upstreamCalls = [];
  const response = await json({
    model: "gpt-test",
    messages: [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { type: "function", id: "call-1", function: { name: "read_file", arguments: "{}" } }
        ]
      },
      { role: "tool", tool_call_id: "call-other", content: "result" }
    ]
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.param, "messages[1].tool_call_id");
  assert.equal(upstreamChatCalls().length, 0);
});

test("enforces the body-size limit from Content-Length and the actual body", async () => {
  upstreamCalls = [];
  const smallEnv = makeEnv(64);

  let response = await json({
    model: "gpt-test",
    messages: [{ role: "user", content: "x".repeat(200) }]
  }, { env: smallEnv });
  assert.equal(response.status, 413);
  assert.match((await response.json()).error.message, /Request body too large/);

  response = await callChat(JSON.stringify({
    model: "gpt-test",
    messages: [{ role: "user", content: "short" }]
  }), {
    env: makeEnv(),
    headers: { "Content-Length": String(11 * 1024 * 1024) }
  });
  assert.equal(response.status, 413);
  assert.equal(upstreamChatCalls().length, 0);
});

test("rejects requests without a non-empty user message", async () => {
  for (const messages of [
    [{ role: "system", content: "You are helpful." }],
    [{ role: "user", content: "   " }],
    [{ role: "user", content: [{ type: "text", text: "" }] }],
  ]) {
    upstreamCalls = [];
    const response = await json({ model: "gpt-test", messages });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.param, "messages");
    assert.match(body.error.message, /user message/);
    assert.equal(upstreamChatCalls().length, 0);
  }
});

test("accepts a user message made of an image part only", async () => {
  upstreamCalls = [];
  const response = await json({ model: "gpt-test", messages: [
    { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }
  ] });
  assert.equal(response.status, 200);
});

test("rejects unknown message roles", async () => {
  upstreamCalls = [];
  const response = await json({ model: "gpt-test", messages: [
    { role: "user", content: "hi" }, { role: "robot", content: "beep" }
  ] });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.param, "messages[1].role");
  assert.equal(upstreamChatCalls().length, 0);
});

test("adds tool_choice auto when tools are sent without one", async () => {
  const tools = [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }];
  upstreamCalls = [];
  let response = await json({ model: "gpt-test", messages: [{ role: "user", content: "read the file please" }], tools });
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(upstreamChatCalls()[0].body).tool_choice, "auto");

  upstreamCalls = [];
  response = await json({ model: "gpt-test", messages: [{ role: "user", content: "read the file please" }], tools, tool_choice: "required" });
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(upstreamChatCalls()[0].body).tool_choice, "required");
});
