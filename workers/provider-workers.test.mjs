// Answers and errors of the standalone provider workers, the image prompt
// worker, the router and the live chat room.
import assert from "node:assert/strict";
import test from "node:test";

import cakeWorker from "./cake-worker.js";
import cfAiWorker from "./cf-ai-worker.js";
import cohereWorker from "./cohere-worker.js";
import nvidiaWorker from "./nvidia-worker.js";
import ollamaWorker from "./ollama.js";
import onyxWorker from "./onyx.js";
import openrouterWorker from "./openrouter.js";
import perplexityWorker from "./perplexity.js";
import promptWorker from "./prompt-worker.js";
import puterWorker from "./puter-worker.js";
import qwenWorker from "./qwen-worker.js";
import router from "./g4f-space-router.js";
import { LIVE_CHAT_LIMITS, LiveChatRoom } from "./live-chat.js";

const ctx = { waitUntil() {} };
const messages = [{ role: "user", content: "hi" }];
const chat = (body, headers = {}) => new Request("https://x.example/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: "Bearer own-key", ...headers },
  body: JSON.stringify({ messages, ...body }),
});

function mockFetch(t, handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const request = { url: String(url), headers: new Headers(init.headers), body: init.body && JSON.parse(init.body) };
    calls.push(request);
    return handler(request);
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

const events = (list) => new Response(list.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
const readEvents = async (response) => (await response.text()).split("\n")
  .filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)));

test("cohere: the text and the tool calls of an answer", async (t) => {
  const tool_calls = [{ id: "a", type: "function", function: { name: "f", arguments: "{}" } }];
  const answers = [
    { message: { role: "assistant", content: [{ type: "text", text: "Hel" }, { type: "text", text: "lo" }] }, finish_reason: "COMPLETE" },
    { message: { role: "assistant", tool_calls }, finish_reason: "TOOL_CALL" },
  ];
  const calls = mockFetch(t, () => Response.json(answers.shift()));
  const tools = [{ type: "function", function: { name: "f", parameters: {} } }];

  let data = await (await cohereWorker.fetch(chat({ stop: null, temperature: null, max_tokens: 5 }), {}, ctx)).json();
  assert.equal(data.choices[0].message.content, "Hello");
  assert.equal(data.choices[0].finish_reason, "stop");
  assert.deepEqual(Object.keys(calls[0].body).sort(), ["max_tokens", "messages", "model", "stream"]);

  data = await (await cohereWorker.fetch(chat({ tools, tool_choice: "required" }), {}, ctx)).json();
  assert.deepEqual(data.choices[0].message, { role: "assistant", content: null, tool_calls });
  assert.equal(data.choices[0].finish_reason, "tool_calls");
  assert.deepEqual(calls[1].body.tools, tools);
  assert.equal(calls[1].body.tool_choice, "REQUIRED");
});

test("cohere: tool calls in a stream are lists with a position", async (t) => {
  const call = { id: "a", type: "function", function: { name: "f", arguments: "" } };
  mockFetch(t, () => events([
    { type: "tool-call-start", index: 1, delta: { message: { tool_calls: call } } },
    { type: "tool-call-delta", index: 1, delta: { message: { tool_calls: { function: { arguments: "{}" } } } } },
    { type: "tool-call-end", index: 1 },
    { type: "message-end", delta: { finish_reason: "TOOL_CALL" } },
  ]));
  const chunks = await readEvents(await cohereWorker.fetch(chat({ stream: true }), {}, ctx));
  assert.deepEqual(chunks.map((c) => c.choices[0].delta.tool_calls), [
    [{ index: 1, ...call }], [{ index: 1, function: { arguments: "{}" } }], undefined,
  ]);
  assert.equal(chunks[2].choices[0].finish_reason, "tool_calls");
});

test("cohere: no key is not sent as the key \"null\"", async (t) => {
  const calls = mockFetch(t, () => Response.json({ models: [] }));
  await cohereWorker.fetch(new Request("https://x.example/v1/models"), {}, ctx);
  assert.equal(calls[0].headers.get("authorization"), null);
});

test("nvidia: errors of the request keep their status", async (t) => {
  let status = 429;
  mockFetch(t, ({ url }) => url.endsWith("/models")
    ? Response.json({ data: [{ id: "openai/gpt-oss-20b" }] })
    : new Response("no", { status }));
  const env = { NVIDIA_API_KEY: "k", RATE_LIMIT_PER_MINUTE: "0" };
  for (const [upstream, expected] of [[429, 429], [400, 400], [403, 401], [500, 502]]) {
    status = upstream;
    const response = await nvidiaWorker.fetch(chat({ model: "gpt-oss-20b" }), env, ctx);
    assert.equal(response.status, expected);
  }
});

test("onyx: messages with parts, and the id of a new session", async (t) => {
  const calls = mockFetch(t, ({ url }) => url.endsWith("create-chat-session")
    ? Response.json({ chat_session_id: "s1" })
    : new Response(["no json", JSON.stringify({ obj: { type: "message_delta", content: "Hello" } })].join("\n")));
  const content = [{ type: "text", text: "a" }, { type: "image_url", image_url: { url: "x" } }, { type: "text", text: "b" }];
  const answer = await (await onyxWorker.fetch(chat({ messages: [{ role: "user", content }] }), {}, ctx)).json();
  assert.equal(answer.choices[0].message.content, "Hello");
  assert.equal(calls.at(-1).body.message, "a\nb");

  const created = await onyxWorker.fetch(new Request("https://x.example/create-session", {
    method: "POST", headers: { Authorization: "Bearer own-key" },
  }), {}, ctx);
  assert.deepEqual(await created.json(), { chat_session_id: "s1" });
});

// In small pieces, like a long answer from the network.
const pieces = (text, size, headers = {}) => {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size));
      controller.close();
    },
  }), { headers });
};
const call = (name, args, id) => ({ id, type: "function", function: { name, arguments: args } });

test("ollama: a long answer in several pieces, and the length limit", async (t) => {
  const answer = { message: { role: "assistant", content: "Привіт ".repeat(50) }, done: true, done_reason: "length" };
  const calls = mockFetch(t, () => pieces(JSON.stringify(answer), 100));
  const data = await (await ollamaWorker.fetch(chat({ max_tokens: 9, temperature: 1, reasoning_effort: "none" }), {}, ctx)).json();
  assert.equal(data.choices[0].message.content, answer.message.content);
  assert.equal(data.choices[0].finish_reason, "length");
  assert.deepEqual(calls[0].body.options, { temperature: 1, num_predict: 9 });
  assert.equal(calls[0].body.think, false);
});

test("ollama: tool calls and their results stay in the conversation", async (t) => {
  const tool = (name) => ({ message: { role: "assistant", content: "", tool_calls: [{ function: { name, arguments: { a: 1 } } }] } });
  const calls = mockFetch(t, () => new Response([tool("f"), tool("g"), { message: { content: "" }, done: true }]
    .map((line) => JSON.stringify(line)).join("\n") + "\n"));
  const history = [
    { role: "user", content: [{ type: "text", text: "Look" }, { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } }] },
    { role: "assistant", content: null, tool_calls: [call("f", '{"a":1}', "c1")] },
    { role: "tool", tool_call_id: "c1", content: "" },
  ];
  const response = await ollamaWorker.fetch(chat({ messages: history, stream: true }), {}, ctx);
  const sent = calls[0].body.messages;
  assert.deepEqual([sent[0].content, sent[0].images], ["Look", ["QUJD"]]);
  assert.deepEqual([sent[1].content, sent[1].tool_calls[0].function.arguments], ["", { a: 1 }]);
  assert.equal(sent[2].tool_name, "f");

  const chunks = await readEvents(response);
  assert.deepEqual(chunks.flatMap((c) => c.choices[0]?.delta.tool_calls || []).map((c) => [c.index, c.function.name]),
    [[0, "f"], [1, "g"]]);
  assert.equal(chunks.find((c) => c.choices[0]?.finish_reason).choices[0].finish_reason, "tool_calls");

  const url = [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://x.example/a.png" } }] }];
  assert.equal((await ollamaWorker.fetch(chat({ messages: url }), {}, ctx)).status, 400);
});

test("ollama: a key of this site is not sent to Ollama", async (t) => {
  const calls = mockFetch(t, () => Response.json({ models: [{ name: "m" }] }));
  const list = await ollamaWorker.fetch(new Request("https://x.example/v1/models", { headers: { Authorization: "Bearer g4f_x" } }), {}, ctx);
  assert.equal((await list.json()).data[0].id, "m");
  assert.equal(calls[0].headers.get("authorization"), null);
});

test("puter: one reason at the end of a stream, and tool calls", async (t) => {
  const ndjson = { "Content-Type": "application/x-ndjson" };
  let lines = [{ type: "text", text: "Hel" }, { type: "text", text: "lo" }, { type: "usage", usage: { prompt_tokens: 7, completion_tokens: 9 } }];
  mockFetch(t, () => pieces(lines.map((line) => JSON.stringify(line)).join("\n") + "\n", 20, ndjson));
  const read = async () => readEvents(await puterWorker.fetch(chat({ model: "m", stream: true }), { RATE_LIMIT_PER_MINUTE: "0" }, ctx));
  let chunks = await read();
  assert.deepEqual(chunks.map((c) => c.choices[0]?.finish_reason), [null, null, "stop", undefined]);
  assert.equal(chunks.map((c) => c.choices[0]?.delta.content || "").join(""), "Hello");
  assert.equal(chunks.at(-1).usage.total_tokens, 16);

  lines = [{ type: "tool_use", id: "a", name: "f", input: { b: 1 } }, { type: "tool_use", id: "c", name: "g", input: {} }];
  chunks = await read();
  assert.deepEqual(chunks.flatMap((c) => c.choices[0]?.delta.tool_calls || []).map((c) => [c.index, c.function.name, c.function.arguments]),
    [[0, "f", '{"b":1}'], [1, "g", "{}"]]);
  assert.deepEqual(chunks.map((c) => c.choices[0]?.finish_reason), [null, null, "tool_calls", undefined]);

  lines = [{ type: "error", message: "No funds left" }];
  assert.equal((await read())[0].error.message, "No funds left");
});

test("puter: tool calls without a stream", async (t) => {
  const messages = [
    { content: null, tool_calls: [call("f", "{}", "a")] },
    { content: [{ type: "text", text: "I look" }, { type: "tool_use", id: "a", name: "f", input: {} }] },
  ];
  mockFetch(t, () => Response.json({ result: { message: messages.shift(), finish_reason: "stop" } }));
  for (const content of ["", "I look"]) {
    const data = await (await puterWorker.fetch(chat({ model: "m" }), {}, ctx)).json();
    assert.equal(data.choices[0].message.content, content);
    assert.deepEqual(data.choices[0].message.tool_calls, [{ index: 0, ...call("f", "{}", "a") }]);
    assert.equal(data.choices[0].finish_reason, "tool_calls");
  }
});

test("openrouter: automatic choice with tools and with a stream", async (t) => {
  const model = (id) => ({ id, pricing: { prompt: "0" }, supported_parameters: ["tools"], context_length: 8192 });
  const asked = [];
  mockFetch(t, ({ url, body }) => {
    if (url.endsWith("/models")) return Response.json({ data: [model("a/one:free"), model("b/two:free")] });
    asked.push(body.model);
    if (body.stream) return asked.length === 1 ? new Response("busy", { status: 429 }) : new Response("data: [DONE]\n\n");
    return Response.json({ choices: [{ message: { content: null, tool_calls: [call("f", "{}", "a")] } }] });
  });
  const ask = (body) => openrouterWorker.fetch(new Request("https://x.example/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "auto", messages, ...body }),
  }), { OPENROUTER_API_KEY: "k", RATE_LIMIT_PER_MINUTE: "0" }, ctx);

  const tools = await ask({ tools: [] });
  assert.equal(tools.status, 200);
  assert.equal((await tools.json()).choices[0].message.tool_calls[0].function.name, "f");
  assert.equal(asked.length, 1);

  asked.length = 0;
  const stream = await ask({ stream: true });
  assert.equal(stream.status, 200);
  assert.equal(asked.length, 2);
  assert.equal(stream.headers.get("X-G4F-Model"), asked[1]);
});

test("perplexity: a required login is an error, and a conversation goes on", async (t) => {
  let event = { upsell_information: { upsell_type: "LOGIN", title: "Sign in" } };
  const calls = mockFetch(t, ({ url }) => url.includes("perplexity_ask") ? events([event]) : Response.json({}));
  const ask = async (body) => perplexityWorker.fetch(chat(body), {}, ctx);
  const content = [{ type: "text", text: "a question" }];
  assert.match((await readEvents(await ask({ messages: [{ role: "user", content }] }))).at(-1).error.message, /Sign in/);
  assert.equal(calls.at(-1).body.query_str, "a question");

  event = { backend_uuid: "u1", read_write_token: "t1", blocks: [{ markdown_block: { answer: "Hi" } }] };
  const chunks = await readEvents(await ask({}));
  const { data } = chunks.filter((chunk) => chunk.type === "conversation").at(-1);
  await (await ask({ conversation: data })).text();
  assert.equal(calls.at(-1).body.params.last_backend_uuid, "u1");
  assert.equal(calls.at(-1).body.params.read_write_token, "t1");
});

test("images: the text of the path is encoded once", async (t) => {
  globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
  t.after(() => { delete globalThis.caches; });
  const calls = mockFetch(t, () => new Response("image", { headers: { "Content-Type": "image/png" } }));
  for (const [path, expected] of [
    ["/prompt/%D0%BA%D1%96%D1%82%20%26%20a%2Fb", encodeURIComponent("кіт & a/b")],
    ["/prompt/100%", "100%25"],
    ["/logo/My%20Shop", encodeURIComponent("Create a logo for My Shop, deep background")],
  ]) {
    calls.length = 0;
    await promptWorker.fetch(new Request(`https://x.example${path}`), {}, ctx);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.split("/prompt/")[1].split("?")[0], expected);
    assert.equal(calls[0].headers.get("authorization"), null);
  }
});

test("router: any text can be spoken", async (t) => {
  mockFetch(t, () => Response.json({}));
  globalThis.caches = { default: { match: async () => new Response("sound"), put: async () => {} } };
  t.after(() => { delete globalThis.caches; });
  for (const text of ["how%20do%20I%20debug%20this", "open%20main.py"]) {
    const response = await router.fetch(new Request(`https://g4f.space/audio/${text}`), {}, ctx);
    assert.notEqual(response.status, 301, text); // Sent to the website before.
  }
  const blocked = await router.fetch(new Request("https://g4f.space/_profiler/x"), {}, ctx);
  assert.equal(blocked.status, 301);
});

test("live chat: closed connections and old reports are forgotten", async () => {
  const room = new LiveChatRoom({}, {});
  const session = { socket: { send() {}, close() {} }, ip: "203.0.113.1", nick: null };
  room.sessions.add(session);
  await room.onMessage(session, JSON.stringify({ type: "join", nick: "Ann" }));
  await room.onMessage(session, JSON.stringify({ type: "msg", text: "first" }));
  await room.onMessage(session, JSON.stringify({ type: "report", id: 1 }));
  assert.equal(room.reports.size, 1);
  for (let i = 0; i < LIVE_CHAT_LIMITS.historySize; i++) {
    room.connectionLimiter.hits.clear();
    room.ipLimiter.hits.clear();
    await room.onMessage(session, JSON.stringify({ type: "msg", text: `message ${i}` }));
  }
  assert.equal(room.reports.size, 0);
  assert.equal(room.connectionLimiter.hits.size, 1);
  room.dropSession(session);
  assert.equal(room.connectionLimiter.hits.size, 0);
});

// Qwen: a token, a new chat, then the answer.
function mockQwen(t, answer) {
  return mockFetch(t, ({ url }) => {
    if (url.includes("wu.json")) return new Response("umx.wu('token')");
    if (url.endsWith("/chats/new")) return Response.json({ success: true, data: { id: "c1" } });
    return answer();
  });
}

test("qwen: a new chat gets the history, a continued one only the new message", async (t) => {
  const answer = [
    { "response.created": { chat_id: "c1", response_id: "r1", parent_id: "p1" } },
    { choices: [{ delta: { role: "assistant", content: "Hello", phase: "answer" } }] },
  ].map((event) => `data: ${JSON.stringify(event)}`).join("\n\n"); // no line end after the last event
  const calls = mockQwen(t, () => new Response(answer, { headers: { "content-type": "text/event-stream" } }));
  const history = [
    { role: "system", content: "Be brief." },
    { role: "user", content: "I am Ada." },
    { role: "assistant", content: "Hi Ada." },
    { role: "user", content: [{ type: "text", text: "Who" }, { type: "text", text: "am I?" }] },
  ];
  const sent = () => calls.at(-1).body.messages[0].content;

  const body = await (await qwenWorker.fetch(chat({ messages: history }), {}, ctx)).json();
  assert.equal(sent(), "System: Be brief.\nUser: I am Ada.\nAssistant: Hi Ada.\nUser: Who\nam I?\nAssistant:");
  assert.equal(body.choices[0].message.content, "Hello");
  assert.equal(body.conversation.parent_id, "r1");

  const parts = await readEvents(await qwenWorker.fetch(chat({ stream: true, messages: history, conversation: body.conversation }), {}, ctx));
  assert.equal(sent(), "Who\nam I?");
  assert.equal(calls.at(-1).body.parent_id, "r1");
  assert.equal(parts.map((part) => part.choices[0]?.delta.content || "").join(""), "Hello");
  assert.equal(parts.at(-1).conversation.chat_id, "c1");

  await qwenWorker.fetch(chat(), {}, ctx);
  assert.equal(sent(), "hi");
});

test("qwen: a refused request is an error, not an empty answer", async (t) => {
  mockQwen(t, () => Response.json({ success: false, data: { code: "RateLimited", details: "Come back tomorrow" } }));
  for (const stream of [false, true]) {
    const response = await qwenWorker.fetch(chat({ stream }), {}, ctx);
    assert.equal(response.status, 429);
    assert.equal((await response.json()).error.message, "RateLimited: Come back tomorrow");
  }
});

test("qwen: an error in the middle of a stream is passed on", async (t) => {
  mockQwen(t, () => events([
    { choices: [{ delta: { content: "Hel", phase: "answer" } }] },
    { error: { code: "internal_error", details: "Model crashed" } },
  ]));
  const parts = await readEvents(await qwenWorker.fetch(chat({ stream: true }), {}, ctx));
  assert.equal(parts[1].error.message, "internal_error: Model crashed");
});

test("workers answer unexpected errors with JSON and CORS headers", async (t) => {
  mockFetch(t, () => { throw new Error("connection lost"); });
  const response = await qwenWorker.fetch(chat(), {}, ctx);
  assert.equal(response.status, 500);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal((await response.json()).error.message, "connection lost");

  const CAKE_KV = new Proxy({}, { get: () => async () => { throw new Error("KV is down"); } });
  const cake = await cakeWorker.fetch(new Request("https://cake.g4f.space/cake/status"), { CAKE_KV }, ctx);
  assert.equal(cake.status, 500);
  assert.equal((await cake.json()).error, "internal");
});

test("cloudflare ai: model lists are kept per key and errors are errors", async (t) => {
  const model = (name, paid) => ({ id: name, name, properties: paid ? [{ property_id: "require_workers_paid", value: "true" }] : undefined });
  let failing = true;
  mockFetch(t, () => failing
    ? Response.json({ errors: [{ message: "bad token" }] }, { status: 403 })
    : Response.json({ result: [model("free"), model("paid", true)] }));
  const env = { CLOUDFLARE_ACCOUNT_ID: "a", CLOUDFLARE_API_TOKEN: "shared" };
  const models = async (headers = {}) => {
    const response = await cfAiWorker.fetch(new Request("https://cf.example/v1/models", { headers }), env, ctx);
    return { status: response.status, body: await response.json() };
  };
  const refused = await models();
  assert.equal(refused.status, 403);
  assert.match(refused.body.error.message, /bad token/);
  failing = false;
  const ids = (list) => list.body.data.map((entry) => entry.id);
  assert.deepEqual(ids(await models({ Authorization: "Bearer own" })), ["free", "paid"]);
  assert.deepEqual(ids(await models()), ["free"]);
});
