// g4f.space router Worker.
//
// This is the entry point used by `npx wrangler deploy` from the repository
// root. It keeps the API worker, auth/members worker, Puter worker,
// Pollinations, Ollama, OpenRouter, Gemini, cake, and challenge workers in one
// deployment so that a single command can serve all of them:
//
//   https://g4f.space/v1                     -> API worker
//   https://g4f.space/api/puter/*            -> API worker -> Puter
//   https://g4f.space/api/pollinations/*     -> API worker -> Pollinations
//   https://g4f.space/api/community/*        -> API worker -> Pollinations (community tier)
//   https://g4f.space/api/ollama/*           -> API worker -> Ollama
//   https://g4f.space/api/openrouter/*       -> API worker -> OpenRouter
//   https://g4f.space/api/gemini/*           -> API worker -> Gemini
//   https://g4f.space/cake/*                 -> cake worker
//   https://g4f.space/challenge/*            -> challenge worker
//   https://g4f.space/members/*              -> auth/members worker
//   https://g4f.space/v1/secret/*            -> auth/members worker
//
//   https://puter.g4f.space/*                -> API worker -> Puter
//   https://pollinations.g4f.space/*         -> API worker -> Pollinations
//   https://community.g4f.space/*            -> API worker -> Pollinations (community tier)
//   https://ollama.g4f.space/*               -> API worker -> Ollama
//   https://openrouter.g4f.space/*           -> API worker -> OpenRouter
//   https://gemini.g4f.space/*               -> API worker -> Gemini
//   https://cake.g4f.space/*                 -> cake worker
//   https://challenge.g4f.space/*            -> challenge worker
//   https://auth.g4f.space/*                 -> auth/members worker
//
// Every public API request goes through the API worker first, so its auth,
// API-key handling, rate limits, credit gate and usage tracking are applied
// before a provider is called. The API worker invokes the provider modules
// directly via the PROVIDER_WORKERS registry below (no network hop, no
// recursion). The auth worker is called directly for member and encrypted
// secret-store routes, which the API worker does not implement.
//
// Deploying this Worker does not upload the static site, which is what
// previously triggered the "Asset too large" error from Wrangler's automatic
// static-site detection.

import apiWorker, { getCorsHeaders } from "./api-worker.js";
import authWorker from "./auth-worker.js";
import puterWorker from "./puter-worker.js";
import pollinationsWorker from "./pollinations.js";
import ollamaWorker from "./ollama.js";
import openrouterWorker from "./openrouter.js";
import geminiWorker from "./gemini.js";
import cakeWorker from "./cake-worker.js";
import challengeWorker from "./challenge-worker.js";
import { handleLiveChatRequest, LiveChatRoom } from "./live-chat.js";

// Durable Object class must be exported from the entry point (wrangler.toml
// binds LIVE_CHAT_ROOM to it).
export { LiveChatRoom };

// crypto.randomUUID() is not allowed during module evaluation in Workers, so
// generate the per-isolate version lazily inside the fetch handler.
let workerVersion = null;
function getWorkerVersion() {
  workerVersion ??= "2026-11-30-" + crypto.randomUUID().substring(0, 4);
  return workerVersion;
}

const PROVIDER_WORKERS = {
  puter: puterWorker,
  pollinations: pollinationsWorker,
  ollama: ollamaWorker,
  openrouter: openrouterWorker,
  gemini: geminiWorker
};

const PROVIDERS = [
  { name: "puter", hosts: new Set(["puter.g4f.space"]), prefix: "/api/puter" },
  { name: "pollinations", hosts: new Set(["pollinations.g4f.space"]), prefix: "/api/pollinations" },
  { name: "community", hosts: new Set(["community.g4f.space"]), prefix: "/api/community" },
  { name: "ollama", hosts: new Set(["ollama.g4f.space"]), prefix: "/api/ollama" },
  { name: "openrouter", hosts: new Set(["openrouter.g4f.space"]), prefix: "/api/openrouter" },
  { name: "gemini", hosts: new Set(["gemini.g4f.space"]), prefix: "/api/gemini" }
];

const MAIN_HOSTS = new Set(["g4f.space", "www.g4f.space", "api.g4f.space"]);
const AUTH_HOSTS = new Set(["auth.g4f.space"]);
const CAKE_HOSTS = new Set(["cake.g4f.space"]);
const CHALLENGE_HOSTS = new Set(["challenge.g4f.space"]);
const G4F_SPACE_API_PATHS = [
  "/v1",
  "/api",
  "/custom",
  "/members",
  "/backend-api",
  "/media",
  "/thumbnail",
  "/screenshot",
  "/search",
  "/files",
  "/pa",
  "/proxy",
  "/cake",
  "/challenge",
  "/openapi.json",
  "/mcp",
  "/audio",
  "/live-chat"
];
const G4F_API_PATHS = [
  "/v1",
  "/api",
  "/custom",
  "/backend-api",
  "/openapi.json",
  "/mcp"
];

function isApiPath(pathname) {
  return G4F_API_PATHS.some((prefix) =>
    pathname.startsWith(`${prefix}/`)
  );
}

function isG4fSpaceApiPath(pathname) {
  return G4F_SPACE_API_PATHS.some((prefix) =>
    pathname === prefix || pathname.startsWith(`${prefix}/`)
  ) || pathname.endsWith("/chat/") || pathname.includes("/dist/");
}

function isForbiddenPath(pathname) {
  // The text to speak: "how do I debug this" is no request for a debug page.
  if (pathname.startsWith("/audio/")) return false;
  return pathname.startsWith("/.") || pathname.startsWith("/_")
    || pathname.endsWith(".py") || pathname.endsWith(".php")
    || pathname.endsWith(".sql") || pathname.endsWith(".bak")
    || pathname.endsWith("/env") || pathname.includes(".env")
    || pathname.includes("_profiler") || pathname.includes("debug")
    || pathname.includes(".git") || pathname.includes("heapdump")
    || ["/robots.txt", "/sitemap.xml"].includes(pathname)
}

function notFoundResponse(request) {
  return Response.json({
    error: {
      message: "Not Found",
      type: "not_found"
    }
  }, {
    status: 404,
    headers: {
      "Cache-Control": "no-store",
      ...getCorsHeaders(request)
    }
  });
}

function redirectResponse(request, location) {
  return new Response(null, {
    status: 301,
    headers: {
      "Location": location,
      "Cache-Control": "no-store",
      ...getCorsHeaders(request)
    }
  });
}

// The auth/members worker owns member management and the encrypted secret
// conversation store. Dispatch these before the API worker so member routes
// are not answered with the API's 404/API handling.
function isAuthRequest(url) {
  const path = url.pathname;
  return AUTH_HOSTS.has(url.hostname.toLowerCase()) ||
    path === "/members" ||
    path.startsWith("/members/") ||
    path === "/revoke" ||
    path === "/v1/secret" ||
    path.startsWith("/v1/secret/");
}

// Run auth requests on the canonical auth host so OAuth callbacks and cookies
// use the same origin even when reached through g4f.space.
function authRequest(request) {
  const url = new URL(request.url);
  if (!AUTH_HOSTS.has(url.hostname.toLowerCase())) {
    url.hostname = "auth.g4f.space";
    return new Request(url, request);
  }
  return request;
}

// The cake and challenge modules are plain Web-API workers. They are mounted
// on path prefixes (`/cake/*`, `/challenge/*`) and can also be reached through
// their own hostnames. Both workers normalize bare paths internally, so the
// original Request is passed through unchanged — this preserves `request.cf`
// (TLS/HTTP fingerprint, bot management, geo) for the starter bot check.
function isCakeRequest(url) {
  return CAKE_HOSTS.has(url.hostname.toLowerCase()) ||
    url.pathname === "/cake" ||
    url.pathname.startsWith("/cake/");
}

function isChallengeRequest(url) {
  return CHALLENGE_HOSTS.has(url.hostname.toLowerCase()) ||
    url.pathname === "/challenge" ||
    url.pathname.startsWith("/challenge/");
}

// Hand the challenge worker the cake module directly so redeeming a challenge
// credit needs neither a public network hop nor an extra billed subrequest.
function challengeEnv(env) {
  return { ...env, CAKE_WORKER: cakeWorker };
}

const LOOP_HEADER = "x-g4f-worker-hop";
const LOOP_SIGNATURE_HEADER = "x-g4f-worker-hop-sig";

// The hop counter decides whether a request may skip the API worker (the
// loop-breaker below), so it must never be client-controlled: a bare
// `x-g4f-worker-hop: 3` from the internet used to bypass the API worker's
// auth/credit gate entirely. Internal passes therefore carry an
// HMAC-SHA256 signature over the counter, keyed by a deployment secret
// (ROUTER_HOP_SECRET if set, otherwise an existing secret that is never
// shared with outside parties — deliberately not PASS_API_KEY, which is
// sent to pass servers). Unsigned or badly signed counters are ignored
// and stripped. Without any secret configured the loop-breaker simply
// never triggers and every request takes the normal gated path.
function workerHopSecret(env) {
  return env?.ROUTER_HOP_SECRET || env?.CHALLENGE_JWT_SECRET || env?.ADMIN_API_KEY || null;
}

async function workerHopSignature(env, hop) {
  const secret = workerHopSecret(env);
  if (!secret) return null;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`g4f-worker-hop:v1:${hop}`)
  );
  return [...new Uint8Array(signature)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

// Headers for an internal pass at the given hop count. Exported for tests
// that simulate a request which already passed through the API worker.
export async function workerHopHeaders(env, hop) {
  const signature = await workerHopSignature(env, hop);
  return signature
    ? { [LOOP_HEADER]: String(hop), [LOOP_SIGNATURE_HEADER]: signature }
    : {};
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// The verified internal hop count, or 0 for external/unsigned requests.
async function verifiedWorkerHop(request, env) {
  const raw = request.headers.get(LOOP_HEADER);
  if (!raw || !/^\d+$/.test(raw.trim())) return 0;
  const hop = Number.parseInt(raw, 10);
  const expected = await workerHopSignature(env, hop);
  if (!expected) return 0;
  return timingSafeEqual(request.headers.get(LOOP_SIGNATURE_HEADER) || "", expected) ? hop : 0;
}


// `?admin_api_key=` is honored only by the admin endpoints below (cake
// credit-by-IP, challenge translations delete/check, /api/errors). Everywhere
// else it is stripped at the router boundary so the key can never leak to a
// provider upstream, the auth worker, or a redirect target, and it never
// becomes a bypass of the API auth/credit gate (the signed hop is unchanged).
function isAdminParamPath(pathname) {
  return pathname === "/api/errors" ||
    pathname === "/api/stats" ||
    /^\/(cake\/)?credit\//.test(pathname) ||
    pathname === "/challenge/translations" ||
    pathname === "/translations" ||
    pathname === "/challenge/translations/check" ||
    pathname === "/translations/check";
}
function stripAdminApiKeyParam(request, pathname) {
  if (isAdminParamPath(pathname)) return request;
  const url = new URL(request.url);
  if (!url.searchParams.has("admin_api_key")) return request;
  url.searchParams.delete("admin_api_key");
  return new Request(url, request);
}

function stripWorkerHopHeaders(request) {
  if (!request.headers.has(LOOP_HEADER) && !request.headers.has(LOOP_SIGNATURE_HEADER)) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.delete(LOOP_HEADER);
  headers.delete(LOOP_SIGNATURE_HEADER);
  return new Request(request, { headers });
}

// Allow up to two internal passes, then reject. A provider normally needs at
// most one pass through the router; repeated passes mean the API worker is
// fetching a provider's public hostname instead of calling its bundled module.
// Returning a clear 508 is better than letting Cloudflare time out with 522.
function loopResponse() {
  return Response.json({
    error: {
      message: "Provider routing loop detected. The API worker must call the bundled provider module, not its public subdomain.",
      type: "routing_loop"
    }
  }, {
    status: 508,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store"
    }
  });
}

// Last-resort loop breaker: the original request already passed through the
// API worker (auth/rate limits), so call the provider module directly instead
// of returning an error.
function providerForUrl(url) {
  const host = url.hostname.toLowerCase();
  const byHost = PROVIDERS.find((entry) => entry.hosts.has(host));
  if (byHost) return byHost;
  return PROVIDERS.find((entry) => url.pathname === entry.prefix || url.pathname.startsWith(entry.prefix + "/")) || null;
}

function directProviderRequest(request, provider) {
  const url = new URL(request.url);
  let path = url.pathname;
  const index = path.indexOf(provider.prefix);
  if (index !== -1) {
    path = path.slice(index + provider.prefix.length) || "/";
  }
  if (provider.name === "community" && !path.startsWith("/community/")) {
    path = "/community" + (path === "/" ? "/" : path);
  }
  url.pathname = path;
  url.hostname = `${provider.name}.g4f.space`;
  // Terminal dispatch: never hand the signed hop to a provider module,
  // which might forward it to an upstream that could replay it.
  return stripWorkerHopHeaders(new Request(url, request));
}

// Give the API worker direct access to the provider modules. Spreading keeps
// the normal Cloudflare bindings (KV, D1, R2, vars) intact.
// `internal` marks a pass with a verified hop signature: its first pass was
// authenticated already, so the API worker does not ask for a login again.
// It travels in env, where no client can set it.
function apiEnv(env, internal = false) {
  return { ...env, PROVIDER_WORKERS, INTERNAL_PASS: internal };
}

// Map a provider subdomain request onto the shared-host /api/<provider> route
// so the API worker's normal provider handling (and limits) applies.
async function rewriteSubdomain(request, provider, hop, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path !== provider.prefix && !path.startsWith(provider.prefix + "/")) {
    url.pathname = provider.prefix + (path === "/" ? "" : path);
  }
  // Run the request through the API worker's main-host path, not its
  // <provider>.g4f.space subdomain branch, so auth and rate limits apply.
  url.hostname = "g4f.space";
  const rewritten = new Request(url, request);
  const headers = new Headers(rewritten.headers);
  headers.delete(LOOP_HEADER);
  headers.delete(LOOP_SIGNATURE_HEADER);
  // Only the router mints hop counters, signed so a later pass through
  // this router can tell them apart from client-supplied headers.
  for (const [name, value] of Object.entries(await workerHopHeaders(env, hop + 1))) {
    headers.set(name, value);
  }
  return new Request(rewritten, { headers });
}

// /api/headers is a public diagnostic echo. It must never reflect credential
// material back: the response carries CORS headers (credentialed for
// allowlisted origins, wildcard otherwise), so echoing Authorization,
// Cookie, API keys or the signed worker-hop header would hand secrets to
// any script able to read the response, and to logs/proxies in between.
// Redact by name pattern (so a future secret header is covered without
// updating a denylist) plus the internal/secret-store headers whose names
// carry no tell-tale substring. Presence stays visible for debugging.
const SENSITIVE_HEADER_NAMES = new Set([
  "x-raw-blob",
  LOOP_HEADER,
  LOOP_SIGNATURE_HEADER
]);
const SENSITIVE_HEADER_PATTERN = /authorization|cookie|credential|password|passwd|secret|token|api[-_]?key/i;

function isSensitiveHeader(name) {
  const normalized = name.toLowerCase();
  return SENSITIVE_HEADER_NAMES.has(normalized) || SENSITIVE_HEADER_PATTERN.test(normalized);
}

// Only the geo/network fields of request.cf are diagnostic. The rest
// (botManagement scores and JA3/JA4 fingerprints, tlsClientAuth certificate
// fields, clientTrustScore) must not be reflected to callers.
const CF_DIAGNOSTIC_FIELDS = [
  "asn", "asOrganization", "city", "colo", "continent", "country",
  "httpProtocol", "latitude", "longitude", "metroCode", "postalCode",
  "region", "regionCode", "timezone", "tlsCipher", "tlsVersion"
];

function headersDiagnosticResponse(request) {
  const headers = {};
  for (const [name, value] of request.headers.entries()) {
    headers[name] = isSensitiveHeader(name) ? "[redacted]" : value;
  }
  const cf = {};
  for (const field of CF_DIAGNOSTIC_FIELDS) {
    if (request.cf && request.cf[field] !== undefined) cf[field] = request.cf[field];
  }
  return Response.json({ ...headers, cf }, { headers: { "Cache-Control": "no-store" } });
}

function versionResponse(env, version) {
  return Response.json({
    worker: "g4f.space-router",
    version,
    providerWorkers: Object.keys(env.PROVIDER_WORKERS || PROVIDER_WORKERS),
    workers: ["api", "auth", "puter", "pollinations", "ollama", "openrouter", "gemini", "cake", "challenge", "live-chat"],
    hosts: ["g4f.space", "www.g4f.space", "api.g4f.space", "auth.g4f.space", "puter.g4f.space", "pollinations.g4f.space", "community.g4f.space", "ollama.g4f.space", "openrouter.g4f.space", "gemini.g4f.space", "cake.g4f.space", "challenge.g4f.space"]
  }, {
    headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" }
  });
}

function withVersion(request, response, version) {
  // A WebSocket upgrade (101) cannot be rebuilt with new Response().
  if (response.status === 101 || response.webSocket) return response;
  const wrapped = new Response(response.body, response);
  wrapped.headers.set("X-G4F-Worker", `router/${version}`);
  // Apply CORS at the router boundary too: paths handled here (redirects,
  // 404s, /country-ip, /api/headers) never reach a worker that would add it.
  const corsHeaders = getCorsHeaders(request);
  for (const [key, value] of Object.entries(corsHeaders)) {
    if (key === "Access-Control-Allow-Headers" || key === "Access-Control-Expose-Headers" || key === "Vary") {
      // The auth worker allows headers (notably x-raw-blob) that the API
      // worker's list did not always include. Merge instead of overwriting so
      // the boundary can never narrow what an inner worker already allowed.
      const existing = wrapped.headers.get(key);
      if (existing) {
        const merged = [
          ...new Set(
            `${existing},${value}`
              .split(",")
              .map((item) => item.trim())
              .filter(Boolean)
          )
        ];
        wrapped.headers.set(key, merged.join(", "));
        continue;
      }
    }
    wrapped.headers.set(key, value);
  }
  // A wildcard origin must never travel with Allow-Credentials (an inner
  // worker may have set it): browsers reject that pair outright, which broke
  // credentialed requests from origins outside the allowlist.
  if (wrapped.headers.get("Access-Control-Allow-Origin") === "*") {
    wrapped.headers.delete("Access-Control-Allow-Credentials");
  }
  // A browser request carries an Origin, so its response gets an
  // origin-specific CORS header. Never let Cloudflare's edge cache reuse that
  // response (or a wildcard one cached earlier) for a different Origin: the
  // cached CORS headers would not match the caller and fetch() would fail.
  // Internal cache writes happen before this wrapper and are unaffected.
  const origin = request.headers.get("Origin");
  const url = new URL(request.url);
  if (origin && isG4fSpaceApiPath(url.pathname)) {
    const cacheControl = wrapped.headers.get("Cache-Control") || "";
    if (!/no-store|no-cache/i.test(cacheControl)) {
      wrapped.headers.set("Cache-Control", "private, max-age=0, must-revalidate");
    }
  }
  return wrapped;
}

export default {
  async fetch(request, env, ctx) {
    request = stripAdminApiKeyParam(request, new URL(request.url).pathname);
    const url = new URL(request.url);
    const host = url.hostname.toLowerCase();
    const pathname = url.pathname;
    const version = getWorkerVersion();
    if (pathname === "/api/headers") {
        return withVersion(request, headersDiagnosticResponse(request), version);
    }
    if (pathname === "/country-ip") {
        return withVersion(request, Response.json({country: request.cf?.country ?? null, colo: request.cf?.colo ?? null}, {headers: {"Cache-Control": "no-store"}}), version);
    }
    // Answer the version probe before the static-site redirect below, which
    // would otherwise send g4f.space/version to g4f.dev.
    if (pathname === "/api/version" || pathname === "/version") {
      return versionResponse(apiEnv(env), version);
    }
    if ((host === "g4f.space" && !isG4fSpaceApiPath(pathname)) || isForbiddenPath(pathname)) {
      if (isApiPath(pathname)) {
        return withVersion(request, notFoundResponse(request), version);
      }
      return withVersion(request, redirectResponse(request, `https://g4f.dev${pathname}${url.search}`), version);
    }
    // Only a router-signed counter counts as an internal pass. A
    // client-supplied hop header is stripped so downstream workers (and
    // the API worker's forwarding) never see an unverified value.
    const hop = await verifiedWorkerHop(request, env);
    if (hop === 0) {
      request = stripWorkerHopHeaders(request);
    }
    if (hop >= 3) {
      const provider = providerForUrl(url);
      const worker = provider && (PROVIDER_WORKERS[provider.name] || (provider.name === "community" ? pollinationsWorker : null));
      if (worker) {
        return withVersion(request, await worker.fetch(directProviderRequest(request, provider), apiEnv(env), ctx), version);
      }
      return loopResponse();
    }
    if (pathname === "/live-chat/ws") {
      return withVersion(request, await handleLiveChatRequest(request, env), version);
    }
    if (isCakeRequest(url)) {
      return withVersion(request, await cakeWorker.fetch(request, env, ctx), version);
    }
    if (isChallengeRequest(url)) {
      return withVersion(request, await challengeWorker.fetch(request, challengeEnv(env), ctx), version);
    }
    if (isAuthRequest(url)) {
      return withVersion(request, await authWorker.fetch(authRequest(request), env, ctx), version);
    }
    const provider = PROVIDERS.find((entry) => entry.hosts.has(host));
    if (provider && !MAIN_HOSTS.has(host)) {
      return withVersion(request, await apiWorker.fetch(await rewriteSubdomain(request, provider, hop, env), apiEnv(env, hop > 0), ctx), version);
    }
    return withVersion(request, await apiWorker.fetch(request, apiEnv(env, hop > 0), ctx), version);
  },

  async scheduled(event, env, ctx) {
    const tasks = [];
    if (typeof apiWorker.scheduled === "function") {
      tasks.push(apiWorker.scheduled(event, apiEnv(env), ctx));
    }
    if (typeof authWorker.scheduled === "function") {
      tasks.push(authWorker.scheduled(event, env, ctx));
    }
    if (typeof pollinationsWorker.scheduled === "function") {
      tasks.push(pollinationsWorker.scheduled(event, apiEnv(env), ctx));
    }
    await Promise.allSettled(tasks);
  }
};
