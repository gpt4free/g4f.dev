/**
 * Shared request guards for the standalone provider workers.
 *
 * Two guards live here so every worker applies them identically instead of
 * growing another copy of the fixed-window limiter that openrouter.js and
 * pollinations.js already carry:
 *
 * 1. Shared-key rate limiting. Several standalone workers fall back to a
 *    server-side env key when the caller supplies none (NVIDIA, Gemini,
 *    Ollama, Cohere, Qwen, CF AI, Onyx), and the API worker marks requests
 *    it proxied with a stored key via `X-G4F-Server-Key: 1`. Those requests
 *    spend a shared credential, so they get a per-IP fixed-window cap
 *    (default 15/min, `RATE_LIMIT_PER_MINUTE` overrides, `0` disables —
 *    the same env contract as openrouter.js). Requests carrying the
 *    caller's own key are never counted: their quota is upstream's job.
 *    Only state-changing methods count; model listings and health checks
 *    stay free so picker polling cannot lock a user out of chat.
 *
 *    The counter is module-scope, i.e. per-isolate on Cloudflare — best
 *    effort abuse shedding without external state, exactly like the
 *    existing openrouter/pollinations limiters.
 *
 * 2. CSRF origin check for cookie-authenticated mutations. The session
 *    cookie is `SameSite=None` (cross-site front ends need it), so a
 *    cross-site form/fetch can ride it. CORS only stops the attacker
 *    reading the response; the state change still happens. For
 *    state-changing requests that authenticate via that cookie, a present
 *    Origin must be on the worker's credentialed-CORS allowlist, and a
 *    `Sec-Fetch-Site: cross-site` header without an Origin is rejected
 *    too. Requests without an Origin and without fetch metadata
 *    (non-browser clients) are allowed — they are not a CSRF vector.
 */

const RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_SHARED_KEY_RATE_LIMIT_PER_MINUTE = 15;

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function isStateChangingMethod(method) {
  return STATE_CHANGING_METHODS.has(String(method || "").toUpperCase());
}

/** True when the API worker proxied this request with a stored server key. */
export function hasServerKeyMarker(request) {
  return request.headers.get("X-G4F-Server-Key") === "1";
}

function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Real-IP") ||
    (request.headers.get("X-Forwarded-For") || "").split(",")[0].trim() ||
    "unknown";
}

function parseRateLimit(env, defaultLimit) {
  const value = Number(env?.RATE_LIMIT_PER_MINUTE);
  if (value === 0) return 0;
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : defaultLimit;
}

/**
 * Create a limiter instance (one per worker module, so buckets are not
 * shared across providers). `check(request, env, usesSharedKey)` returns
 * null when the request is not counted (own key, safe method, or limiter
 * disabled), otherwise `{ allowed, limit, remaining, resetAt, retryAfter }`.
 */
export function createSharedKeyRateLimiter({ defaultLimit = DEFAULT_SHARED_KEY_RATE_LIMIT_PER_MINUTE } = {}) {
  const buckets = new Map();
  let lastSweep = 0;
  return {
    check(request, env, usesSharedKey) {
      if (!usesSharedKey || !isStateChangingMethod(request.method)) return null;
      const limit = parseRateLimit(env, defaultLimit);
      if (!limit) return null;
      const now = Date.now();
      if (now - lastSweep >= RATE_LIMIT_WINDOW_MS) {
        lastSweep = now;
        for (const [key, bucket] of buckets) {
          if (bucket.resetAt <= now) buckets.delete(key);
        }
      }
      const ip = clientIp(request);
      let bucket = buckets.get(ip);
      if (!bucket || bucket.resetAt <= now) {
        bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
        buckets.set(ip, bucket);
      }
      bucket.count += 1;
      const allowed = bucket.count <= limit;
      return {
        allowed,
        limit,
        remaining: Math.max(0, limit - bucket.count),
        resetAt: bucket.resetAt,
        retryAfter: allowed ? 0 : Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
      };
    },
  };
}

/** Stamp X-RateLimit-* (and Retry-After when blocked) onto a response. */
export function withRateLimitHeaders(response, rate) {
  if (!rate) return response;
  const wrapped = new Response(response.body, response);
  wrapped.headers.set("X-RateLimit-Limit", String(rate.limit));
  wrapped.headers.set("X-RateLimit-Remaining", String(rate.remaining));
  wrapped.headers.set("X-RateLimit-Reset", String(Math.ceil(rate.resetAt / 1000)));
  if (rate.retryAfter) wrapped.headers.set("Retry-After", String(rate.retryAfter));
  return wrapped;
}

/** OpenAI-shaped 429 for a blocked shared-key request. */
export function rateLimitExceededResponse(rate, corsHeaders = {}) {
  return withRateLimitHeaders(new Response(JSON.stringify({
    error: {
      message: `Rate limit exceeded. Retry in ${rate.retryAfter}s.`,
      type: "rate_limit_error",
      code: 429,
    },
  }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders },
  }), rate);
}

/**
 * CSRF check for cookie-authenticated state-changing requests.
 * `isAllowedOrigin` is the worker's credentialed-CORS allowlist predicate.
 * Returns true when the request must be rejected.
 */
export function isCsrfBlocked(request, isAllowedOrigin) {
  if (!isStateChangingMethod(request.method)) return false;
  const origin = request.headers.get("Origin");
  if (origin) return !isAllowedOrigin(origin);
  // No Origin: browsers still send fetch metadata on cross-site requests.
  return request.headers.get("Sec-Fetch-Site") === "cross-site";
}

/** True when the request carries the ambient g4f session cookie. */
export function hasSessionCookie(request) {
  return /(?:^|;\s*)g4f_session=[^;]+/.test(request.headers.get("Cookie") || "");
}
