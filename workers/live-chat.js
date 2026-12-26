// Public live chat room for g4f.dev/chat/.
//
// One global room ("public") backed by a Durable Object so every visitor
// lands in the same conversation regardless of which colo took the
// WebSocket upgrade. History is ephemeral and bounded (last 50 messages,
// kept in DO storage so it survives eviction); there are no accounts —
// a self-chosen nickname is the whole identity, so nicknames are not
// unique and prove nothing.
//
// Route (via workers/g4f-space-router.js):
//   wss://g4f.space/live-chat/ws
//
// Protocol (JSON frames):
//   client -> { type: "join", nick }        (must be first)
//   client -> { type: "msg", text }
//   client -> { type: "ping" }
//   server -> { type: "history", messages: [...], presence }
//   server -> { type: "msg", id, nick, text, ts }
//   server -> { type: "presence", count }
//   server -> { type: "error", message }
//   server -> { type: "pong" }

export const LIVE_CHAT_LIMITS = {
  historySize: 50,
  nickMaxLength: 24,
  textMaxLength: 500,
  maxLinksPerMessage: 3,
  // Sliding-window message rate per connection and per IP.
  messagesPerMinutePerConnection: 20,
  messagesPerMinutePerIp: 40,
  maxConnectionsPerIp: 5,
  maxConnections: 500,
  duplicateWindowMs: 10_000,
  joinTimeoutMs: 10_000
};

const ALLOWED_ORIGIN_HOSTS = new Set([
  "g4f.dev",
  "www.g4f.dev",
  "g4f.space",
  "www.g4f.space",
  "localhost",
  "127.0.0.1"
]);

// Strip C0/C1 control characters (except none are useful in a nickname or a
// one-line chat message) and collapse surrounding whitespace.
function cleanText(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function validateNickname(raw) {
  const nick = cleanText(raw);
  if (!nick) return { ok: false, error: "nickname is required" };
  if (nick.length > LIVE_CHAT_LIMITS.nickMaxLength) {
    return { ok: false, error: `nickname is limited to ${LIVE_CHAT_LIMITS.nickMaxLength} characters` };
  }
  return { ok: true, nick };
}

export function validateMessage(raw) {
  const text = cleanText(raw);
  if (!text) return { ok: false, error: "message is empty" };
  if (text.length > LIVE_CHAT_LIMITS.textMaxLength) {
    return { ok: false, error: `message is limited to ${LIVE_CHAT_LIMITS.textMaxLength} characters` };
  }
  const links = text.match(/https?:\/\//gi) || [];
  if (links.length > LIVE_CHAT_LIMITS.maxLinksPerMessage) {
    return { ok: false, error: "too many links in one message" };
  }
  return { ok: true, text };
}

// Sliding-window rate limiter: at most `limit` hits per `windowMs` per key.
export class RateLimiter {
  constructor(limit, windowMs = 60_000) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.hits = new Map();
  }

  allow(key, now = Date.now()) {
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(key) || []).filter((ts) => ts > cutoff);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }

  // Drop keys whose window has fully expired so the map cannot grow
  // unboundedly with one-off IPs.
  prune(now = Date.now()) {
    const cutoff = now - this.windowMs;
    for (const [key, stamps] of this.hits) {
      if (!stamps.some((ts) => ts > cutoff)) this.hits.delete(key);
    }
  }
}

export function isAllowedOrigin(origin) {
  if (!origin) return true; // Non-browser clients send no Origin.
  try {
    return ALLOWED_ORIGIN_HOSTS.has(new URL(origin).hostname.toLowerCase());
  } catch {
    return false;
  }
}

export class LiveChatRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sessions = new Set();
    this.history = null; // Loaded lazily from storage on first join.
    this.connectionLimiter = new RateLimiter(LIVE_CHAT_LIMITS.messagesPerMinutePerConnection);
    this.ipLimiter = new RateLimiter(LIVE_CHAT_LIMITS.messagesPerMinutePerIp);
    this.nextId = 1;
  }

  async loadHistory() {
    if (this.history) return this.history;
    const stored = this.ctx?.storage ? await this.ctx.storage.get("history") : null;
    this.history = Array.isArray(stored) ? stored.slice(-LIVE_CHAT_LIMITS.historySize) : [];
    const last = this.history.at(-1);
    if (last && Number.isFinite(last.id)) this.nextId = last.id + 1;
    return this.history;
  }

  async saveHistory() {
    if (this.ctx?.storage) await this.ctx.storage.put("history", this.history);
  }

  presence() {
    let count = 0;
    for (const session of this.sessions) if (session.nick) count++;
    return count;
  }

  broadcast(frame, except = null) {
    const text = JSON.stringify(frame);
    for (const session of this.sessions) {
      if (session === except || !session.nick) continue;
      try {
        session.socket.send(text);
      } catch {
        this.dropSession(session);
      }
    }
  }

  dropSession(session) {
    if (!this.sessions.delete(session)) return;
    clearTimeout(session.joinTimer);
    try {
      session.socket.close(1001, "closed");
    } catch { /* already gone */ }
    if (session.nick) this.broadcast({ type: "presence", count: this.presence() });
  }

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json(
        { error: { message: "expected a WebSocket upgrade", type: "upgrade_required" } },
        { status: 426, headers: { "Cache-Control": "no-store" } }
      );
    }
    if (!isAllowedOrigin(request.headers.get("Origin"))) {
      return Response.json(
        { error: { message: "origin not allowed", type: "forbidden" } },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      );
    }
    // Set by the router from cf-connecting-ip; never trusted from clients
    // because the router overwrites it on this route.
    const ip = request.headers.get("x-live-chat-ip") || "unknown";
    let ipConnections = 0;
    for (const session of this.sessions) if (session.ip === ip) ipConnections++;
    if (ipConnections >= LIVE_CHAT_LIMITS.maxConnectionsPerIp) {
      return Response.json(
        { error: { message: "too many live chat connections from this address", type: "rate_limited" } },
        { status: 429, headers: { "Cache-Control": "no-store" } }
      );
    }
    if (this.sessions.size >= LIVE_CHAT_LIMITS.maxConnections) {
      return Response.json(
        { error: { message: "live chat room is full", type: "rate_limited" } },
        { status: 429, headers: { "Cache-Control": "no-store" } }
      );
    }

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    server.accept();

    const session = {
      socket: server,
      ip,
      nick: null,
      lastText: "",
      lastTextAt: 0,
      joinTimer: setTimeout(() => {
        if (!session.nick) this.dropSession(session);
      }, LIVE_CHAT_LIMITS.joinTimeoutMs)
    };
    this.sessions.add(session);

    server.addEventListener("message", (event) => {
      this.onMessage(session, event.data).catch(() => {
        this.sendError(session, "message could not be processed");
      });
    });
    const leave = () => this.dropSession(session);
    server.addEventListener("close", leave);
    server.addEventListener("error", leave);

    return new Response(null, { status: 101, webSocket: client });
  }

  send(session, frame) {
    try {
      session.socket.send(JSON.stringify(frame));
    } catch {
      this.dropSession(session);
    }
  }

  sendError(session, message) {
    this.send(session, { type: "error", message });
  }

  async onMessage(session, data) {
    let frame;
    try {
      frame = JSON.parse(String(data));
    } catch {
      return this.sendError(session, "invalid frame");
    }
    if (!frame || typeof frame.type !== "string") {
      return this.sendError(session, "invalid frame");
    }

    if (frame.type === "ping") return this.send(session, { type: "pong" });

    if (frame.type === "join") {
      if (session.nick) return this.sendError(session, "already joined");
      const { ok, nick, error } = validateNickname(frame.nick);
      if (!ok) return this.sendError(session, error);
      session.nick = nick;
      clearTimeout(session.joinTimer);
      const history = await this.loadHistory();
      this.send(session, { type: "history", messages: history, presence: this.presence() });
      this.broadcast({ type: "presence", count: this.presence() }, session);
      return;
    }

    if (frame.type === "msg") {
      if (!session.nick) return this.sendError(session, "join first");
      const { ok, text, error } = validateMessage(frame.text);
      if (!ok) return this.sendError(session, error);
      const now = Date.now();
      if (text === session.lastText && now - session.lastTextAt < LIVE_CHAT_LIMITS.duplicateWindowMs) {
        return this.sendError(session, "duplicate message");
      }
      this.ipLimiter.prune(now);
      if (!this.connectionLimiter.allow(session, now) || !this.ipLimiter.allow(session.ip, now)) {
        return this.sendError(session, "slow down — rate limit reached");
      }
      session.lastText = text;
      session.lastTextAt = now;
      const message = { type: "msg", id: this.nextId++, nick: session.nick, text, ts: now };
      const history = await this.loadHistory();
      history.push({ id: message.id, nick: message.nick, text: message.text, ts: message.ts });
      if (history.length > LIVE_CHAT_LIMITS.historySize) {
        history.splice(0, history.length - LIVE_CHAT_LIMITS.historySize);
      }
      await this.saveHistory();
      this.broadcast(message);
      return;
    }

    return this.sendError(session, "unknown frame type");
  }
}

// Router entry: forward the upgrade to the single public room. Returns a
// clear 503 when the Durable Object binding is missing (e.g. a split
// deployment that does not include it) instead of falling through to the
// API worker's 404.
export async function handleLiveChatRequest(request, env) {
  const namespace = env?.LIVE_CHAT_ROOM;
  if (!namespace || typeof namespace.idFromName !== "function") {
    return Response.json(
      { error: { message: "live chat is not configured on this deployment", type: "not_configured" } },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }
  const headers = new Headers(request.headers);
  headers.set("x-live-chat-ip", request.headers.get("cf-connecting-ip") || "unknown");
  const stub = namespace.get(namespace.idFromName("public"));
  return stub.fetch(new Request(request, { headers }));
}
