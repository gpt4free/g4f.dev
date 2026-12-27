// Public live chat room: validation, rate limits, bounded history,
// presence, origin/connection guards, and the router route.
//
// Run with: node workers/live-chat.test.mjs

import assert from "node:assert/strict";

import {
  LIVE_CHAT_LIMITS,
  LiveChatRoom,
  RateLimiter,
  handleLiveChatRequest,
  isAllowedOrigin,
  validateMessage,
  validateNickname,
  validateRole
} from "./live-chat.js";

// --- Validation (including negative cases) ---
assert.deepEqual(validateNickname("  ada  "), { ok: true, nick: "ada" });
assert.equal(validateNickname("").ok, false);
assert.equal(validateNickname("   ").ok, false);
assert.equal(validateNickname("x".repeat(LIVE_CHAT_LIMITS.nickMaxLength + 1)).ok, false);
assert.equal(validateNickname("a\u0007b").nick, "a b", "control chars are stripped");

assert.deepEqual(validateMessage(" hello   world "), { ok: true, text: "hello world" });
assert.equal(validateMessage("").ok, false);
assert.equal(validateMessage("x".repeat(LIVE_CHAT_LIMITS.textMaxLength + 1)).ok, false);
assert.equal(
  validateMessage("https://a.example https://b.example https://c.example https://d.example").ok,
  false,
  "link spam is rejected"
);
assert.equal(validateMessage("<script>alert(1)</script>").ok, true,
  "markup is inert text; the client renders with textContent");

assert.equal(isAllowedOrigin("https://g4f.dev"), true);
assert.equal(isAllowedOrigin("https://evil.example"), false);
assert.equal(isAllowedOrigin("not a url"), false);
assert.equal(isAllowedOrigin(null), true, "non-browser clients send no Origin");

// --- Rate limiter ---
{
  const limiter = new RateLimiter(3, 60_000);
  const now = 1_000_000;
  assert.equal(limiter.allow("a", now), true);
  assert.equal(limiter.allow("a", now + 1), true);
  assert.equal(limiter.allow("a", now + 2), true);
  assert.equal(limiter.allow("a", now + 3), false, "fourth hit in the window is blocked");
  assert.equal(limiter.allow("b", now + 3), true, "limits are per key");
  assert.equal(limiter.allow("a", now + 60_001), true, "window slides");
  limiter.prune(now + 180_000);
  assert.equal(limiter.hits.size, 0, "expired keys are pruned");
}

// --- Room over fake sockets ---
class FakeSocket {
  constructor() { this.listeners = {}; this.sent = []; this.closed = null; }
  accept() {}
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  send(text) { this.sent.push(JSON.parse(text)); }
  close(code, reason) { this.closed = { code, reason }; }
  deliver(frame) {
    for (const fn of this.listeners.message || []) {
      fn({ data: typeof frame === "string" ? frame : JSON.stringify(frame) });
    }
  }
  emit(type) { for (const fn of this.listeners[type] || []) fn(); }
}
let serverEnds = [];
globalThis.WebSocketPair = function () {
  const server = new FakeSocket();
  serverEnds.push(server);
  return { 0: new FakeSocket(), 1: server };
};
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
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

const storage = new Map();
const room = new LiveChatRoom({
  storage: {
    async get(key) { return storage.get(key); },
    async put(key, value) { storage.set(key, value); }
  }
}, {});

function upgrade(ip = "203.0.113.1", origin = "https://g4f.dev") {
  return room.fetch(new Request("https://g4f.space/live-chat/ws", {
    headers: { Upgrade: "websocket", Origin: origin, "x-live-chat-ip": ip }
  }));
}

// Guards: no upgrade, bad origin.
assert.equal((await room.fetch(new Request("https://g4f.space/live-chat/ws"))).status, 426);
assert.equal((await upgrade("203.0.113.9", "https://evil.example")).status, 403);

assert.equal((await upgrade()).status, 101);
assert.equal((await upgrade("203.0.113.2")).status, 101);
const [ada, bob] = serverEnds;

// Message before join, bad frames, empty nickname.
ada.deliver({ type: "msg", text: "too soon" });
ada.deliver("not json");
ada.deliver({ type: "join", nick: "  " });
await settle();
assert.deepEqual(ada.sent.map((f) => f.message), ["join first", "invalid frame", "nickname is required"]);

ada.deliver({ type: "join", nick: "ada" });
bob.deliver({ type: "join", nick: "bob" });
await settle();
assert.equal(ada.sent.at(-1).type, "presence");
assert.equal(ada.sent.at(-1).count, 2);
const bobHistory = bob.sent.find((f) => f.type === "history");
assert.deepEqual(bobHistory.messages, []);
assert.equal(bobHistory.presence, 2);

ada.deliver({ type: "msg", text: "hello room" });
await settle();
const delivered = bob.sent.at(-1);
assert.equal(delivered.type, "msg");
assert.equal(delivered.nick, "ada");
assert.equal(delivered.text, "hello room");
assert.ok(delivered.id >= 1 && delivered.ts > 0);

// Duplicate suppression and unknown frame types.
ada.deliver({ type: "msg", text: "hello room" });
ada.deliver({ type: "nope" });
await settle();
assert.deepEqual(ada.sent.slice(-2).map((f) => f.message), ["duplicate message", "unknown frame type"]);

// Ping/pong.
ada.deliver({ type: "ping" });
await settle();
assert.equal(ada.sent.at(-1).type, "pong");

// History is bounded and persisted: flood past the cap from fresh
// connections (per-connection rate limit is 20/min) and check storage.
for (let i = 0; i < LIVE_CHAT_LIMITS.historySize + 5; i++) {
  const session = { socket: new FakeSocket(), ip: `198.51.100.${i}`, nick: `u${i}`,
    lastText: "", lastTextAt: 0, joinTimer: null };
  room.sessions.add(session);
  await room.onMessage(session, JSON.stringify({ type: "msg", text: `m${i}` }));
  room.sessions.delete(session);
}
assert.equal(storage.get("history").length, LIVE_CHAT_LIMITS.historySize);
assert.equal(storage.get("history").at(-1).text, `m${LIVE_CHAT_LIMITS.historySize + 4}`);

// Per-connection rate limit: 20 allowed, 21st blocked.
{
  const session = { socket: new FakeSocket(), ip: "192.0.2.55", nick: "spammy",
    lastText: "", lastTextAt: 0, joinTimer: null };
  room.sessions.add(session);
  for (let i = 0; i < LIVE_CHAT_LIMITS.messagesPerMinutePerConnection; i++) {
    await room.onMessage(session, JSON.stringify({ type: "msg", text: `s${i}` }));
  }
  await room.onMessage(session, JSON.stringify({ type: "msg", text: "one too many" }));
  assert.equal(session.socket.sent.at(-1).message, "slow down — rate limit reached");
  room.sessions.delete(session);
}

// Per-IP connection cap.
for (let i = 0; i < LIVE_CHAT_LIMITS.maxConnectionsPerIp; i++) {
  assert.equal((await upgrade("203.0.113.77")).status, 101);
}
assert.equal((await upgrade("203.0.113.77")).status, 429);

// Leaving updates presence.
bob.emit("close");
await settle();
assert.equal(ada.sent.at(-1).type, "presence");

// --- Router entry: missing binding is a clear 503, present binding forwards
// with the router-set IP header (client-supplied value overwritten). ---
{
  const request = new Request("https://g4f.space/live-chat/ws", {
    headers: { Upgrade: "websocket", "cf-connecting-ip": "203.0.113.5", "x-live-chat-ip": "1.1.1.1" }
  });
  assert.equal((await handleLiveChatRequest(request, {})).status, 503);

  let forwarded = null;
  const env = {
    LIVE_CHAT_ROOM: {
      idFromName: (name) => name,
      get: (id) => ({
        async fetch(req) { forwarded = { id, ip: req.headers.get("x-live-chat-ip") }; return new Response("ok"); }
      })
    }
  };
  assert.equal((await handleLiveChatRequest(request, env)).status, 200);
  assert.deepEqual(forwarded, { id: "public", ip: "203.0.113.5" });
}

// --- Bot roles, personas, moderation ---
assert.deepEqual(validateRole("bot", "  helpful  greeter "), { ok: true, role: "bot", persona: "helpful greeter" });
assert.deepEqual(validateRole("moderator", "x"), { ok: true, role: "user", persona: "" },
  "no client can claim a moderator role");
assert.equal(validateRole("bot", "x".repeat(LIVE_CHAT_LIMITS.personaMaxLength + 1)).ok, false);
assert.equal(validateNickname("Admin").ok, false, "reserved nicknames are rejected");
assert.equal(validateMessage("https://a.example https://b.example", "bot").ok, false,
  "bots get a tighter link limit");
assert.equal(validateMessage("https://a.example https://b.example", "user").ok, true);

{
  const botRoom = new LiveChatRoom({ storage: {
    async get() { return undefined; }, async put() {}
  } }, {});
  const mk = (ip) => {
    const session = { socket: new FakeSocket(), ip, nick: null, role: "user",
      persona: "", strikes: 0, mutedUntil: 0, lastText: "", lastTextAt: 0, joinTimer: null };
    botRoom.sessions.add(session);
    return session;
  };
  const human = mk("203.0.113.10");
  const bot = mk("203.0.113.11");
  await botRoom.onMessage(human, JSON.stringify({ type: "join", nick: "hana" }));
  await botRoom.onMessage(bot, JSON.stringify(
    { type: "join", nick: "greeter", role: "bot", persona: "says hello" }));
  const joinFrame = human.socket.sent.find((f) => f.type === "join");
  assert.deepEqual(joinFrame, { type: "join", nick: "greeter", role: "bot", persona: "says hello" });
  const botHistory = bot.socket.sent.find((f) => f.type === "history");
  assert.equal(botHistory.role, "bot");
  assert.deepEqual(botHistory.bots, [{ nick: "greeter", persona: "says hello" }]);

  // Bot messages carry the role; bot rate limit is tighter than a human's.
  for (let i = 0; i < LIVE_CHAT_LIMITS.botMessagesPerMinutePerConnection; i++) {
    await botRoom.onMessage(bot, JSON.stringify({ type: "msg", text: `beep ${i}` }));
  }
  const botMsg = human.socket.sent.filter((f) => f.type === "msg").at(-1);
  assert.equal(botMsg.role, "bot");
  await botRoom.onMessage(bot, JSON.stringify({ type: "msg", text: "beep overflow" }));
  assert.match(bot.socket.sent.at(-1).message, /rate limit/);

  // Per-IP bot cap.
  const bot2 = mk("203.0.113.11");
  const bot3 = mk("203.0.113.11");
  await botRoom.onMessage(bot2, JSON.stringify({ type: "join", nick: "b2", role: "bot" }));
  await botRoom.onMessage(bot3, JSON.stringify({ type: "join", nick: "b3", role: "bot" }));
  assert.match(bot3.socket.sent.at(-1).message, /too many bots/);

  // Reports from distinct IPs remove the message and mute its author.
  const targetId = botMsg.id;
  for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.3"]) {
    const reporter = mk(ip);
    await botRoom.onMessage(reporter, JSON.stringify({ type: "join", nick: `r-${ip}` }));
    await botRoom.onMessage(reporter, JSON.stringify({ type: "report", id: targetId }));
    assert.equal(reporter.socket.sent.at(-1).type, "reported");
  }
  assert.ok(human.socket.sent.some((f) => f.type === "moderated" && f.id === targetId));
  assert.ok(!botRoom.history.some((entry) => entry.id === targetId), "removed from history");
  assert.ok(bot.mutedUntil > Date.now(), "author muted after removal");
  await botRoom.onMessage(bot, JSON.stringify({ type: "msg", text: "still here?" }));
  assert.match(bot.socket.sent.at(-1).message, /muted/);

  // Leaving a bot announces the leave with its role.
  botRoom.dropSession(bot);
  const leaveFrame = human.socket.sent.filter((f) => f.type === "leave").at(-1);
  assert.deepEqual(leaveFrame, { type: "leave", nick: "greeter", role: "bot" });
}

console.log("live-chat tests passed");
