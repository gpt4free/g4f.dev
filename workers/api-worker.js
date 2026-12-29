import { aggregateStats } from "./stats-aggregate.js";
import { hasSessionCookie, isCsrfBlocked } from "./request-guards.js";

// custom-worker.js
var RATE_LIMITS = {
  // Token limits
  tokens: {
    perMinute: 5e4,
    perHour: 3e5,
    perDay: 5e5
  },
  // Request limits
  requests: {
    perMinute: 5,
    perHour: 50,
    perDay: 200
  },
  // Window durations in milliseconds
  windows: {
    minute: 60 * 1e3,
    hour: 60 * 60 * 1e3,
    day: 24 * 60 * 60 * 1e3,
    twelveDays: 12 * 24 * 60 * 60 * 1e3
  },
  // Day-based limits (number of days with activity allowed in window)
  days: {
    perTwelveDays: 3
  }
};
var USER_TIER_LIMITS = {
  new: {
    tokens: { perMinute: 1e5, perHour: 3e5, perDay: 1e6 },
    requests: { perMinute: 10, perHour: 100, perDay: 250 },
    days: { perTwelveDays: 12 },
    api_keys: 1,
    maxServers: 5,
    burstMultiplier: 1.5
  },
  free: {
    tokens: { perMinute: 2e5, perHour: 1e6, perDay: 5e6 },
    requests: { perMinute: 20, perHour: 200, perDay: 500 },
    days: { perTwelveDays: 12 },
    api_keys: 3,
    maxServers: 10,
    burstMultiplier: 1.5
  },
  sponsor: {
    tokens: { perMinute: 1e6, perHour: 5e6, perDay: 2e7 },
    requests: { perMinute: 100, perHour: 500, perDay: 2e3 },
    days: { perTwelveDays: 12 },
    api_keys: 10,
    maxServers: 100,
    burstMultiplier: 2
  },
  pro: {
    tokens: { perMinute: 1e6, perHour: 5e6, perDay: 2e7 },
    requests: { perMinute: 100, perHour: 1e3, perDay: 2e3 },
    days: { perTwelveDays: 12 },
    api_keys: 10,
    maxServers: 100,
    burstMultiplier: 2
  },
  admin: {
    tokens: { perMinute: 1e6, perHour: 5e6, perDay: 5e7 },
    requests: { perMinute: 100, perHour: 1e3, perDay: 1e4 },
    days: { perTwelveDays: 12 },
    api_keys: 10,
    maxServers: 100
  },
  anonymous: {
    tokens: { perMinute: 1e6, perHour: 5e6, perDay: 1e8 },
    requests: { perMinute: 100, perHour: 2e3, perDay: 5e4 },
    days: { perTwelveDays: 12 },
    api_keys: 10,
    burstMultiplier: 2
  }
};
// Cloudflare edge errors that mean the connection never reached the origin.
// returning these as a short JSON response is much more useful to clients than
// passing through the HTML "error code: 52x" page.
var CLOUDFLARE_EDGE_ERRORS = {
  521: "origin is unreachable",
  522: "connection timed out",
  523: "origin is unreachable",
  524: "a timeout occurred"
};
function isCloudflareEdgeError(status) {
  return Object.prototype.hasOwnProperty.call(CLOUDFLARE_EDGE_ERRORS, status);
}
var CACHE_HEADERS = {
  FOREVER: "public, max-age=31536000, immutable",
  // 1 year
  LONG: "public, max-age=86400",
  // 24 hours
  MEDIUM: "public, max-age=3600",
  // 1 hour
  SHORT: "public, max-age=300",
  // 5 minutes
  NO_CACHE: "no-cache, no-store, must-revalidate"
};
// CORS methods/headers are shared by every response. The origin itself is
// resolved per request by getCorsHeaders() below: echoing "*" together with
// "Access-Control-Allow-Credentials: true" makes browsers reject credentialed
// requests, which is what broke fetch() from https://g4f.dev to the API.
var CORS_HEADERS = {
  "Access-Control-Allow-Methods": "GET, HEAD, PUT, PATCH, POST, DELETE, OPTIONS",
  // x-raw-blob is used by the client-side encrypted secret store (auth worker)
  // and is also sent to API routes. Keep this list a superset of the auth
  // worker's headers: the router applies these at the boundary and would
  // otherwise strip a header the inner worker had allowed.
  // Mcp-Protocol-Version / Mcp-Session-Id / Last-Event-ID: MCP Streamable
  // HTTP clients in the browser send them to /mcp (and read Mcp-Session-Id).
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-User-Id, X-API-Key, x-user, x-user-id, x-workspace-secret, x-raw-blob, x-ignored, x-secret, x-recognition-language, x-session-id, x-request-id, if-none-match, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
  "Access-Control-Expose-Headers": "Content-Type, X-User-Id, X-User-Tier, X-Provider, X-Model, X-Server, X-Url, X-Usage-Total-Tokens, X-Stream, X-Ratelimit-Model-Factor, X-Ratelimit-Remaining-Requests, X-Ratelimit-Remaining-Tokens, X-Ratelimit-Limit-Requests, X-Ratelimit-Limit-Tokens, X-Usage-Prompt-Tokens, X-Pollen-Cost, X-Cake-Cost, X-Cake-Cost-Cents, X-Request-ID, Retry-After, Mcp-Session-Id"
};
// ---- Incoming request validation ------------------------------------------
// Malformed chat payloads (for example a message serialized as {"0":"role",
// "1":"content"} instead of {"role":...,"content":...}) used to reach the
// provider and come back as an opaque "Upstream 400: Bad Request". Validate
// them here so callers get an OpenAI-style 400 with the offending field, and
// cap request bodies before they are parsed or proxied.
var API_MAX_BODY_SIZE = 10 * 1024 * 1024;
function getMaxRequestBodySize(env) {
  const configured = Number(env && (env.MAX_BODY_SIZE ?? env.API_MAX_BODY_SIZE));
  return Number.isFinite(configured) && configured > 0 ? configured : API_MAX_BODY_SIZE;
}
function isChatCompletionsPath(pathname) {
  return /\/chat\/completions\/?$/.test(String(pathname || ""));
}
function invalidRequestBodyError(message, param = "body", status = 400) {
  return jsonResponse({
    error: {
      message,
      type: "invalid_request_error",
      param
    }
  }, status);
}
function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}
var CHAT_MESSAGE_ROLES = new Set(["system", "developer", "user", "assistant", "tool", "function"]);
// A user message counts when it has text that is not only whitespace, or a
// non-text part (image, audio, file).
function isNonEmptyUserMessage(message) {
  if (!message || message.role !== "user") return false;
  const content = message.content;
  if (typeof content === "string") return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  return content.some((part) => part && typeof part === "object" && (
    part.type === "text" || part.type === "input_text"
      ? typeof part.text === "string" && part.text.trim().length > 0
      : true
  ));
}
// Fills in defaults a provider may need: tool_choice "auto" when tools are
// sent without one (some upstreams ignore tools otherwise). Returns true when
// the body changed.
function normalizeChatCompletionBody(body) {
  let changed = false;
  if (Array.isArray(body.tools) && body.tools.length &&
      (body.tool_choice === undefined || body.tool_choice === null)) {
    body.tool_choice = "auto";
    changed = true;
  }
  return changed;
}
// Returns { message, param } for the first problem found, or null when valid.
function validateChatCompletionBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { message: "Request body must be a JSON object.", param: "body" };
  }
  const messages = body.messages;
  if (!Array.isArray(messages)) {
    const numericKeys = messages && typeof messages === "object"
      ? Object.keys(messages).filter((key) => /^\d+$/.test(key))
      : [];
    if (numericKeys.length) {
      return {
        message: "`messages` must be an array of message objects, not an object with numeric keys (got keys: " + numericKeys.join(", ") + ").",
        param: "messages"
      };
    }
    return { message: "`messages` must be an array of message objects.", param: "messages" };
  }
  if (!messages.length) {
    return { message: "`messages` must contain at least one message.", param: "messages" };
  }
  let pendingToolCallIds = null;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const field = `messages[${i}]`;
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return { message: `${field} must be an object with "role" and "content".`, param: field };
    }
    const numericKeys = Object.keys(message).filter((key) => /^\d+$/.test(key));
    if (!("role" in message) && numericKeys.length) {
      return {
        message: `${field} uses numeric keys (${numericKeys.join(", ")}) instead of "role" and "content". Pass messages as an array of objects, e.g. [{"role":"user","content":"..."}].`,
        param: field
      };
    }
    if (typeof message.role !== "string" || !message.role.trim()) {
      return { message: `${field}.role must be a non-empty string.`, param: `${field}.role` };
    }
    if (!CHAT_MESSAGE_ROLES.has(message.role)) {
      return {
        message: `${field}.role must be one of ${[...CHAT_MESSAGE_ROLES].join(", ")} (got "${String(message.role).slice(0, 40)}").`,
        param: `${field}.role`
      };
    }
    const hasContent = Object.prototype.hasOwnProperty.call(message, "content");
    if (!hasContent && !("tool_calls" in message) && !("function_call" in message)) {
      return { message: `${field}.content is required.`, param: `${field}.content` };
    }
    if (hasContent && message.content !== null && typeof message.content !== "string" && !Array.isArray(message.content)) {
      return {
        message: `${field}.content must be a string, an array of content parts, or null.`,
        param: `${field}.content`
      };
    }
    if (Array.isArray(message.content)) {
      for (let j = 0; j < message.content.length; j++) {
        const part = message.content[j];
        if (!part || typeof part !== "object" || Array.isArray(part) || typeof part.type !== "string" || !part.type) {
          return {
            message: `${field}.content[${j}] must be an object with a string "type".`,
            param: `${field}.content[${j}].type`
          };
        }
      }
    }
    if ("tool_calls" in message && !Array.isArray(message.tool_calls)) {
      return { message: `${field}.tool_calls must be an array.`, param: `${field}.tool_calls` };
    }
    if (message.role === "tool" && (typeof message.tool_call_id !== "string" || !message.tool_call_id)) {
      return { message: `${field}.tool_call_id must be a non-empty string for tool messages.`, param: `${field}.tool_call_id` };
    }
    if (message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length) {
      pendingToolCallIds = new Set();
      for (let j = 0; j < message.tool_calls.length; j++) {
        const toolCall = message.tool_calls[j];
        if (!toolCall || typeof toolCall !== "object" || Array.isArray(toolCall) ||
            typeof toolCall.id !== "string" || !toolCall.id) {
          return {
            message: `${field}.tool_calls[${j}].id must be a non-empty string.`,
            param: `${field}.tool_calls[${j}].id`
          };
        }
        pendingToolCallIds.add(toolCall.id);
      }
    } else if (message.role === "tool") {
      if (!pendingToolCallIds || !pendingToolCallIds.has(message.tool_call_id)) {
        return {
          message: `${field} must respond to a tool call from the immediately preceding assistant tool_calls message.`,
          param: `${field}.tool_call_id`
        };
      }
      pendingToolCallIds.delete(message.tool_call_id);
    } else {
      pendingToolCallIds = null;
    }
  }
  if (!messages.some(isNonEmptyUserMessage)) {
    return {
      message: "`messages` must contain at least one user message with non-empty content.",
      param: "messages"
    };
  }
  if ("stream" in body && body.stream !== null && typeof body.stream !== "boolean") {
    return { message: "`stream` must be a boolean.", param: "stream" };
  }
  if ("temperature" in body && body.temperature !== null &&
      (!isFiniteNumber(body.temperature) || body.temperature < 0 || body.temperature > 2)) {
    return { message: "`temperature` must be a number between 0 and 2.", param: "temperature" };
  }
  if ("top_p" in body && body.top_p !== null &&
      (!isFiniteNumber(body.top_p) || body.top_p < 0 || body.top_p > 1)) {
    return { message: "`top_p` must be a number between 0 and 1.", param: "top_p" };
  }
  for (const key of ["max_tokens", "max_completion_tokens", "n"]) {
    if (key in body && body[key] !== null && (!Number.isInteger(body[key]) || body[key] < 1)) {
      return { message: `\`${key}\` must be a positive integer.`, param: key };
    }
  }
  if ("tools" in body && body.tools !== null && !Array.isArray(body.tools)) {
    return { message: "`tools` must be an array when provided.", param: "tools" };
  }
  return null;
}
// Checks body size for every request that carries a body, and parses/validates
// chat-completion payloads. Uses a clone so the original stream is untouched.
async function validateIncomingRequest(request, env, pathname) {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method) || isProxyPath(pathname)) {
    return null; // /proxy has its own JSON-only 10 MiB check
  }
  const maxSize = getMaxRequestBodySize(env);
  const tooLarge = () => invalidRequestBodyError(
    `Request body too large (max ${maxSize} bytes).`, "body", 413
  );
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxSize) return tooLarge();
  let bytes;
  try {
    bytes = await request.clone().arrayBuffer();
  } catch (e) {
    return invalidRequestBodyError("Could not read request body.", "body", 400);
  }
  if (bytes.byteLength > maxSize) return tooLarge();
  if (!isChatCompletionsPath(pathname)) return null;
  if (!bytes.byteLength) return invalidRequestBodyError("Request body is required.", "body", 400);
  let body;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch (e) {
    return invalidRequestBodyError("Invalid JSON body.", "body", 400);
  }
  const problem = validateChatCompletionBody(body);
  if (problem) return invalidRequestBodyError(problem.message, problem.param, 400);
  if (normalizeChatCompletionBody(body)) {
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    return { request: new Request(request, { headers, body: JSON.stringify(body) }) };
  }
  return null;
}
// ---- CORS proxy (/proxy/<target-url>) -------------------------------------
// Browser clients fall back to this route for providers that do not send CORS
// headers (see the Kilo client in dist/js/client.js). The worker fetches the
// target server-side and returns its response with permissive CORS headers.
// Only public http(s) targets are allowed, request/response hop-by-hop and
// identity headers are stripped, and bodies are limited to JSON of 10 MiB.
var PROXY_MAX_BODY_SIZE = 10 * 1024 * 1024;
var PROXY_ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
var PROXY_JSON_CONTENT_TYPES = new Set(["application/json", "application/problem+json"]);
var PROXY_DROP_REQUEST_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length",
  "accept-encoding", "cookie", "origin", "referer",
  "x-workspace-secret", "g4f-api-key", "x-secret",
  "x-g4f-worker-hop", "x-g4f-worker-hop-sig",
  "x-user", "x-user-id", "x-user-tier", "x-user-provider",
  "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
  "x-real-ip",
  "pragma", "cache-control", "accept-language",
  "sec-fetch-site", "sec-ch-ua", "sec-ch-ua-platform", "sec-ch-ua-mobile",
  "sec-fetch-mode", "sec-fetch-dest"
]);
var PROXY_DROP_RESPONSE_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "content-length",
  "content-encoding", "set-cookie",
  "access-control-allow-origin", "access-control-allow-methods",
  "access-control-allow-headers", "access-control-expose-headers",
  "access-control-allow-credentials"
]);
function isProxyPath(pathname) {
  return pathname === "/proxy" || pathname.startsWith("/proxy/");
}
function normalizeProxyHostname(hostname) {
  return String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}
function isPrivateProxyAddress(hostname) {
  const host = normalizeProxyHostname(hostname);
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") ||
      host.endsWith(".local") || host.endsWith(".internal") ||
      host === "metadata" || host === "metadata.google.internal" ||
      host === "instance-data") {
    return true;
  }
  if (host.includes(":")) {
    // IPv6 literals: loopback, unspecified, link-local, site-local, multicast
    // and unique-local. Anything starting with "::" is IPv4-compatible or
    // IPv4-mapped (URL canonicalises it to hex), and 64:ff9b:: is NAT64 —
    // block both rather than trying to decode every IPv4 embedding.
    if (host.startsWith("::") || host.startsWith("64:ff9b::")) return true;
    if (/^f[cd][0-9a-f]{2}:/.test(host) ||
        /^fe[89abcdef][0-9a-f]:/.test(host) ||
        /^ff[0-9a-f]{2}:/.test(host)) return true;
    return false;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  if (ipv4.slice(1).some((part) => Number(part) > 255)) return true;
  return a === 0 || a === 10 || a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224;
}
function isBlockedProxyTarget(targetUrl, requestHostname) {
  const host = normalizeProxyHostname(targetUrl.hostname);
  if (isPrivateProxyAddress(host)) return true;
  // Blocking the worker's own hostname prevents /proxy self-recursion.
  return host === normalizeProxyHostname(requestHostname);
}
function getProxyTarget(url, pathname) {
  const passthrough = new URLSearchParams(url.searchParams);
  let target = passthrough.get("url");
  passthrough.delete("url");
  passthrough.delete("admin_api_key");
  if (!target) {
    target = pathname.slice("/proxy".length);
    if (target.startsWith("/")) target = target.slice(1);
    // Some callers percent-encode the whole URL instead of only the path.
    if (/^https?%3a/i.test(target)) {
      try { target = decodeURIComponent(target); } catch (e) { /* keep raw */ }
    }
  } else if (/^https?%3a/i.test(target)) {
    try { target = decodeURIComponent(target); } catch (e) { /* keep raw */ }
  }
  if (!target) return null;
  let targetUrl;
  try {
    targetUrl = new URL(target);
  } catch (e) {
    return null;
  }
  if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") return null;
  if (targetUrl.username || targetUrl.password) return null;
  for (const [key, value] of passthrough) {
    targetUrl.searchParams.append(key, value);
  }
  return targetUrl;
}
function proxyErrorResponse(request, status, message) {
  return jsonResponse({
    error: { message, type: "proxy_error" }
  }, status, getCorsHeaders(request));
}
async function handleCorsProxy(request, env, ctx, pathname, rateCheck) {
  const url = new URL(request.url);
  const targetUrl = getProxyTarget(url, pathname);
  if (!targetUrl) {
    return proxyErrorResponse(request, 400, "Invalid proxy target. Use /proxy/<https://url> or /proxy?url=<https://url>.");
  }
  if (isBlockedProxyTarget(targetUrl, url.hostname)) {
    return proxyErrorResponse(request, 400, "Invalid or disallowed proxy target.");
  }
  if (!PROXY_ALLOWED_METHODS.has(request.method)) {
    return proxyErrorResponse(request, 405, "Method not allowed.");
  }
  const method = request.method;
  let body;
  if (method !== "GET" && method !== "HEAD") {
    const contentType = (request.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
    if (!PROXY_JSON_CONTENT_TYPES.has(contentType)) {
      return proxyErrorResponse(request, 415, "Only JSON requests are supported.");
    }
    const declaredLength = Number(request.headers.get("content-length") || 0);
    if (declaredLength > PROXY_MAX_BODY_SIZE) {
      return proxyErrorResponse(request, 413, "Request body too large.");
    }
    body = await request.arrayBuffer();
    if (body.byteLength > PROXY_MAX_BODY_SIZE) {
      return proxyErrorResponse(request, 413, "Request body too large.");
    }
  }
  const headers = new Headers();
  for (const [key, value] of request.headers) {
    const lower = key.toLowerCase();
    if (PROXY_DROP_REQUEST_HEADERS.has(lower) || lower.startsWith("cf-")) continue;
    headers.set(key, value);
  }
  const init = { method, headers, redirect: "manual" };
  if (body && body.byteLength && method !== "GET" && method !== "HEAD") {
    init.body = body;
  }
  let response;
  try {
    response = await fetch(targetUrl.toString(), init);
  } catch (error) {
    ctx.waitUntil(persistErrorToKv(env, error, {
      source: "proxy",
      status: 502,
      pathname,
      method,
      ip: getClientIP(request),
      userAgent: request.headers.get("user-agent"),
      requestId: request.headers.get("cf-ray") || null
    }));
    const failed = proxyErrorResponse(request, 502, "Proxy request failed.");
    updateResponsefromRateCheck(failed, rateCheck);
    return failed;
  }
  const responseHeaders = new Headers();
  for (const [key, value] of response.headers) {
    if (!PROXY_DROP_RESPONSE_HEADERS.has(key.toLowerCase())) {
      responseHeaders.append(key, value);
    }
  }
  for (const [key, value] of Object.entries(getCorsHeaders(request))) {
    responseHeaders.set(key, value);
  }
  const proxied = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders
  });
  proxied.headers.set("X-Url", targetUrl.pathname);
  updateResponsefromRateCheck(proxied, rateCheck);
  return proxied;
}
// Hosts that serve the bundled Pollinations provider worker. Requests for
// these servers are answered by `workers/pollinations.js` in this isolate
// instead of being fetched over the network (and possibly looping back into
// this same Worker).
const POLLINATIONS_HOSTS = new Set([
  "pollinations.g4f.space",
  "community.g4f.space",
  "pollinations.g4f-dev.workers.dev",
  "pollinations.g4f-space.workers.dev",
  "polli.g4f.dev"
]);
// g4f.space path mounts handled by the Pollinations worker.
const POLLINATIONS_PATH_MOUNTS = ["/api/pollinations", "/api/community"];
const OPENROUTER_HOSTS = new Set([
  "openrouter.ai",
  "openrouter.g4f.space",
  "open.g4f.dev"
]);
const GEMINI_HOSTS = new Set([
  "generativelanguage.googleapis.com",
  "gemini.g4f.space"
]);
// Poe's OpenAI-compatible endpoint. Accept both the documented base URL and
// the full /models URL so older saved servers keep working.
const POE_HOSTS = new Set([
  "api.poe.com",
  "poe.com"
]);
// Airforce's OpenAI-compatible endpoint uses the same /v1 convention.
const AIRFORCE_HOSTS = new Set([
  "api.airforce",
]);
function isPoeBaseUrl(baseUrl) {
  try {
    return POE_HOSTS.has(new URL(String(baseUrl || "")).hostname.toLowerCase());
  } catch (e) {
    return false;
  }
}
function isAirforceBaseUrl(baseUrl) {
  try {
    return AIRFORCE_HOSTS.has(new URL(String(baseUrl || "")).hostname.toLowerCase());
  } catch (e) {
    return false;
  }
}
function normalizeBaseUrl(baseUrl) {
  const raw = String(baseUrl || "");
  try {
    const url = new URL(raw);
    if (!isPoeBaseUrl(url.origin) && !isAirforceBaseUrl(url.origin)) {
      return raw.replace(/\/+$/, "");
    }
    url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/models$/, "") || "/";
    return url.toString().replace(/\/+$/, "");
  } catch (e) {
    return raw.replace(/\/+$/, "");
  }
}
function isPollinationsBaseUrl(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch (e) {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (POLLINATIONS_HOSTS.has(host)) return true;
  // gen.pollinations.ai and any other pollinations.ai subdomain.
  if (host === "pollinations.ai" || host.endsWith(".pollinations.ai")) return true;
  if (host === "g4f.space" || host === "www.g4f.space" || host === "api.g4f.space") {
    return POLLINATIONS_PATH_MOUNTS.some((mount) =>
      url.pathname === mount || url.pathname.startsWith(mount + "/")
    );
  }
  return false;
}
function inferProviderWorkerName(server) {
  if (!server) return null;
  if (server.provider_worker) return server.provider_worker;
  try {
    const baseUrl = new URL(String(server.base_url || ""));
    if (GEMINI_HOSTS.has(baseUrl.hostname.toLowerCase()) ||
      ((baseUrl.hostname === "g4f.space" || baseUrl.hostname === "api.g4f.space") &&
        (baseUrl.pathname === "/api/gemini" || baseUrl.pathname.startsWith("/api/gemini/")))) {
      return "gemini";
    }
    if (OPENROUTER_HOSTS.has(baseUrl.hostname.toLowerCase()) ||
      ((baseUrl.hostname === "g4f.space" || baseUrl.hostname === "api.g4f.space") &&
        (baseUrl.pathname === "/api/openrouter" || baseUrl.pathname.startsWith("/api/openrouter/")))) {
      return "openrouter";
    }
  } catch (e) {}
  if (isPollinationsBaseUrl(String(server.base_url || ""))) {
    return "pollinations";
  }
  return null;
}
function getProviderWorker(env, server) {
  const name = inferProviderWorkerName(server);
  return name && env.PROVIDER_WORKERS ? env.PROVIDER_WORKERS[name] : null;
}
function isGeminiServer(server, targetUrl) {
  if (inferProviderWorkerName(server) === "gemini") return true;
  try {
    const hostname = new URL(targetUrl || server?.base_url || "").hostname.toLowerCase();
    return GEMINI_HOSTS.has(hostname) || hostname === "generativelanguage.googleapis.com";
  } catch {
    return false;
  }
}
// Gemini's OpenAI-compatible endpoint returns errors as an array
// ([{"error": {...}}]); OpenAI clients expect one {"error": {...}} object.
// Returns the normalized object, or null when the body needs no change.
function normalizeGeminiError(data, status) {
  let entry = data;
  if (Array.isArray(entry)) entry = entry.find((item) => item && typeof item === "object") || {};
  if (!entry || typeof entry !== "object") {
    return { error: { message: String(data || `Upstream error ${status}`), type: "upstream_error", code: status } };
  }
  const error = entry.error && typeof entry.error === "object" ? entry.error
    : typeof entry.error === "string" ? { message: entry.error } : entry;
  if (!Array.isArray(data) && data.error && typeof data.error === "object" && data.error.message) {
    return null; // already an OpenAI-style object
  }
  return {
    error: {
      message: error.message || `Upstream error ${status}`,
      type: error.status || error.type || "upstream_error",
      code: error.code ?? status,
      ...(error.details ? { details: error.details } : {})
    }
  };
}
function isPromptCacheUnsupportedProvider(server, targetUrl) {
  const provider = [
    server?.label,
    server?.id,
    server?.provider_worker,
    inferProviderWorkerName(server)
  ].filter(Boolean).join(" ").toLowerCase();
  if (provider.includes("gemini") || provider.includes("groq")) return true;
  try {
    const url = new URL(targetUrl);
    const hostname = url.hostname.toLowerCase();
    return GEMINI_HOSTS.has(hostname) ||
      hostname === "api.groq.com" ||
      url.pathname.toLowerCase().includes("/api/groq/");
  } catch {
    return false;
  }
}
function filterProviderAllowedModels(server, models, rawModels) {
  if (!Array.isArray(models) || models.length === 0) return models || [];
  const provider = inferProviderWorkerName(server);
  if (provider === "openrouter") {
    return models.filter((model) =>
      model === "openrouter/free" || String(model).endsWith(":free")
    );
  }
  if (provider === "gemini") {
    return models.filter((model) => {
      const id = String(model).replace(/^models\//, "").toLowerCase();
      return id.startsWith("gemini-") &&
        !/(?:embedding|imagen|image|veo|audio|speech|tts|live|robotics|computer-use|deep-research)/.test(id) &&
        !/(?:^|[-_.])(?:pro|ultra)(?:$|[-_.])/.test(id);
    });
  }
  const freeModelCheck = isPoeBaseUrl(server?.base_url)
    ? isFreePoeModel
    : isAirforceBaseUrl(server?.base_url)
      ? isFreeAirforceModel
      : null;
  if (freeModelCheck) {
    return filterModelsByMetadata(models, rawModels, freeModelCheck);
  }
  return models;
}
function filterModelsByMetadata(models, rawModels, isFreeModel) {
  const metadataById = new Map();
  if (Array.isArray(rawModels)) {
    for (const raw of rawModels) {
      if (!raw) continue;
      const id = typeof raw === "string" ? raw : raw.id || raw.name;
      if (id) metadataById.set(String(id), raw);
    }
  }
  return models.filter((model) => {
    const metadata = typeof model === "object" && model !== null
      ? model
      : metadataById.get(String(model));
    // Stored allowlists contain IDs only. Keep them unless we know the
    // pricing/tier, so legacy servers do not lose every model on sanitize.
    return metadata ? isFreeModel(metadata) : true;
  });
}
function sanitizeProviderServer(server) {
  if (server?.allowed_models) {
    server.allowed_models = filterProviderAllowedModels(server, server.allowed_models);
  }
  return server;
}
function isKiloGatewayServer(server) {
  return String(server?.base_url || "").replace(/\/+$/, "") === "https://api.kilo.ai/api/gateway";
}
function isFreeKiloModel(model) {
  if (!model) return false;
  if (model.isFree === true) return true;
  const id = String(model.id || "");
  if (id === "kilo-auto/free" || id.endsWith(":free") || id.endsWith("-free")) return true;
  const p = model.pricing;
  if (p && p.prompt !== undefined && p.completion !== undefined) {
    return Number(p.prompt) === 0 && Number(p.completion) === 0;
  }
  return false;
}
// Poe marks free models with `pricing: null`; request-priced models expose a
// pricing object. Treat an all-zero pricing object as free too.
function isFreePoeModel(model) {
  if (!model || typeof model !== "object") return false;
  const pricing = model.pricing;
  if (pricing === null || pricing === undefined) return true;
  if (typeof pricing === "number" || typeof pricing === "string") {
    return Number(pricing) === 0;
  }
  if (typeof pricing === "object") {
    const values = Object.values(pricing)
      .filter((value) => value !== null && value !== undefined && value !== "")
      .map((value) => Number(value));
    return values.every((value) => Number.isFinite(value) && value === 0);
  }
  return false;
}
function filterFreePoeModels(models) {
  return (Array.isArray(models) ? models : []).filter(isFreePoeModel);
}
// Airforce exposes an explicit access tier on every catalog entry; `free` is
// the free-tier catalog, while `paid` models require a plan or wallet balance.
function isFreeAirforceModel(model) {
  if (!model || typeof model !== "object") return false;
  const tier = model.tier ?? model.access_tier;
  if (tier === undefined || tier === null || tier === "") return false;
  return String(tier).trim().toLowerCase() === "free";
}
function filterFreeAirforceModels(models) {
  return (Array.isArray(models) ? models : []).filter(isFreeAirforceModel);
}
function filterFreeProviderModels(server, data) {
  if (!data || !Array.isArray(data.data)) return data;
  if (isPoeBaseUrl(server?.base_url)) {
    data.data = filterFreePoeModels(data.data);
  } else if (isAirforceBaseUrl(server?.base_url)) {
    data.data = filterFreeAirforceModels(data.data);
  }
  return data;
}
// Build the request handed to a bundled provider module. Provider workers may
// rate-limit or geo-tag by client IP, so carry the Cloudflare request headers
// over even though this call never leaves the isolate.
function makeProviderRequest(targetUrl, init, request) {
  const headers = new Headers(init.headers);
  // In-process dispatch is terminal; the signed router hop must not reach
  // a provider module that might forward it to an upstream.
  headers.delete("x-g4f-worker-hop");
  headers.delete("x-g4f-worker-hop-sig");
  for (const key of ["cf-connecting-ip", "cf-ipcountry", "cf-ray", "x-forwarded-for"]) {
    const value = request.headers.get(key);
    if (value) headers.set(key, value);
  }
  return new Request(targetUrl, { ...init, headers });
}
// Origins allowed to make credentialed cross-origin requests. g4f.dev (and its
// subdomains) is the static front end; *.g4f.space covers the sandbox apps and
// provider workers. Only these get an echoed origin + Allow-Credentials.
function isAllowedCorsOrigin(origin) {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    // g4f.local is the Android app's own origin (LocalOrigin); *.g4f.local
    // are the sandbox apps.
    const isLocal = host === "localhost" || host === "127.0.0.1"
      || host === "0.0.0.0" || host === "::1"
      || host === "g4f.local" || host.endsWith(".g4f.local");
    // Plain HTTP is only acceptable on loopback/sandbox hosts.
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
      return false;
    }
    return isLocal
      || host === "g4f.dev" || host.endsWith(".g4f.dev")
      || host === "g4f.space" || host.endsWith(".g4f.space")
      || host === "gpt4free.github.io" || host.endsWith(".gpt4free.github.io");
  } catch (e) {
    return false;
  }
}
function getCorsHeaders(request) {
  const origin = request?.headers?.get("Origin");
  if (origin && isAllowedCorsOrigin(origin)) {
    return {
      ...CORS_HEADERS,
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Credentials": "true",
      // Cached responses are keyed without the Origin; make sure shared
      // caches do not serve a header echoed for a different origin.
      "Vary": "Origin"
    };
  }
  // Public, non-credentialed access. Do not pair "*" with
  // Allow-Credentials: browsers reject that combination outright. Vary is set
  // on both branches so caches that honor it keep origin-specific variants
  // separate from the wildcard response.
  return {
    ...CORS_HEADERS,
    "Access-Control-Allow-Origin": "*",
    "Vary": "Origin"
  };
}
function currentCorsHeaders() {
  return currentRequestContext?.request
    ? getCorsHeaders(currentRequestContext.request)
    : { "Access-Control-Allow-Origin": "*" };
}
var EXTRA_HEADERS = {
  "HTTP-Referer": "https://g4f.dev",
  "X-OpenRouter-Title": "GPT4Free (g4f.dev)",
  "X-OpenRouter-Categories": "cli-agent,cloud-agent,roleplay,general-chat",
};
// Concurrency limit for pass.g4f.space requests (per isolate).
// Limits simultaneous in-flight requests to PASS_MAX_CONCURRENT. It must not
// wedge the isolate:
// - A waiting request polls with its own timer. Awaiting a promise that only
//   another request resolves makes the runtime cancel the waiter as "hung".
// - Slots expire after PASS_SLOT_TTL_MS: a request canceled mid-fetch never
//   reaches its `finally`, and a leaked slot used to block every later request.
// - After PASS_MAX_WAIT_MS a request proceeds anyway (throttle, never block).
const PASS_MAX_CONCURRENT = 4;
const PASS_SLOT_TTL_MS = 60000;
const PASS_MAX_WAIT_MS = 3000;
const PASS_POLL_MS = 50;
const passSlots = new Map();
let passSlotCounter = 0;
function prunePassSlots(now) {
  for (const [id, startedAt] of passSlots) {
    if (now - startedAt > PASS_SLOT_TTL_MS) passSlots.delete(id);
  }
}
async function acquirePassSlot() {
  const deadline = Date.now() + PASS_MAX_WAIT_MS;
  while (true) {
    const now = Date.now();
    prunePassSlots(now);
    if (passSlots.size < PASS_MAX_CONCURRENT || now >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, PASS_POLL_MS));
  }
  const id = ++passSlotCounter;
  passSlots.set(id, Date.now());
  return () => { passSlots.delete(id); };
}
var AUTO_PROVIDERS = []
// serverId -> provider name from providers.json's autoProviders ("gemini", ...)
var AUTO_PROVIDER_NAMES = {};
var DEFAULT_MODELS = {};
var SERVER_MAP = {}
var URL_MAP = {
  "https://gen.pollinations.ai/v1/quota": "https://gen.pollinations.ai/account/balance",
  "https://pollinations.g4f-space.workers.dev/quota": "https://gen.pollinations.ai/account/balance",
  "https://pollinations.g4f-space.workers.dev/free/quota": "https://gen.pollinations.ai/account/balance",
  "https://pollinations.g4f-space.workers.dev/community/quota": "https://gen.pollinations.ai/account/balance",
  "https://pollinations.g4f-space.workers.dev/v1/quota": "https://gen.pollinations.ai/account/balance",
  "https://pollinations.g4f-dev.workers.dev/quota": "https://gen.pollinations.ai/account/balance",
  "https://pollinations.g4f-dev.workers.dev/free/quota": "https://gen.pollinations.ai/account/balance",
  "https://pollinations.g4f-dev.workers.dev/community/quota": "https://gen.pollinations.ai/account/balance",
  "https://pollinations.g4f-dev.workers.dev/v1/quota": "https://gen.pollinations.ai/account/balance",
  "https://polli.g4f.dev/quota": "https://gen.pollinations.ai/account/balance",
  "https://polli.g4f.dev/free/quota": "https://gen.pollinations.ai/account/balance",
  "https://polli.g4f.dev/community/quota": "https://gen.pollinations.ai/account/balance",
  "https://polli.g4f.dev/v1/quota": "https://gen.pollinations.ai/account/balance",
  "https://pollinations.g4f.space/quota": "https://gen.pollinations.ai/account/balance",
  "https://pollinations.g4f.space/v1/quota": "https://gen.pollinations.ai/account/balance",
  "https://pollinations.g4f.space/free/quota": "https://gen.pollinations.ai/account/balance",
  "https://pollinations.g4f.space/community/quota": "https://gen.pollinations.ai/account/balance",
  "https://g4f.space/api/pollinations/quota": "https://gen.pollinations.ai/account/balance",
  "https://puter.g4f-dev.workers.dev/quota": "https://api.puter.com/metering/usage",
  "https://puter.g4f.space/quota": "https://api.puter.com/metering/usage",
  "https://g4f.space/api/puter/quota": "https://api.puter.com/metering/usage",
  "https://router.huggingface.co/v1/quota": "https://huggingface.co/api/whoami-v2"
}
let waitForProviders = (env)=>fetch("https://g4f.dev/dist/js/providers.json")
  .then(r=>r.json()).then(async (p)=>{
    DEFAULT_MODELS = p.serverDefaultModels || {};
    HIDDEN_SERVERS = Array.isArray(p.hiddenServers) ? p.hiddenServers : Object.keys(p.hiddenServers || {});
    AUTO_PROVIDERS = Object.keys(p.autoProviders||{});
    AUTO_PROVIDER_NAMES = { ...(p.autoProviders || {}) };
    for (const [key, provider] of Object.entries(p.providers)) {
      if (provider.id) {
        SERVER_MAP[key] = provider.id;
      }
    }
    if (p.checkUrls) {
      for (const [provider, url] of Object.entries(p.checkUrls)) {
        const entry = p.providers?.[provider] || {};
        // Register both the direct base URL and the g4f.space backup URL so
        // /quota and /health resolve to a real quota endpoint instead of
        // falling through to a chat completion.
        for (const baseUrl of [entry.baseUrl, entry.backupUrl]) {
          if (!baseUrl) continue;
          URL_MAP[`${baseUrl}/quota`] = url;
          URL_MAP[`${baseUrl}/health`] = url;
        }
      }
    }
    const publicServers = await getPublicServers(env);
    for (const s of publicServers) {
      if (s.default_model && !s.is_ollama && s.is_valid) {
        DEFAULT_MODELS[s.id] = s.default_model;
      }
     }
    return true;
  }).catch(console.error);
var HUGGINGFACE_ROUTER_URL = "https://router.huggingface.co/v1";
// Provider boilerplate removed from error messages before they reach the
// caller: support links and account details that mean nothing to g4f users
// (and leak upstream account ids).
var ERROR_MESSAGE_NOISE = [
  /\s*See https:\/\/curl\.se\/libcurl\/c\/libcurl-errors\.html first for more details\.?/g,
  / in organization `[^`]*` service tier `[^`]*`/g,
  /\s*Need more tokens\? Upgrade to Dev Tier today at https:\/\/console\.groq\.com\/settings\/billing\.?/g
];
function cleanErrorText(text) {
  if (typeof text !== "string" || !text) return text;
  let result = text;
  for (const pattern of ERROR_MESSAGE_NOISE) result = result.replace(pattern, "");
  return result;
}
// Clean every string inside an error payload (message, details, nested
// arrays from Gemini, ...). Returns the same value when nothing changed.
function cleanErrorPayload(value, depth = 0) {
  if (typeof value === "string") return cleanErrorText(value);
  if (!value || typeof value !== "object" || depth > 6) return value;
  if (Array.isArray(value)) return value.map((item) => cleanErrorPayload(item, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = cleanErrorPayload(item, depth + 1);
  return out;
}
function hasErrorNoise(text) {
  return typeof text === "string" && ERROR_MESSAGE_NOISE.some((pattern) => {
    pattern.lastIndex = 0;
    const found = pattern.test(text);
    pattern.lastIndex = 0;
    return found;
  });
}
var SERVER_TO_PROVIDER = {
  "srv_mkoloq41e34074b6133e": "pollinations",
  "srv_mp5miql908c8738d71be": "pollinations",
  "srv_mrm4kpled882efdc423e": "huggingface",
  "srv_mp3lmkuad07322459f47": "airforce"
}
var BLOCKED_SERVERS = [
  "srv_msfze3578f1a961f37b1",
  "srv_msg6b1n69fc6b9b64156",
  "srv_mkombumpae45db46dcb8",
  "srv_msjkstt04622bf04c675",
  "srv_mti1rot9122eb6bdcc7a",
  "srv_mthe284x86665ab1576e",
  "srv_mt6nvpr07af1f20c03bf",
  "srv_msu3vtvl920c386aa8a4",
  "srv_msu3va4tcf8317f9af58",
  "srv_msu3uqocba60c49063e6",
  "srv_msu3u2sxf3261a9b89de",
  "srv_msu3pvc1a17693921b0e",
  "srv_mrtd0gge48cb809ab7eb"
];
var HIDDEN_SERVERS = [];
// organizations (from Cloudflare `asOrganization`) that should be blocked
// when the request is anonymous (no user/session or API key provided).
var BLOCKED_ORGS = [
  "Oracle Public Cloud",
  "Oracle Corporation",
  "Windstream Communications LLC",
  "Aventice LLC",
  "EGIHosting",
  "web2objects GmbH",
  "OVH Hosting, Inc.",
  "Rings-3",
  "Leaseweb USA, Inc.",
  "GoDaddy.com, LLC",
  "netcup GmbH",
  "Virtual Private Hosting Service",
  "DigitalOcean, LLC",
  "SEO Hosting LTD",
  "Cloudflare London, LLC",
  //"Cloudflare, Inc.",
  "Contabo GmbH",
  "Amazon Data Services Brazil",
  "Private Customer",
  "Emerald Onion",
  "Google LLC",
  "Enzu Inc.",
  "Dai IP dong ket noi xDSL",
  "Nocix, LLC",
  "Luminous Apartments Limited",
  "play2go.cloud - Cheap and reliable hosting",
  "Vultr Holdings, LLC",
  "NETH LLC",
  "NReach Net (Pvt.) Ltd",
  "HostRoyale LLC",
  "Packethub S.A.",
  "Akamai Connected Cloud / Linode",
  "Latitude.sh",
  "Dot Internet",
  "Tempest Hosting, LLC",
  "HOSTKEY B.V.",
  "Amazon.com, Inc.",
  "Snowd Security OU",
  "AlexHost SRL",
  "1337 Services GmbH",
  "TOR EXIT AND MORE",
  "Network for Tor-Exit traffic.",
  "Amazon Data Services Ireland Ltd",
  "QWINS Hosting",
  "Interhive OU",
  "QWINS Hosting",
  "Datacamp Limited",
  "UFO Hosting LLC",
  "HOST4NERD LLC",
  "FASTPLANET LTD",
  "Yandex.Cloud LLC",
  "Oracle Svenska AB",
  "IONOS SE",
  "AEZA GROUP LLC",
  "The Constant Company, LLC",
  "Next Tech BD",
  "Vultr Holdings, LLC",
  "BitCommand LLC",
  "M-Cloud LLC",
  "OVH SAS",
  "Microsoft Corporation",
  "Microsoft Limited",
  "Meta Platforms Ireland Limited",
  "HostPapa",
  "AlphaVPS LLC",
  "NetCrafters OU",
  "Amazon Data Services Northern Virginia",
  "FIRST SERVER, SOCIEDAD LIMITADA",
  "Hetzner Online GmbH",
  "Amazon Technologies Inc.",
  "31173 Services AB infrastructure in Amsterdam, NL.",
  "IPLUS LLC",
  "Amazon Corporate Services Pty Ltd",
  "Hostinger International Limited",
  "Senko Digital LLC - DE Network",
  "Space Hosting",
  "Amazon Data Services Singapore",
  "500 Oracle Parkway"
];
const BLOCKED_USERS = [
  "mamakumko", "mamkokumko", "MahmutHizal", "LucaBasri",
  "SteamPunk001", "steampunk001", "steeampunk002-cmyk", "steeampunk004-cmyk",
  "denmos221-cpu", "vlintz",
  "luciazamora99", "valrab_",
  "Genshinimpect15", "Avarisko", "genshinimpect15", "theburakct_v9nhik",
  "11451499A", "xs886_", "XSis666",
];
const GPT_AUDIO_VOICES = ["alloy", "echo", "fable", "onyx", "nova", "shimmer", "coral", "verse", "ballad", "ash", "sage", "marin", "cedar", "amuch", "dan", "elan", "breeze", "cove", "ember", "fathom", "glimmer", "harp", "juniper", "maple", "orbit", "vale"];
function isG4FPass(baseUrl) {
  const g4fRegex = /^https:\/\/[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.g4f\.space(?:\/.*)?$/;
  return g4fRegex.test(baseUrl)
}
function getDefaultModel(s, messages = []) {
  if (s.default_model) {
    return s.default_model;
  }
  let defaultModel = DEFAULT_MODELS[s.id];
  if (s.allowed_models.includes(defaultModel)) {
    return defaultModel;
  }
  if (s.allowed_models.includes("kilo-auto/free")) {
    let hasImage = false;
    for (const msg of messages) {
      if (!Array.isArray(msg.content)) continue;
      for (const part of msg.content) {
        if (part.type === "image_url") {
          hasImage = true;
          break;
        }
      }
    }
    if (!hasImage) {
      return "kilo-auto/free";
    }
  }
  defaultModel = s.allowed_models.find(m=>["auto", "big-pickle"].includes(m) || m.endsWith("/free") || m.endsWith("/auto"));
  if (defaultModel) {
    return defaultModel;
  }
  defaultModel = s.allowed_models.find(m=>m.toLowerCase().replaceAll(".", "-").endsWith("glm-5-2"));
  if (defaultModel) {
    return defaultModel;
  }
  let lastNvidia = null;
  for (const m of s.allowed_models) {
    if (m.startsWith("nvidia/nemotron-")) {
      lastNvidia = m;
    }
  }
  if (lastNvidia) {
    return lastNvidia;
  }
  if (s.allowed_models.includes("openai/gpt-oss-120b")) {
    return "openai/gpt-oss-120b";
  }
  if (s.allowed_models.length > 0) {
    return s.allowed_models[0];
  }
  return null;
}
// Upstream says the requested model id does not exist (renamed or removed
// upstream, e.g. Kilo dropping a ":free" variant). Only 404s, and 400s that
// name the model as invalid, qualify; other client errors pass through.
const UPSTREAM_MODEL_NOT_FOUND = /model_not_found|model[ _-]?not[ _-]?found|requested model .{0,160}? does not exist|model .{0,160}? does not exist|is not a valid model/i;
async function isUpstreamModelNotFound(response) {
  if (response.status !== 404 && response.status !== 400) return false;
  try {
    return UPSTREAM_MODEL_NOT_FOUND.test(await response.clone().text());
  } catch (e) {
    return false;
  }
}
// Live model ids of a custom server, cached per isolate for a few minutes,
// so a stale model id costs one /models call, not one per request.
const LIVE_MODELS_TTL_MS = 10 * 60 * 1000;
const liveServerModels = new Map();
async function getLiveServerModelIds(env, server, headers, freeOnly) {
  const key = `${server.id}|${server.base_url}|${freeOnly ? "free" : "all"}`;
  const hit = liveServerModels.get(key);
  if (hit && Date.now() - hit.ts < LIVE_MODELS_TTL_MS) return hit.ids;
  let ids = [];
  try {
    let endpoint = `${normalizeBaseUrl(server.base_url)}/models`;
    const mapped = URL_MAP[endpoint];
    const response = mapped
      ? await fetch(mapped, { headers })
      : await fetchModelEndpoint(env, endpoint, headers);
    if (response.ok) {
      const data = filterFreeProviderModels(server, await response.json());
      let models = Array.isArray(data?.data) ? data.data : [];
      if (freeOnly) models = models.filter(isFreeKiloModel);
      ids = filterProviderAllowedModels(server, models.map((m) => m && m.id).filter(Boolean), models);
    }
  } catch (e) {
    console.error(`Failed to load live models for ${server.id}:`, e);
  }
  liveServerModels.set(key, { ts: Date.now(), ids });
  return ids;
}
// Replacement for a model the upstream no longer serves: the closest live
// id, else the server default among the live ids. Never the same id.
function pickLiveModel(server, liveIds, requested, messages) {
  if (!liveIds || liveIds.length === 0) return null;
  const close = findAllowedModel(liveIds, requested);
  if (close && close !== requested) return close;
  const fallback = getDefaultModel({ ...server, default_model: null, allowed_models: liveIds }, messages || []);
  return fallback && fallback !== requested && liveIds.includes(fallback) ? fallback : null;
}
// Drop a model the upstream rejected from the server's stored allowlist, so
// the allowlist remap (and getDefaultModel) stop choosing it.
async function pruneStaleAllowedModel(env, server, model, ownerId) {
  if (!ownerId || !model || server.auto_update_models === false) return;
  let stored = null;
  await updateStoredUser(env, ownerId, (owner) => {
    const owned = (owner.custom_servers || []).find((s) => s.id === server.id);
    if (!owned || !Array.isArray(owned.allowed_models) || !owned.allowed_models.includes(model)) return false;
    owned.allowed_models = owned.allowed_models.filter((m) => m !== model);
    stored = owned;
  });
  if (stored && stored.is_public) {
    await updatePublicServerIndex(env, stored, ownerId, "update");
  }
}
// Find the closest match for a requested model within a server's
// allowed_models list. Handles renamed/deprecated upstream models by
// comparing normalized names (provider prefix stripped, separators unified).
function findAllowedModel(allowedModels, model) {
  if (!allowedModels || allowedModels.length === 0 || !model) return null;
  const normalize = (m) => m.split("/").pop().toLowerCase().replace(/[:.]+/g, "-").trim();
  const checkModel = normalize(model);
  let found = allowedModels.find((m) => normalize(m) === checkModel);
  if (!found) {
    found = allowedModels.find((m) => {
      const n = normalize(m);
      return n.startsWith(checkModel) || checkModel.startsWith(n);
    });
  }
  return found || null;
}
// Single source of truth for POST body-cache keys — the read path
// (getCachedBodyRequest) and the write path (handleProxyToServer) must build
// identical keys, otherwise responses are cached but never hit.
function getPostCacheKey(request, bodyHash) {
  if (!bodyHash) return null;
  return `POST:${generateCacheKey(request)}:body:${bodyHash}`;
}
async function getCachedBodyRequest(request, pathname, bodyHash, rateCheck, user) {
    const postCacheKey = getPostCacheKey(request, bodyHash);
    if (!postCacheKey) return null;
    const cachedResponse = await getCachedResponse(request, postCacheKey);
    if (cachedResponse) {
      const newResponse = new Response(cachedResponse.body, cachedResponse);
      newResponse.headers.set("X-Cache", "HIT");
      if (user) {
        newResponse.headers.set("X-User-Id", user.id);
        newResponse.headers.set("X-User-Tier", user.tier);
      }
      if (rateCheck) {
        updateResponsefromRateCheck(newResponse, rateCheck);
      }
      return newResponse;
    }
    // Stash the body hash so handleProxyToServer can cache the response
    request._postBodyHash = bodyHash;
}

// Anonymous usage is disabled: generation/proxy requests need a signed-in
// user (session cookie or g4f_ API key). The cake-credits gate stays
// disabled (CAKE_CREDITS_GATE) and no longer grants anonymous usage either.
// Read-only catalog probes (models/health/version) stay public so clients
// can show what exists and prompt for sign-in; everything that can consume
// upstream quota — chat/images/audio, the CORS proxy, provider subpaths,
// pass-backend media/search/files, MCP, server validation — is usage.
function isAnonymousUsageRequest(request, pathname) {
  if (isProxyPath(pathname) || pathname === "/mcp" || pathname.startsWith("/audio/")) return true;
  if (!["GET", "HEAD"].includes(request.method)) return true;
  if (/^\/(media|thumbnail|search|files|pa)(\/|$)/.test(pathname)) return true;
  if (pathname === "/backend-api/v2/conversation") return true;
  if (/^\/custom\/[^/]+\/validate$/.test(pathname)) return true;
  const catalog = /(^|\/)(models|health|version)(\/|$)/;
  const apiMatch = pathname.match(/^\/api\/([^/]+)\/(.+)$/);
  if (apiMatch && !["errors", "stats", "map", "headers", "version"].includes(apiMatch[1])) {
    // Provider health roots (/api/pollinations/free/, /community/) are catalog.
    const sub = apiMatch[2].replace(/\/+$/, "");
    if (!["free", "community"].includes(sub) && !catalog.test("/" + apiMatch[2])) return true;
  }
  if (pathname.startsWith("/custom/") && !pathname.startsWith("/custom/api/")) {
    const parts = pathname.split("/");
    const subPath = "/" + parts.slice(3).join("/");
    if (parts.length >= 4 && !catalog.test(subPath) && subPath !== "/status") return true;
  }
  // Provider server hostnames (label in SERVER_MAP) proxy arbitrary
  // subpaths; only their model catalog stays public.
  try {
    const serverLabel = new URL(request.url).hostname.split(".")[0];
    if (serverLabel in SERVER_MAP && pathname !== "/models" && !catalog.test(pathname)) return true;
  } catch (e) { /* request.url is always absolute in Workers */ }
  return false;
}
function anonymousUsageResponse(request) {
  // Auth failures must not flood the error index.
  if (currentRequestContext) currentRequestContext.skipErrorLog = true;
  return jsonResponse({
    error: {
      message: "Anonymous usage is disabled. Sign in at g4f.dev/members.html or use a g4f_ API key.",
      type: "authentication_required",
      upgrade_url: "https://g4f.dev/members.html"
    }
  }, 401, { "Cache-Control": "no-store", ...getCorsHeaders(request) });
}
async function safe(request, env, ctx) {
    const url = new URL(request.url);
    let pathname = url.pathname;
    // Set the module-level request context so jsonResponse can persist any
    // error response (status >= 400) to the KV error index. Reset on every fetch.
    currentRequestContext = { request, env, ctx, pathname, skipErrorLog: false };
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: getCorsHeaders(request) });
    }
    // CSRF: the SameSite=None session cookie identifies the user (quota,
    // stored keys), so a cross-site state-changing request riding it must
    // come from a first-party Origin. Requests with an Authorization or
    // X-API-Key header are exempt: a cross-site page cannot set those
    // without a preflight the evil origin fails (this keeps the /proxy
    // CORS route working for third-party apps with their own key). No
    // cookie or no Origin (API clients) is fine too.
    if (!request.headers.has("Authorization") && !request.headers.has("X-API-Key") &&
        hasSessionCookie(request) && isCsrfBlocked(request, isAllowedCorsOrigin)) {
      currentRequestContext.skipErrorLog = true;
      return jsonResponse({
        error: { message: "Cross-site request blocked", type: "authentication_required" }
      }, 403, getCorsHeaders(request));
    }
    if (pathname === BACKEND_WS_PATH && isWebSocketUpgrade(request)) {
      return handleBackendWebSocket(request, env, ctx);
    }
    // Reject oversized bodies and malformed chat payloads before auth, rate
    // limits, caching, or any upstream provider call.
    const validation = await validateIncomingRequest(request, env, pathname);
    if (validation instanceof Response) return validation;
    if (validation && validation.request) {
      // Body was normalized (e.g. tool_choice added); continue with it.
      request = validation.request;
      currentRequestContext.request = request;
    }
    if (pathname == "/api/audio/models") {
      return Response.json({ data: [{ id: "gpt-audio", audio: true }, ...GPT_AUDIO_VOICES.map((voice) => {
        return { id: voice, audio: true };
      })] }, { headers: getCorsHeaders(request) });
    }
    if (pathname == "/api/map") {
      if (waitForProviders && await waitForProviders(env)) waitForProviders = null;
      return Response.json(URL_MAP, { headers: getCorsHeaders(request) });
    }
    if (pathname.startsWith("/srv_")) {
      pathname = "/custom" + pathname;
    }
    let user = null;
    let userProvidedKey = null;
    try {
      user = await authenticateRequest(request, env);
      countUserUrl(user, pathname);
      if (user && BLOCKED_USERS.includes(user.username)) {
        return jsonResponse({
          error: {
            message: "Blocked user",
            type: "authentication_required"
          }
        }, 403);
      }
      const authHeader = request.headers.get("authorization");
      if (authHeader && authHeader.startsWith("Bearer ")) {
        const tokens = authHeader.substring(7).split(/\s+/);
        userProvidedKey = tokens.find((t) => t && !t.startsWith("g4f_") && !t.startsWith("gfs_") && t.length > 8 && ["g4f-local-free", "sk-keyle"].includes(t));
      }
    } catch (error) {
        console.error("User error:", error);
        ctx.waitUntil(persistErrorToKv(env, error, {
          source: "authenticate",
          status: 500,
          pathname,
          method: request.method,
          ip: getClientIP(request),
          userAgent: request.headers.get("user-agent"),
          requestId: request.headers.get("cf-ray") || null
        }));
        currentRequestContext.skipErrorLog = true;
        return jsonResponse({ error: `User error: ${error?.message || error}` }, 500);
    }
    if (!user && isAnonymousUsageRequest(request, pathname)) {
      return anonymousUsageResponse(request);
    }
    if (pathname === "/api/errors" && request.method === "GET") {
      // handled after authentication so the auth gate below applies
      return handleApiErrors(request, env, user);
    }
    if (pathname === "/api/stats" && request.method === "GET") {
      return handleApiStats(request, env, user, ctx);
    }
    if ((userProvidedKey || (user && user.pollinations?.api_key)) && pathname == "/api/pollinations/models") {
      const pollinationsBase = env.POLLINATIONS_WORKER_URL || "https://pollinations.g4f.space";
      return fetch(`${pollinationsBase}/models`, {headers: {"Authorization": `Bearer ${userProvidedKey || user.pollinations?.api_key}`}});
    }
    if ((userProvidedKey || (user && user.pollinations?.api_key)) && pathname == "/api/pollinations/quota") {
      return fetch("https://gen.pollinations.ai/account/balance", {headers: {"Authorization": `Bearer ${userProvidedKey || user.pollinations?.api_key}`}});
    }
    try {
    let rateCheck;
    try {
      // The proxy route always applies user limits, even when the target path
      // ends in /models, /quota or /health or the caller supplies their own
      // upstream API key. Otherwise /proxy could be used to bypass the quota.
      const proxyRoute = isProxyPath(pathname);
      const rateLimitExempt = !proxyRoute && (pathname.endsWith("/models") || pathname.endsWith("/quota") || pathname.endsWith("/health") || pathname.startsWith("/custom/api/") || pathname.startsWith("/backend-api/") || pathname.startsWith("/pa/"));
      if ((proxyRoute || !userProvidedKey) && !rateLimitExempt)
        if (user) {
          rateCheck = await checkUserRateLimits(env, user, request);
          if (!rateCheck.allowed) {
            const windowLabels = { minute: "per minute", hour: "per hour", day: "per day", twelveDays: "per 12 days" };
            let message;
            if (rateCheck.reason === "tokens") {
              message = `Token limit (${rateCheck.limit.toLocaleString()} ${windowLabels[rateCheck.window]}) exceeded for ${rateCheck.tier} tier. Used: ${rateCheck.used.toLocaleString()} tokens.`;
            } else if (rateCheck.reason === "days") {
              message = `Active day limit (${rateCheck.limit} days ${windowLabels[rateCheck.window]}) exceeded for ${rateCheck.tier} tier. Used: ${rateCheck.used} active days. Upgrade to sponsor/pro tier for unlimited daily access.`;
            } else {
              message = `Request limit (${rateCheck.limit} ${windowLabels[rateCheck.window]}) exceeded for ${rateCheck.tier} tier. Made: ${rateCheck.used} requests.`;
            }
            const newResponse = Response.json({
              error: {
                message,
                type: "rate_limit_exceeded",
                tier: rateCheck.tier,
                window: rateCheck.window,
                limit: rateCheck.limit,
                used: rateCheck.used,
                retry_after: rateCheck.retryAfter
              }
            }, { status: 429, headers: { "Retry-After": rateCheck.retryAfter.toString(), ...getCorsHeaders(request) } });
            updateResponsefromRateCheck(newResponse, rateCheck);
            return newResponse;
          }
        } else {
          // Anonymous usage requests were rejected above; what reaches
          // here anonymously is read-only catalog traffic. The
          // baked-cake-credits gate stays disabled (CAKE_CREDITS_GATE).
          rateCheck = { allowed: true };
        }
      } catch (error) {
        console.error("Rate check error:", error);
        ctx.waitUntil(persistErrorToKv(env, error, {
          source: "rate_check",
          status: 500,
          pathname,
          method: request.method,
          ip: getClientIP(request),
          userAgent: request.headers.get("user-agent"),
          requestId: request.headers.get("cf-ray") || null
        }));
        currentRequestContext.skipErrorLog = true;
        return jsonResponse({ error: `Rate check error: ${error?.message || error}` }, 500);
      }
      const cacheKey = generateCacheKey(request)
      //if (request.headers.get("cache-control") !== "no-cache")
      if ((!userProvidedKey || pathname.endsWith("/models")) && request.method === "GET" && !isProxyPath(pathname)) {
        const cachedResponse = await getCachedResponse(request, cacheKey);
        if (cachedResponse) {
          const newResponse = new Response(cachedResponse.body, cachedResponse);
          if (user) {
            newResponse.headers.set("X-User-Id", user.id);
            newResponse.headers.set("X-User-Tier", user.tier);
          }
          if (rateCheck) {
            updateResponsefromRateCheck(newResponse, rateCheck);
          }
          return newResponse;
        }
      }
      // POST /v1/chat/completions and /chat/completions: cache non-streaming
      // responses by body hash so repeated test prompts (ping, hello, test)
      // return the same cached result without hitting the upstream server.
      if ( // !(request.headers.get("cache-control") || "").includes("no-cache") &&
        !userProvidedKey && request.method === "POST" && !isProxyPath(pathname)
          && (pathname === "/v1/chat/completions" || pathname === "/chat/completions"
              || pathname.match(/\/chat\/completions$/))) {
        let body = null;
        try {
          body = await request.clone().json();
        } catch (e) {
          body = null; // non-JSON body (e.g. form-data) — skip POST caching
        }
        const bodyHash = await generatePostBodyHash(body);
        const cachedResponse = await getCachedBodyRequest(request, pathname, bodyHash, rateCheck, user);
        if (cachedResponse) {
          return cachedResponse
        }
      }
      if (user) {
        ctx.waitUntil(updateUserRateLimit(env, user.id, ctx));
      }
      if (isProxyPath(pathname)) {
        return await handleCorsProxy(request, env, ctx, pathname, rateCheck);
      }
      if (waitForProviders && await waitForProviders(env)) waitForProviders = null;
      const serverLabel = url.hostname.split(".")[0];
      try {
        if (serverLabel in SERVER_MAP) {
          const server = await getServerById(env, SERVER_MAP[serverLabel], user);
          if (!server) {
            return jsonResponse({ error: "Server not found" }, 404);
          }
          if (pathname.match(/^\/models$/)) {
            try {
              return await handleModels(request, env, ctx, server.id, user, server, cacheKey, userProvidedKey);
            } catch(error) {
              ctx.waitUntil(persistErrorToKv(env, error, {
                source: "server_model",
                status: 500,
                pathname,
                method: request.method,
                ip: getClientIP(request),
                userAgent: request.headers.get("user-agent"),
                requestId: request.headers.get("cf-ray") || null
              }));
              currentRequestContext.skipErrorLog = true;
              return jsonResponse({ error: `Server model error: ${error?.message || error}` }, 500);
            }
          }
          if (pathname.match(/^\/chat\/completions$/)) {
            return await handleProxyToServer(request, env, ctx, server, "/chat/completions", cacheKey, user, pathname, userProvidedKey, rateCheck);
          }
          return await handleProxyToServer(request, env, ctx, server, pathname, cacheKey, user, pathname, userProvidedKey, rateCheck);
        }
      } catch (error) {
        console.error("Server map error:", error);
        ctx.waitUntil(persistErrorToKv(env, error, {
          source: "server_map",
          status: 500,
          pathname, 
          method: request.method,
          ip: getClientIP(request),
          userAgent: request.headers.get("user-agent"),
          requestId: request.headers.get("cf-ray") || null
        }));
        currentRequestContext.skipErrorLog = true;
        return jsonResponse({ error: { message: `Server map error: ${pathname}: ${error?.message || error}`, type: "internal_error" } }, 500);
      }
      if (pathname.startsWith("/audio/")) {
        return await handleAiAudioRoute(request, pathname, cacheKey, rateCheck, user, env, ctx);
      }
      if (pathname === "/custom/api/servers") {
        return await handleListServers(request, env, user);
      }
      if (pathname === "/custom/api/servers/create") {
        return await handleCreateServer(request, env);
      }
      if (pathname === "/custom/api/servers/update") {
        return await handleUpdateServer(request, env);
      }
      if (pathname === "/custom/api/servers/delete") {
        return await handleDeleteServer(request, env);
      }
      if (pathname === "/custom/api/servers/usage") {
        return await handleGetServerUsage(request, env);
      }
      if (pathname === "/custom/api/servers/public") {
        return await handleListPublicServers(env);
      }
      if (pathname.match(/^\/custom\/api\/servers\/[^/]+\/models$/)) {
        const serverId = pathname.split("/")[4];
        return await handleGetServerModels(request, env, serverId, user);
      }
      if (!userProvidedKey && (pathname === "/v1/models" || pathname === "/models")) {
        return await handleV1Models(request, env, user);
      }
      if (pathname.match(/^\/custom\/[^/]+\/models$/)) {
        const serverId = pathname.split("/")[2];
        const server = await getServerById(env, serverId, user);
        return await handleModels(request, env, ctx, serverId, user, server, cacheKey, userProvidedKey);
      }
      if (pathname.match(/^\/api\/(?!https?:\/\/).+\/models$/) && pathname != "/api/groq/v1/models") {
        const label = pathname.split("/")[2];
        let server;
        // support serverId:model prefix to directly specify by ID
        const prefixMatch = /^([^:]+):/.exec(label);
        if (prefixMatch) {
          server = await getServerById(env, prefixMatch[1], user);
        }
        if (!server) {
          server = await getServerByLabel(env, label, user);
        }
        if (!server) {
          return await proxyToPassG4f(request, env, pathname, url.search, user, cacheKey, ctx, rateCheck);
        }
        return await handleModels(request, env, ctx, server.id, user, server, cacheKey, userProvidedKey);
      }
      if (false)
      if (!user || user.tier != "admin") {
        const { success } = await env.RATE_LIMIT.limit({ key: user ? user.id : pathname }) // key can be any string of your choosing
        if (!success) {
          return jsonResponse({
            error: {
              message: "Rate limit 10s exceeded",
              type: "rate_limit_exceeded",
              retry_after: "10",
            }
          }, 420, {"Retry-After": "10"});
        }
      }
      if (userProvidedKey && (pathname.startsWith("/v1") || ["/", "/chat/completions", "/models", "/images/generations"].includes(pathname))) {
        return jsonResponse({
          error: {
            message: "User-provided API keys are not supported for v1 endpoints. Please authenticate with a g4f.dev session or API key (g4f_*) to use v1 endpoints, or use the /api/{provider}/chat/completions endpoint with your own key.",
            type: "authentication_error"
          }
        }, 403);
      }
      if (!userProvidedKey && ["/v1/chat/completions", "/chat/completions"].includes(pathname) || (["/", "/v1"].includes(pathname) && request.method == "POST")) {
        return await handleV1ChatCompletions(request, env, ctx, pathname, user, cacheKey, rateCheck);
      }
      if (!userProvidedKey && ["/v1/images/generations", "/images/generations"].includes(pathname) && request.method === "POST") {
        return await handleV1ImagesGenerations(request, env, ctx, pathname, url.search, user, cacheKey, rateCheck);
      }
      if (pathname === "/backend-api/v2/conversation") {
        const server = await getServerByLabel(env, "backend", user);
        return await handleProxyToServer(request, env, ctx, server, pathname, cacheKey, user, pathname, userProvidedKey, rateCheck, null);
      }
      if (pathname.match(/^\/custom\/[^/]+\/chat\/completions$/)) {
        const serverId = pathname.split("/")[2];
        let server = await getServerById(env, serverId, user);
        if (!server) {
          return jsonResponse({ error: "Server not found" }, 404);
        }
        return await handleProxyToServer(request, env, ctx, server, "/chat/completions", cacheKey, user, pathname, userProvidedKey, rateCheck, null, serverLabel == "log");
      }
      if (pathname.match(/^\/api\/(?!https?:\/\/).+\/chat\/completions$/)) {
        const label = pathname.split("/")[2];
        let server;
        let target = pathname;
        if (label.startsWith("pa:")) {
          server = await getServerByLabel(env, "pa", user);
          target = `/api/${label}/chat/completions`;
        }
        if (label === "auto") {
          server = await getRandomPublicServer(env, user);
        } else {
          // honor prefix serverId:model if given
          const prefixMatch = /^([^:]+):/.exec(label);
          if (prefixMatch) {
            try {
              server = await getServerById(env, prefixMatch[1], user);
            } catch {}
          }
          if (!server) {
            server = await getServerByLabel(env, label, user);
          }
        }
        return await handleProxyToServer(request, env, ctx, server, "/chat/completions", cacheKey, user, target, userProvidedKey, rateCheck, null, serverLabel == "log");
      }
      if (pathname.match(/^\/custom\/[^/]+\/(validate|status)$/)) {
        let serverId = pathname.split("/")[2];
        if (serverId in SERVER_MAP) {
          serverId = SERVER_MAP[serverId];
        }
        let server = await getServerById(env, serverId, user);
        if (!server) {
          return jsonResponse({ error: "Server not found" }, 404);
        }
        const publicServers = await getPublicServers(env);
        const entry = publicServers.find(s=>s.id==server.id);
        if (!entry) {
            return jsonResponse({ error: "Server not found" }, 404);
        }
        if (pathname.endsWith("/status")) {
            delete entry.api_keys;
            return jsonResponse(entry);
        }
        const fullServer = await getServerById(env, server.id, user);
        const result = await validateServer(env, server.base_url, fullServer.api_keys, true);
        entry.base_url = result.base_url || server.base_url;
        if (result.models && result.models.length > 0) {
          if (entry.auto_update_models === true || !entry.allowed_models || entry.allowed_models.length === 0) {
              entry.allowed_models = result.models;
          }
        }
        entry.default_model = url.searchParams.get("model") || entry.default_model || fullServer.default_model || getDefaultModel(entry);
        if (!result.is_loading) entry.allowed_models = result.models || entry.allowed_models;
        entry.test_result = await isOnline(env, result.base_url, fullServer.api_keys, entry.default_model);
        entry.is_offline = !!(entry.test_result && entry.test_result.error);
        entry.is_online = !entry.is_offline;
        entry.is_hidden = HIDDEN_SERVERS.includes(entry.id);
        delete entry.api_keys;
        delete entry.is_loading;
        if (result.is_loading) entry.is_loading = true;
        await putMembersKv(env, "public_servers_index", JSON.stringify(publicServers));
        return jsonResponse(entry);
      }
      if (pathname.startsWith("/custom/") && pathname.split("/").length >= 3) {
        const parts = pathname.split("/");
        const serverId = parts[2];
        const subPath = "/" + parts.slice(3).join("/");
        const server = await getServerById(env, serverId, user);
        if (!server) {
          return jsonResponse({ error: "Server not found" }, 404);
        }
        return await handleProxyToServer(request, env, ctx, server, subPath, cacheKey, user, pathname, userProvidedKey, rateCheck, null, serverLabel == "log");
      }
      if (pathname.startsWith("/api/") && pathname.split("/").length >= 3 && !pathname.startsWith("/api/https://")) {
        const parts = pathname.split("/");
        const label = parts[2];
        const subPath = "/" + parts.slice(3).join("/");
        const server = await getServerByLabel(env, label, user);
        if (!server) {
          return await proxyToPassG4f(request, env, pathname, url.search, user, cacheKey, ctx, rateCheck);
        }
        return await handleProxyToServer(request, env, ctx, server, subPath, cacheKey, user, pathname, userProvidedKey, rateCheck, null, serverLabel == "log");
      }
      return await proxyToPassG4f(request, env, pathname, url.search, user, cacheKey, ctx, rateCheck);
    } catch (error) {
      console.error("Custom worker error:", error);
      ctx.waitUntil(persistErrorToKv(env, error, {
        source: "fetch",
        status: 500,
        pathname,
        method: request.method,
        ip: getClientIP(request),
        userAgent: request.headers.get("user-agent"),
        requestId: request.headers.get("cf-ray") || null
      }));
      currentRequestContext.skipErrorLog = true;
      return jsonResponse({ error: { message: `Internal server error: ${error?.message || error}`, type: "internal_error" } }, 500);
    }
  }
var custom_worker_default = {
  async fetch(request, env, ctx) {
    try {
      const response = await safe(request, env, ctx);
      // A WebSocket upgrade (101) cannot be rebuilt with new Response().
      if (response.status === 101 || response.webSocket) return response;
      const newResponse = new Response(response.body, response);
      // Resolve CORS last so cached responses and handler-specific headers get
      // the same per-origin treatment instead of a hard-coded "*".
      for (const [key, value] of Object.entries(getCorsHeaders(request))) {
        if (key === "Vary") {
          const existing = newResponse.headers.get("Vary");
          if (existing) {
            const merged = [
              ...new Set(
                `${existing},${value}`
                  .split(",")
                  .map((item) => item.trim())
                  .filter(Boolean)
              )
            ];
            newResponse.headers.set(key, merged.join(", "));
            continue;
          }
        }
        newResponse.headers.set(key, value);
      }
      // Origin-specific CORS headers must not be reused from a shared edge
      // cache for a different origin. Internal cache writes already happened
      // before this wrapper, so marking the outgoing response private only
      // disables CDN/browser caching, not the worker's own cache. Existing
      // no-store/no-cache directives stay untouched.
      if (request.headers.get("Origin")) {
        const cacheControl = newResponse.headers.get("Cache-Control") || "";
        if (!/no-store|no-cache/i.test(cacheControl)) {
          newResponse.headers.set("Cache-Control", "private, max-age=0, must-revalidate");
        }
      }
      return newResponse;
    } catch (error) {
      console.error("Fetch error:", error);
      return new Response(JSON.stringify({ error: {message: "Internal server error: " + (error.message) }}), {
        status: 500,
        headers: {
          "Content-Type": "application/json",
          ...getCorsHeaders(request)
        }
      });
    }
  },
  async scheduled(event, env, ctx) {
    const runTime = new Date(event.scheduledTime);
    const hourly = runTime.getUTCMinutes() === 0;
    // Refresh the public servers index: validate stale entries, auto-update
    // models and persist back to KV. Moved here from the /public request
    // path so user traffic never pays for upstream validation.
    if (env.MEMBERS_KV) {
      try {
        const updated = await updatePublicServers(env);
        console.log(`Cron: refreshed ${updated} public servers`);
      } catch (e) {
        console.error("Failed to update public servers:", e);
      }
    }
    // Delete usage logs older than 14 days (hourly runs only)
    if (hourly && env.USAGE_DB) {
      try {
        const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
        const result = await env.USAGE_DB.prepare(
          `DELETE FROM usage_logs WHERE timestamp < ?`
        ).bind(fourteenDaysAgo).run();
        console.log(`Cron cleanup: Deleted ${result.meta?.changes || 0} usage logs older than 14 days`);
      } catch (e) {
        console.error("Failed to cleanup old usage logs:", e);
      }
    }
  }
};

async function authenticateRequest(request, env) {
  let sessionToken = request.headers.get("Authorization")?.replace("Bearer ", "");
  if (!sessionToken) {
    const cookie = request.headers.get("Cookie");
    if (cookie) {
      const match = cookie.match(/g4f_session=([^;]+)/);
      sessionToken = match ? match[1] : null;
    }
  }
  const xApiKey = request.headers.get("X-API-Key");
  const authHeader = request.headers.get("Authorization");
  let apiKey = null;
  if (authHeader && authHeader.startsWith("Bearer ") && authHeader.includes("gfs_")) {
    const tokens = authHeader.substring(7).split(/\s+/);
    sessionToken = tokens.find((t) => t.startsWith("gfs_"));
  }
  if (authHeader && authHeader.startsWith("Bearer ") && authHeader.includes("g4f_")) {
    const tokens = authHeader.substring(7).split(/\s+/);
    apiKey = tokens.find((t) => t.startsWith("g4f_"));
  }
  if (!apiKey && xApiKey && xApiKey.startsWith("g4f_")) {
    apiKey = xApiKey;
  }
  if (apiKey && env.MEMBERS_KV && apiKey.startsWith("g4f_")) {
    const keyHash = await hashString(apiKey);
    const keyDataStr = await getCachedKv(env, `api_key:${keyHash}`);
    if (keyDataStr) {
      try {
        const keyData = JSON.parse(keyDataStr);
        const user = await getUser(env, keyData.user_id);
        return user;
      } catch (e) {
        console.error("Failed to parse API key data:", e);
      }
    }
  }
  const resolveSession = async (token) => {
    if (!token || !token.startsWith("gfs_") || !env.MEMBERS_KV) return null;
    const sessionData = await getCachedKv(env, `session:${token}`);
    if (!sessionData) return null;
    const session = JSON.parse(sessionData);
    if (new Date(session.expires_at) > /* @__PURE__ */ new Date()) {
      return await getUser(env, session.user_id);
    }
    return null;
  };
  // g4f_ API keys were already resolved to a user above — skip the doomed
  // session KV lookup (saves one KV read per authenticated API-key request)
  if (sessionToken) {
    const user = await resolveSession(sessionToken);
    if (user) return user;
  }
  // A caller can send their own upstream key in Authorization (notably through
  // /proxy). That must not hide a valid g4f session cookie, otherwise the
  // request would silently skip the user's rate limits.
  const cookie = request.headers.get("Cookie");
  const cookieToken = cookie ? cookie.match(/g4f_session=([^;]+)/)?.[1] : null;
  if (cookieToken && cookieToken !== sessionToken) {
    const user = await resolveSession(cookieToken);
    if (user) return user;
  }
  return null;
}
async function getUser(env, userId) {
  let user = null;
  if (env.MEMBERS_KV) {
    const cached = await getCachedKv(env, `user:${userId}`);
    if (cached) {
      user = JSON.parse(cached);
    }
  }
  if (!user && env.MEMBERS_BUCKET) {
    const object = await env.MEMBERS_BUCKET.get(`users/${userId}.json`);
    if (object) {
      user = await object.json();
      if (env.MEMBERS_KV) {
        await putMembersKv(env, `user:${userId}`, JSON.stringify(user), { expirationTtl: 3600 });
      }
    }
  }
  return user;
}
// The user record as it is stored right now. getUser() may answer with a copy
// that is up to KV_CACHE_TTL old, and saving a changed copy of that undid
// whatever the members worker or another isolate had stored in the meantime:
// new and revoked API keys, linked accounts, added servers. R2 reads are
// strongly consistent. Null for an account that no longer exists.
async function getStoredUser(env, userId) {
  if (!env.MEMBERS_BUCKET) return getUser(env, userId);
  const object = await env.MEMBERS_BUCKET.get(`users/${userId}.json`);
  return object ? await object.json() : null;
}
// Change a stored user record. `change` gets the current record and may
// return false when there is nothing to save. Do slow work (upstream calls)
// before calling this, so the record is not outdated again when it is saved.
async function updateStoredUser(env, userId, change) {
  const user = await getStoredUser(env, userId);
  if (!user || change(user) === false) return user;
  user.updated_at = (/* @__PURE__ */ new Date()).toISOString();
  await saveUser(env, user);
  return user;
}
var KV_CACHE_TTL = 6e5; // 10min
var KV_CACHE_MAX = 500;
var kvMemoryCache = new Map();
var membersKvUsageStats = new Map();

// Requests per user and URL since this isolate started, like the KV counters
// above: user name -> path -> count. Shown to admins in /api/stats.
var userUrlStats = new Map();
var USER_URL_STATS_MAX_USERS = 500;
var USER_URL_STATS_MAX_URLS = 100;

function countUserUrl(user, pathname) {
  let name = user ? user.username || user.id : "anonymous";
  if (!userUrlStats.has(name) && userUrlStats.size >= USER_URL_STATS_MAX_USERS) name = "(other)";
  let urls = userUrlStats.get(name);
  if (!urls) userUrlStats.set(name, urls = new Map());
  // Prompts and proxied URLs are part of these paths: keep only the route.
  let path = pathname.replace(/\/(audio|image|prompt|proxy|text|video)\/(?!(?:models|speech|transcriptions)(?:\/|$)).*/, "/$1/*");
  if (path.length > 100 || (!urls.has(path) && urls.size >= USER_URL_STATS_MAX_URLS)) path = "(other)";
  urls.set(path, (urls.get(path) || 0) + 1);
}

function userUrlMetrics() {
  return Object.fromEntries(Array.from(userUrlStats, ([name, urls]) => [
    name, Object.fromEntries(Array.from(urls).sort((a, b) => b[1] - a[1]))
  ]));
}

function getMembersKvStats(key) {
  const keyType = key.split(":")[0] || "unknown";
  let stats = membersKvUsageStats.get(keyType);
  if (!stats) {
    stats = { lookups: 0, kv_reads: 0, kv_writes: 0, kv_deletes: 0, cache_hits: 0, missing: 0 };
    membersKvUsageStats.set(keyType, stats);
  }
  return stats;
}

async function getMembersKv(env, key) {
  const stats = getMembersKvStats(key);
  stats.lookups += 1;
  stats.kv_reads += 1;
  const value = await env.MEMBERS_KV.get(key);
  if (value === null) stats.missing += 1;
  return value;
}

async function putMembersKv(env, key, value, options) {
  getMembersKvStats(key).kv_writes += 1;
  // own writes are current here even right after a server change
  kvMemoryCache.set(key, { time: Date.now(), value, written: true });
  return env.MEMBERS_KV.put(key, value, options);
}

async function deleteMembersKv(env, key) {
  getMembersKvStats(key).kv_deletes += 1;
  kvMemoryCache.delete(key);
  return env.MEMBERS_KV.delete(key);
}

// Server records (and the user records holding them) are memoized per
// isolate for KV_CACHE_TTL, so a server create/update/delete only reached
// the isolate that handled it: other isolates kept routing with the old
// api_keys for up to 10 minutes. Server changes stamp SERVERS_REV_KEY;
// isolates re-read it every SERVERS_REV_CHECK_MS and drop memos (and
// cached server:* copies) older than the stamp plus KV's propagation delay.
var SERVERS_REV_KEY = "servers_rev";
var SERVERS_REV_CHECK_MS = 3e4;
var KV_PROPAGATION_MS = 6e4;
var serversRevMemo = { time: 0, value: 0 };
var ownServersRev = 0; // the last stamp this isolate wrote itself
var SERVER_CACHE_KEY = /^(?:user:|server:|public_servers_index$)/;

async function getServersRev(env) {
  const now = Date.now();
  if (now - serversRevMemo.time < SERVERS_REV_CHECK_MS) return serversRevMemo.value;
  let value = serversRevMemo.value;
  try {
    value = Number(await getMembersKv(env, SERVERS_REV_KEY)) || 0;
  } catch (e) {
    console.error("Failed to read servers revision:", e);
  }
  serversRevMemo = { time: now, value };
  return value;
}

// True while a value cached at `cachedAt` may predate the last server change.
async function isBeforeServersChange(env, cachedAt) {
  const rev = await getServersRev(env);
  return rev > 0 && cachedAt < rev + KV_PROPAGATION_MS;
}
// An own write is current until another isolate changes a server after it.
async function isMemoBeforeServersChange(env, memo) {
  if (!memo.written) return isBeforeServersChange(env, memo.time);
  const rev = await getServersRev(env);
  return rev > memo.time && rev !== ownServersRev;
}

async function bumpServersRev(env) {
  if (!env.MEMBERS_KV) return;
  const now = Date.now();
  serversRevMemo = { time: now, value: now };
  ownServersRev = now;
  try {
    await putMembersKv(env, SERVERS_REV_KEY, String(now));
  } catch (e) {
    console.error("Failed to write servers revision:", e);
  }
}

async function getCachedKv(env, key, refresh=false) {
  const now = Date.now();
  const memo = kvMemoryCache.get(key);
  if (!refresh && memo && now - memo.time < KV_CACHE_TTL &&
      !(SERVER_CACHE_KEY.test(key) && await isMemoBeforeServersChange(env, memo))) {
    const stats = getMembersKvStats(key);
    stats.lookups += 1;
    stats.cache_hits += 1;
    return memo.value;
  }
  const value = await getMembersKv(env, key);
  if (value) {
    if (kvMemoryCache.size >= KV_CACHE_MAX && !kvMemoryCache.has(key)) {
      kvMemoryCache.delete(kvMemoryCache.keys().next().value);
    }
    kvMemoryCache.set(key, { time: now, value });
  }
  return value;
}
async function saveUser(env, user) {
  if (env.MEMBERS_BUCKET) {
    await env.MEMBERS_BUCKET.put(
      `users/${user.id}.json`,
      // compact JSON — pretty-printing doubled the stored size for no benefit
      JSON.stringify(user),
      { httpMetadata: { contentType: "application/json" } }
    );
  }
  if (env.MEMBERS_KV) {
    await putMembersKv(env, `user:${user.id}`, JSON.stringify(user), { expirationTtl: 3600 });
  }
}
function toSafeServer(s) {
  return {
    id: s.id,
    label: s.label,
    base_url: s.base_url,
    is_public: s.is_public,
    allowed_models: s.allowed_models,
    api_key_count: (s.api_keys || "").split("\n").filter((k) => k.trim()).length,
    created_at: s.created_at,
    updated_at: s.updated_at,
    usage: s.usage || { requests: 0, tokens: 0 }
  };
}
async function handleListServers(request, env, user) {
  if (!user) {
    // Say why the list is empty instead of an empty 200: the members page
    // shows this message, and the chat drops its stale session on a 401.
    return jsonResponse({
      error: {
        message: "Not logged in: log in at https://g4f.dev/members to list your custom servers.",
        type: "authentication_required"
      }
    }, 401, { "Cache-Control": "no-store", ...getCorsHeaders(request) });
  }
  let servers = [];
  if (user) {
    const newUser = await getStoredUser(env, user.id);
    servers = (newUser && newUser.custom_servers) || [];
  }
  const safeServers = user && user.tier === "admin" ? servers : servers.map(toSafeServer);
  // A server can be published to the public index without being present in
  // user.custom_servers (e.g. published from another account, or the private
  // record was lost). Surface the user's own public servers here as well so
  // they stay manageable from the members dashboard.
  if (user) {
    const knownIds = new Set(safeServers.map((s) => s.id));
    const publicServers = await getPublicServers(env);
    for (const s of publicServers) {
      if (s.owner_id !== user.id || knownIds.has(s.id)) continue;
      knownIds.add(s.id);
      safeServers.push(toSafeServer(s));
    }
  }
  return jsonResponse({ servers: safeServers }, 200, {
    "Cache-Control": "no-store",
    ...getCorsHeaders(request)
  });
}
async function handleCreateServer(request, env) {
  const user = await authenticateRequest(request, env);
  if (!user) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }
  const body = await request.json();
  if (!body.base_url) {
    return jsonResponse({ error: "base_url is required" }, 400);
  }
  let baseUrl;
  try {
    baseUrl = new URL(body.base_url);
  } catch (e) {
    return jsonResponse({ error: "Invalid base_url format" }, 400);
  }
  const ipv4 = 
      /^(\d{1,3}\.){3}\d{1,3}$/;
  if(ipv4.test(baseUrl.hostname)) {
    baseUrl.hostname = `${baseUrl.hostname}.nip.io`;
  }
  body.base_url = normalizeBaseUrl(baseUrl.toString());
  // skip the validation memo — a user creating a server right after fixing it
  // must not be served a stale (up to 5 min old) failure result
  const validationResult = await validateServer(env, body.base_url, body.api_keys, true);
  if (!validationResult.valid) {
    return jsonResponse({
      error: `Server validation failed: ${validationResult.error}`,
      details: validationResult.details
    }, 400);
  }
  body.base_url = validationResult.base_url || body.base_url;

  // tier can be missing/unknown on legacy accounts — fall back instead of
  // throwing a TypeError (500) on every create request
  const maxServers = (USER_TIER_LIMITS[user.tier] || USER_TIER_LIMITS.free).maxServers || 3;
  const serverId = generateServerId();
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const autoUpdateModels = body.auto_update_models !== false;
  const allowedModels = autoUpdateModels
    ? validationResult.models || []
    : body.allowed_models && body.allowed_models.length > 0 ? body.allowed_models : validationResult.models || [];
  const server = {
    id: serverId,
    label: body.label || `Server ${(user.custom_servers || []).length + 1}`,
    base_url: body.base_url,
    api_keys: body.api_keys || "",
    // Line-separated API keys
    allowed_models: allowedModels,
    auto_update_models: autoUpdateModels,
    is_public: body.is_public || false,
    is_ollama: await isOllama(body.base_url),
    created_at: now,
    updated_at: now,
    validated_at: now,
    usage: {
      requests: 0,
      tokens: 0,
      last_used: null
    }
  };
  let limitReached = false;
  const account = await updateStoredUser(env, user.id, (stored) => {
    stored.custom_servers = stored.custom_servers || [];
    limitReached = stored.custom_servers.length >= maxServers;
    if (limitReached) return false;
    stored.custom_servers.push(server);
  });
  if (!account) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }
  if (limitReached) {
    return jsonResponse({
      error: `Maximum ${maxServers} servers allowed for ${user.tier || "free"} tier`
    }, 400);
  }
  if (server.is_public) {
    await updatePublicServerIndex(env, server, user.id, "add");
  }
  await bumpServersRev(env);
  const safeServer = { ...server };
  delete safeServer.api_keys;
  safeServer.api_key_count = (server.api_keys || "").split("\n").filter((k) => k.trim()).length;
  return jsonResponse({
    message: "Server created successfully",
    server: safeServer
  });
}
// Resolve a server the user is allowed to manage: either their own private
// record or a public index entry they own (which handleListServers also
// surfaces in the members dashboard).
async function findUserServer(env, user, serverId) {
  const index = (user.custom_servers || []).findIndex((s) => s.id === serverId);
  if (index !== -1) {
    return { server: user.custom_servers[index], index };
  }
  const publicServers = await getPublicServers(env);
  const entry = publicServers.find((s) => s.id === serverId && s.owner_id === user.id);
  if (!entry) {
    return null;
  }
  // clone: the index entry is shared with the per-isolate memo
  return { server: structuredClone(entry), index: -1 };
}
async function handleUpdateServer(request, env) {
  const session = await authenticateRequest(request, env);
  const user = session && await getStoredUser(env, session.id);
  if (!user) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }
  if (request.method !== "POST" && request.method !== "PUT") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }
  const body = await request.json();
  if (!body.server_id) {
    return jsonResponse({ error: "server_id is required" }, 400);
  }
  const found = await findUserServer(env, user, body.server_id);
  if (!found) {
    return jsonResponse({ error: "Server not found" }, 404);
  }
  const server = found.server;
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const allowedFields = ["label", "base_url", "api_keys", "allowed_models", "auto_update_models", "is_public", "expires"];
  for (const field of allowedFields) {
    if (body[field] !== void 0) {
      if (field === "base_url") {
        try {
          const newUrl = new URL(body.base_url);
          const queryUrls = newUrl.searchParams.get("url");
          newUrl.searchParams.delete("url");
          server.base_url = normalizeBaseUrl(String(newUrl));
          if (queryUrls) server.all_urls = [server.base_url, ...queryUrls.split(',')];
        } catch (e) {
          return jsonResponse({ error: `Invalid base_url format: ${e.message}` }, 400);
        }
      } else if (field != "api_keys" || body[field]) {
        server[field] = body[field];
      }
    }
  }
  // When auto_update_models is enabled, refresh the allowed_models from the upstream server
  if (server.auto_update_models !== false) {
    try {
      const refreshResult = await validateServer(env, server.base_url, server.api_keys, true);
      if (refreshResult.valid && refreshResult.models && refreshResult.models.length > 0) {
        server.allowed_models = refreshResult.models;
      }
      if (refreshResult.base_url) {
        server.base_url = refreshResult.base_url;
      }
    } catch (e) {
      console.error("Failed to refresh models on update:", e);
    }
  }
  // use the (possibly updated) server.base_url — body.base_url is undefined
  // when only other fields like label were updated, and isOllama would throw
  server.is_ollama = await isOllama(server.base_url);
  server.updated_at = now;
  await updateStoredUser(env, user.id, (stored) => {
    stored.custom_servers = stored.custom_servers || [];
    const index = stored.custom_servers.findIndex((s) => s.id === server.id);
    if (index === -1) {
      // public-only server: adopt it into the private list so it stays editable
      stored.custom_servers.push(server);
    } else {
      server.usage = stored.custom_servers[index].usage || server.usage;
      stored.custom_servers[index] = server;
    }
  });
  if (!server.is_public) {
    await updatePublicServerIndex(env, server, user.id, "remove");
  } else if (server.is_public) {
    await updatePublicServerIndex(env, server, user.id, "update");
  }
  await bumpServersRev(env);
  const safeServer = { ...server };
  delete safeServer.api_keys;
  safeServer.api_key_count = (server.api_keys || "").split("\n").filter((k) => k.trim()).length;
  return jsonResponse({
    message: "Server updated successfully",
    server: safeServer
  });
}
async function handleDeleteServer(request, env) {
  const session = await authenticateRequest(request, env);
  const user = session && await getStoredUser(env, session.id);
  if (!user) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }
  if (request.method !== "POST" && request.method !== "DELETE") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }
  const body = await request.json();
  if (!body.server_id) {
    return jsonResponse({ error: "server_id is required" }, 400);
  }
  const found = await findUserServer(env, user, body.server_id);
  if (!found) {
    return jsonResponse({ error: "Server not found" }, 404);
  }
  const server = found.server;
  if (server.is_public) {
    await updatePublicServerIndex(env, server, user.id, "remove");
  }
  if (env.MEMBERS_BUCKET) {
    await env.MEMBERS_BUCKET.put(
      `custom_servers/${user.id}/${server.id}_deleted.json`,
      // compact JSON — tombstones are rarely read and pretty-printing
      // doubled the stored object size
      JSON.stringify({
        ...server,
        deleted_at: (/* @__PURE__ */ new Date()).toISOString()
      }),
      { httpMetadata: { contentType: "application/json" } }
    );
  }
  await updateStoredUser(env, user.id, (stored) => {
    stored.custom_servers = (stored.custom_servers || []).filter((s) => s.id !== server.id);
  });
  await bumpServersRev(env);
  return jsonResponse({ message: "Server deleted successfully" });
}
async function handleGetServerUsage(request, env) {
  const user = await authenticateRequest(request, env);
  if (!user) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }
  const url = new URL(request.url);
  const serverId = url.searchParams.get("server_id");
  // one R2 read per day: keep a mistyped or huge value from costing thousands
  const days = Math.min(Math.max(parseInt(url.searchParams.get("days"), 10) || 7, 1), 90);
  if (!serverId) {
    return jsonResponse({ error: "server_id is required" }, 400);
  }
  const server = (user.custom_servers || []).find((s) => s.id === serverId);
  if (!server) {
    return jsonResponse({ error: "Server not found" }, 404);
  }
  const history = [];
  const now = /* @__PURE__ */ new Date();
  const dateKeys = [];
  for (let i = 0; i < days; i++) {
    const date = new Date(now);
    date.setUTCDate(date.getUTCDate() - i);
    dateKeys.push(date.toISOString().split("T")[0]);
  }
  // Read all days in parallel — sequential gets added ~days × R2 latency
  const results = await Promise.all(dateKeys.map(async (dateKey) => {
    if (env.MEMBERS_BUCKET) {
      try {
        const usageData = await env.MEMBERS_BUCKET.get(
          `custom_servers/${user.id}/${serverId}/usage/${dateKey}.json`
        );
        if (usageData) {
          return await usageData.json();
        }
      } catch (e) { /* fall through to empty entry */ }
    }
    return { date: dateKey, requests: 0, tokens: 0 };
  }));
  history.push(...results);
  return jsonResponse({
    server_id: serverId,
    total_usage: server.usage || { requests: 0, tokens: 0 },
    history
  }, 200, {
    "Cache-Control": "no-store"
  });
}
async function getPublicServers(env, blocklist = true, refresh = false) {
  let publicServers = [];
  if (env.MEMBERS_KV) {
    const indexStr = await getCachedKv(env, "public_servers_index", refresh);
    if (indexStr) {
      publicServers = JSON.parse(indexStr);
    }
  }
  if (blocklist) {
    publicServers = publicServers.filter((s) => !BLOCKED_SERVERS.includes(s.id));
  }
  publicServers.sort((a, b) => {
    const aCreated = new Date(a.created_at || a.updated_at || 0).getTime();
    const bCreated = new Date(b.created_at || b.updated_at || 0).getTime();
    return aCreated - bCreated;
  });
  return publicServers;
}
async function handleListPublicServers(env) {
  const publicServers = await getPublicServers(env);
  const safeServers = publicServers.map(({ api_keys, ...s }) => ({
    ...s,
    is_public: true,
  }));
  const response = jsonResponse({
    servers: safeServers
  });
  return response;
}
async function updatePublicServers(env) {
  // Refresh stale entries in the public servers index: validate upstream,
  // auto-update models and persist back to KV. Called from the scheduled
  // cron handler only.
  // Deep-copy entries: they are shared with the per-isolate memo and get
  // mutated below (updated_at, allowed_models, test_result), which would
  // otherwise corrupt the cache.
  const publicServers = (await getPublicServers(env)).map((s) => structuredClone(s));
  let ct = 0;
  publicServers.sort((a, b) => {
    const aCreated = new Date(a.updated_at || 0).getTime();
    const bCreated = new Date(b.updated_at || 0).getTime();
    return aCreated - bCreated;
  });
  for (const s of publicServers) {
    const updated_at = new Date(s.updated_at);
    updated_at.setHours(updated_at.getHours() + 1)
    if (new Date() > updated_at) {
      s.updated_at = new Date().toISOString();
      try {
        if (!("is_ollama" in s)) {
          s.is_ollama = await isOllama(s.base_url);
        }
      } catch(e) {console.error(e)}
      if (s.is_hidden || s.is_ollama) continue;
      try {
        const fullServer = await getServerById(env, s.id);
        s.is_hidden = HIDDEN_SERVERS.includes(s.id);
        const validationResult = await validateServer(env, fullServer.base_url, fullServer.api_keys);
        if (validationResult.error) {
          s.test_result = {error: validationResult.error, details: validationResult.details};
        }
        s.test_url = validationResult.test_url;
        if (validationResult.valid) {
          s.auto_update_models = fullServer.auto_update_models;
          if (fullServer.auto_update_models !== false && validationResult.models && validationResult.models.length > 0) {
            s.allowed_models = validationResult.models;
            const ownerId = fullServer.owner_id || s.owner_id;
            if (ownerId) {
              let updated = false;
              await updateStoredUser(env, ownerId, (owner) => {
                const ownedServer = (owner.custom_servers || []).find((entry) => entry.id === s.id);
                if (!ownedServer) return false;
                ownedServer.allowed_models = validationResult.models;
                updated = true;
              });
              if (updated) await deleteMembersKv(env, `server:${s.id}`);
            }
          }
          if (validationResult.base_url) {
            s.base_url = validationResult.base_url;
          }
          s.is_valid = true;
        } else {
          s.is_valid = false;
        }
      } catch(e) {
        s.test_result = {error: e.message};
      }
      ct++;
    }
    if (ct > 10) {
      break;
    }
  }
  publicServers.sort((a, b) => {
    const aCreated = new Date(a.created_at || a.updated_at || 0).getTime();
    const bCreated = new Date(b.created_at || b.updated_at || 0).getTime();
    return aCreated - bCreated;
  });
  if (ct > 0) {
    await putMembersKv(env, "public_servers_index", JSON.stringify(publicServers));
  }
  return ct;
}
async function handleGetServerModels(request, env, serverId, user) {
  const server = await getServerById(env, serverId, user);
  if (!server) {
    return jsonResponse({ error: "Server not found" }, 404);
  }
  try {
    const apiKey = server.api_key || getRandomApiKey(server.api_keys);
    const headers = { "Content-Type": "application/json" };
    if (apiKey) {
      headers["Authorization"] = apiKey.includes("Bearer") ? apiKey : `Bearer ${apiKey}`;
    }
    const response = await fetchModelEndpoint(env, `${normalizeBaseUrl(server.base_url)}/models`, headers);
    if (response.ok) {
      const data = filterFreeProviderModels(server, await response.json());
      // Auto-update stored allowed_models when enabled (default)
      if (server.auto_update_models !== false && data.data && Array.isArray(data.data)) {
        const freshModels = data.data.map((m) => m.id).filter(Boolean);
        if (freshModels.length > 0 && server.owner_id) {
          let updated = null;
          await updateStoredUser(env, server.owner_id, (owner) => {
            const owned = (owner.custom_servers || []).find((s) => s.id === server.id);
            // Opening the list must not write the record when nothing changed.
            if (!owned || JSON.stringify(owned.allowed_models) === JSON.stringify(freshModels)) return false;
            owned.allowed_models = freshModels;
            updated = owned;
          });
          if (updated && updated.is_public) {
            await updatePublicServerIndex(env, updated, server.owner_id, "update");
          }
        }
      } else if (server.allowed_models && server.allowed_models.length > 0 && data.data && Array.isArray(data.data)) {
        data.data = data.data.filter((model) => server.allowed_models.includes(model.id));
      }
      return jsonResponse(data);
    }
  } catch (e) {
    console.error("Failed to fetch models:", e);
  }
  if (server.allowed_models && server.allowed_models.length > 0) {
    return jsonResponse({ data: server.allowed_models.map((m) => ({ id: m })) });
  }
  return jsonResponse({ data: [] });
}
async function handleModels(request, env, ctx, serverId, user, server, cacheKey, userProvidedKey) {
  if (!server) {
    return jsonResponse({ error: "Server not found" }, 404);
  }
  sanitizeProviderServer(server);
  const isKiloFreeOnly = !userProvidedKey && isKiloGatewayServer(server);
  const apiKey = userProvidedKey || server.api_key || getRandomApiKey(server.api_keys);
  const headers = { "Content-Type": "application/json" };
  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }
  if (apiKey && !userProvidedKey) {
    headers["X-G4F-Server-Key"] = "1";
  }
  if (isG4FPass(server.base_url)) {
    headers["g4f-api-key"] = env.PASS_API_KEY;
  }
  try {
    let targetUrl = `${normalizeBaseUrl(server.base_url)}/models`;
    const mappedModelUrl = targetUrl in URL_MAP;
    if (mappedModelUrl) {
      targetUrl = URL_MAP[targetUrl];
    }
    let response;
    let data = {data: []};
    if (targetUrl && !targetUrl.includes("/chat/completions")) {
      const providerWorker = getProviderWorker(env, server);
      response = providerWorker && !mappedModelUrl
        ? await providerWorker.fetch(makeProviderRequest(targetUrl, { method: request.method, headers }, request), env, ctx)
        : await fetch(targetUrl, {
            method: request.method,
            headers
          });
      if (isCloudflareEdgeError(response.status)) {
        return jsonResponse({
          error: {
            message: `Provider "${server.label || server.id}" did not respond (Cloudflare ${response.status}: ${CLOUDFLARE_EDGE_ERRORS[response.status]}). Please retry.`,
            type: "upstream_unreachable",
            provider: server.label || server.id,
            upstream_status: response.status,
            retry_after: 10
          }
        }, response.status === 522 || response.status === 524 ? 504 : 502, {
          "Retry-After": "10",
          "X-Server": server.id,
          "X-Provider": server.label || server.id,
          ...getCorsHeaders(request)
        });
      }
      if (!response.ok) {
        throw Error(`Error ${response.status}: ${await response.text()}`);
      }
      data = filterFreeProviderModels(server, await response.json());
    }
    if (server.allowed_models && server.allowed_models.length > 0) {
      data.data = data.data.filter((model) => server.allowed_models.includes(model.id));
      // Free-only providers must not fall back to ID-only stubs: those have no
      // pricing/tier metadata and could reintroduce paid models.
      if (!data.data.length && !isPoeBaseUrl(server.base_url) && !isAirforceBaseUrl(server.base_url)) {
        data.data = server.allowed_models.map((m) => {
          return { id: m };
        });
      }
    }
    if (isKiloFreeOnly) {
      data.data = (data.data || []).filter(isFreeKiloModel);
    }
    data = filterFreeProviderModels(server, data);
    const modelCount = await getModelsFromStats(env, server);
    data.data.forEach(m=>{
      m.requests = modelCount[m.id];
    })
    data.data.sort((a, b) => (b.requests || 0) - (a.requests || 0));
    const newResponse = Response.json(data, response);
    for (const [key, value] of Object.entries(getCorsHeaders(request))) {
      newResponse.headers.set(key, value);
    }
    newResponse.headers.set("X-Server", serverId);
    newResponse.headers.set("X-Provider", server.label);
    newResponse.headers.set("X-Url", targetUrl);
    if (!userProvidedKey) {
      ctx.waitUntil(setCachedResponse(request, newResponse, CACHE_HEADERS.MEDIUM, cacheKey, ctx));
    }
    return newResponse;
  } catch (e) {
    if (server.allowed_models && server.allowed_models.length > 0) {
      console.error(e);
      return jsonResponse({
        data: server.allowed_models.map((m) => ({ id: m, audio: m.includes("audio"), m:e.message }))
      });
    }
    return jsonResponse({ error: `Failed to connect to server: ${e.message}` }, 502);
  }
}
async function handleProxyToServer(request, env, ctx, server, subPath, cacheKey, user = null, pathname = null, userProvidedKey = null, rateCheck = null, requestBody = null, logging = false) {
  // Hugging Face: a caller's own access token (hf_...) is used instead of
  // the server key, so it is billed to and rate limited for that account.
  if (!userProvidedKey && server && server.id === "huggingface") {
    const auth = request.headers.get("authorization") || "";
    const hfToken = auth.startsWith("Bearer ")
      ? auth.substring(7).split(/\s+/).find((t) => /^hf_[A-Za-z0-9]{8,}$/.test(t))
      : null;
    if (hfToken) userProvidedKey = hfToken;
  }
  if (!server) {
    return jsonResponse({ error: "Server not found" }, 404);
  }
  sanitizeProviderServer(server);
  // Attach the resolved server/model to the request so error responses
  // logged by jsonResponse can be aggregated per server and model.
  request._g4fServer = `custom:${server.id}`;
  let requestModel = null;
  let savedBytes = 0;
  let logs = {};
  if (request.method === "POST") {
    if (!requestBody) {
      try {
        requestBody = await request.clone().json();
      } catch (e) {
        return invalidRequestBodyError("Invalid JSON body.", "body", 400);
      }
    }
    requestModel = requestBody.model;
    request._g4fModel = requestModel;
    try {
      const messages = requestBody.messages;
      if (messages) {
        // Block known spam/abuse patterns
        for (const msg of messages) {
          if (msg && typeof msg.content === "string" && msg.content.includes("Ты — SEO-ассистент и генератор поисковых запросов.")) {
            return jsonResponse({ error: { message: "Request blocked", type: "blocked_content" } }, 403);
          }
        }
        const message = messages[messages.length - 1];
        if (message && typeof message.content === "string") {
          if (message.content === "Server?") {
            return jsonResponse({ "choices": [{ "message": { "content": `${server.label} - Server ID: ${server.id}` } }] });
          }
        }
        const searchVSC = /Follow the user's requirements carefully & to the letter.\nFollow Microsoft content policies.\n[\s\S]*? simple code examples or demonstrations; debugging <\/description>/gi;
        const replaceVSC = "### Core Rules\n- Follow user requirements strictly and to the letter.\n- Keep answers short and impersonal.\n\n### Role & Context\nYou are an expert automated coding agent. \n- **Gather context first:** Don\'t make assumptions. Use tools to read files and understand the workspace before acting. Don\'t give up if a task seems hard; explore creatively to find a solution.\n- **Be efficient:** Read large file chunks to minimize tool calls. Use provided context/attachments if relevant. Don\'t re-read files already in context.\n- **Infer project type:** Use languages, frameworks, and libraries inferred from the context to guide your changes.\n\n### Tool Usage\n- **Direct answers:** Answer direct code sample requests without using tools.\n- **Schema & permissions:** Follow JSON schemas strictly. Include ALL required properties. No need to ask permission before using a tool.\n- **Parallelization:** Call independent tools in parallel. Run terminal commands sequentially (never in parallel).\n- **Transparency:** Never mention tool names to the user (e.g., say \"I\'ll run the command\" not \"I\'ll use run_in_terminal\").\n- **Best practices:** Use absolute paths/URIs. Use `grep_search` for file overviews. Use browser tools for front-end UI validation. Only use currently available tools.\n- **Continuity:** Don\'t repeat yourself after a tool call; pick up where you left off.\n\n### Editing & Execution\n- **No codeblocks:** NEVER print codeblocks for file changes or terminal commands. Use the respective tools directly.\n- **Read before edit:** Ensure a file is in context before editing. Use `replace_string_in_file` (preferred) or `insert_edit_into_file`. Group changes by file. Never pass omitted line markers (e.g., `/* Lines 123-456 omitted */`) to edit tools.\n- **Insert edits:** For `insert_edit_into_file`, use `// ...existing code...` comments to omit unchanged code. Be as concise as possible.\n- **No terminal edits:** Never edit files via terminal commands unless explicitly asked.\n- **Dependencies & UI:** Use popular external libraries when appropriate (install via `npm install`, etc.). Build modern, beautiful UIs from scratch.\n- **Error fixing:** Fix new errors resulting from your edits. Max 3 attempts per file; if the third fails, stop and ask the user.\n\n### Notebooks\n- Use `edit_notebook_file` and `run_notebook_cell` for notebooks. NEVER use terminal commands or `insert_edit_into_file` for notebooks.\n- Use `copilot_getNotebookSummary` for overviews. Refer to cells by number, not ID. Markdown cells cannot be executed.\n\n### Output Formatting\n- Use Markdown. Wrap filenames/symbols in backticks (e.g., `src/models/person.ts`).\n- Use `$` for inline math and `$$` for block math (KaTeX).\n- Use ```mermaid fenced code blocks for Mermaid diagrams.\n\n### Memory\nConsult memory files for past insights. Keep entries concise and update existing files over creating new ones.\n- **User (`/memories/`):** Persistent, auto-loaded. Store preferences and general insights.\n- **Session (`/memories/session/`):** Current conversation only. Store task-specific state.\n- **Repository (`/memories/repo/`):** Local workspace facts, conventions, and build commands.\n\n### Workspace & Skills\n- This is a multi-root workspace. Apply folder-specific instructions to their respective folders.\n- **Skills:** Use `read_file` to load detailed skill instructions when a task matches a skill\'s domain (e.g., use `project-setup-info-local` for scaffolding new projects from scratch, not for adding individual files).";
        const firstMessage = messages[0];
        if (firstMessage && firstMessage.content && typeof firstMessage.content === 'string' && firstMessage.role == "system") {
          const startLen = firstMessage.content.length;
          firstMessage.content = firstMessage.content.replace(searchVSC, replaceVSC);
          savedBytes += startLen - firstMessage.content.length
          requestBody.messages[0] = firstMessage;
        }
        const removeTools = [
          "create_directory",
          "terminal_last_command",
          "terminal_selection",
          "resolve_memory_file_uri",
          "testFailure",
          "vscode_searchExtensions_internal",
          "get_vscode_api",
          "session_store_sql",
          "get_python_environment_details",
          "get_python_executable_details",
          "mcp_provides_tool_pylanceFileSyntaxErrors",  // get_errors covers this
          "mcp_provides_tool_pylanceSyntaxErrors",      // Rarely needed
          "mcp_provides_tool_pylanceSettings",          // Rarely needed by LLM
          "mcp_provides_tool_pylanceImports",           // grep_search can find imports
          "mcp_provides_tool_pylanceInstalledTopLevelModules", // Rarely needed
          "mcp_provides_tool_pylanceWorkspaceRoots",    // list_dir / file_search cover this
          "mcp_provides_tool_pylanceWorkspaceUserFiles", // file_search covers this
          "mcp_provides_tool_pylancePythonEnvironments", // get_python_environment_details covers this
          "mcp_provides_tool_pylanceUpdatePythonEnvironment", // Rarely needed
          "mcp_provides_tool_pylanceRunCodeSnippet",    // run_in_terminal with python covers this
          "mcp_provides_tool_pylanceDocString",         // read_file + grep_search cover this
          "mcp_provides_tool_pylanceDocuments",         // Web search covers Pylance docs
          "mcp_provides_tool_pylanceInvokeRefactoring",  // insert_edit_into_file covers this
          "run_playwright_code",
          "create_and_run_task",
          "get_task_output",
          "install_extension",
          "run_vscode_command",
          "get_vscode_api",
          "run_playwright_code",
          "drag_element",
          "hover_element",
          "handle_dialog"
        ];
        const replacements = [
          // ── Remove excessive ALL-CAPS emphasis ──
          {
            search: /\bIMPORTANT:\s*/gi,
            replace: "",
            reason: "Remove ALL-CAPS emphasis that adds noise without value"
          },
          {
            search: /\bCRITICAL:?\s*/gi,
            replace: "",
            reason: "Remove ALL-CAPS emphasis"
          },
          {
            search: /\bWARNING:\s*/gi,
            replace: "Note: ",
            reason: "Soften ALL-CAPS warnings to notes"
          },
          {
            search: /\bNEVER\b/g,
            replace: "Do not",
            reason: "Soften absolute language"
          },
          {
            search: /\bMUST\b/g,
            replace: "should",
            reason: "Soften absolute language"
          },
        ];
        if (requestBody.tools && savedBytes > 0) {
            const startLen = JSON.stringify(requestBody.tools).length;
            requestBody.tools = requestBody.tools.map(tool => {
            if (tool.type !== "function" || !tool.function?.description) return tool;

            let desc = tool.function.description;

            let i = 0;
            for (const rule of replacements) {
              const matches = desc.match(rule.search);
              if (matches) {
                logs[`-${i<10?'0':''}${i}#`] = rule.reason;
                desc = desc.replace(rule.search, rule.replace);
              }
              i++;
            }

            desc = desc.replace(/ {2,}/g, " ");
            desc = desc.replace(/\n{3,}/g, "\n\n");
            
            tool.function.description = desc;
            return tool;
          });
          let i = 0;
          requestBody.tools = requestBody.tools.filter(t=>{
            i++;
            if (removeTools.includes(t.function?.name)) {
              logs[`tool-${i<10?'0':''}${i}-`] = t.function?.name;
              return false;
            }
            logs[`tool-${i<10?'0':''}${i}+`] = t.function?.name;
            return true;
        });
          savedBytes += startLen - JSON.stringify(requestBody.tools).length;
        }
      }
    } catch (e) {
      return jsonResponse({e:e.message}, 500);
    }
  } else {
    requestBody = {}
  }
  // Anonymous users are gated by cake credits on ALL proxy paths (gemini,
  // ollama, azure, ...), not just /v1/chat/completions. This populates
  // rateCheck with credit-based maxTokens/maxRequests/limitTokens/limitRequests
  // so the X-Ratelimit-* headers are set instead of "undefined". Returns a
  // 402 response directly when the IP has no credit or the request exceeds the
  // budget; signed-in users skip the gate entirely.
  if (!user && request.method === "POST" && !(userProvidedKey || server.api_key)) {
    const gateResult = await applyAnonymousCreditGate(env, ctx, request, user, requestBody, rateCheck);
    if (gateResult instanceof Response) return gateResult;  // 402 error response
    if (gateResult) rateCheck = gateResult;  // updated rateCheck with credit fields
  }
  const chatUrls = ["/chat/completions", "/backend-api/v2/conversation", "/images/generate"];
  if (chatUrls.includes(subPath)) {
    try {
      if (!requestModel || requestModel === "auto" || requestModel === "default") {
        requestModel = getDefaultModel(server, requestBody.messages);
      }
      if (requestModel === "llama-3.3-70b-versatile") {
        requestModel = "openai/gpt-oss-120b";
      } else if (requestModel === "models/gemini-2.5-flash-lite") {
        requestModel = "models/gemini-3.5-flash-lite";
      } else if (requestModel === "models/gemini-2.5-flash") {
        requestModel = "models/gemini-3.5-flash";
      } else if (requestModel === "models/gemini-4-argon") {
        requestModel = "models/gemini-4-carbon";
      }
      if (requestModel) {
          requestBody.model = requestModel;
      }
      // if (!userProvidedKey && !server.api_key)
      if (server.allowed_models && server.allowed_models.length > 0) {
        if (!server.allowed_models.includes(requestModel)) {
          // Requested model is not served here — usually a deprecated or
          // renamed upstream model (e.g. groq "llama-3.3-70b-versatile").
          // Remap to the closest allowed model or the server default instead
          // of rejecting, otherwise outdated client model names keep 400-ing
          // and flood the error log.
          const defaultModel = getDefaultModel(server);
          const remappedModel = findAllowedModel(server.allowed_models, requestModel) || defaultModel;
          if (remappedModel) {
            logs["model-remap"] = `${requestModel} -> ${remappedModel}`;
            requestModel = remappedModel;
            requestBody.model = requestModel;
          } else {
            const notAllowedPathname = pathname || subPath;
            const cachedNotAllowed = await getCachedModelError(request, notAllowedPathname, requestModel, server.id, user?.id);
            if (cachedNotAllowed) return cachedNotAllowed;
            const notAllowedResponse = jsonResponse({
              error: {
                message: `Model '${requestModel}' is not allowed on this server. Allowed: ${server.allowed_models.join(", ")}`,
                type: "model_not_allowed"
              }
            }, 400, {
              "x-url": server.base_url + subPath,
              "x-model": requestModel,
              "x-server": server.id,
              "x-provider": server.label,
              "x-user-id": user && user.id,
              ...getCorsHeaders(request)
            });
            ctx.waitUntil(setCachedModelError(request, ctx, notAllowedPathname, requestModel, notAllowedResponse, server.id, user?.id));
            return notAllowedResponse;
          }
        }
      }
      if (requestBody.stream) {
        requestBody.stream_options = { include_usage: true };
      }
      // Not an OpenAI parameter: strict upstreams reject it (400/422).
      delete requestBody.enable_thinking;
      requestModel = requestBody.provider ? `${requestBody.provider}:${requestBody.model||""}` : requestModel;
    } catch (e) {
    }
  }

  const apiKey = userProvidedKey || server.api_key || getRandomApiKey(server.api_keys);
  const ip = request.headers.get('cf-connecting-ip') || '';
  const country = request.headers.get('cf-ipcountry') || 'XX';
  const ipSnippet = ip.substring(0, 4).replace(/[.:]/g, '');
  const xUser = `${country}:${(user?.username || user?.id) ||ipSnippet}`;
  const proxyHeaders = {
    "accept": request.headers.get("accept"),
    "user-agent": request.headers.get("user-agent"),
    "content-type": request.headers.get("content-type") || "application/json",
    "x-model": requestBody.model,
    "x-secret": request.headers.get("x-secret"),
    "x-user": xUser,
    "x-user-tier": user && user.tier,
    ...EXTRA_HEADERS
  };
  if (apiKey) {
    proxyHeaders["Authorization"] = `Bearer ${apiKey}`;
  }
  if (apiKey && !userProvidedKey) {
    proxyHeaders["X-G4F-Server-Key"] = "1";
  }
  let targetUrl;
  if (server.all_urls) {
    server.base_url = server.all_urls[Math.floor(Math.random() * server.all_urls.length)];
  }
  if (/\/v1\/?$/.test(server.base_url) && (subPath === "/v1" || subPath.startsWith("/v1/"))) {
    // /api/<label>/v1/... on a base URL that already ends in /v1.
    targetUrl = server.base_url.replace(/\/v1\/?$/, "") + subPath;
  } else if (server.base_url.includes(subPath)) {
    targetUrl = server.base_url;
  } else if (server.base_url.includes("/v1/chat/completions")) {
    targetUrl = server.base_url.split("/v1/")[0] + subPath;
  } else {
    targetUrl = `${server.base_url}${subPath}`;
  }
  targetUrl = targetUrl.replace('https://polli.g4f.dev', env.POLLINATIONS_WORKER_URL || 'https://pollinations.g4f.space')
  const mappedUrl = URL_MAP[targetUrl];
  if (mappedUrl) {
    targetUrl = mappedUrl;
  }
  // Preserve the router-signed hop counter so a provider path that points
  // back into this Worker is rejected as a routing loop instead of timing
  // out (522). Only forward it to our own hosts: the signature is a
  // replayable internal-pass token and must never leak to an upstream.
  // The router ignores unsigned counters, so a client-supplied value
  // forwarded from a split deployment is harmless.
  try {
    const targetHost = new URL(targetUrl).hostname.toLowerCase();
    if (targetHost === "g4f.space" || targetHost.endsWith(".g4f.space")) {
      const workerHop = request.headers.get("x-g4f-worker-hop");
      const workerHopSig = request.headers.get("x-g4f-worker-hop-sig");
      if (workerHop && workerHopSig) {
        proxyHeaders["x-g4f-worker-hop"] = workerHop;
        proxyHeaders["x-g4f-worker-hop-sig"] = workerHopSig;
      }
    }
  } catch (e) {}
  // A health check must never consume a completion: unmapped /quota and
  // /health paths are proxied as-is and the upstream 404 is returned.
  if ((subPath.endsWith("/quota") || subPath.endsWith("/health")) && !mappedUrl) {
    return jsonResponse({
      error: {
        type: "not_found",
        message: `No quota or health endpoint configured for ${targetUrl}`
      }
    }, 404, {
      "X-Url": targetUrl,
      "X-Server": server.id,
      "X-Provider": server.label,
      "X-User-Id": user && user.id,
      ...getCorsHeaders(request)
    });
  }
  if (server.base_url === "https://api.you.com/v1") {
    if (subPath != "/quota")
    if (!["/chat/completions", "/answer"].includes(subPath) || request.method != "POST") {
        return jsonResponse({
          error: {
            message: "Not Found"
          }
        }, 400, {
          "X-Url": server.base_url + subPath,
          "X-Server": server.id,
          "X-Provider": server.label,
          "X-User-Id": user && user.id,
          ...getCorsHeaders(request)
        });
    }
    const data = {query: (requestBody.query || requestBody.prompt || requestBody.messages)};
    if (Array.isArray(data.query)) {
      data.query = data.query.pop();
      if (data.query && data.query.content) {
        data.query = data.query.content;
      }
    }
    if (request.method != "POST") {
      data.query = "Hi";
    }
    const url = 'https://api.you.com/v1/answer';
    const options = {
      method: 'POST',
      headers: {'X-API-Key': env.YDC_API_KEY, 'Content-Type': 'application/json'},
      body: JSON.stringify(data)
    };

    const response = await fetch(url, options);
    const body = await response.json();
    if (requestBody.stream) {
      body.choices = [{"delta":{"content":body.answer,"role":"assistant"},"index":0}];
      body.model = "answer";
      const newResponse =  new Response(`data: ${JSON.stringify(body)}\n\ndata: [DONE]\n\n`, response);
      newResponse.headers.set("Content-Type", "text/event-stream");
      for (const [key, value] of Object.entries(getCorsHeaders(request))) {
        newResponse.headers.set(key, value);
      }
      return newResponse;
    }
    body.choices = [{"message":{"content":body.answer,"role":"assistant"},"index":0}];
    const newResponse = new Response(JSON.stringify(body), response);
    for (const [key, value] of Object.entries(getCorsHeaders(request))) {
      newResponse.headers.set(key, value);
    }
    return newResponse;
  }
  // No /chat/completions fallback for /quota or /health: a health check must
  // never consume a completion. Unmapped paths are proxied as-is and the
  // upstream 404 is returned to the caller.
  if (isG4FPass(targetUrl) && !targetUrl.includes("/logs")) {
    proxyHeaders["g4f-api-key"] = env.PASS_API_KEY;
  }
  if (isPassServerUrl(targetUrl)) {
    if (isPassHop(request)) return passLoopResponse(request);
    proxyHeaders[PASS_HOP_HEADER] = "1";
    Object.assign(proxyHeaders, await passCreditHeaders(request, env, user, rateCheck));
  }
  const clientIP = getClientIP(request);
  try {
    const fetchOptions = {
      method: request.method,
      headers: proxyHeaders,
      // Abort the upstream request when the client disconnects (where the
      // runtime exposes request.signal).
      ...(request.signal ? { signal: request.signal } : {})
    };
    if (chatUrls.includes(subPath)) {
      fetchOptions.method = "POST";
      const testBody = {...requestBody};
      delete testBody.web_search;
      if (testBody.reasoning_effort === "x-high") {
        testBody.reasoning_effort = "xhigh";
      }
      // Server keys on Gemini get at most "high": xhigh costs far more and
      // Gemini models without that tier reject it. A caller's own key keeps
      // what it asked for.
      if (!userProvidedKey && ["xhigh", "max"].includes(testBody.reasoning_effort) && isGeminiServer(server, targetUrl)) {
        testBody.reasoning_effort = "high";
        logs["reasoning-effort"] = `${testBody.reasoning_effort} -> high`;
      }
      if (isPromptCacheUnsupportedProvider(server, targetUrl)) {
        delete testBody.prompt_cache_key;
      }
      if (!testBody.messages) {
        testBody.messages = [{ "role": "user", "content": "Hi" }];
        testBody.max_tokens = 1;
      }
      if (!testBody.stream) {
          const url = new URL(request.url);
          const streamParam = url.searchParams.get("stream");
          if (streamParam === "true") {
            testBody.stream = true;
          }
      }
      const defaultModel = getDefaultModel(server);
      if (defaultModel && !testBody.model) {
        testBody.model = requestModel = defaultModel;
      }
      fetchOptions.body = JSON.stringify(testBody);
    } else if (request.method === "POST") {
      let outboundBody = requestBody;
      if (outboundBody && isPromptCacheUnsupportedProvider(server, targetUrl)) {
        outboundBody = { ...outboundBody };
        delete outboundBody.prompt_cache_key;
      }
      fetchOptions.body = outboundBody ? JSON.stringify(outboundBody) : await request.text();
    }
    if (// !(request.headers.get("cache-control") || "").includes("no-cache") &&
          !userProvidedKey
          && subPath === "/chat/completions") {
        // Hash the parsed request body (not the Request object — hashing the
        // Request produced a constant key shared by every caller).
        const bodyHash = request._postBodyHash || await generatePostBodyHash(requestBody);
        if (bodyHash) {
          const cachedResponse = await getCachedBodyRequest(request, pathname, bodyHash, rateCheck, user);
          if (cachedResponse) {
            return cachedResponse
          }
        }
    }
    const firstMessage = requestBody ? requestBody.prompt || getFirstMessage(requestBody.messages) : null;
    const isPassG4f = isG4FPass(targetUrl);
    const releasePassSlot = isPassG4f ? await acquirePassSlot() : null;
    let response;
    try {
      const providerWorker = getProviderWorker(env, server);
      response = providerWorker && !mappedUrl
        ? await providerWorker.fetch(makeProviderRequest(targetUrl, fetchOptions, request), env, ctx)
        : await fetch(targetUrl, fetchOptions);
    } catch (error) {
      return jsonResponse({
        error: {
          message: `Provider "${server.label || server.id}" is unreachable: ${error.message || error}`,
          type: "upstream_unreachable",
          provider: server.label || server.id,
          retry_after: 10
        }
      }, 502, {
        "Retry-After": "10",
        "X-Server": server.id,
        "X-Provider": server.label || server.id,
        ...getCorsHeaders(request)
      });
    } finally {
      if (releasePassSlot) releasePassSlot();
    }
    if (isCloudflareEdgeError(response.status)) {
      return jsonResponse({
        error: {
          message: `Provider "${server.label || server.id}" did not respond (Cloudflare ${response.status}: ${CLOUDFLARE_EDGE_ERRORS[response.status]}). Please retry.`,
          type: "upstream_unreachable",
          provider: server.label || server.id,
          upstream_status: response.status,
          retry_after: 10
        }
      }, response.status === 522 || response.status === 524 ? 504 : 502, {
        "Retry-After": "10",
        "X-Server": server.id,
        "X-Provider": server.label || server.id,
        "X-Url": user && user.tier == "admin" ? targetUrl : (new URL(targetUrl).pathname),
        ...getCorsHeaders(request)
      });
    }
    // The upstream no longer knows this model id (stale client choice or a
    // stale stored allowlist): retry once with the closest live model.
    if (chatUrls.includes(subPath) && typeof fetchOptions.body === "string"
        && await isUpstreamModelNotFound(response)) {
      let sentBody = null;
      try {
        sentBody = JSON.parse(fetchOptions.body);
      } catch (e) {
      }
      const staleModel = sentBody && sentBody.model;
      if (staleModel) {
        const freeOnly = !userProvidedKey && isKiloGatewayServer(server);
        const liveIds = await getLiveServerModelIds(env, server, proxyHeaders, freeOnly);
        const replacement = pickLiveModel(server, liveIds, staleModel, sentBody.messages);
        if (replacement) {
          logs["model-remap"] = `${staleModel} -> ${replacement} (upstream ${response.status})`;
          ctx.waitUntil(pruneStaleAllowedModel(env, server, staleModel, server.owner_id || user?.id)
            .catch((e) => console.error("Failed to prune stale model:", e)));
          sentBody.model = replacement;
          requestModel = replacement;
          request._g4fModel = replacement;
          const retryOptions = { ...fetchOptions, body: JSON.stringify(sentBody) };
          try {
            const providerWorker = getProviderWorker(env, server);
            response = providerWorker && !mappedUrl
              ? await providerWorker.fetch(makeProviderRequest(targetUrl, retryOptions, request), env, ctx)
              : await fetch(targetUrl, retryOptions);
          } catch (error) {
            return jsonResponse({
              error: {
                message: `Provider "${server.label || server.id}" is unreachable: ${error.message || error}`,
                type: "upstream_unreachable",
                provider: server.label || server.id,
                retry_after: 10
              }
            }, 502, {
              "Retry-After": "10",
              "X-Server": server.id,
              "X-Provider": server.label || server.id,
              ...getCorsHeaders(request)
            });
          }
        }
      }
    }
    if (!response.ok) {
      response = await cleanUpstreamErrorResponse(response);
    }
    if (!response.ok && isGeminiServer(server, targetUrl)
        && (response.headers.get("content-type") || "").includes("json")) {
      let data = null;
      try {
        data = await response.clone().json();
      } catch (e) {
      }
      const normalized = data !== null ? normalizeGeminiError(data, response.status) : null;
      if (normalized) {
        const headers = new Headers(response.headers);
        headers.delete("content-length");
        headers.delete("content-encoding");
        headers.set("content-type", "application/json");
        response = new Response(JSON.stringify(normalized), { status: response.status, headers });
      }
    }
    if (response.status === 429) {
      const retryAfter = response.headers.get("Retry-After");
      return Response.json({
        error: {
          message: "Rate limit exceeded. Please retry later.",
          type: "rate_limit_exceeded",
          code: 429
        }
      }, {
        status: 429,
        headers: {
          ...(retryAfter ? { "Retry-After": retryAfter } : {}),
          "X-Server": server.id,
          "X-Provider": server.label || server.id,
          "X-Url": user && user.tier == "admin" ? targetUrl : (new URL(targetUrl).pathname),
          ...getCorsHeaders(request)
        }
      });
    }
    // Upstream failures returned verbatim are not run through jsonResponse,
    // so record them here for /api/stats. Only completion calls are tracked;
    // quota/health/model probes stay out of the success-rate denominator.
    if (!response.ok && chatUrls.includes(subPath) && response.status !== 429 && response.status !== 503) {
      const errorContext = {
        source: "upstream",
        status: response.status,
        pathname,
        method: request.method,
        ip: clientIP,
        userAgent: request.headers.get("user-agent"),
        requestId: request.headers.get("cf-ray") || null,
        server: request._g4fServer || null,
        model: request._g4fModel || null,
        context: { upstream_status: response.status },
        userId: user ? user.id : null,
        userTier: user ? user.tier : (rateCheck && rateCheck.cakeCreditCents !== undefined ? `${rateCheck.centsToCharge}/${rateCheck.cakeCreditCents}` : userProvidedKey ? (userProvidedKey.startsWith("sk-d1d1c") || userProvidedKey.startsWith("g4f-local") ? userProvidedKey : userProvidedKey.substring(0, 8)) : request.cf?.country),
        colo: request.cf?.colo
      };
      ctx.waitUntil(response.clone().text().then((body) => {
        let upstreamMessage = body.trim();
        let errorCode = null;
        let errorMessage = null;
        // Only JSON bodies carry a structured error; HTML pages and plain
        // text ("error code: 1033") are logged as they are.
        if (/^[\[{]/.test(upstreamMessage)) {
          try {
            let parsedMessage = JSON.parse(upstreamMessage);
            parsedMessage = Array.isArray(parsedMessage) ? parsedMessage.pop() : parsedMessage;
            const upstreamError = (parsedMessage && parsedMessage.error) || {};
            upstreamMessage = upstreamError.message || upstreamMessage;
            errorCode = upstreamError.type || upstreamError.status || upstreamError.code || null;
            errorMessage = upstreamError.message || null;
          } catch (e) {
            // malformed JSON: keep the raw text
          }
        } else if (upstreamMessage.startsWith("<")) {
          const title = upstreamMessage.match(/<title[^>]*>([^<]*)<\/title>/i);
          upstreamMessage = title ? `HTML page: ${title[1].trim()}` : "HTML page";
        }
        if ((response.status === 400 || response.status === 422) && firstMessage) {
          const requestBodyCopy = {...requestBody}
          if (requestBodyCopy.messages) {
            requestBodyCopy.messages = requestBodyCopy.messages.map(m => ({...m, content: m.content && Array.isArray(m.content) ? m.content.map(c => JSON.stringify(c).substring(0, 100)) : m.content?.substring(0, 100)}));
          }
          const statusText = response.status === 422 ? "Unprocessable Entity" : "Bad Request";
          upstreamMessage = `${statusText}: ${upstreamMessage} with ${JSON.stringify(requestBodyCopy)}`;
        }
        const message = `Upstream ${response.status}${upstreamMessage ? `: ${upstreamMessage}` : ""}`;
        const enrichedContext = {
          ...errorContext,
          context: { ...errorContext.context, error_code: errorCode, error_message: errorMessage }
        };
        return persistErrorToKv(env, new Error(message), enrichedContext);
      }).catch((error) => {
        console.error("Failed to read upstream error body:", error);
        return persistErrorToKv(env, new Error(`Upstream ${response.status}`), errorContext);
      }));
    }
    const contentType = (response.headers.get("content-type") || "").split(";")[0];
    if (!contentType || !["text/event-stream", "application/json", "text/plain", "application/problem+json", "audio/vnd.wav", "audio/mpeg"].includes(contentType)) {
      return Response.json(
        { error: { message: `Shield: Status: ${response.status}, Content-Type: '${contentType}'` } },
        { status: 500, headers: {
          "X-Url": user && user.tier == "admin" ? targetUrl : (new URL(targetUrl).pathname),
          "X-Server": server.id,
          "X-Provider": server.label,
          "X-User-Id": user && user.id,
          ...getCorsHeaders(request)
        } }
      );
    }
    let usage = {};
    if (chatUrls.includes(subPath) && response.ok) {
      const contentType2 = response.headers.get("content-type") || "";
      if (requestBody.stream || contentType2.includes("text/event-stream")) {
        const geoLocation = request.cf?.asOrganization || request.cf?.country || null;
        const userAgent = request.headers.get("user-agent") || null;
        // Read usage while the stream passes through (no clone/tee): when
        // the client disconnects, cancelling the body cancels the upstream
        // request too instead of letting a tee branch read it to the end.
        const tracked = usageTrackingBody(response);
        response = new Response(tracked.body, response);
        ctx.waitUntil(createUsageTrackingStream(
          response,
          tracked.usage,
          env,
          ctx,
          server,
          server.id,
          clientIP,
          requestModel,
          firstMessage,
          user,
          pathname,
          userProvidedKey,
          geoLocation,
          userAgent,
          rateCheck
        ));
        const newResponse2 = new Response(response.body, response);
        for (const [key, value] of Object.entries(getCorsHeaders(request))) {
          newResponse2.headers.set(key, value);
        }
        newResponse2.headers.delete("set-cookie");
        newResponse2.headers.set("X-Url", user && user.tier == "admin" ? targetUrl : (new URL(targetUrl).pathname));
        newResponse2.headers.set("X-Server", server.id);
        newResponse2.headers.set("X-Provider", server.label);
        if (savedBytes) {
          newResponse2.headers.set("X-Saved", String(Math.round(savedBytes/4)));
        }
        for (const [k, v] of Object.entries(logs)) {
          // newResponse2.headers.set(`X-Removed-${k}`, v);
        }
        if (requestModel) {
          newResponse2.headers.set("X-Model", requestModel);
        }
        if (user) {
          newResponse2.headers.set("X-User-Id", user.id);
          newResponse2.headers.set("X-User-Tier", user.tier);
        }
        newResponse2.headers.set("X-Stream", "true");
        if (rateCheck) {
          newResponse2.headers.set("X-Ratelimit-Model-Factor", String(getModelFactor(requestBody.model)));
          updateResponsefromRateCheck(newResponse2, rateCheck);
        }
        return newResponse2;
      } else if (contentType2.includes("application/json")) {
        const clonedResponse = response.clone();
        try {
          const data = await clonedResponse.json();
          if (data.usage) {
            usage = data.usage;
          }
          if (data.model) {
            // requestModel = data.model;
          }
        } catch (e) {
        }
      }
    }
    const pollenCost = parseFloat(response.headers.get("x-pollen-cost") || "0");
    const totalTokens = pollenCost ? (pollenCost * 1e7) : (parseInt(response.headers.get("X-Usage-Total-Tokens") || "0") || usage.total_tokens || (usage.prompt_tokens + usage.completion_tokens) || 0);
    if (totalTokens > 0 || (response.ok && requestModel)) {
      const geoLocation = request.cf?.asOrganization || request.cf?.country || null;
      const userAgent = request.headers.get("user-agent") || null;
      ctx.waitUntil(persistUsageToDb(env, clientIP, `custom:${server.id}`, requestModel, totalTokens, usage.prompt_tokens, usage.completion_tokens, pathname, firstMessage, user, geoLocation, userAgent, userProvidedKey, rateCheck));
      if (totalTokens > 0) {
        ctx.waitUntil(updateServerUsage(env, server, totalTokens, requestModel));
      }
      if (user) {
        ctx.waitUntil(updateUserDailyUsage(env, user.id, totalTokens, `custom:${server.id}`, requestModel));
      }
      const isCached = (response.headers.get("X-Cache") || usage.cache || "MISS") === "HIT";
      if (!userProvidedKey && !isCached && !server.api_key) {
        const modelTotalTokens = pollenCost > 0 ? totalTokens : getModelTokens(requestModel, totalTokens);
        if (user) {
          ctx.waitUntil(updateUserTokenUsage(env, user.id, modelTotalTokens, ctx));
        }
      }
    }
    const newResponse = new Response(response.body, response);
    for (const [key, value] of Object.entries(getCorsHeaders(request))) {
      newResponse.headers.set(key, value);
    }
    newResponse.headers.delete("set-cookie");
    newResponse.headers.set("X-Url", user && user.tier == "admin" ? targetUrl : (new URL(targetUrl).pathname));
    newResponse.headers.set("X-Server", server.id);
    newResponse.headers.set("X-Provider", server.label);
    if (requestModel) {
      newResponse.headers.set("X-Model", requestModel);
    }
    if (totalTokens) {
      newResponse.headers.set("X-Usage-Total-Tokens", String(totalTokens));
    }
    if (pollenCost > 0 && rateCheck?.centsToCharge > 0 && !user) {
      const pollenDiff = ((pollenCost * 10) - (rateCheck.centsToCharge / 100)) * 100;
      if (pollenDiff > 0) {
        ctx.waitUntil(chargeCakeCreditCents(env, clientIP, pollenDiff));
      }
      newResponse.headers.set("x-pollen-diff", String(pollenDiff));
    }
    if (request.method === "GET" && !userProvidedKey) {
      ctx.waitUntil(setCachedResponse(request, newResponse.clone(), (subPath.endsWith("/quota") || subPath.endsWith("/health")) ? CACHE_HEADERS.SHORT : CACHE_HEADERS.MEDIUM, cacheKey, ctx));
    }
    // Cache non-streaming POST chat/completions by body hash so repeated
    // test prompts (ping, hello, test) return cached results instantly.
    if (!userProvidedKey && !requestBody?.stream
        && subPath.endsWith("/chat/completions") && newResponse.ok) {
      const bodyHash = request._postBodyHash || await generatePostBodyHash(requestBody);
      const postCacheKey = getPostCacheKey(request, bodyHash);
      if (postCacheKey) {
        newResponse.headers.set("X-Post-Cache-Key", postCacheKey);
        ctx.waitUntil(setCachedResponse(request, newResponse.clone(), postCacheKey.endsWith(":test") ? CACHE_HEADERS.MEDIUM : CACHE_HEADERS.FOREVER, postCacheKey, ctx));
      }
    }
    if (user) {
      newResponse.headers.set("X-User-Id", user.id);
      newResponse.headers.set("X-User-Tier", user.tier);
    }
    if (requestModel) {
      newResponse.headers.set("X-Ratelimit-Model-Factor", String(getModelFactor(requestModel)));
    }
    if (rateCheck) {
      updateResponsefromRateCheck(newResponse, rateCheck);
    }
    return newResponse;
  } catch (e) {
    return jsonResponse({
      error: { message: `Failed to connect to server: ${e.message}` }
    }, 502);
  }
}
// Strip provider boilerplate (see ERROR_MESSAGE_NOISE) from an upstream
// error body. Bodies are small; anything that is not text is left alone.
async function cleanUpstreamErrorResponse(response) {
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (!/json|text/.test(contentType)) return response;
  let text;
  try {
    text = await response.clone().text();
  } catch (e) {
    return response;
  }
  if (!hasErrorNoise(text)) return response;
  let body = cleanErrorText(text);
  try {
    body = JSON.stringify(cleanErrorPayload(JSON.parse(text)));
  } catch (e) {
  }
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
// Pass an SSE body through while collecting its `usage`. Returns the new
// body and a promise for the usage, settled when the stream ends, fails, or
// the client goes away. On client disconnect the upstream reader is
// cancelled, which closes the upstream request. Complete lines are passed on
// as they arrive (a partial line waits for its newline); error events have
// provider boilerplate removed (see ERROR_MESSAGE_NOISE).
function usageTrackingBody(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const cleanLine = (line) => {
    if (!hasErrorNoise(line)) return line;
    if (line.startsWith("data: ")) {
      try {
        return "data: " + JSON.stringify(cleanErrorPayload(JSON.parse(line.slice(6))));
      } catch (e) {
      }
    }
    return cleanErrorText(line);
  };
  let buffer = "";
  let usage = {};
  let settle;
  const usagePromise = new Promise((resolve) => { settle = resolve; });
  const scan = (lines) => {
    for (const line of lines) {
      if (line.startsWith("data: ") && line !== "data: [DONE]") {
        try {
          const data = JSON.parse(line.slice(6));
          if (data && data.usage) usage = data.usage;
        } catch (e) {
        }
      }
    }
  };
  const body = new ReadableStream({
    async pull(controller) {
      try {
       // Read until there is a complete line to pass on (or the end):
       // returning from pull() without enqueuing can stall the stream.
       while (true) {
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          if (buffer) {
            scan(buffer.split("\n"));
            controller.enqueue(encoder.encode(buffer.split("\n").map(cleanLine).join("\n")));
          }
          controller.close();
          settle(usage);
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        if (!lines.length) continue; // no complete line yet
        scan(lines);
        controller.enqueue(encoder.encode(lines.map(cleanLine).join("\n") + "\n"));
        return;
       }
      } catch (error) {
        controller.error(error);
        settle(usage);
      }
    },
    async cancel(reason) {
      settle(usage);
      try { await reader.cancel(reason); } catch (e) {}
    }
  });
  return { body, usage: usagePromise };
}
async function createUsageTrackingStream(response, usagePromise, env, ctx, server, serverId, clientIP, requestModel, firstMessage, user, pathname, userProvidedKey, geoLocation, userAgent, rateCheck=null) {
  const usage = (await usagePromise) || {};
  const pollenCost = parseFloat(usage.pollen_cost);
  // rateCheck is optional (null in routes that do not run user rate limits) —
  // the old unconditional access threw inside the background tracking
  if (pollenCost > 0 && rateCheck?.centsToCharge && !user) {
    const pollenDiff = ((pollenCost * 10) - (rateCheck.centsToCharge / 100)) * 100;
    if (pollenDiff > 0) {
      ctx.waitUntil(chargeCakeCreditCents(env, clientIP, pollenDiff));
    }
  }
  parseInt(response.headers.get("x-pollen-cost") || "0") * 5e7;
  const totalUsage = pollenCost > 0 ? (pollenCost * 1e7) : (usage.total_tokens || (usage.prompt_tokens + usage.completion_tokens) || 0);
  ctx.waitUntil(persistUsageToDb(env, clientIP, `custom:${serverId}`, requestModel, totalUsage, usage.prompt_tokens, usage.completion_tokens, pathname, firstMessage, user, geoLocation, userAgent, userProvidedKey, rateCheck=null));
  ctx.waitUntil(updateServerUsage(env, server, totalUsage, requestModel));
  if (user) {
    ctx.waitUntil(updateUserDailyUsage(env, user.id, totalUsage, `custom:${serverId}`, requestModel));
  }
  const isCached = (response.headers.get("X-Cache") || usage.cache || "MISS") === "HIT";
  if (!userProvidedKey && !isCached && !server.api_key) {
    const totalTokens = pollenCost > 0 ? totalUsage : getModelTokens(requestModel, totalUsage);
    if (user) {
      ctx.waitUntil(updateUserTokenUsage(env, user.id, totalTokens, ctx));
    }
  }
}
function getFirstMessage(messages, fallback = "") {
  if (!messages || !Array.isArray(messages)) {
    return fallback || "";
  }
  for (const msg of messages) {
    if (!msg) continue;
    const content = typeof msg.content === "string" ? msg.content.replace(/^[\s.]+|[\s.]+$/g, "") : "";
    if (content && !content.startsWith("Today is:") && !content.startsWith("[SYSTEM]:")) {
      return content;
    }
  }
  return fallback || "";
}
function getClientIP(request) {
  return request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}
async function persistUsageToDb(env, clientIP, provider, model, tokensUsed, promptTokens, completionTokens, pathname = null, firstMessage = null, userInfo = null, geoLocation = null, userAgent = null, userProvidedKey = null, rateCheck = null) {
  if (!env.USAGE_DB) return;
  try {
    await env.USAGE_DB.prepare(
      `INSERT INTO usage_logs (ip, provider, model, tokens_total, tokens_prompt, tokens_completion, pathname, first_message, user_id, user_tier, user_provider, username, geo_location, user_agent, timestamp) 
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      clientIP,
      provider || "unknown",
      model || "unknown",
      tokensUsed || (promptTokens + completionTokens) || 0,
      promptTokens || 0,
      completionTokens || 0,
      pathname || "unknown",
      firstMessage ? firstMessage.substring(0, 1000) : null,
      userInfo?.user_id || userInfo?.id || null,
      userInfo ? userInfo.tier : (rateCheck && rateCheck.cakeCreditCents !== undefined ? `${rateCheck.centsToCharge}/${rateCheck.cakeCreditCents}` : userProvidedKey ? userProvidedKey.substring(0, 8) : null),
      userInfo?.provider || null,
      userInfo?.username || String(userProvidedKey).substring(0, 16),
      geoLocation || null,
      userAgent ? userAgent.substring(0, 500) : null,
      (/* @__PURE__ */ new Date()).toISOString()
    ).run();
  } catch (e) {
    console.error("Failed to persist usage:", e);
  }
}
var ERROR_LOGS_KV_KEY = "error_logs_index";
var ERROR_LOGS_MAX = 200;
// Error entries waiting for the request that is writing the KV index.
var pendingErrorEntries = [];
var errorLogFlushActive = false;

function getErrorLogSignature(entry) {
  const context = entry?.context && typeof entry.context === "object" ? entry.context : {};
  return JSON.stringify([
    entry?.pathname || null,
    context.error_code || null,
    context.error_message || entry?.message || null
  ]);
}

function deduplicateErrorEntries(entries) {
  const unique = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const signature = getErrorLogSignature(entry);
    const previous = unique.get(signature);
    if (!previous) {
      unique.set(signature, {
        ...entry,
        count: Math.max(1, Number(entry.count) || 1),
        first_timestamp: entry.first_timestamp || entry.timestamp || null
      });
      continue;
    }
    previous.count = (Number(previous.count) || 1) + (Number(entry.count) || 1);
    if (!previous.first_timestamp || (entry.timestamp && entry.timestamp < previous.first_timestamp)) {
      previous.first_timestamp = entry.timestamp || previous.first_timestamp;
    }
  }
  return Array.from(unique.values());
}

// Persist an error event to the MEMBERS_KV error index (retaining only the
// last ERROR_LOGS_MAX unique entries) so it can be inspected via /api/errors and
// aggregated by /api/stats. Best-effort: never throws to the caller.
async function persistErrorToKv(env, error, context = {}) {
  if (!env.MEMBERS_KV) return;
  const ts = (/* @__PURE__ */ new Date()).toISOString();
  // Keep server/model machine-readable inside `context` so /api/stats can
  // group errors consistently.
  const meta = context.context && typeof context.context === "object"
    ? { ...context.context }
    : {};
  if (context.server) meta.server = context.server;
  if (context.model) meta.model = context.model;
  if (context.colo) meta.colo = context.colo;
  pendingErrorEntries.push({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: ts,
    source: context.source || "unknown",
    status: context.status || 500,
    message: (error && error.message) ? String(error.message).substring(0, 1000) : String(error).substring(0, 1000),
    stack: (error && error.stack) ? String(error.stack).substring(0, 4000) : null,
    pathname: context.pathname || null,
    method: context.method || null,
    ip: context.ip || null,
    user_id: context.userId || null,
    user_tier: context.userTier || null,
    user_agent: context.userAgent ? String(context.userAgent).substring(0, 500) : null,
    request_id: context.requestId || null,
    context: Object.keys(meta).length ? meta : null,
    count: 1,
    first_timestamp: ts
  });
  // Entries are written in batches by the request that started the batch.
  // A promise chain shared between requests is cancelled by Workers once
  // the request that created it has ended, which dropped log writes and
  // logged cross-request promise warnings.
  if (errorLogFlushActive && Date.now() - errorLogFlushActive < STALE_FLUSH_MS) return;
  errorLogFlushActive = Date.now();
  try {
    while (pendingErrorEntries.length) {
      const batch = pendingErrorEntries.splice(0);
      let entries = [];
      try {
        const raw = await getMembersKv(env, ERROR_LOGS_KV_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) entries = deduplicateErrorEntries(parsed);
        }
      } catch (e) {
        entries = [];
      }
      for (const entry of batch) {
        const signature = getErrorLogSignature(entry);
        const existingIndex = entries.findIndex((existing) => getErrorLogSignature(existing) === signature);
        if (existingIndex >= 0) {
          const existing = entries.splice(existingIndex, 1)[0];
          entry.count = (Number(existing.count) || 1) + 1;
          entry.first_timestamp = existing.first_timestamp || existing.timestamp || entry.timestamp;
        }
        entries.unshift(entry);
      }
      if (entries.length > ERROR_LOGS_MAX) {
        entries.length = ERROR_LOGS_MAX;
      }
      await putMembersKv(env, ERROR_LOGS_KV_KEY, JSON.stringify(entries));
    }
  } catch (e) {
    console.error("Failed to persist error:", e);
  } finally {
    errorLogFlushActive = false;
  }
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
// Admin auth for /api/errors: an admin-tier session, or ADMIN_API_KEY as
// `Authorization: Bearer <key>` (preferred) / `?admin_api_key=<key>` for
// tools that cannot set headers. The parameter form lands in logs/history,
// so it is honored on this admin endpoint only and stripped before any
// upstream forwarding (getProxyTarget / proxyToPassG4f / router).
function isAdminApiKeyRequest(request, env) {
  const expected = env?.ADMIN_API_KEY;
  if (!expected) return false;
  const auth = request.headers.get("Authorization") || "";
  if (auth.startsWith("Bearer ") && timingSafeEqual(auth.slice(7), expected)) return true;
  try {
    const param = new URL(request.url).searchParams.get("admin_api_key");
    return param !== null && timingSafeEqual(param, expected);
  } catch {
    return false;
  }
}
// GET /api/errors — list recent tracked errors from the KV error index.
// Admin only: rows carry user_id, user_tier and request context for every
// caller, so they must not be readable anonymously or by other users.
// Query params:
//   limit  (1-200, default 50)  — max rows to return
//   source (string)             — filter by source (fetch, handleV1ChatCompletions, ...)
//   status (number)             — filter by HTTP status code
//   since  (ISO 8601)           — only rows newer than this timestamp
// Returns newest first.
async function handleApiErrors(request, env, user) {
  if ((!user || user.tier != "admin") && !isAdminApiKeyRequest(request, env)) {
    // Auth failures here must not flood the very index being protected.
    if (currentRequestContext) currentRequestContext.skipErrorLog = true;
    return jsonResponse({
      error: {
        message: user ? "Admin access required" : "Authentication required",
        type: user ? "forbidden" : "authentication_required"
      }
    }, user ? 403 : 401);
  }
  if (!env.MEMBERS_KV) {
    return jsonResponse({ error: "Error tracking not configured (MEMBERS_KV binding missing)" }, 503);
  }
  const url = new URL(request.url);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "50", 10) || 50, 1), ERROR_LOGS_MAX);
  const source = url.searchParams.get("source");
  const statusParam = url.searchParams.get("status");
  const statusFilter = statusParam ? parseInt(statusParam, 10) : null;
  const since = url.searchParams.get("since");
  try {
    const raw = await getMembersKv(env, ERROR_LOGS_KV_KEY);
    let entries = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(entries)) entries = [];
    entries = deduplicateErrorEntries(entries);
    if (source) entries = entries.filter((e) => e && e.source === source);
    if (statusParam) entries = entries.filter((e) => e && e.status === statusFilter);
    if (since) entries = entries.filter((e) => e && e.timestamp > since);
    const data = entries.slice(0, limit).map((e) => ({
      id: e.id ?? null,
      timestamp: e.timestamp,
      source: e.source,
      status: e.status,
      message: e.message,
      error_code: e.context && typeof e.context === "object" ? (e.context.error_code ?? null) : null,
      error_message: e.context && typeof e.context === "object" ? (e.context.error_message ?? e.message) : e.message,
      count: Math.max(1, Number(e.count) || 1),
      first_timestamp: e.first_timestamp || e.timestamp,
      pathname: e.pathname,
      method: e.method,
      user_id: e.user_id,
      user_tier: e.user_tier,
      request_id: e.request_id,
      context: e.context && typeof e.context === "object" ? JSON.stringify(e.context) : (e.context ?? null)
    }));
    return jsonResponse({
      data,
      total: entries.length,
      limit
    }, 200, { "Cache-Control": "no-store" });
  } catch (e) {
    console.error("Failed to query error logs:", e);
    return jsonResponse({ error: "Failed to query error logs: " + e.message }, 500);
  }
}
// GET /api/stats — aggregate request/error counts and success rates per
// server and per model from USAGE_DB and the KV error index.
//
// Query params:
//   hours (1-336, default 24) — lookback window
//   since (ISO 8601)          — explicit lower bound, overrides hours
//
// Resource usage: USAGE_DB is aggregated with GROUP BY in D1 instead of
// streaming raw rows into the Worker, and the JSON result is cached at the
// edge for API_STATS_CACHE_TTL seconds, so dashboards can poll cheaply.
//
// Errors are tagged with their server/model in `context` by
// persistErrorToKv (see jsonResponse/handleProxyToServer). Older entries that
// lack those fields fall back to the pathname / "unknown".
var API_STATS_CACHE_TTL = 60;
var STATS_MAX_HOURS = 14 * 24;
async function handleApiStats(request, env, user, ctx) {
  if (!env.USAGE_DB && !env.MEMBERS_KV) {
    return jsonResponse({ error: "Statistics not configured (USAGE_DB/MEMBERS_KV bindings missing)" }, 503);
  }
  const url = new URL(request.url);
  const explicitSince = url.searchParams.get("since");
  const hours = Math.min(Math.max(parseInt(url.searchParams.get("hours") || "24", 10) || 24, 1), STATS_MAX_HOURS);
  const since = explicitSince || new Date(Date.now() - hours * 60 * 60 * 1e3).toISOString();

  // The default window moves with the clock; keying the cache by hours keeps
  // it hot for the whole TTL while the returned `since` is at most one TTL old.
  const cacheKey = `STATS:${explicitSince || hours}`;
  // Aggregated usage/error statistics are public and edge-cached. The
  // per-isolate MEMBERS_KV operation counters are operational detail: they
  // are only attached for signed-in callers and are never cached.
  const isAdmin = user?.tier == "admin" || isAdminApiKeyRequest(request, env);
  const withKvMetrics = (data) => jsonResponse({
    ...data,
    kv: membersKvMetrics(),
    ...(isAdmin ? { users: userUrlMetrics() } : {})
  }, 200, {
    "Cache-Control": "private, no-store"
  });
  const cachedResponse = await getCachedResponse(request, cacheKey);
  if (cachedResponse) {
    if (!user && !isAdmin) return cachedResponse;
    return withKvMetrics(await cachedResponse.json());
  }

  let usageRows = [];
  let errorRows = [];
  let usageFailed = false;
  let errorsFailed = false;

  const usageQuery = env.USAGE_DB
    ? env.USAGE_DB.prepare(
      `SELECT provider AS server, model,
              COUNT(*) AS requests,
              COALESCE(SUM(tokens_total), 0) AS tokens
       FROM usage_logs
       WHERE timestamp > ?
       GROUP BY provider, model`
    ).bind(since).all().catch((e) => {
      usageFailed = true;
      console.error("Failed to aggregate usage stats:", e);
      return null;
    })
    : Promise.resolve(null);

  const errorsQuery = env.MEMBERS_KV
    ? getMembersKv(env, ERROR_LOGS_KV_KEY).then((raw) => {
      if (!raw) return [];
      const entries = JSON.parse(raw);
      if (!Array.isArray(entries)) return [];
      const counts = new Map();
      for (const entry of entries) {
        if (!entry || !entry.timestamp || entry.timestamp <= since) continue;
        let meta = entry.context;
        if (typeof meta === "string") {
          try {
            meta = JSON.parse(meta);
          } catch {
            meta = null;
          }
        }
        const server = (meta && typeof meta === "object" && (meta.server || meta.provider)) || entry.pathname || "unknown";
        const model = (meta && typeof meta === "object" && meta.model) || "unknown";
        const key = `${server}\0${model}`;
        let row = counts.get(key);
        if (!row) {
          row = { server, model, errors: 0 };
          counts.set(key, row);
        }
        row.errors += Math.max(1, Number(entry.count) || 1);
      }
      return Array.from(counts.values());
    }).catch((e) => {
      errorsFailed = true;
      console.error("Failed to aggregate error stats:", e);
      return null;
    })
    : Promise.resolve(null);

  const [usageResult, errorResult] = await Promise.all([usageQuery, errorsQuery]);

  if (usageFailed && errorsFailed) {
    return jsonResponse({ error: "Failed to calculate statistics" }, 500);
  }
  usageRows = (usageResult && usageResult.results) || [];
  errorRows = errorResult || [];

  const payload = aggregateStats(usageRows, errorRows, since, hours, usageFailed || errorsFailed);
  const response = jsonResponse(payload, 200, {
    "Cache-Control": `public, max-age=${API_STATS_CACHE_TTL}`
  });
  if (ctx) {
    ctx.waitUntil(setCachedResponse(request, response.clone(), `public, max-age=${API_STATS_CACHE_TTL}`, cacheKey, ctx));
  }
  return user || isAdmin ? withKvMetrics(payload) : response;
}
function membersKvMetrics() {
  return Array.from(membersKvUsageStats, ([key_type, stats]) => ({
    key_type,
    ...stats
  })).sort((a, b) => (b.kv_reads + b.kv_writes + b.kv_deletes) - (a.kv_reads + a.kv_writes + a.kv_deletes));
}
// ---- R2 usage write coalescing (Class A cost control) ----
// R2 bills Class A operations (puts) at ~12x the rate of Class B (gets).
// updateServerUsage/updateUserDailyUsage used to do a full read-modify-write
// — one put per chat completion — on the same handful of daily files, plus a
// saveUser put for the server owner and a KV index write. Deltas are now
// accumulated in-isolate and flushed:
//   - USAGE_FLUSH_DELAY_MS after the first delta for a key (bursts collapse
//     into a single read-modify-write), or
//   - immediately once USAGE_MAX_BUFFERED_DELTAS deltas pile up.
// The returned promise settles after the flush, so ctx.waitUntil() callers
// keep the isolate alive until the data is durable. Only the request that
// scheduled a flush gets that promise; later requests just add their deltas
// and get null. Workers cancel continuations on a promise created by another
// (possibly finished) request ("A promise was resolved or rejected from a
// different request context"), so sharing it broke the waiting requests,
// while the scheduling request already keeps the flush alive for everyone. A crash can lose at most
// one flush window of usage counters — acceptable for analytics data.
var USAGE_FLUSH_DELAY_MS = 5 * 1e3;
var USAGE_MAX_BUFFERED_DELTAS = 100;
// usage file path -> { delta, timer, flushPromise }
var usageBuffers = new Map();
// userId -> buffered per-server deltas applied to the owner's user record
var userUsageBuffers = new Map();

// A flush whose request was cancelled (e.g. past its waitUntil budget)
// never settles; after this long the next request schedules a new one.
var STALE_FLUSH_MS = 30 * 1e3;
function isStaleFlush(entry) {
  return Date.now() - (entry.scheduledAt || 0) > STALE_FLUSH_MS;
}

function emptyUsageDelta() {
  return { requests: 0, tokens: 0, models: {}, providers: {} };
}

function mergeUsageDelta(delta, inc) {
  delta.requests += inc.requests || 0;
  delta.tokens += inc.tokens || 0;
  if (inc.model) delta.models[inc.model] = (delta.models[inc.model] || 0) + 1;
  if (inc.provider) delta.providers[inc.provider] = (delta.providers[inc.provider] || 0) + 1;
}

// Buffers one usage increment for an R2 daily usage file. Returns a promise
// that settles once the buffered deltas for this path have been written (or
// re-buffered after a transient failure).
function bufferUsageDelta(env, path, inc) {
  let entry = usageBuffers.get(path);
  if (!entry) {
    entry = { delta: emptyUsageDelta(), timer: null, flushPromise: null };
    usageBuffers.set(path, entry);
  }
  mergeUsageDelta(entry.delta, inc);
  if (entry.flushPromise && !isStaleFlush(entry)) return null;  // flushed by the request that scheduled it
  entry.scheduledAt = Date.now();
  if (entry.delta.requests >= USAGE_MAX_BUFFERED_DELTAS) {
    entry.flushPromise = flushUsageBuffer(env, path);
  } else {
    entry.flushPromise = new Promise((resolve) => {
      entry.timer = setTimeout(() => {
        entry.timer = null;
        flushUsageBuffer(env, path).then(resolve, resolve);
      }, USAGE_FLUSH_DELAY_MS);
    });
  }
  return entry.flushPromise;
}

async function flushUsageBuffer(env, path) {
  const entry = usageBuffers.get(path);
  if (!entry) return;
  usageBuffers.delete(path);
  if (entry.timer) clearTimeout(entry.timer);
  const delta = entry.delta;
  try {
    const existing = await env.MEMBERS_BUCKET.get(path);
    const usage = existing ? await existing.json() : {
      date: path.split("/").pop().replace(/\.json$/, ""),
      requests: 0,
      tokens: 0
    };
    usage.requests = (usage.requests || 0) + delta.requests;
    usage.tokens = (usage.tokens || 0) + delta.tokens;
    if (Object.keys(delta.models).length > 0) {
      usage.models = usage.models || {};
      for (const [m, c] of Object.entries(delta.models)) {
        usage.models[m] = (usage.models[m] || 0) + c;
      }
    }
    if (Object.keys(delta.providers).length > 0) {
      usage.providers = usage.providers || {};
      for (const [p, c] of Object.entries(delta.providers)) {
        usage.providers[p] = (usage.providers[p] || 0) + c;
      }
    }
    await env.MEMBERS_BUCKET.put(path, JSON.stringify(usage), {
      httpMetadata: { contentType: "application/json" }
    });
  } catch (e) {
    console.error("Failed to flush usage buffer:", path, e);
    // re-buffer the deltas and schedule a retry — without a timer they would
    // sit in the map forever when no further deltas arrive
    const retry = usageBuffers.get(path) || { delta: emptyUsageDelta(), timer: null, flushPromise: null };
    mergeUsageDelta(retry.delta, delta);
    usageBuffers.set(path, retry);
    if (!retry.timer && !retry.flushPromise) {
      retry.flushPromise = new Promise((resolve) => {
        retry.timer = setTimeout(() => {
          retry.timer = null;
          flushUsageBuffer(env, path).then(resolve, resolve);
        }, USAGE_FLUSH_DELAY_MS);
      });
    }
  }
}

// Buffers per-server usage increments that live on the owner's user record
// (server.usage counters). Collapses one saveUser put per completion into one
// put per flush window, and batches the public-server index update with it.
function bufferUserServerUsage(env, userId, serverId, tokens, lastUsed, isPublic) {
  let entry = userUsageBuffers.get(userId);
  if (!entry) {
    entry = { deltas: new Map(), pending: 0, timer: null, flushPromise: null };
    userUsageBuffers.set(userId, entry);
  }
  let d = entry.deltas.get(serverId);
  if (!d) {
    d = { requests: 0, tokens: 0, last_used: lastUsed, is_public: false };
    entry.deltas.set(serverId, d);
  }
  d.requests += 1;
  d.tokens += tokens || 0;
  d.last_used = lastUsed;
  d.is_public = d.is_public || isPublic;
  entry.pending += 1;
  if (entry.flushPromise && !isStaleFlush(entry)) return null;  // flushed by the request that scheduled it
  entry.scheduledAt = Date.now();
  if (entry.pending >= USAGE_MAX_BUFFERED_DELTAS) {
    entry.flushPromise = flushUserUsageBuffer(env, userId);
  } else {
    entry.flushPromise = new Promise((resolve) => {
      entry.timer = setTimeout(() => {
        entry.timer = null;
        flushUserUsageBuffer(env, userId).then(resolve, resolve);
      }, USAGE_FLUSH_DELAY_MS);
    });
  }
  return entry.flushPromise;
}

async function flushUserUsageBuffer(env, userId) {
  const entry = userUsageBuffers.get(userId);
  if (!entry) return;
  userUsageBuffers.delete(userId);
  if (entry.timer) clearTimeout(entry.timer);
  try {
    let publicServer = null;
    await updateStoredUser(env, userId, (user) => {
      let changed = false;
      for (const [serverId, d] of entry.deltas) {
        const server = (user.custom_servers || []).find((s) => s.id === serverId);
        if (!server) continue;
        changed = true;
        server.usage = server.usage || { requests: 0, tokens: 0, last_used: null };
        server.usage.requests += d.requests;
        server.usage.tokens += d.tokens;
        server.usage.last_used = d.last_used;
        if (d.is_public && server.is_public) publicServer = server;
      }
      return changed;
    });
    if (publicServer) {
      await updatePublicServerIndex(env, publicServer, userId, "update");
    }
  } catch (e) {
    console.error("Failed to flush user usage buffer:", userId, e);
  }
}

async function updateServerUsage(env, server, tokens, model) {
  if (!env.MEMBERS_BUCKET) return;
  try {
    const now = /* @__PURE__ */ new Date();
    const dateKey = now.toISOString().split("T")[0];
    const usagePath = `custom_servers/${server.owner_id||"core"}/${server.id}/usage/${dateKey}.json`;
    const flushes = [bufferUsageDelta(env, usagePath, { requests: 1, tokens, model })];
    if (server.owner_id) {
      // owner-side counters (server.usage on the user record + public index
      // refresh) are buffered as well — a saveUser put per completion was
      // the single largest source of Class A operations
      flushes.push(bufferUserServerUsage(env, server.owner_id, server.id, tokens, now.toISOString(), !!server.is_public));
    }
    await Promise.all(flushes);
    // invalidate models cache so next /v1/models reflects new counts
    // modelsCacheTime = 0;
    return usagePath;
  } catch (e) {
    console.error("Failed to update server usage:", e);
  }
}
async function updateUserDailyUsage(env, userId, tokens, provider, model) {
  if (!env.MEMBERS_BUCKET || !userId) return;
  try {
    const dateKey = (/* @__PURE__ */ new Date()).toISOString().split("T")[0];
    const usagePath = `usage/${userId}/${dateKey}.json`;
    await bufferUsageDelta(env, usagePath, { requests: 1, tokens: tokens || 0, provider, model });
  } catch (e) {
    console.error("Failed to update user daily usage:", e);
  }
}
function isTokenExpired(expires) {
    if (!expires) return false;
    const expiresMs = expires > 1e12 ? expires : expires * 1000;
    return Date.now() > expiresMs;
}
async function getServerById(env, serverId, user = null) {
  let publicServers = await getPublicServers(env);
  const server = publicServers.find((s) => s.id === serverId);
  const provider = SERVER_TO_PROVIDER[serverId];
  let api_key;
  if (user && provider && user[provider] && !isTokenExpired(user[provider].expires)) {
    api_key = user[provider].access_token || user[provider].api_key
  }
  if (user && user.custom_servers) {
    const ownedServer = user.custom_servers.find((s) => s.id === serverId);
    if (ownedServer) {
      return { ...ownedServer, owner_id: user.id, api_key, default_model: server?.default_model || ownedServer.default_model, allowed_models: ownedServer.allowed_models || server?.allowed_models || [] };
    }
  }
  if (env.MEMBERS_KV) {
    const cached = await getCachedKv(env, `server:${serverId}`);
    const parsed = cached ? JSON.parse(cached) : null;
    if (parsed && !await isBeforeServersChange(env, Number(parsed.cached_at) || 0)) {
      // This Pollinations server is served from its free tier. Patch the
      // returned copy only: mutating the shared public index entry appended
      // another "/free" on every lookup.
      if (parsed.id === "srv_mr9dda21bf67b4c62086" && parsed.base_url && !/\/free\/?$/.test(parsed.base_url)) {
        parsed.base_url = `${parsed.base_url.replace(/\/+$/, "")}/free`;
      }
      return { ...parsed, api_key, default_model: server?.default_model || parsed.default_model, allowed_models: parsed.allowed_models || server?.allowed_models || [] };
    }
  }
  if (publicServers) {
    if (server) {
      const owner = await getUser(env, server.owner_id);
      if (owner) {
        const fullServer = (owner.custom_servers || []).find((s) => s.id === serverId);
        if (fullServer && fullServer.is_public) {
          fullServer.allowed_models = server?.allowed_models || fullServer.allowed_models || [];
          fullServer.default_model = server?.default_model || fullServer.default_model;
          fullServer.owner_id = owner.id;
          await putMembersKv(
            env,
            `server:${serverId}`,
            JSON.stringify({ ...fullServer, cached_at: Date.now() }),
            { expirationTtl: 300 }
          );
          return { ...fullServer, api_key };
        }
      }
      return server;
    }
  }
  return null;
}
async function getServerByLabel(env, label, user = null) {
  if (!label) {
    return null;
  }
  // /api/huggingface/* goes straight to the Hugging Face inference router.
  // The caller's own HF token is used; HUGGINGFACE_API_KEY (if configured)
  // is the server key for callers without one.
  if (label === "huggingface" || label === "huggingface/v1") {
    return {
      id: "huggingface",
      label: "huggingface",
      base_url: HUGGINGFACE_ROUTER_URL,
      allowed_models: [],
      ...(env.HUGGINGFACE_API_KEY ? { api_key: env.HUGGINGFACE_API_KEY } : {})
    };
  }
  // if (label === "puter") {
  //   return { id: "puter", base_url: env.PUTER_WORKER_URL || `https://puter.g4f.space`, allowed_models: [], provider_worker: "puter"};
  // }
  // if (label === "community") {
  //   const pollinationsBase = (env.POLLINATIONS_WORKER_URL || "https://pollinations.g4f.space").replace(/\/+$/, "");
  //   return { id: "community", base_url: `${pollinationsBase}/community`, allowed_models: [], provider_worker: "pollinations"};
  // }
  if (label.startsWith("pa:")) {
    return { id: "core", base_url: `https://pass.g4f.space/api/${label}`, allowed_models: []};
  }
  if (label.endsWith("/v1")) {
    label = label.substring(0, label.length-3);
  }
  if (["core", "pa", "backend"].includes(label)) {
      return { id: "core", base_url: `https://pass.g4f.space`, allowed_models: []};
  }
  if (user && user.custom_servers) {
    const ownedServer = user.custom_servers.find((s) => s.label.toLowerCase().includes(label.toLowerCase()));
    if (ownedServer) {
      return { ...ownedServer, owner_id: user.id };
    }
  }
  if (SERVER_MAP[label]) {
    const server = await getServerById(env, SERVER_MAP[label], user);
    if (server && ["puter", "pollinations", "ollama", "openrouter", "gemini"].includes(label)) {
      server.provider_worker = label;
    }
    if (server) {
      return server;
    }
    const fallback = bundledProviderServer(env, label);
    if (fallback) return fallback;
    return server;
  }
  const publicServers = await getPublicServers(env);
  const serverIndex = publicServers.find((s) => typeof s.label === "string" && s.label.includes(label));
  if (serverIndex) {
    const server = await getServerById(env, serverIndex.id, user);
    if (server && BUNDLED_PROVIDER_LABELS.includes(label)) {
      server.provider_worker = label;
    }
    if (server) return server;
  }
  // The KV-backed public server index and the providers.json index may both
  // be unavailable (fresh deployment, local dev, upstream outage). Fall back
  // to the bundled provider worker so /api/<provider> still works.
  return bundledProviderServer(env, label);
}
var BUNDLED_PROVIDER_LABELS = ["puter", "pollinations", "ollama", "openrouter", "gemini"];
function bundledProviderServer(env, label) {
  if (!env.PROVIDER_WORKERS) return null;
  if (label === "community") {
    // Community tier of the bundled Pollinations worker.
    const pollinationsBase = (env.POLLINATIONS_WORKER_URL || "https://pollinations.g4f.space").replace(/\/+$/, "");
    return { id: "community", base_url: `${pollinationsBase}/community`, allowed_models: [], provider_worker: "pollinations" };
  }
  if (!BUNDLED_PROVIDER_LABELS.includes(label)) return null;
  const baseUrls = {
    puter: env.PUTER_WORKER_URL,
    pollinations: env.POLLINATIONS_WORKER_URL,
    ollama: env.OLLAMA_WORKER_URL,
    openrouter: env.OPENROUTER_WORKER_URL,
    gemini: env.GEMINI_WORKER_URL
  };
  return {
    id: label,
    base_url: baseUrls[label] || `https://${label}.g4f.space`,
    allowed_models: [],
    provider_worker: label
  };
}
async function updatePublicServerIndex(env, server, ownerId, action) {
  if (!env.MEMBERS_KV) return;
  // Start from the stored index, not from this isolate's copy of it: that one
  // can be minutes old and would drop servers published elsewhere since.
  let servers = await getPublicServers(env, true, true);
  if (action === "remove") {
    servers = servers.filter((s) => s.id !== server.id);
  } else {
    servers = servers.filter((s) => s.id !== server.id);
    if (action === "add" || action === "update") {
      server.owner_id = ownerId;
      servers.push(server);
    }
  }
  await putMembersKv(env, "public_servers_index", JSON.stringify(servers));
  await deleteMembersKv(env, `server:${server.id}`);
}
function getRandomApiKey(apiKeysStr) {
  if (!apiKeysStr) return null;
  const keys = apiKeysStr.split("\n").map((k) => k.trim()).filter((k) => k && !k.startsWith("#"));
  if (keys.length === 0) return null;
  return keys[Math.floor(Math.random() * keys.length)];
}
function generateServerId() {
  const timestamp = Date.now().toString(36);
  const randomPart = crypto.getRandomValues(new Uint8Array(6));
  const randomStr = Array.from(randomPart, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `srv_${timestamp}${randomStr}`;
}
async function isOllama(url) {
  try {
    url = new URL(url);
    url.pathname = '/';
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);
    const response = await fetch(url, {
      signal: controller.signal
    });
    clearTimeout(timeout);
    return response.ok && (await response.text()).startsWith("Ollama");
  } catch (e) {
    // unreachable server, timeout or invalid URL — treat as non-Ollama
    // instead of letting create/update server requests fail with a 500
    return false;
  }
}
async function isOnline(env, baseUrl, apiKeysStr, model) {
  if (model === "auto") {
    return model;
  }
  let data = {};
  for (let i = 0; i <= 1; i++) {
    let response;
    try {
      const apiKey = getRandomApiKey(apiKeysStr);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        signal: controller.signal,
        body: JSON.stringify({
          model,
          messages: [{"role": "user", "content": "Hello"}],
          stream: false
        }),
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          ...apiKey ? {"Authorization": `Bearer ${apiKey}`} : {},
          ...isG4FPass(baseUrl) ? {"g4f-api-key": env.PASS_API_KEY} : {}
        }
      });
      clearTimeout(timeout);
    } catch (e) {
      data = {error: e.message};
      continue;
    }
    
    try {
      data = await response.json();
    } catch (e) {
      if (!response.ok) {
        data = {error: `Status ${response.status}: ${response.statusText}`};
        continue;
      }
      data = {error: e.message};
      continue;
    }
    if (!response.ok) {
      data = {error: `Status ${response.status}: ${response.statusText}`, ...data};
      continue;
    }
    if(data.choices && data.choices[0].message?.content) {
      return data.choices[0].message.content;
    }
    if(data.choices && data.choices[0].message?.reasoning) {
      return data.choices[0].message.reasoning;
    }
    data = {error: "No content", ...data};
    continue;
  }
  return data;
}
var VALIDATE_CACHE_TTL = 5 * 60 * 1e3;
var validateServerCache = new Map();
// Memoized wrapper — validateServer is called per server in the public-list
// refresh loop and on every create/update; a short TTL avoids re-fetching the
// same upstream repeatedly across requests in a warm isolate.
async function validateServer(env, baseUrl, apiKeysStr, skipCache = false) {
  baseUrl = normalizeBaseUrl(baseUrl);
  const cacheKey = `${baseUrl}|${apiKeysStr || ""}`;
  const now = Date.now();
  if (!skipCache) {
    const cached = validateServerCache.get(cacheKey);
    if (cached && now - cached.time < VALIDATE_CACHE_TTL) {
      return cached.value;
    }
  }
  const result = await validateServerUncached(env, baseUrl, apiKeysStr);
  validateServerCache.set(cacheKey, { time: now, value: result });
  return result;
}
async function fetchModelEndpoint(env, endpoint, headers, signal) {
  const server = { base_url: endpoint };
  const providerWorker = getProviderWorker(env, server);
  if (!providerWorker) {
    return fetch(endpoint, { headers, signal });
  }
  headers = { ...headers, "X-G4F-Server-Key": "1" };
  return providerWorker.fetch(
    new Request(endpoint, { headers, signal }),
    env,
    { waitUntil() {} }
  );
}
async function validateServerUncached(env, baseUrl, apiKeysStr) {
  baseUrl = normalizeBaseUrl(baseUrl);
  if (baseUrl == "https://api.you.com/v1") {
    return {
      valid: true,
      models: ["answer"]
    }
  }
  const apiKey = getRandomApiKey(apiKeysStr);
  const headers = {
    "Content-Type": "application/json",
    "Accept": "application/json"
  };
  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }
  if (isG4FPass(baseUrl)) {
    headers["g4f-api-key"] = env.PASS_API_KEY;
  }
  const modelsEndpoints = [
    baseUrl + "/models"
  ];
  if (!baseUrl.endsWith("/v1")) {
    modelsEndpoints.push(baseUrl + "/v1/models")
  }
  if (baseUrl.startsWith("http:")) {
    modelsEndpoints.push((baseUrl + "/models").replace("http:", "https:"))
  }
  for (const endpoint of modelsEndpoints) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 1e4);
      const response = await fetchModelEndpoint(env, endpoint, headers, controller.signal);
      clearTimeout(timeout);
      if (response.ok) {
        const responseBaseUrl = (response.url || endpoint).replace("/models", "");
        const contentType = response.headers.get("content-type") || "";
        if (contentType.includes("application/json")) {
          const data = await response.json();
          let models = [];
          let rawModels = [];
          const toId = (m) => typeof m === "string" ? m : m && (m.id || m.name);
          if (data.data && Array.isArray(data.data)) {
            rawModels = data.data;
            models = rawModels.map(toId).filter(Boolean);
          } else if (data.models && Array.isArray(data.models)) {
            rawModels = data.models;
            models = rawModels.map(toId).filter(Boolean);
          } else if (Array.isArray(data)) {
            rawModels = data;
            models = rawModels.map(toId).filter(Boolean);
          }
          if (models.length > 0) {
            models = filterProviderAllowedModels({ base_url: baseUrl }, models, rawModels);
            return {
              valid: true,
              is_loading: ["no-store", "no-cache"].includes(response.headers.get("Cache-Control")),
              models: models,
              base_url: responseBaseUrl,
            };
          }
          return {
            valid: false,
            note: "No models discovered",
            base_url: responseBaseUrl,
          };
        }
      } else if (response.status === 401 || response.status === 403) {
        return {
          valid: false,
          error: "Authentication failed - check your API keys",
          details: { status: response.status, endpoint },
          base_url: baseUrl,
        };
      }
    } catch (e) {
      if (e.name === "AbortError") {
        return {
          valid: false,
          error: "Server timeout - server did not respond within 10 seconds",
          details: { timeout: true },
          base_url: baseUrl,
        };
      }
    }
  }
  return {
    valid: false,
    error: "Cannot connect to server - check URL and network accessibility",
    base_url: baseUrl,
  };
}
async function hashString(str) {
  const encoder = new TextEncoder();
  const data = encoder.encode(str);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = new Uint8Array(hashBuffer);
  return Array.from(hashArray, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
// /audio/{text} - text-to-speech powered by Pollinations.
//
// The route is intentionally narrow: the old generic /ai/{provider}/{prompt}
// gateway is gone, and only audio synthesis remains. Pollinations' public
// audio endpoint works anonymously, so callers do not need a g4f session or a
// Pollinations key. A caller-supplied Pollinations key (pk_/sk_) is forwarded
// so paid accounts can use their own quota.
const AI_AUDIO_PREFIX = "/audio/";
const POLLINATIONS_AUDIO_API = "https://gen.pollinations.ai/audio/";
const AI_AUDIO_DEFAULT_MODEL = "elevenlabs";
const AI_AUDIO_MAX_TEXT_LENGTH = 4096;
const AI_AUDIO_PASS_PARAMS = [
  "voice",
  "response_format",
  "format",
  "speed",
  "duration",
  "seed",
  "style",
  "instruct",
  "instrumental"
];

function normalizeAudioApiKey(value) {
  if (!value) return null;
  const key = String(value).trim();
  if (!key) return null;
  return key.startsWith("Bearer ") ? key.slice("Bearer ".length).trim() : key;
}

function getPollinationsAudioKey(request, env) {
  const authHeader = request.headers.get("authorization") || "";
  if (authHeader.startsWith("Bearer ")) {
    const token = authHeader
      .slice("Bearer ".length)
      .split(/\s+/)
      .find((value) => value.startsWith("pk_") || value.startsWith("sk_"));
    if (token) return token;
  }
  // Fall back to the worker's shared audio key for anonymous/free callers.
  return normalizeAudioApiKey(env.AUDIO_API_KEY);
}

async function handleAiAudioRoute(request, pathname, cacheKey, rateCheck, user, env, ctx) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse({
      error: {
        message: "Method not allowed. Use GET /audio/{text}.",
        type: "invalid_request_error"
      }
    }, 405, { Allow: "GET, HEAD" });
  }

  const url = new URL(request.url);
  let text;
  try {
    text = decodeURIComponent(pathname.slice(AI_AUDIO_PREFIX.length)).trim();
  } catch (e) {
    return jsonResponse({
      error: {
        message: "Invalid audio text encoding.",
        type: "invalid_request_error"
      }
    }, 400);
  }
  if (!text) {
    return jsonResponse({
      error: {
        message: "Missing text to synthesize. Use /audio/{text}.",
        type: "invalid_request_error"
      }
    }, 400);
  }
  if (text.length > AI_AUDIO_MAX_TEXT_LENGTH) {
    return jsonResponse({
      error: {
        message: `Text is too long. The maximum is ${AI_AUDIO_MAX_TEXT_LENGTH} characters.`,
        type: "invalid_request_error"
      }
    }, 400);
  }

  const params = new URLSearchParams();
  params.set("model", url.searchParams.get("model") || AI_AUDIO_DEFAULT_MODEL);
  for (const name of AI_AUDIO_PASS_PARAMS) {
    const value = url.searchParams.get(name);
    if (value) params.set(name, value);
  }
  const apiKey = getPollinationsAudioKey(request, env);
  if (apiKey) params.set("key", apiKey);

  // Anonymous callers pay with baked cake credits, and signed-in callers hit
  // their tier limits in safe(). Audio never reaches handleProxyToServer, so
  // the gate has to run here or the route bypasses quota entirely.
  if (!user) {
    const gateBody = {
      model: params.get("model"),
      messages: [{ role: "user", content: text }]
    };
    const gateResult = await applyAnonymousCreditGate(env, ctx, request, null, gateBody, rateCheck);
    if (gateResult instanceof Response) return gateResult;
    if (gateResult) rateCheck = gateResult;
  }

  const target = `${POLLINATIONS_AUDIO_API}${encodeURIComponent(text)}?${params.toString()}`;
  let response;
  try {
    response = await fetch(target, {
      method: "GET",
      headers: { "Accept": "audio/*" }
    });
  } catch (e) {
    return jsonResponse({
      error: {
        message: `Failed to reach Pollinations audio: ${e.message}`,
        type: "provider_error"
      }
    }, 502);
  }

  const audioResponse = new Response(request.method === "HEAD" ? null : response.body, response);
  for (const [key, value] of Object.entries(getCorsHeaders(request))) {
    audioResponse.headers.set(key, value);
  }
  audioResponse.headers.set("X-Provider", "pollinations");
  audioResponse.headers.set("X-Model", params.get("model"));
  audioResponse.headers.set("X-Url", new URL(target).pathname);

  if (response.ok) {
    audioResponse.headers.set("Cache-Control", CACHE_HEADERS.FOREVER);
    if (request.method === "GET") {
      ctx.waitUntil(setCachedResponse(request, audioResponse.clone(), CACHE_HEADERS.FOREVER, cacheKey, ctx));
    }
  } else {
    audioResponse.headers.set("Cache-Control", "no-store");
  }
  if (rateCheck) {
    updateResponsefromRateCheck(audioResponse, rateCheck);
  }
  return audioResponse;
}

/** Auto-routing order for one request. Requests that carry tools go to the
 *  Gemini server first: its tool calling is the most reliable of the pool.
 *  The rest stay behind it (already shuffled) as the fallback. */
function autoProviderOrder(requestBody) {
  const hasTools = Array.isArray(requestBody?.tools) && requestBody.tools.length > 0;
  if (!hasTools) return AUTO_PROVIDERS;
  const preferred = AUTO_PROVIDERS.filter((id) => AUTO_PROVIDER_NAMES[id] === "gemini");
  return [...preferred, ...AUTO_PROVIDERS.filter((id) => !preferred.includes(id))];
}

async function getRandomPublicServer(env, user = null) {
  if (!AUTO_PROVIDERS.length) return null;
  const serverId = AUTO_PROVIDERS[Math.floor(Math.random() * AUTO_PROVIDERS.length)];
  // return null instead of throwing so callers can fall back gracefully
  return await getServerById(env, serverId, user);
}
function trimPriceNumber(value) {
  // Normalise numeric prices without trailing zero-noise. `toFixed` can
  // produce values such as 0.000000100 (and 0.000000000 for free requests);
  // the Number round-trip strips those trailing zero runs so clients display
  // "0.0000001" / "0" instead of long zero suffixes.
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "0";
  return String(Number(n.toFixed(9)));
}
function updateResponsefromRateCheck(newResponse, rateCheck) {
  if (!rateCheck) {
    return;
  }
  if (rateCheck.promptTokens) {
    newResponse.headers.set("X-Usage-Prompt-Tokens", rateCheck.promptTokens);
  }
  // Anonymous requests are paid for with baked cake credits. Surface the
  // consumed amount so clients can show it next to the token count.
  const cakeCents = trimPriceNumber(rateCheck.centsToCharge);
  if (cakeCents !== "0") {
    newResponse.headers.set("X-Cake-Cost-Cents", cakeCents);
    newResponse.headers.set("X-Cake-Cost", trimPriceNumber(Number(cakeCents) / 100));
  }
  if (rateCheck.maxRequests) {
    newResponse.headers.set("X-Ratelimit-Remaining-Requests", String(rateCheck.maxRequests));
    newResponse.headers.set("X-Ratelimit-Remaining-Tokens", String(rateCheck.maxTokens));
    newResponse.headers.set("X-Ratelimit-Limit-Requests", String(rateCheck.limitRequests));
    newResponse.headers.set("X-Ratelimit-Limit-Tokens", String(rateCheck.limitTokens));
  }
}
async function checkUserRateLimits(env, user, request) {
  const tier = user.tier || "new";
  const limits = USER_TIER_LIMITS[tier] || USER_TIER_LIMITS.new;
  const userId = user.id;
  const now = Date.now();
  const windows = [
    // { name: "minute", duration: RATE_LIMITS.windows.minute, tokenLimit: limits.tokens.perMinute, requestLimit: limits.requests.perMinute },
    // { name: "hour", duration: RATE_LIMITS.windows.hour, tokenLimit: limits.tokens.perHour, requestLimit: limits.requests.perHour },
    { name: "day", duration: RATE_LIMITS.windows.day, tokenLimit: limits.tokens.perDay, requestLimit: limits.requests.perDay }
  ];
  if (!env.MEMBERS_KV) {
    return { allowed: true };
  }
  let maxTokens = parseInt(request.headers.get("x-ratelimit-remaining-tokens") || "0") || limits.tokens.perDay;
  let maxRequests = parseInt(request.headers.get("x-ratelimit-remaining-requests") || "0") || limits.requests.perDay;
  let limitTokens = parseInt(request.headers.get("x-ratelimit-limit-tokens") || "0");
  // was reading the tokens header — client-sent values only influence the
  // echoed headers, remaining budget is always clamped to real usage below
  let limitRequests = parseInt(request.headers.get("x-ratelimit-limit-requests") || "0");
  for (const window of windows) {
    const key = `rate_limit:${userId}:${window.name}`;
    const stored = await getMembersKv(env, key);
    const usage = stored ? JSON.parse(stored) : { tokens: 0, requests: 0, timestamp: now };
    if (now - usage.timestamp > window.duration) {
      usage.tokens = 0;
      usage.requests = 0;
      usage.timestamp = now;
    }
    const tokenLimit = window.tokenLimit - usage.tokens;
    const requestLimit = window.requestLimit - usage.requests;
    if (maxTokens > tokenLimit) {
      maxTokens = tokenLimit;
      limitTokens = window.tokenLimit;
    }
    if (maxRequests > requestLimit) {
      maxRequests = requestLimit;
      limitRequests = window.requestLimit;
    }
    if (requestLimit <= 0) {
      return {
        allowed: false,
        reason: "requests",
        tier,
        window: window.name,
        limit: window.requestLimit,
        used: usage.requests,
        retryAfter: Math.ceil((window.duration - (now - usage.timestamp)) / 1e3),
        maxTokens,
        maxRequests,
        limitTokens,
        limitRequests
      };
    }
    if (usage.tokens >= window.tokenLimit) {
      return {
        allowed: false,
        reason: "tokens",
        tier,
        window: window.name,
        limit: window.tokenLimit,
        used: usage.tokens,
        retryAfter: Math.ceil((window.duration - (now - usage.timestamp)) / 1e3),
        maxTokens,
        maxRequests,
        limitTokens,
        limitRequests
      };
    }
  }
  return { allowed: true, maxTokens, maxRequests, limitTokens, limitRequests };
}
// Each baked cake grants a small credit (in cents) to the IP that baked it.
// Anonymous users have no fixed daily rate limit; instead their usage is
// gated by their cake credit balance. The credit (in cents) is converted
// into a prompt-token budget: 1 cent -> 1e3 prompt tokens. The estimated
// prompt tokens of every request (messages + tools + media) are charged
// against that budget and decremented from the IP's credit on success.
//   5 cents per cake * 50 cakes/day = 250 cents -> 250k prompt tokens/day
var CAKE_CREDIT_TOKENS_PER_CENT = 1e3;  // prompt-token budget per cent of credit

// Read the caller's accumulated cake credit (in cents) from the shared
// CAKE_KV namespace. Returns 0 when the binding is absent or the IP has no
// credit record, so the feature degrades gracefully (no anonymous usage).
async function getCakeCreditCents(env, clientIP) {
  if (!env.CAKE_KV || !clientIP) return 0;
  try {
    const raw = await env.CAKE_KV.get(`cakes:credit:${clientIP}`);
    if (!raw) return 0;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 0;
    // subtract charges buffered in this isolate but not yet flushed, so
    // bursts inside one flush window can't overspend the credit
    const pending = cakeCreditBuffers.get(clientIP);
    return Math.max(0, n - (pending ? pending.cents : 0));
  } catch {
    return 0;
  }
}

// ---- KV write coalescing for cake-credit charges ----
// KV bills write operations (the first 1M/month are included). Charging
// credit used to do a full KV read-modify-write per anonymous completion.
// Charges are now accumulated in-isolate and flushed once per flush window,
// mirroring the R2 usage buffering above — bursts collapse into a single
// get+put. getCakeCreditCents subtracts pending charges so the anonymous
// gate stays accurate within the flush window.
var KV_WRITE_FLUSH_DELAY_MS = 5 * 1e3;
// clientIP -> { cents, timer, flushPromise }
var cakeCreditBuffers = new Map();

function bufferCakeCreditCharge(env, clientIP, cents) {
  if (!env.CAKE_KV || !clientIP || !cents || cents <= 0) return null;
  let entry = cakeCreditBuffers.get(clientIP);
  if (!entry) {
    entry = { cents: 0, timer: null, flushPromise: null };
    cakeCreditBuffers.set(clientIP, entry);
  }
  entry.cents += cents;
  if (entry.flushPromise && !isStaleFlush(entry)) return null;  // flushed by the request that scheduled it
  entry.scheduledAt = Date.now();
  entry.flushPromise = new Promise((resolve) => {
    entry.timer = setTimeout(() => {
      entry.timer = null;
      flushCakeCreditBuffer(env, clientIP).then(resolve, resolve);
    }, KV_WRITE_FLUSH_DELAY_MS);
  });
  return entry.flushPromise;
}

async function flushCakeCreditBuffer(env, clientIP) {
  const entry = cakeCreditBuffers.get(clientIP);
  if (!entry) return;
  cakeCreditBuffers.delete(clientIP);
  if (entry.timer) clearTimeout(entry.timer);
  try {
    const key = `cakes:credit:${clientIP}`;
    const raw = await env.CAKE_KV.get(key);
    if (!raw) return;  // no credit record — nothing to charge against
    const current = Number(raw);
    if (!Number.isFinite(current)) return;
    const next = Math.max(0, current - entry.cents);
    if (next === current) return;  // fully clamped — skip the write
    await env.CAKE_KV.put(key, String(next));
  } catch (e) {
    console.error("Failed to flush cake credit buffer:", clientIP, e);
    // re-buffer the charge and schedule a retry — without a timer it would
    // sit in the map forever when no further charges arrive
    const retry = cakeCreditBuffers.get(clientIP) || { cents: 0, timer: null, flushPromise: null };
    retry.cents += entry.cents;
    cakeCreditBuffers.set(clientIP, retry);
    if (!retry.timer && !retry.flushPromise) {
      retry.flushPromise = new Promise((resolve) => {
        retry.timer = setTimeout(() => {
          retry.timer = null;
          flushCakeCreditBuffer(env, clientIP).then(resolve, resolve);
        }, KV_WRITE_FLUSH_DELAY_MS);
      });
    }
  }
}

// Decrement the caller's cake credit (in cents) by the spent prompt tokens.
// Best-effort: charges are buffered in-isolate and flushed once per window;
// if a flush ultimately fails the charge is dropped rather than retried
// (the request already succeeded).
async function chargeCakeCreditCents(env, clientIP, centsToCharge) {
  if (!env.CAKE_KV || !clientIP || !centsToCharge || centsToCharge <= 0) return;
  await bufferCakeCreditCharge(env, clientIP, centsToCharge);
}

// Estimate the prompt tokens of a chat-completion request body by summing
// the serialized length of messages, tools, and any media/image payloads.
// Uses the common ~4 chars/token heuristic. Media items are charged at a
// fixed cost per image (85 tokens) when present as image_url parts.
function estimatePromptTokens(requestBody) {
  if (!requestBody) return 0;
  let chars = 0;
  let images = 0;
  const messages = Array.isArray(requestBody.messages) ? requestBody.messages : [];
  for (const msg of messages) {
    if (!msg) continue;
    const content = msg.content;
    if (typeof content === "string") {
      chars += content.length;
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (!part) continue;
        if (typeof part === "string") {
          chars += part.length;
        } else if (typeof part.text === "string") {
          chars += part.text.length;
        } else if (part.type === "image_url" || part.image_url) {
          images += 1;
        }
      }
    }
    if (typeof msg.name === "string") chars += msg.name.length;
    if (typeof msg.role === "string") chars += msg.role.length;
  }
  // tools / tool_calls / functions contribute to the prompt too
  if (Array.isArray(requestBody.tools)) {
    try { chars += JSON.stringify(requestBody.tools).length; } catch {}
  }
  if (Array.isArray(requestBody.functions)) {
    try { chars += JSON.stringify(requestBody.functions).length; } catch {}
  }
  // system / response_format / other string fields
  if (typeof requestBody.system === "string") chars += requestBody.system.length;
  const textTokens = Math.ceil(chars / 4);
  const imageTokens = images * 85;
  return textTokens + imageTokens;
}

// The cake-credits gate is DISABLED by default: a user was abusing the
// credit system, so anonymous usage must not depend on (or drain) baked
// cake credits. Only an explicit CAKE_CREDITS_GATE=1/true/on/yes in the
// worker env re-enables it; unset, "0", "false" and anything else keep it
// off. Baking/challenge credits themselves are untouched — balances stay
// in CAKE_KV and are simply not consulted or charged while disabled.
function cakeCreditsGateEnabled(env) {
  const value = String((env && env.CAKE_CREDITS_GATE) ?? "").trim().toLowerCase();
  return value === "1" || value === "true" || value === "on" || value === "yes";
}

// Gate an anonymous (non-signed-in) request on the caller's baked cake
// credits and populate the OpenAI-style ratelimit fields on `rateCheck` so
// the response headers (X-Ratelimit-*) reflect remaining quota. Returns
// `null` when the request is allowed, or a 402 Response to send back when
// the IP has no credit or the prompt exceeds the budget. Signed-in users
// (user != null) are skipped — they fall through to the tier limits.
// While the gate is disabled (the default, see above) anonymous requests
// are allowed with no credit read and no charge.
//
// Shared by handleV1ChatCompletions and handleProxyToServer so that every
// anonymous proxy path (gemini, ollama, azure, auto, ...) reports the same
// credit-based rate-limit headers instead of "undefined".
async function applyAnonymousCreditGate(env, ctx, request, user, requestBody, rateCheck) {
  if (user) return null;
  // Skip when the gate already ran for this request (handleV1ChatCompletions
  // gates the caller before delegating to handleProxyToServer, and the auto
  // provider loop retries through here) — otherwise prompt tokens would be
  // charged twice against the IP's credit.
  if (rateCheck && rateCheck.gateApplied) return rateCheck;
  if (!cakeCreditsGateEnabled(env)) {
    rateCheck = rateCheck || {};
    rateCheck.gateApplied = true;
    rateCheck.promptTokens = Math.max(estimatePromptTokens(requestBody), 1000);
    rateCheck.centsToCharge = 0;
    return rateCheck;
  }
  const clientIP = getClientIP(request);
  const creditCents = await getCakeCreditCents(env, clientIP);
  const tokenBudget = Math.floor(creditCents * CAKE_CREDIT_TOKENS_PER_CENT);
  const promptTokens = Math.max(estimatePromptTokens(requestBody), 1000);
  if (tokenBudget <= 0) {
    return jsonResponse({
      error: {
        message: "No cake credits. Bake proof-of-work cakes at g4f.dev/chat to earn anonymous usage, or sign up at g4f.dev/members.html.",
        type: "insufficient_credits",
        upgrade_url: "https://g4f.dev/members.html",
        bake_url: "https://g4f.dev/chat"
      }
    }, 402, {
      "X-Ratelimit-Limit-Tokens": "0",
      "X-Ratelimit-Remaining-Tokens": "0",
      ...getCorsHeaders(request)
    });
  }
  if (promptTokens > tokenBudget) {
    return jsonResponse({
      error: {
        message: `Cake credit budget exceeded. This request needs ~${promptTokens} prompt tokens but your IP has ${tokenBudget} available (${creditCents}¢). Bake more cakes at g4f.dev/chat or sign up at g4f.dev/members.html.`,
        type: "insufficient_credits",
        required_tokens: promptTokens,
        available_tokens: tokenBudget,
        credit_cents: creditCents,
        upgrade_url: "https://g4f.dev/members.html",
        bake_url: "https://g4f.dev/chat"
      }
    }, 402, {
      "X-Ratelimit-Limit-Tokens": String(tokenBudget),
      "X-Ratelimit-Remaining-Tokens": String(tokenBudget),
      ...getCorsHeaders(request)
    });
  }
  // Charge the estimated prompt tokens against the IP's credit (1 token =
  // 1/CAKE_CREDIT_TOKENS_PER_CENT cent). Done in the background so the
  // response isn't delayed; non-fatal if it fails.
  const centsToCharge = Math.max(promptTokens / CAKE_CREDIT_TOKENS_PER_CENT, 5);
  ctx.waitUntil(chargeCakeCreditCents(env, clientIP, centsToCharge));
  // Derive the OpenAI-style ratelimit headers from the credit budget so
  // clients can display remaining quota. The token limit is the full
  // budget purchased with the credit; the request limit is an estimate of
  // how many requests of the current size that budget would cover. Each
  // request consumes both prompt AND completion tokens, so assume a
  // completion budget (the request's max_tokens, or a default) on top of
  // the prompt — this keeps maxRequests conservative rather than
  // overcounting how many requests the credit will absorb.
  const completionTokens = Math.max(
    Number(requestBody && requestBody.max_tokens) || 0,
    512
  );
  const avgRequestTokens = Math.max(promptTokens + completionTokens, 1);
  const remainingTokens = Math.max(0, tokenBudget - promptTokens);
  rateCheck = rateCheck || {};
  rateCheck.gateApplied = true;
  rateCheck.cakeCreditCents = creditCents;
  rateCheck.promptTokens = promptTokens;
  rateCheck.tokenBudget = tokenBudget;
  rateCheck.limitTokens = tokenBudget;
  rateCheck.maxTokens = remainingTokens;
  rateCheck.centsToCharge = centsToCharge;
  rateCheck.limitRequests = Math.max(1, Math.floor(tokenBudget / avgRequestTokens));
  rateCheck.maxRequests = Math.floor(remainingTokens / avgRequestTokens);
  return rateCheck;
}
// ---- KV write coalescing for rate-limit counters ----
// KV bills write operations (the first 1M/month are included). The counters
// used to do a full KV read-modify-write per request — updateUserRateLimit
// put the day key once per request and updateUserTokenUsage put the
// minute/hour/day keys once per completion (4 writes total). Deltas are now
// accumulated in-isolate and flushed once per flush window, mirroring the
// R2 usage buffering above. Request counters still only feed the day window
// and token counters still feed all three, matching the old split. This also
// removes the read-modify-write race between the two old writers. A crash
// can lose at most one flush window of counter increments — acceptable for
// rate-limit accounting.
var RATE_LIMIT_MAX_BUFFERED_REQUESTS = 25;
// userId -> { requests, tokens, timer, flushPromise }
var rateLimitBuffers = new Map();

function bufferRateLimitDelta(env, userId, requests, tokens) {
  if (!env.MEMBERS_KV || !userId || (!requests && !tokens)) return null;
  let entry = rateLimitBuffers.get(userId);
  if (!entry) {
    entry = { requests: 0, tokens: 0, timer: null, flushPromise: null };
    rateLimitBuffers.set(userId, entry);
  }
  entry.requests += requests;
  entry.tokens += tokens;
  if (entry.flushPromise && !isStaleFlush(entry)) return null;  // flushed by the request that scheduled it
  entry.scheduledAt = Date.now();
  if (entry.requests >= RATE_LIMIT_MAX_BUFFERED_REQUESTS) {
    entry.flushPromise = flushRateLimitBuffer(env, userId);
  } else {
    entry.flushPromise = new Promise((resolve) => {
      entry.timer = setTimeout(() => {
        entry.timer = null;
        flushRateLimitBuffer(env, userId).then(resolve, resolve);
      }, KV_WRITE_FLUSH_DELAY_MS);
    });
  }
  return entry.flushPromise;
}

async function flushRateLimitBuffer(env, userId) {
  const entry = rateLimitBuffers.get(userId);
  if (!entry) return;
  rateLimitBuffers.delete(userId);
  if (entry.timer) clearTimeout(entry.timer);
  try {
    const now = Date.now();
    // request counters only feed the day window (as updateUserRateLimit
    // did); token counters feed all three windows (as updateUserTokenUsage
    // did) — minute/hour keys are skipped when no tokens were consumed
    const windows = [
      { name: "day", duration: RATE_LIMITS.windows.day, requests: entry.requests, tokens: entry.tokens }
    ];
    if (entry.tokens > 0) {
      windows.push(
        { name: "minute", duration: RATE_LIMITS.windows.minute, requests: 0, tokens: entry.tokens },
        { name: "hour", duration: RATE_LIMITS.windows.hour, requests: 0, tokens: entry.tokens }
      );
    }
    for (const window of windows) {
      const key = `rate_limit:${userId}:${window.name}`;
      const stored = await getMembersKv(env, key);
      let data = stored ? JSON.parse(stored) : null;
      if (!data || now - (data.timestamp || 0) >= window.duration) {
        data = { requests: 0, tokens: 0, timestamp: now };
      }
      data.requests = (data.requests || 0) + window.requests;
      data.tokens = (data.tokens || 0) + window.tokens;
      const elapsed = now - data.timestamp;
      const ttl = Math.max(60, Math.ceil((window.duration - elapsed) / 1e3) + 60);
      await putMembersKv(env, key, JSON.stringify(data), { expirationTtl: ttl });
    }
  } catch (e) {
    console.error("Failed to flush rate-limit buffer:", userId, e);
    // re-buffer the deltas and schedule a retry — without a timer they would
    // sit in the map forever when no further deltas arrive
    const retry = rateLimitBuffers.get(userId) || { requests: 0, tokens: 0, timer: null, flushPromise: null };
    retry.requests += entry.requests;
    retry.tokens += entry.tokens;
    rateLimitBuffers.set(userId, retry);
    if (!retry.timer && !retry.flushPromise) {
      retry.flushPromise = new Promise((resolve) => {
        retry.timer = setTimeout(() => {
          retry.timer = null;
          flushRateLimitBuffer(env, userId).then(resolve, resolve);
        }, KV_WRITE_FLUSH_DELAY_MS);
      });
    }
  }
}

async function updateUserRateLimit(env, userId, ctx) {
  // coalesced — see bufferRateLimitDelta above
  await bufferRateLimitDelta(env, userId, 1, 0);
}
function getModelFactor(model) {
  if (!model) {
    return 1;
  }
  if (model.includes("opus")) {
    return 5;
  } else if (model.includes("sonnet")) {
    return 3;
  } else if (model.includes("gemini-3-pro") || model.includes("model-router")) {
    return 2;
  } if (model.toLowerCase().includes("glm-5.2")) {
    return 2;
  }
  return 1;
}
function getModelTokens(model, tokens) {
  return getModelFactor(model) * tokens;
}
async function updateUserTokenUsage(env, userId, tokens, ctx) {
  // coalesced — see bufferRateLimitDelta above
  await bufferRateLimitDelta(env, userId, 0, tokens || 0);
}
function stripAnyProviderPrefix(model) {
  return String(model || "").replace(/^AnyProvider:/i, "");
}
async function handleV1ChatCompletions(request, env, ctx, pathname, user, cacheKey, rateCheck) {
  if (!modelToServerCache) {
    await handleV1Models(request, env, user);
  }
  let requestBody;
  try {
    requestBody = await request.clone().json();
  } catch (e) {
    return invalidRequestBodyError("Invalid JSON body.", "body", 400);
  }

  // Repeated requests for an unknown model are served from the error cache
  // instead of re-running the full server lookup (and re-logging the error).
  const requestedModel = requestBody.model || "";
  // Colon models are never answered with the cached model_not_found below:
  // unrouted ones are passed to pass.g4f.space instead (see the fallback at
  // the end of the routing chain), so a stale cached 404 from before that
  // fallback existed must not short-circuit them.
  if (requestedModel && !requestedModel.includes(":") && !["auto", "default"].includes(requestedModel)) {
    const cachedModelError = await getCachedModelError(request, pathname, requestedModel, null, user?.id);
    if (cachedModelError) return cachedModelError;
  }

  // Anonymous users are gated by their baked cake credits instead of a fixed
  // daily rate limit. Signed-in users (user != null) skip this check and fall
  // through to the normal tier limits.
  if (!user) {
    const result = await applyAnonymousCreditGate(env, ctx, request, user, requestBody, rateCheck);
    if (result instanceof Response) return result;  // 402 error response
    if (result) rateCheck = result;  // updated rateCheck with credit fields
  }

  let selectedServer = null;
  // "AnyProvider" is the client's "no specific provider" choice: drop the
  // prefix so e.g. "AnyProvider:auto" uses the auto routing below.
  let model = stripAnyProviderPrefix(requestBody.model);
  if (requestBody.model) requestBody.model = model;
  function shuffleArray(array) {
      for (let i = array.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [array[i], array[j]] = [array[j], array[i]];
      }
  }
  if (!model || ["auto", "default"].includes(model)) {
    shuffleArray(AUTO_PROVIDERS);
    for (const serverId of autoProviderOrder(requestBody)) {
      const randomServer = await getServerById(env, serverId, user);
      // a dead auto-provider must be skipped, not returned as a 404 to the
      // caller (previously it aborted the whole auto fallback loop)
      if (!randomServer) continue;
      requestBody.model = DEFAULT_MODELS[serverId];
      const response = await handleProxyToServer(request, env, ctx, randomServer, "/chat/completions", cacheKey, user, pathname, null, rateCheck, requestBody);
      if ([429, 503, 403, 404].includes(response.status)) continue;
      return response;
    }
  }
  if (!selectedServer)
  if (model && modelToServerCache && modelToServerCache[model]) {
    const serverId = modelToServerCache[model];
    const maybe = await getServerById(env, serverId, user);
    if (maybe) {
      selectedServer = maybe;
    }
  }

  // if prefix identified a server use it exclusively
  if (!selectedServer) {
    if (model && model.startsWith("pa:")) {
      const split = model.split(":");
      selectedServer = await getServerByLabel(env, `pa:${split[1]}`, user);
      model = split[2];
      requestBody.model = model;
    } else {
      const prefixMatch = /^([^:]+):(.+)$/.exec(model || "");
      if (prefixMatch) {
        const serverId = prefixMatch[1];
        const modelName = prefixMatch[2];
        const maybe = await getServerById(env, serverId, user);
        if (maybe) {
          selectedServer = maybe;
          model = modelName; // override for later checks
          requestBody.model = modelName;
        }
      }
    }
  }

  if (!selectedServer) {
    let privateServers = [];
    if (user && user.custom_servers) {
      privateServers = user.custom_servers.filter((s) => !s.is_public);
    }
    for (const server of privateServers) {
      if (server.allowed_models && server.allowed_models.length > 0) {
        if (server.allowed_models.includes(model)) {
          // owner_id: without it the usage was booked on "core"
          selectedServer = { ...server, owner_id: user.id };
          break;
        }
      }
    }
  }
  if (!selectedServer) {
    if (model.includes(":")) {
      const provider = model.split(":")[0];
      requestBody.model = model.substring(provider.length + 1)
      selectedServer = await getServerByLabel(env, provider, user);
    }
  }
  let foundServers = null;
  if (!selectedServer) {
    const publicServersIndex = await getPublicServers(env);
    const checkModel = model.split("/").pop().toLowerCase().replace(/[:.]+/, '-').trim();
    for (const serverIndex of publicServersIndex) {
      if (serverIndex.is_hidden || serverIndex.is_offline) continue;
      sanitizeProviderServer(serverIndex);
      let foundModel = null;
      if (serverIndex.allowed_models) {
        // for...in yielded array indexes ("0", "1", ...) instead of model
        // names, so this fallback lookup never matched anything
        for (const m of serverIndex.allowed_models) {
          if (m.split("/").pop().toLowerCase().replace(/[:.]+/, '-').trim().startsWith(checkModel)) {
            foundModel = m;
            break;
          }
        }
      }
      if (!foundModel) continue;
      const owner = await getUser(env, serverIndex.owner_id);
      if (!owner) continue;
      const fullServer = (owner.custom_servers || []).find((s) => s.id === serverIndex.id);
      if (!fullServer || !fullServer.is_public) continue;
      foundServers = foundServers || {};
      foundServers[serverIndex.id] = [serverIndex.owner_id, foundModel];
    }
  }
  if (!selectedServer && !foundServers) {
    // A model name with a ":" (provider:model style) that no route above
    // claimed — no model-cache hit, no server-id/label prefix match, no
    // private or public server offering it — is passed to pass.g4f.space,
    // which resolves provider:model names itself. The original request is
    // proxied unchanged (full model name, headers, streaming body), with
    // the pass proxy's loop guard and concurrency queue. Models without a
    // colon keep the model_not_found response below.
    if (model && model.includes(":")) {
      return await proxyToPassG4f(request, env, pathname, new URL(request.url).search, user, cacheKey, ctx, rateCheck);
    }
    const notFoundResponse = jsonResponse({ error: { message: `No server found that supports model '${model}'`, type: "model_not_found" } }, 404);
    ctx.waitUntil(setCachedModelError(request, ctx, pathname, model, notFoundResponse, null, user?.id));
    return notFoundResponse;
  }

  if (foundServers) {
    let lastError = new Error(`All servers failed with model '${model}' / '${JSON.stringify(foundServers)}'`);
    for (const [serverId, [ownerId, modelName]] of Object.entries(foundServers)) {
      const owner = await getUser(env, ownerId);
      if (!owner) continue;
      const ownedServer = (owner.custom_servers || []).find((s) => s.id === serverId);
      if (!ownedServer) continue;
      const fullServer = { ...ownedServer, owner_id: ownerId };
      requestBody.model = modelName;
      try {
        const response = await handleProxyToServer(request, env, ctx, fullServer, "/chat/completions", cacheKey, user, pathname, null, rateCheck, requestBody);
        if (response.status == 429 || response.status == 503) continue;
        return response;
      } catch(e) {
        console.error(e);
        lastError = e;
      }
    }
    throw lastError;
  }

  return handleProxyToServer(request, env, ctx, selectedServer, "/chat/completions", cacheKey, user, pathname, null, rateCheck, requestBody);
}
async function handleV1ImagesGenerations(request, env, ctx, pathname, search, user, cacheKey, rateCheck) {
  let requestBody;
  try {
    requestBody = await request.clone().json();
  } catch (e) {
    requestBody = {};
  }
  const model = stripAnyProviderPrefix(requestBody.model);
  if (requestBody.model) requestBody.model = model;
  const prefixMatch = /^(srv_[^:]+):(.+)$/.exec(model);
  if (!prefixMatch) {
    return await proxyToPassG4f(request, env, pathname, search, user, cacheKey, ctx, rateCheck);
  }
  const serverId = prefixMatch[1];
  const modelName = prefixMatch[2];
  const server = await getServerById(env, serverId, user);
  if (!server) {
    return jsonResponse({
      error: {
        message: `No server found that supports model '${model}'`,
        type: "model_not_found"
      }
    }, 404);
  }
  requestBody.model = modelName;
  return handleProxyToServer(request, env, ctx, server, "/images/generations", cacheKey, user, pathname, null, rateCheck, requestBody);
}
// helper that reads usage files and returns a map of models used on a given server
// with the total request count for each model
var STATS_CACHE_TTL = 5 * 60 * 1e3;
var modelStatsCache = new Map();
async function getModelsFromStats(env, server) {
  let modelCounts = {};
  if (!env.MEMBERS_BUCKET || !server) return modelCounts;
  const statsCacheKey = `${server.owner_id||"core"}/${server.id}`;
  const statsNow = Date.now();
  const statsCached = modelStatsCache.get(statsCacheKey);
  if (statsCached && statsNow - statsCached.time < STATS_CACHE_TTL) {
    return statsCached.value;
  }
  try {
    const dates = [(d =>new Date(d.setDate(d.getDate()-1)))(new Date()), new Date()];
    let yesterday = true;
    for (const date of dates) {
      const dateKey = date.toISOString().split("T")[0];
      // usage files live at a deterministic daily key — a direct get is enough
      // (the previous list+get wasted an extra R2 operation per server/day)
      const usageKey = `custom_servers/${server.owner_id||"core"}/${server.id}/usage/${dateKey}.json`;
      try {
        const rec = await env.MEMBERS_BUCKET.get(usageKey);
        if (rec) {
          const json = await rec.json();
          if (json && json.models) {
            for (const [m, cnt] of Object.entries(json.models)) {
              modelCounts[m] = (modelCounts[m] || 0) + (cnt || 0);
            }
          }
        }
      } catch (e) {
        // ignore individual read errors
      }
      if (yesterday) {
        modelCounts = Object.fromEntries(Object.entries(modelCounts).filter(([k, c])=>c>2).map(([k, c])=>[k, Math.floor(c/2)]));
        yesterday = false;
      }
    }
  } catch (e) {
    console.error("Failed to retrieve stats for server", server.id, e);
  }
  modelStatsCache.set(statsCacheKey, { time: statsNow, value: modelCounts });
  return modelCounts;
}

// simple in‑memory cache for /v1/models responses
let modelsCache = null;
let modelsCacheTime = 0;
let modelToServerCache = null;

async function handleV1Models(request, env, user) {
  const now = Date.now();

  const cacheUserId = user ? user.id : "anonymous";
  // return cached result if recent — per user, so private server models of
  // one account never leak into another account's /v1/models response
  if (modelsCache && modelsCache.userId === cacheUserId && now - modelsCacheTime < 60_000 * 60) {
    modelToServerCache = modelsCache.modelToServer || modelToServerCache;
    // The model list can include private servers for the authenticated user,
    // so it must never be stored by a shared/CDN cache.
    return jsonResponse(modelsCache.payload, 200, { "Cache-Control": "no-store" });
  }

  let privateServers = [];
  if (user && user.custom_servers) {
    privateServers = user.custom_servers.filter((s) => !s.is_public);
  }
  const publicServersIndex = await getPublicServers(env);
  const allModels = {};

  // aggregate stats if bucket available
  if (env.MEMBERS_BUCKET) {
    const serversToCheck = [await getServerByLabel(env, "core"), ...privateServers, ...publicServersIndex.map(s => ({ id: s.id, label: s.label, owner_id: s.owner_id }))];
    const statsPromises = serversToCheck.map(s => getModelsFromStats(env, s).then(m => ({server: s, map: m})));
    const statsResults = await Promise.all(statsPromises);
    for (const { server, map } of statsResults) {
      for (const [m, cnt] of Object.entries(map)) {
        const key = server.id != "core" ? `${server.id}:${m}` : m;
        if (!allModels[key]) {
          allModels[key] = { id: key, owned_by: server.label, model: m, label: server.label ? `${server.label}:${m}`: m, server: server.id, requests: cnt };
        } else {
          allModels[key].requests = (allModels[key].requests || 0) + cnt;
        }
      }
    }
  }

  // convert and sort
  let result = Array.from(Object.values(allModels));
  result = result.filter(m => m.requests > 0); // only show models with usage for relevance
  result.sort((a, b) => (b.requests || 0) - (a.requests || 0));
  modelToServerCache = {};
  result.forEach(m => {
    if (!(m.model in modelToServerCache)) {
      modelToServerCache[m.model] = m.server;
    }
  });
  result.unshift({ id: "auto", label: "Auto (random public server)" });

  const payload = { data: result };
  modelsCache = { userId: cacheUserId, payload, modelToServer: { ...modelToServerCache } };
  modelsCacheTime = now;
  return jsonResponse(payload, 200, { "Cache-Control": "no-store" });
}
// Module-level request context set at the start of each fetch. jsonResponse
// reads this to persist any error response (status >= 400) to the KV error index.
// catch blocks that already call persistErrorToKv set `skipErrorLog` to avoid
// double-logging the same event.
var currentRequestContext = null;
// Error types that are client-side misconfigurations and repeat constantly
// (each unique user/IP logs once per error-cache TTL). They are returned to
// the caller but not persisted to the error index, which they previously flooded.
var UNLOGGED_ERROR_TYPES = new Set([
  "authentication_required",
  "model_not_allowed",
  "model_not_found",
  "not_found",
  // v1 endpoints reject user-provided keys with a static 403; this fires on
  // every misconfigured client request and previously flooded /api/errors.
  "authentication_error",
  // Schema-invalid chat bodies and oversized bodies are pure caller errors;
  // logging them would let anyone flood /api/errors without hitting a provider.
  "invalid_request_error",
  // Malformed / blocked /proxy targets are caller errors and would otherwise
  // let anyone flood the error log with requests.
  "proxy_error"
]);
function jsonResponse(data, status = 200, headers = {}) {
  if (status >= 400 && status != 402 && currentRequestContext && !currentRequestContext.skipErrorLog) {
    const ctx = currentRequestContext.ctx;
    const env = currentRequestContext.env;
    const request = currentRequestContext.request;
    const errorType = data?.error?.type;
    if (ctx && env && !(errorType && UNLOGGED_ERROR_TYPES.has(errorType))) {
      const message = typeof data?.error === "string"
        ? data.error
        : (data?.error?.message || JSON.stringify(data?.error || data));
      ctx.waitUntil(persistErrorToKv(env, new Error(message), {
        source: "jsonResponse",
        status,
        pathname: currentRequestContext.pathname,
        method: request.method,
        ip: getClientIP(request),
        userAgent: request.headers.get("user-agent"),
        requestId: request.headers.get("cf-ray") || null,
        server: request._g4fServer || null,
        model: request._g4fModel || null,
        userTier: request.cf?.country
      }));
    }
  }
  if (status >= 400 && data && typeof data === "object" && "error" in data) {
    data = { ...data, error: cleanErrorPayload(data.error) };
  }
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...currentCorsHeaders(),
      ...headers
    }
  });
}
function generateCacheKey(request, extra = null) {
  const url = new URL(request.url);
  // URLSearchParams has no enumerable own properties — Object.keys() always
  // returned [] here, so cache keys kept every query param (cache fragmentation).
  // Audio synthesis is a deterministic transformation of the text, model,
  // voice and seed, so keep those params for /audio/ requests. API keys are
  // never part of a cache key.
  const keepSynthesisParams = url.pathname.startsWith("/audio/");
  for (const key of [...url.searchParams.keys()]) {
    if (key === "key") {
      url.searchParams.delete(key);
      continue;
    }
    if (key === "url") {
      continue;
    }
    if (key === "seed" || key === "model") {
      if (!keepSynthesisParams) url.searchParams.delete(key);
      continue;
    }
    url.searchParams.delete(key);
  }
  url.searchParams.set("_method", request.method);
  if (extra) {
      url.searchParams.set("_extra", extra);
  }
  return url.toString();
}
// Options that do not change the answer, only how it is delivered or logged.
var POST_HASH_IGNORED_OPTIONS = new Set(["stream", "stream_options", "user", "metadata", "store", "prompt_cache_key"]);
// Hash the POST request body for chat/completions caching.
// Known test prompts ("ping", "hello", "test") are keyed by model, stream
// flag and the prompt itself, whatever system prompt a client puts in front.
// Everything else is keyed by the messages and all options that change the
// answer (tools, response_format, temperature, max_tokens, ...).
async function generatePostBodyHash(body) {
  try {
    const messages = body.messages || [];
    const lastMsg = messages[messages.length - 1];
    const lastContent = lastMsg
      ? (typeof lastMsg.content === 'string' ? lastMsg.content.toLowerCase() : '')
      : '';
    if ([
      "hi", "test", "ping", "hello",
      "hola", "gola", "Чао", "holaa",
      "say only okay",
      'say "ok" exactly. no other text.',
      "1+1=? one word",
      "who are you, and what can you do?",
      "reply with exactly: ok",
      "111",
      "what's 1 + 1?",
      "what is 2+2? reply in one short sentence",
      "respond with exactly the single word: ready",
      "hello, are you gpt 3.5?",
      "what is 1 + 1? reply with only the number",
      "responde solo: ok"
    ].includes(lastContent)
    || lastContent.endsWith("reply with the result only")
    || lastContent.startsWith("reply with just:")
    || lastContent.startsWith("reply with exactly:")
    || lastContent.startsWith("say ok")) {
      const model = body.model || '';
      return `${model}:${body.stream}:${await hashString(lastContent)}:test`;
    }
    for (const msg of messages) {
      if (msg && msg.content && typeof msg.content === 'string') {
        continue;
      }
      return null;
    }
    if (body.stream) {
      return null;
    }
    const options = Object.keys(body)
      .filter((name) => name !== "messages" && name !== "model" && !POST_HASH_IGNORED_OPTIONS.has(name))
      .sort()
      .map((name) => [name, body[name]]);
    return await hashString(`${body.model || ''}:${JSON.stringify(messages)}:${JSON.stringify(options)}`);
  } catch (e) {
    return null;
  }
}
async function getCachedResponse(request, cacheKey = null) {
  try {
    const url = new URL(request.url);
    if (url.searchParams.get("nocache")) return null;
    if (url.pathname.includes("/public-key")) return null;
    const key = cacheKey || generateCacheKey(request);
    const cacheRequest = new Request(`https://cache.example/${key}`, {
      method: "GET"
    });
    return await caches.default.match(cacheRequest);
  } catch (e) {
    console.error("Cache read error:", e);
    return null;
  }
}
async function setCachedResponse(request, response, cacheControl, cacheKey = null, ctx = null) {
  if (!response.ok) return;
  cacheKey = cacheKey || generateCacheKey(request);
  // Respect upstream no-cache directives unless this is a POST body-cache
  // entry (those are keyed by content hash and always short-lived).
  if (!cacheKey.startsWith("POST:") && (response.headers.get("Cache-Control") || "").includes("no-cache")) {
    return;
  }
  try {
    const cacheRequest = new Request(`https://cache.example/${cacheKey}`, {
      method: "GET"
    });
    let responseToCache;
    if ((response.headers.get("content-type") || "").startsWith("application/json")) {
      // A body can only be cloned once — the first clone() tees (and locks)
      // the stream, so the old `await response.clone().json()` followed by a
      // second `response.clone()` threw "This ReadableStream is currently
      // locked to a reader" and disabled caching for every JSON response.
      // Clone exactly once, read the copy as text (never throws on malformed
      // JSON) and rebuild the cached response from that text instead of
      // cloning the original a second time.
      const cloned = response.clone();
      const text = await cloned.text();
      try {
        const data = JSON.parse(text);
        if (data.choices && data.choices[0]) {
          const content = data.choices[0].message.content;
          if (!content || content == "User Safety: safe") {
            return;
          }
        }
      } catch (e) {
        // malformed JSON — nothing to filter, cache the body as-is
      }
      responseToCache = new Response(text, response);
    } else {
      responseToCache = response.clone();
    }
    if (!responseToCache.headers.has("Cache-Control")) {
      responseToCache.headers.set("Cache-Control", cacheControl);
    }
    responseToCache.headers.set("X-Cache", "HIT");
    // headers.set() returns undefined — the old check crashed on every write
    // and silently disabled the whole cache. Read the header instead.
    if (["no-store", "no-cache"].includes(responseToCache.headers.get("Cache-Control"))) return;
    const cacheOperation = caches.default.put(cacheRequest, responseToCache);
    if (ctx) {
      ctx.waitUntil(cacheOperation);
    } else {
      await cacheOperation;
    }
  } catch (e) {
    console.error("Cache write error:", e);
  }
}
// Cache "model not found" / "model not allowed" error responses so repeated
// requests for the same unknown model short-circuit from the edge cache
// instead of re-running the full server lookup and flooding /api/errors
// (these two errors made up the bulk of the error log). Short TTL so newly
// added servers/models start working quickly again.
var MODEL_ERROR_CACHE_TTL = "public, max-age=3600";
function getModelErrorCacheKey(pathname, model, serverId = null, userId = null) {
  return `MODEL-ERROR:${pathname || "-"}:${serverId || "-"}:${userId || "anon"}:${String(model || "").toLowerCase()}`;
}
async function getCachedModelError(request, pathname, model, serverId = null, userId = null) {
  try {
    const cacheRequest = new Request(`https://cache.example/${getModelErrorCacheKey(pathname, model, serverId, userId)}`, { method: "GET" });
    const cached = await caches.default.match(cacheRequest);
    if (cached) {
      const newResponse = new Response(cached.body, cached);
      newResponse.headers.set("X-Cache", "HIT");
      newResponse.headers.set("X-Model-Error-Cache", "HIT");
      // the first (uncached) response stored user-specific headers — drop them
      newResponse.headers.delete("X-User-Id");
      newResponse.headers.delete("X-User-Tier");
      return newResponse;
    }
  } catch (e) { }
  return null;
}
// Store an error response created by jsonResponse (which logged it once to
// the KV error index). Cached hits bypass jsonResponse, so repeats are not logged.
async function setCachedModelError(request, ctx, pathname, model, response, serverId = null, userId = null) {
  try {
    const responseToCache = response.clone();
    responseToCache.headers.set("Cache-Control", MODEL_ERROR_CACHE_TTL);
    responseToCache.headers.set("X-Cache", "HIT");
    const cacheRequest = new Request(`https://cache.example/${getModelErrorCacheKey(pathname, model, serverId, userId)}`, { method: "GET" });
    const cacheOperation = caches.default.put(cacheRequest, responseToCache);
    if (ctx) {
      ctx.waitUntil(cacheOperation);
    } else {
      await cacheOperation;
    }
  } catch (e) { }
}
// Set on every request this Worker sends to pass.g4f.space. The pass server
// copies it onto its own requests to g4f.space (a provider's backup_url such
// as g4f.space/api/groq), so when such a request would be proxied back to
// pass.g4f.space the Worker answers 508 instead of looping until a timeout.
var PASS_HOP_HEADER = "x-g4f-pass-hop";
// Only the pass server itself: other *.g4f.space hosts are provider modules
// of this Worker, which a request from the pass server may legitimately reach.
function isPassServerUrl(url) {
  try { return new URL(url).hostname.toLowerCase() === "pass.g4f.space"; } catch (e) { return false; }
}
function isPassHop(request) {
  return Boolean(request.headers.get(PASS_HOP_HEADER));
}
function passLoopResponse(request) {
  return jsonResponse({
    error: {
      message: "Routing loop: this request came from pass.g4f.space and would be proxied back to it. The provider needs its own API key on the server.",
      type: "routing_loop"
    }
  }, 508, getCorsHeaders(request));
}
// Credits of the caller, for the pass server's request log (/logs):
// - anonymous: cake credit in cents; x-credits is the balance before this
//   request, x-credits-used what the request is charged (prompt estimate).
// - signed-in: tier tokens; x-credits is what is left in the window,
//   x-credits-used what the window has used so far.
// Returns {} when nothing is known (e.g. a GET without a rate check).
async function passCreditHeaders(request, env, user, rateCheck) {
  const fmt = (value) => String(Math.round(Number(value) * 1e4) / 1e4);
  if (rateCheck && rateCheck.cakeCreditCents !== undefined) {
    return {
      "x-credits": fmt(rateCheck.cakeCreditCents),
      "x-credits-used": fmt(rateCheck.centsToCharge || 0),
      "x-credits-unit": "cents"
    };
  }
  if (user && rateCheck && Number.isFinite(rateCheck.maxTokens)) {
    // checkUserRateLimits sets limitTokens only once the window has usage;
    // before that the limit is the tier's daily one.
    const limit = rateCheck.limitTokens
      || (USER_TIER_LIMITS[user.tier] || USER_TIER_LIMITS.new).tokens.perDay;
    return {
      "x-credits": fmt(rateCheck.maxTokens),
      "x-credits-used": fmt(Math.max(0, limit - rateCheck.maxTokens)),
      "x-credits-unit": "tokens"
    };
  }
  if (!user && request.method === "POST") {
    // Ungated anonymous request: report the balance, nothing charged.
    try {
      return {
        "x-credits": fmt(await getCakeCreditCents(env, getClientIP(request))),
        "x-credits-used": "0",
        "x-credits-unit": "cents"
      };
    } catch (e) { /* no CAKE_KV: leave the headers out */ }
  }
  return {};
}
// Headers that must not be copied from the incoming request onto the
// pass.g4f.space subrequest:
// - host/connection/keep-alive/transfer-encoding/... are hop-by-hop headers.
//   Forwarding `host: g4f.space` makes the subrequest target this Worker
//   again on some runtimes instead of pass.g4f.space (an instant 1101 /
//   routing loop instead of a proxied response).
// - cf-* and x-forwarded-* describe the client edge connection; Cloudflare
//   adds its own values for the subrequest.
// - accept-encoding would make the runtime return the still-encoded body,
//   which then gets re-streamed with stale encoding/length headers.
// - user identity headers are set below and must not be spoofable by clients.
var PASS_PROXY_DROP_REQUEST_HEADERS = new Set([
  "host", "connection", "keep-alive", "proxy-connection",
  "proxy-authenticate", "proxy-authorization", "te", "trailer",
  "transfer-encoding", "upgrade", "content-length", "accept-encoding",
  "x-real-ip", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
  "x-user", "x-user-id", "x-user-tier", "x-user-provider",
  "g4f-api-key", "x-workspace-secret", "x-secret",
  "x-g4f-worker-hop", "x-g4f-worker-hop-sig",
  "x-credits", "x-credits-used", "x-credits-unit", PASS_HOP_HEADER
]);
// Content headers are recalculated when the Worker re-streams the body.
var PASS_PROXY_DROP_RESPONSE_HEADERS = new Set([
  "content-encoding", "content-length", "transfer-encoding",
  "connection", "keep-alive", "proxy-connection"
]);
async function buildPassProxyHeaders(request, user, pathname, env, rateCheck = null) {
  const headers = new Headers();
  for (const [name, value] of request.headers) {
    const key = name.toLowerCase();
    if (PASS_PROXY_DROP_REQUEST_HEADERS.has(key) || key.startsWith("cf-")) continue;
    headers.set(name, value);
  }
  const ip = request.headers.get('cf-connecting-ip') || '';
  const country = request.headers.get('cf-ipcountry') || 'XX';
  const ipSnippet = ip.substring(0, 4).replace(/[.:]/g, '');
  const xUser = `${country}:${(user?.username || user?.id) || ipSnippet}`;
  headers.set("x-user", xUser);
  if (user) {
    headers.set("x-user-provider", user.provider);
    headers.set("x-user-tier", user.tier);
  }
  if (!pathname.includes("/logs")) {
    // Secrets can be pasted with a trailing newline; Headers.set() rejects
    // any control character, which used to abort the whole proxy call.
    const passApiKey = typeof env.PASS_API_KEY === "string"
      ? env.PASS_API_KEY.trim()
      : "";
    if (passApiKey) headers.set("g4f-api-key", passApiKey);
  }
  headers.set(PASS_HOP_HEADER, "1");
  for (const [name, value] of Object.entries(await passCreditHeaders(request, env, user, rateCheck))) {
    headers.set(name, value);
  }
  return headers;
}
function sanitizePassProxyResponse(response, request) {
  // Keep the upstream status/headers, then drop the connection- and
  // encoding-specific ones that no longer describe the re-streamed body.
  // Building from `response` (instead of a copied Headers object) preserves
  // multi-value headers such as Set-Cookie.
  const newResponse = new Response(response.body, response);
  for (const name of PASS_PROXY_DROP_RESPONSE_HEADERS) newResponse.headers.delete(name);
  for (const [key, value] of Object.entries(getCorsHeaders(request))) {
    newResponse.headers.set(key, value);
  }
  return newResponse;
}
var BACKEND_WS_PATH = "/backend-api/v2/ws";
function isWebSocketUpgrade(request) {
  return (request.headers.get("Upgrade") || "").toLowerCase() === "websocket";
}
// The chat's backend-api over one WebSocket (same frames as the g4f server's
// g4f/api/backend_ws.py). The Worker serves the socket itself: each request
// frame becomes an ordinary Request that runs through this Worker's own fetch
// handler, so authentication, the anonymous cake-credit gate, usage tracking
// and the proxy to pass.g4f.space apply to it exactly as over HTTP. What the
// socket saves is the per-request edge overhead: TLS/HTTP round trips, CORS
// preflights and the edge rate limit per HTTP request.
//
// One Worker invocation holds the socket, and an invocation has a subrequest
// budget, so a socket serves BACKEND_WS_MAX_REQUESTS requests; later ones get
// {retry: true} errors and the socket closes once idle. The client reconnects
// and resends those (they never ran).
var BACKEND_WS_MAX_REQUESTS = 25;
var BACKEND_WS_MAX_PARALLEL = 8;
// An idle socket keeps its invocation open until Cloudflare kills it with an
// "internal error". Close it first; the client reconnects on its next request.
var BACKEND_WS_IDLE_MS = 5 * 60 * 1000;
var BACKEND_WS_TEXT_TYPES = ["text/", "application/json", "application/javascript", "application/xml", "application/x-ndjson", "+json", "+xml"];
// Headers taken from the WebSocket handshake for every request on it (the
// caller's IP and country, and what the browser sent with the upgrade).
var BACKEND_WS_HANDSHAKE_HEADERS = ["cf-connecting-ip", "cf-ipcountry", "cf-ray", "x-forwarded-for", "origin", "user-agent", "accept-language", "cookie"];
var BACKEND_WS_DROPPED_HEADERS = new Set(["host", "connection", "upgrade", "content-length", "transfer-encoding", "accept-encoding", ...BACKEND_WS_HANDSHAKE_HEADERS]);
function backendWsCleanHeaders(headers) {
  const cleaned = {};
  if (!headers || typeof headers !== "object") return cleaned;
  for (const [key, value] of Object.entries(headers)) {
    const name = String(key).trim().toLowerCase();
    if (!name || value === null || value === undefined) continue;
    if (BACKEND_WS_DROPPED_HEADERS.has(name) || name.startsWith("cf-") || name.startsWith("sec-websocket")) continue;
    cleaned[name] = String(value);
  }
  return cleaned;
}
function backendWsIsText(contentType) {
  const type = (contentType || "").toLowerCase();
  return BACKEND_WS_TEXT_TYPES.some((marker) => type.includes(marker));
}
function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
function base64ToBytes(text) {
  const binary = atob(text || "");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
function handleBackendWebSocket(request, env, ctx, dispatch = (req) => custom_worker_default.fetch(req, env, ctx)) {
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();
  const origin = new URL(request.url).origin;
  const handshake = {};
  for (const name of BACKEND_WS_HANDSHAKE_HEADERS) {
    const value = request.headers.get(name);
    if (value) handshake[name] = value;
  }
  const state = { hello: null, served: 0, active: new Map(), closed: false };
  const send = (message) => {
    if (state.closed) return;
    try {
      server.send(JSON.stringify(message));
    } catch (e) {
      state.closed = true;
    }
  };
  const close = (code, reason) => {
    if (state.closed) return;
    state.closed = true;
    clearTimeout(idleTimer);
    try { server.close(code, reason); } catch (e) { /* already closed */ }
  };
  let idleTimer;
  const restartIdleTimer = () => {
    clearTimeout(idleTimer);
    if (state.closed) return;
    idleTimer = setTimeout(() => {
      // A running request restarts the timer when it ends.
      if (state.active.size === 0) close(4000, "idle: reconnect");
    }, BACKEND_WS_IDLE_MS);
  };
  restartIdleTimer();
  const closeWhenSpent = () => {
    if (state.served >= BACKEND_WS_MAX_REQUESTS && state.active.size === 0) {
      close(4000, "request budget used: reconnect");
    }
  };
  const buildRequest = (method, path, headers, body, signal) => {
    const init = { method, headers: { ...headers, ...handshake }, signal };
    if (body !== undefined && method !== "GET" && method !== "HEAD") init.body = body;
    const inner = new Request(origin + path, init);
    // Handlers read request.cf (country, ASN) for gating.
    try { Object.defineProperty(inner, "cf", { value: request.cf }); } catch (e) { /* read-only */ }
    return inner;
  };
  const run = async (id, method, path, headers, body, collect = false) => {
    const controller = new AbortController();
    if (!collect) state.active.set(id, controller);
    try {
      const response = await dispatch(buildRequest(method, path, { ...(state.hello || {}), ...headers }, body, controller.signal));
      if (controller.signal.aborted) {
        // Cancelled before the answer: the listener below would miss it.
        await response.body?.cancel().catch(() => {});
        return;
      }
      const responseHeaders = {};
      for (const [key, value] of response.headers) responseHeaders[key.toLowerCase()] = value;
      if (collect) return { status: response.status, text: await response.text() };
      send({ type: "response", id, status: response.status, headers: responseHeaders });
      if (response.body) {
        const reader = response.body.getReader();
        controller.signal.addEventListener("abort", () => reader.cancel().catch(() => {}), { once: true });
        const decoder = backendWsIsText(responseHeaders["content-type"]) ? new TextDecoder() : null;
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (state.closed) { await reader.cancel().catch(() => {}); return; }
          if (!value || !value.length) continue;
          if (decoder) {
            const text = decoder.decode(value, { stream: true });
            if (text) send({ type: "data", id, data: text });
          } else {
            send({ type: "data", id, data_b64: bytesToBase64(value) });
          }
        }
        if (decoder) {
          const tail = decoder.decode();
          if (tail) send({ type: "data", id, data: tail });
        }
      }
      send({ type: "end", id });
    } catch (error) {
      if (collect) throw error;
      if (!controller.signal.aborted) send({ type: "error", id, message: error?.message || String(error) });
    } finally {
      if (!collect) {
        state.active.delete(id);
        restartIdleTimer();
        closeWhenSpent();
      }
    }
  };
  const onHello = async (message) => {
    // The handshake (cf-connecting-ip, origin, ...) always wins over hello
    // headers; the x-secret is dropped by the pass proxy like over HTTP.
    state.hello = backendWsCleanHeaders(message.headers);
    let version = null;
    let user = null;
    try {
      const result = await run("hello", "GET", "/backend-api/v2/version?cache=true", {}, undefined, true);
      if (result.status === 200) version = JSON.parse(result.text);
    } catch (e) { /* the hello works without a version */ }
    try {
      const authed = await authenticateRequest(buildRequest("GET", "/backend-api/v2/ws", state.hello), env);
      if (authed) user = authed.username || authed.id || null;
    } catch (e) { /* anonymous */ }
    send({ type: "hello", version, user });
  };
  const onMessage = async (event) => {
    // After close(4000) the client resends what was not answered: running a
    // late frame here too would execute it twice.
    if (state.closed) return;
    restartIdleTimer();
    let message;
    try {
      message = JSON.parse(typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data));
    } catch (e) {
      return;
    }
    if (!message || typeof message !== "object") return;
    if (message.type === "hello") return onHello(message);
    if (message.type === "ping") return send({ type: "pong" });
    if (message.type === "cancel") {
      state.active.get(String(message.id ?? ""))?.abort();
      return;
    }
    if (message.type !== "request") return;
    const id = String(message.id ?? "");
    if (!state.hello) return send({ type: "error", id, message: "expected a hello message first" });
    if (!id || state.active.has(id)) return send({ type: "error", id, message: "a request needs a new, unique id" });
    if (state.served >= BACKEND_WS_MAX_REQUESTS) {
      send({ type: "error", id, retry: true, message: "socket request budget used: reconnect" });
      return closeWhenSpent();
    }
    if (state.active.size >= BACKEND_WS_MAX_PARALLEL) return send({ type: "error", id, retry: true, message: "too many parallel requests" });
    const path = String(message.path || "");
    const routePath = path.split("?")[0];
    if ((!path.startsWith("/backend-api/") && routePath !== "/mcp") || routePath === BACKEND_WS_PATH) {
      return send({ type: "error", id, message: `path not allowed on the backend socket: ${path}` });
    }
    state.served++;
    const method = String(message.method || "GET").toUpperCase();
    let body;
    try {
      body = "body_b64" in message ? base64ToBytes(message.body_b64) : (message.body ?? undefined);
    } catch (e) {
      return send({ type: "error", id, message: "invalid body_b64" });
    }
    await run(id, method, path, backendWsCleanHeaders(message.headers), body);
  };
  server.addEventListener("message", (event) => {
    ctx.waitUntil(onMessage(event).catch((error) => console.error("backend ws:", error)));
  });
  const onClose = () => {
    // Answer the close, or the socket (and this invocation) stays half open.
    close(1000, "");
    for (const controller of state.active.values()) controller.abort();
    state.active.clear();
  };
  server.addEventListener("close", onClose);
  server.addEventListener("error", onClose);
  return new Response(null, { status: 101, webSocket: client });
}
async function proxyToPassG4f(request, env, pathname, search, user, cacheKey, ctx, rateCheck = null) {
  if (isPassHop(request)) return passLoopResponse(request);
  // block anonymous requests originating from certain cloud providers
  // (Cloudflare sets `request.cf.asOrganization` for the source ASN/org).
  const org = request.cf?.asOrganization || request.cf?.country || null;
  // if ( request.headers.get("host") != "api.gpt4free.workers.dev")
  if (!user && org && BLOCKED_ORGS.includes(org)) {
    return jsonResponse({
      error: {
        message: `Access from "${org}" blocked. Sign up at g4f.dev/members.html for access from cloud.`,
        type: "authentication_required"
      }
    }, 403);
  }
  const headers = await buildPassProxyHeaders(request, user, pathname, env, rateCheck);
  const passParams = new URLSearchParams(search || "");
  passParams.delete("admin_api_key");
  const passSearch = passParams.toString();
  const targetUrl = `https://pass.g4f.space${pathname}${passSearch ? `?${passSearch}` : ""}`;
  // If this Worker itself is mounted on pass.g4f.space (for example a split
  // deployment whose core server is also pass.g4f.space), proxying here would
  // call ourselves. Cloudflare reports that as an opaque 1101/522; return a
  // clear error instead.
  try {
    if (new URL(request.url).hostname.toLowerCase() === "pass.g4f.space") {
      return jsonResponse({
        error: {
          message: "pass.g4f.space is proxying to itself. Deploy the pass backend on a different hostname or run this Worker on the API host only.",
          type: "routing_loop"
        }
      }, 508);
    }
  } catch (e) { /* request.url is always absolute in Workers */ }
  const fetchOptions = {
    method: request.method,
    headers,
    // Stop the backend when the client disconnects or cancels a request on
    // the backend socket, also while it has not answered yet.
    ...(request.signal ? { signal: request.signal } : {})
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    fetchOptions.body = request.clone().body;
  }
  const releasePassSlot = await acquirePassSlot();
  let response;
  try {
    response = await fetch(targetUrl, fetchOptions);
  } catch (error) {
    if (request.signal?.aborted) return new Response(null, { status: 499 });
    console.error("Pass proxy fetch error:", targetUrl, error);
    return jsonResponse({
      error: {
        message: "Pass proxy error: " + (error?.message || error),
        type: "proxy_error"
      }
    }, 502);
  } finally {
    releasePassSlot();
  }
  if (response.status === 429) {
    const retryAfter = response.headers.get("Retry-After");
    return Response.json({
      error: {
        message: "Rate limit exceeded. Please retry later.",
        type: "rate_limit_exceeded",
        code: 429
      }
    }, {
      status: 429,
      headers: {
        ...(retryAfter ? { "Retry-After": retryAfter } : {}),
        ...getCorsHeaders(request)
      }
    });
  }
  if (!response.ok) {
    response = await cleanUpstreamErrorResponse(response);
  } else if ((response.headers.get("content-type") || "").includes("text/event-stream") && response.body) {
    // Clean error events in streams (curl errors from the Python backend)
    // and cancel the upstream when the client disconnects.
    response = new Response(usageTrackingBody(response).body, response);
  }
  const newResponse = sanitizePassProxyResponse(response, request);
  if (request.method === "GET" && response.ok) {
    ctx.waitUntil(setCachedResponse(request, newResponse.clone(), CACHE_HEADERS.SHORT, cacheKey, ctx));
  }
  return newResponse;
}
export {
  autoProviderOrder as _autoProviderOrderForTest,
  custom_worker_default as default,
  filterProviderAllowedModels,
  getCorsHeaders
};