// The Worker serves the backend WebSocket (/backend-api/v2/ws) itself: each
// request frame runs through its own fetch handler (auth, anonymous gate, pass
// proxy), with the caller's identity from the handshake, not the hello.
//
// Run with: node workers/backend-ws-proxy.test.mjs

import assert from "node:assert/strict";

import router from "./g4f-space-router.js";
import { LOGIN, signedIn } from "./test-login.mjs";

// The idle timers of open sockets must not keep this process running.
const nodeSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const timer = nodeSetTimeout(fn, ms, ...args);
  if (ms >= 60_000) timer.unref();
  return timer;
};

globalThis.caches = {
  default: {
    async match() { return undefined; },
    async put() {}
  }
};
const pendingWork = [];
const ctx = { waitUntil(promise) { pendingWork.push(promise); } };
const settle = async () => {
  for (let i = 0; i < 20; i++) {
    const work = pendingWork.splice(0);
    if (!work.length) await new Promise((r) => setTimeout(r, 5));
    await Promise.all(work);
  }
};

// A WebSocketPair stand-in: the test talks to the Worker's end directly.
class FakeSocket {
  constructor() { this.listeners = {}; this.sent = []; this.closed = null; }
  accept() {}
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  send(text) { this.sent.push(JSON.parse(text)); }
  close(code, reason) { this.closed = { code, reason }; }
  disconnect() { for (const fn of this.listeners.close || []) fn({ code: 1006 }); }
  deliver(message) { for (const fn of this.listeners.message || []) fn({ data: JSON.stringify(message) }); }
}
let serverEnd;
globalThis.WebSocketPair = function () {
  serverEnd = new FakeSocket();
  return { 0: new FakeSocket(), 1: serverEnd };
};
// Node's Response refuses status 101 and the webSocket option.
const NativeResponse = Response;
globalThis.Response = class extends NativeResponse {
  constructor(body, init = {}) {
    if (init.status === 101) {
      super(null, { status: 200 });
      Object.defineProperty(this, "status", { value: 101 });
      Object.defineProperty(this, "webSocket", { value: init.webSocket });
      return;
    }
    super(body, init);
  }
};

const upstream = [];
let hang = null;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (url === "https://g4f.dev/dist/js/providers.json") return Response.json({ providers: {} });
  upstream.push({ url, headers: new Headers(init.headers), signal: init.signal });
  if (hang) return hang(init);
  if (url.endsWith("/backend-api/v2/version?cache=true")) {
    return Response.json({ version: "9.9.9", latest_version: "9.9.9" });
  }
  if (url.endsWith("/mcp")) return Response.json({ jsonrpc: "2.0", result: {} });
  if (url.includes("/backend-api/v2/providers")) {
    return new Response('[{"name":"A"},{"name":"B"}]', { headers: { "content-type": "application/json" } });
  }
  return Response.json({ error: { message: "unexpected upstream " + url } }, { status: 500 });
};

const env = signedIn({ PASS_API_KEY: "pass-key" });
const response = await router.fetch(new Request("https://g4f.space/backend-api/v2/ws", {
  headers: { Origin: "https://g4f.dev", Upgrade: "websocket", "cf-connecting-ip": "203.0.113.7", "cf-ipcountry": "DE", Cookie: `g4f_session=${SESSION}` }
}), env, ctx);
assert.equal(response.status, 101);
assert.ok(response.webSocket, "the client end goes back to the browser");

serverEnd.deliver({ type: "request", id: "early", path: "/backend-api/v2/providers" });
await settle();
assert.equal(serverEnd.sent.at(-1).message, "expected a hello message first");

serverEnd.deliver({ type: "hello", headers: { "x-user": "mallory", "cf-connecting-ip": "1.2.3.4" } });
await settle();
const hello = serverEnd.sent.at(-1);
assert.equal(hello.type, "hello");
assert.deepEqual(hello.version, { version: "9.9.9", latest_version: "9.9.9" });
assert.equal(hello.user, "wsuser", "login from the handshake cookie");
console.log("PASS: hello answers with the server version");

serverEnd.sent.length = 0;
upstream.length = 0;
serverEnd.deliver({ type: "request", id: "1", path: "/backend-api/v2/providers" });
await settle();
const frames = serverEnd.sent.filter((m) => m.id === "1");
assert.equal(frames[0].type, "response");
assert.equal(frames[0].status, 200);
assert.equal(frames.filter((m) => m.type === "data").map((m) => m.data).join(""), '[{"name":"A"},{"name":"B"}]');
assert.equal(frames.at(-1).type, "end");
assert.equal(upstream.length, 1);
assert.equal(upstream[0].url, "https://pass.g4f.space/backend-api/v2/providers");
assert.equal(upstream[0].headers.get("x-user"), "DE:wsuser", "identity comes from the handshake session, not the hello");
assert.equal(upstream[0].headers.get("g4f-api-key"), "pass-key");
console.log("PASS: a request frame runs through the Worker and the pass proxy");

serverEnd.deliver({ type: "request", id: "2", path: "/v1/chat/completions" });
await settle();
assert.match(serverEnd.sent.at(-1).message, /not allowed/);
assert.match(serverEnd.sent.at(-1).message, /\/v1\/chat\/completions/);
console.log("PASS: unrelated paths are rejected");

// Without a login the socket serves listings, but no conversation or MCP call.
serverEnd.sent.length = 0;
upstream.length = 0;
for (const [id, path] of [["anon-c", "/backend-api/v2/conversation"], ["anon-mcp", "/mcp"]]) {
  serverEnd.deliver({
    type: "request", id, method: "POST", path,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", messages: [{ role: "user", content: "hi" }] })
  });
  await settle();
  assert.equal(serverEnd.sent.find((m) => m.id === id && m.type === "response").status, 401);
}
assert.equal(upstream.length, 0, "nothing reaches the backend");
console.log("PASS: anonymous conversations over the socket get a 401");

// The cookie of the handshake signs every request on the socket in.
const anonymousEnd = serverEnd;
await router.fetch(new Request("https://g4f.space/backend-api/v2/ws", {
  headers: { ...LOGIN, Origin: "https://g4f.dev", Upgrade: "websocket", "cf-connecting-ip": "203.0.113.7" }
}), env, ctx);
serverEnd.deliver({ type: "hello", headers: {} });
await settle();
assert.equal(serverEnd.sent.at(-1).user, "tester");

serverEnd.sent.length = 0;
upstream.length = 0;
serverEnd.deliver({
  type: "request", id: "mcp", method: "POST", path: "/mcp",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 })
});
await settle();
const mcpFrames = serverEnd.sent.filter((m) => m.id === "mcp");
assert.equal(mcpFrames[0].type, "response");
assert.equal(mcpFrames[0].status, 200);
assert.equal(upstream[0].url, "https://pass.g4f.space/mcp");
console.log("PASS: MCP requests to /mcp are served over the backend socket");

serverEnd.sent.length = 0;
upstream.length = 0;
serverEnd.deliver({
  type: "request", id: "c", method: "POST", path: "/backend-api/v2/conversation",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "gpt-4.1", messages: [{ role: "user", content: "hi" }] })
});
await settle();
const conversation = serverEnd.sent.find((m) => m.id === "c" && m.type === "response");
assert.ok(conversation, "the conversation got a response frame");
assert.notEqual(conversation.status, 401);
assert.equal(upstream.filter((u) => u.url.includes("/conversation")).length, 1, "the conversation reached the backend");
console.log("PASS: signed-in socket conversations reach the backend");

anonymousEnd.disconnect();

// A socket serves a bounded number of requests (the invocation's subrequest
// budget): it closes with 4000 once the budget is spent and it is idle, and
// a request arriving meanwhile is marked retry (it never ran).
let served = 0;
while (!serverEnd.closed && served < 40) {
  serverEnd.deliver({ type: "request", id: `b${served++}`, path: "/backend-api/v2/providers" });
  await settle();
}
assert.equal(serverEnd.closed.code, 4000);
assert.ok(served <= 25, `closed after the budget (${served} requests)`);


// A burst on a fresh socket: 8 run in parallel, the rest get retry.
await router.fetch(new Request("https://g4f.space/backend-api/v2/ws", {
  headers: { Upgrade: "websocket", "cf-connecting-ip": "203.0.113.7", Cookie: `g4f_session=${SESSION}` }
}), env, ctx);
serverEnd.deliver({ type: "hello", headers: {} });
await settle();
serverEnd.sent.length = 0;
for (let i = 0; i < 30; i++) {
  serverEnd.deliver({ type: "request", id: `r${i}`, path: "/backend-api/v2/providers" });
}
await settle();
const ok = serverEnd.sent.filter((m) => m.type === "end").length;
const retried = serverEnd.sent.filter((m) => m.type === "error" && m.retry).length;
assert.equal(ok + retried, 30);
assert.equal(ok, 8, "8 run in parallel, the rest are refused with retry");
console.log("PASS: a spent or busy socket asks the client to resend");

// Cancelling a request, or losing the socket, stops the backend: while it has
// not answered yet, while it streams, and when it answers after the cancel.
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
const openSocket = async () => {
  hang = null;
  await router.fetch(new Request("https://g4f.space/backend-api/v2/ws", {
    headers: { ...LOGIN, Upgrade: "websocket", "cf-connecting-ip": "203.0.113.7" }
  }), env, ctx);
  serverEnd.deliver({ type: "hello", headers: {} });
  await settle();
  serverEnd.sent.length = 0;
  upstream.length = 0;
};
const post = {
  type: "request", id: "x", method: "POST", path: "/mcp",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 })
};
const stops = {
  cancel: () => serverEnd.deliver({ type: "cancel", id: "x" }),
  disconnect: () => serverEnd.disconnect()
};
const endless = (onCancel) => new Response(new ReadableStream({
  start(controller) { controller.enqueue(new TextEncoder().encode("data: 1\n\n")); },
  cancel: onCancel
}), { headers: { "content-type": "text/event-stream" } });
for (const [name, stop] of Object.entries(stops)) {
  await openSocket();
  hang = ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  serverEnd.deliver({ type: "request", id: "x", path: "/backend-api/v2/providers" });
  await pause();
  assert.equal(upstream.length, 1);
  assert.equal(upstream[0].signal.aborted, false);
  stop();
  await settle();
  assert.equal(upstream[0].signal.aborted, true, `${name} before the answer aborts the backend`);
  assert.deepEqual(serverEnd.sent, [], "nothing is sent for a cancelled request");

  await openSocket();
  let cancelled = false;
  hang = async () => endless(() => { cancelled = true; });
  serverEnd.deliver(post);
  await pause();
  assert.ok(serverEnd.sent.some((m) => m.type === "data"), "the stream started");
  stop();
  await settle();
  assert.equal(cancelled, true, `${name} while streaming closes the backend stream`);

  await openSocket();
  cancelled = false;
  let answer;
  hang = () => new Promise((resolve) => { answer = resolve; });
  serverEnd.deliver(post);
  await pause();
  stop();
  answer(endless(() => { cancelled = true; }));
  await settle();
  assert.equal(cancelled, true, `an answer after ${name} is closed at once`);
  assert.deepEqual(serverEnd.sent, []);
}
console.log("PASS: cancel and disconnect stop the backend request");

// Idle sockets are closed with the code that makes the client reconnect, a
// running request keeps its socket, and a disconnect is answered.
{
  const realSetTimeout = globalThis.setTimeout;
  let idle = null;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms !== 5 * 60 * 1000) return realSetTimeout(fn, ms, ...args);
    idle = fn;
    return undefined;
  };
  try {
    hang = null;
    await openSocket();
    let finish;
    hang = () => new Promise((resolve) => { finish = resolve; });
    serverEnd.deliver({ type: "request", id: "slow", path: "/backend-api/v2/providers?idle=1" });
    await new Promise((r) => realSetTimeout(r, 20));
    assert.ok(finish, "the request is running");
    idle();
    assert.equal(serverEnd.closed, null, "a running request keeps the socket open");
    finish(Response.json([]));
    await settle();
    idle();
    assert.equal(serverEnd.closed.code, 4000);

    upstream.length = 0;
    hang = null;
    serverEnd.deliver({ type: "request", id: "late", path: "/backend-api/v2/providers?idle=2" });
    await settle();
    assert.equal(upstream.length, 0, "a frame after the close does not run");

    await openSocket();
    serverEnd.disconnect();
    assert.ok(serverEnd.closed, "the worker closes its end after a disconnect");
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
}
console.log("PASS: idle and disconnected sockets are closed");
