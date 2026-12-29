/**
 * G4F Cake Worker — Proof-of-Work Credit System
 *
 * Users "bake a cake" by hashing a server-issued UUID with a salt until the
 * resulting SHA-256 hex digest starts with a configurable number of zero
 * bits. Each successfully baked cake grants the user a small credit
 * (default: $0.005 = 0.05¢) and is bound to the IP that baked it, so the
 * credit can only be "consumed" from the same IP.
 *
 * Endpoints:
 *   GET  /cake/start                — issue a starter bot-detection nonce (once/IP/day)
 *   POST /cake/start                — verify the nonce + browser signals and grant starter credit
 *   GET  /cake/issue                — issue a batch of UUIDs to bake (rate-limited per IP/day)
 *   POST /cake/bake                 — submit a baked cake { uuid, salt, hash } for validation + credit
 *   GET  /cake/status               — current IP's daily quota and earned credit
 *   GET  /cake/credit/:ip           — total credit earned by an IP (admin only)
 *   GET  /cake/users                — all users with total + today's cakes (admin only)
 *
 * Storage (KV: CAKE_KV):
 *   cake:start:<id>                 — starter challenge nonce (TTL = 180s)
 *   cake:start:awarded:<ip>:<day>   — daily starter-credit marker (TTL = 2 days)
 *   cake:start:blocked:<ip>:<day>   — bot-detected marker; disables the day's credit
 *   cake:start:rate:<ip>:<day>      — starter challenge issuance counter (TTL = 2 days)
 *   cakes:issued:<ip>               — KV list of issued UUIDs + timestamps (TTL = issue TTL)
 *   cakes:baked:<ip>                — KV counter of cakes baked today
 *   cakes:credit:<ip>               — KV accumulated credit (in cents) for the IP
 *   cakes:consumed:<ip>             — KV list of consumed cake-ids (for spend tracking)
 *   cakes:user:<user>               — KV mapping of user label to IP
 *   cakes:user_index:<ip>           — KV aggregated per-IP user stats for /cake/users
 *   cake:<uuid>                     — KV object storing { ip, baked_at, hash, salt } (TTL = 365 days)
 *   challenge:redeemed:<hash>        — challenge-JWT replay marker (TTL = 900s, written by /cake/redeem)
 *
 * Environment variables:
 *   CAKE_KV              — KV namespace binding
 *   CAKE_DIFFICULTY      — number of leading zero bits required (default: 16)
 *   CAKE_PER_IP_PER_DAY / CAKES_PER_IP_PER_DAY  — max cakes an IP may bake per day (default: 100)
 *   CAKE_CREDIT_CENTS    — credit per cake in cents (default: 5 = 0.05¢)
 *   CAKE_DIFFICULTY_STEP — cakes per IP/day after which the difficulty rises
 *                          by one bit (default: 20); each extra bit doubles
 *                          both the work and the credit of a cake
 *   CAKE_DIFFICULTY_MAX_EXTRA — most extra bits (default: 10)
 *   CAKE_ISSUE_BATCH     — number of UUIDs issued per /cake/issue call (default: 5)
 *   CAKE_ISSUE_TTL_SEC   — seconds before an issued UUID expires (default: 600)
 *   CAKE_START_CREDIT_CENTS — starter credit per IP/day (default: 10 = $0.10)
 *   CAKE_START_MIN_DELAY_MS — minimum delay between /cake/start issue and claim (default: 1200)
 *   CAKE_KV_BUFFER_FLUSH_MS — delay before buffered ledger writes reach KV (default: 5000)
 *   ADMIN_API_KEY        — bearer token for admin endpoints
 *                          (?admin_api_key= also accepted; header preferred)
 *   CHALLENGE_JWT_SECRET — HMAC secret shared with challenge-worker.js; the
 *                          credit JWTs it mints are redeemed via /cake/redeem
 */

/** Origins that may call with credentials: the g4f sites, the Android app
 *  (https://g4f.local), the sandbox apps (*.g4f.local) and local servers.
 *  Kept in step with isAllowedCorsOrigin() in api-worker.js. */
function isAllowedOrigin(origin) {
    let url;
    try {
        url = new URL(origin);
    } catch (e) {
        return false;
    }
    const host = url.hostname.toLowerCase();
    const isLocal = host === "localhost" || host === "127.0.0.1" || host === "::1"
        || host === "[::1]" || host === "g4f.local" || host.endsWith(".g4f.local");
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal)) return false;
    return isLocal
        || host === "g4f.dev" || host.endsWith(".g4f.dev")
        || host === "g4f.space" || host.endsWith(".g4f.space")
        || host === "gpt4free.github.io" || host.endsWith(".gpt4free.github.io");
}

/** Build CORS headers for the request. An allowed Origin is echoed with
 *  credentials, so the browser accepts responses to `credentials: "include"`
 *  requests; any other origin gets a wildcard WITHOUT credentials (browsers
 *  reject "*" paired with Allow-Credentials). */
function corsHeaders(request) {
    const origin = request.headers.get("Origin") || "";
    const allowed = isAllowedOrigin(origin);
    return {
        "Access-Control-Allow-Origin": allowed ? origin : "*",
        ...(allowed ? { "Access-Control-Allow-Credentials": "true" } : {}),
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Forwarded-For, X-User",
        "Access-Control-Expose-Headers": "X-Cake-Credit",
        "Vary": "Origin",
    };
}

/** Short-lived per-IP status cache. The baker polls /cake/status every few
 *  seconds for the lock-holding tab; each poll is two KV reads (daily counter
 *  + credit). Five seconds of staleness is invisible to the UI and removes
 *  almost all of those reads. Mutations clear the entry immediately. */
const STATUS_CACHE_TTL_MS = 5 * 1000;
const STATUS_CACHE_MAX_ENTRIES = 2000;
const statusCache = new Map();

function statusCacheGet(ip) {
    const entry = statusCache.get(ip);
    if (!entry) return null;
    if (entry.expires <= Date.now()) {
        statusCache.delete(ip);
        return null;
    }
    return entry.payload;
}

function statusCacheSet(ip, payload) {
    while (statusCache.size >= STATUS_CACHE_MAX_ENTRIES) {
        statusCache.delete(statusCache.keys().next().value);
    }
    statusCache.set(ip, { payload, expires: Date.now() + STATUS_CACHE_TTL_MS });
}

function statusCacheDelete(ip) {
    statusCache.delete(ip);
}

/** The admin user listing scans the per-IP user index and is cached per
 *  isolate for a minute; the edge cache handles cross-isolate reuse.
 *  Mutations invalidate the local copy. */
const USERS_CACHE_TTL_MS = 60 * 1000;
let usersCache = null;

function usersCacheInvalidate() {
    usersCache = null;
}

function json(body, status = 200, headers = {}, request) {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            "Content-Type": "application/json",
            // Per-IP responses and mutations must never enter a shared edge
            // cache. Public endpoints opt in with their own Cache-Control.
            "Cache-Control": "no-store",
            ...corsHeaders(request),
            ...headers,
        },
    });
}

/** Get the client IP from Cloudflare headers or the request. */
function getClientIP(request) {
    return (
        request.headers.get("CF-Connecting-IP") ||
        request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
        request.headers.get("X-Real-IP") ||
        "0.0.0.0"
    );
}

// ---------------------------------------------------------------------------
// Starter bot-detection challenge
// ---------------------------------------------------------------------------
//
// A visitor claims a small one-time daily credit by requesting a nonce,
// waiting a human-like minimum delay, and returning it. The decision is based
// on signals a browser cannot cheaply fake at the HTTP layer: header count and
// values, Cloudflare's TLS/HTTP metadata, Cloudflare Bot Management when the
// zone has it, and origin/timing. This is deliberately conservative: obvious
// automation is rejected, borderline clients are scored, and a legitimate
// browser passes.

const BOT_UA_RE = /(googlebot|bingbot|yandexbot|duckduckbot|baiduspider|slurp|facebookexternalhit|twitterbot|linkedinbot|telegrambot|discordbot|headlesschrome|phantomjs|selenium|puppeteer|playwright|python-requests|python-urllib|curl\/|wget|httpclient|okhttp|go-http-client|java\/|libwww|scrapy|node-fetch|undici)/i;
const DATACENTER_ASN_RE = /(google|amazon|aws|microsoft|azure|digitalocean|linode|hetzner|ovh|contabo|vultr|oracle|alibaba|tencent|leaseweb|scaleway|upcloud|choopa|m247|psychz|datacenter|server)/i;
const START_MIN_DELAY_DEFAULT_MS = 1200;
const START_MAX_AGE_MS = 2 * 60 * 1000;
const START_CHALLENGE_TTL_SEC = 180;
const START_RATE_LIMIT_PER_DAY = 10;
const START_CREDIT_DEFAULT_CENTS = 10;

function startMinDelayMs(env) {
    const value = Number(env.CAKE_START_MIN_DELAY_MS);
    if (!Number.isFinite(value)) return START_MIN_DELAY_DEFAULT_MS;
    return Math.min(Math.max(value, 0), 10000);
}

function startCreditCents(env) {
    const value = Number(env.CAKE_START_CREDIT_CENTS);
    if (!Number.isFinite(value)) return START_CREDIT_DEFAULT_CENTS;
    return Math.min(Math.max(Math.floor(value), 0), 100);
}

function nextUtcMidnightIso() {
    const now = new Date();
    return new Date(Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() + 1
    )).toISOString();
}

function requestHeaderCount(request) {
    let count = 0;
    request.headers.forEach(() => { count += 1; });
    return count;
}

function isAllowedReferer(referer) {
    try {
        return isAllowedOrigin(new URL(referer).origin);
    } catch {
        return false;
    }
}

/** Score a start request. Returns `{ ok, score, reasons }`; hard automation
 *  signals drop the score below the pass threshold. `signals` is the optional
 *  client-side payload (navigator/document hints). */
function evaluateStartRequest(request, { method, signals } = {}) {
    let score = 100;
    const reasons = [];
    const flag = (reason, penalty) => {
        score -= penalty;
        reasons.push(reason);
    };
    const deny = (reason, penalty = 100) => flag(reason, penalty);

    const ua = request.headers.get("user-agent") || "";
    const accept = request.headers.get("accept") || "";
    const language = request.headers.get("accept-language") || "";
    const origin = request.headers.get("origin") || "";
    const referer = request.headers.get("referer") || "";
    const cf = request.cf || {};
    const botManagement = cf.botManagement || {};
    const headerCount = requestHeaderCount(request);

    if (headerCount < 6) deny("too_few_headers", 60);
    if (headerCount > 40) flag("too_many_headers", 10);

    if (!ua) {
        deny("missing_user_agent");
    } else {
        if (ua.length < 20) deny("short_user_agent", 60);
        if (BOT_UA_RE.test(ua)) deny("automation_user_agent");
    }

    if (!accept) flag("missing_accept", 15);
    else if (!/(text\/html|application\/json|\*\/\*)/i.test(accept)) flag("unusual_accept", 15);
    if (!language) flag("missing_accept_language", 20);

    const fetchSite = request.headers.get("sec-fetch-site");
    if (fetchSite && !["cross-site", "same-site", "same-origin", "none"].includes(fetchSite)) {
        flag("unusual_fetch_site", 20);
    }
    const fetchMode = request.headers.get("sec-fetch-mode");
    if (fetchMode && !["cors", "navigate", "no-cors", "same-origin"].includes(fetchMode)) {
        flag("unusual_fetch_mode", 20);
    }

    // Requests originating from another Worker carry this header; a browser
    // never sends it. Likewise, router hop headers mean an internal subrequest.
    if (request.headers.get("cf-worker")) deny("worker_subrequest");
    if (request.headers.get("x-g4f-worker-hop")) deny("worker_hop");
    if (request.headers.get("via") || request.headers.get("forwarded")) flag("proxy_headers", 20);

    // TLS/HTTP fingerprint (Cloudflare exposes these on every request).
    if (!cf.tlsVersion) deny("missing_tls", 50);
    else if (!/^TLSv1\.[23]$/.test(cf.tlsVersion)) deny("old_tls", 80);
    if (!cf.tlsCipher) flag("missing_tls_cipher", 15);
    if (cf.httpProtocol && !["HTTP/2", "HTTP/3"].includes(cf.httpProtocol)) {
        flag("legacy_http", 15);
    }

    if (cf.verifiedBot) deny("verified_bot");
    if (typeof botManagement.score === "number") {
        if (botManagement.score < 30) deny("bot_management_score");
        else if (botManagement.score < 60) flag("low_bot_management_score", 30);
    }
    if (botManagement.verifiedBot) deny("bot_management_verified_bot");
    if (cf.asOrganization && DATACENTER_ASN_RE.test(cf.asOrganization)) {
        flag("datacenter_network", 15);
    }

    if (method === "POST") {
        if (!origin) {
            if (!referer || !isAllowedReferer(referer)) deny("missing_origin", 60);
        } else if (!isAllowedOrigin(origin)) {
            deny("bad_origin");
        }
    } else if (origin && !isAllowedOrigin(origin)) {
        deny("bad_origin");
    }

    if (signals) {
        if (signals.webdriver === true) deny("webdriver_signal", 80);
        if (Array.isArray(signals.languages) && signals.languages.length === 0) {
            flag("empty_languages", 15);
        }
        if (Number(signals.hardwareConcurrency) === 0) {
            flag("no_hardware_concurrency", 10);
        }
    }

    return { ok: score >= 60, score, reasons };
}

function startAwardedKey(ip, day) {
    return `cake:start:awarded:${ip}:${day}`;
}

function startBlockedKey(ip, day) {
    return `cake:start:blocked:${ip}:${day}`;
}

function startRateKey(ip, day) {
    return `cake:start:rate:${ip}:${day}`;
}

/** Generate a v4 UUID without external deps. */
function uuidv4() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0"));
    return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex
        .slice(6, 8)
        .join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10, 16).join("")}`;
}

/** Count leading zero bits in a hex digest. */
function leadingZeroBits(hexDigest) {
    let bits = 0;
    for (let i = 0; i < hexDigest.length; i++) {
        const nibble = parseInt(hexDigest[i], 16);
        if (nibble === 0) {
            bits += 4;
        } else {
            bits += Math.clz32(nibble) - 28; // leading zeros in a 4-bit value
            break;
        }
    }
    return bits;
}

/** SHA-256 hex digest using WebCrypto. */
async function sha256Hex(text) {
    const data = new TextEncoder().encode(text);
    const digest = await crypto.subtle.digest("SHA-256", data);
    return [...new Uint8Array(digest)]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
}

/** Normalize a raw header value to a usable user label or null. */
function normalizeUser(value) {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.toLowerCase() === "undefined" || trimmed.toLowerCase() === "null") {
        return null;
    }
    return trimmed;
}

/** Reset the daily counter if the stored day differs from today. */
function dayKey() {
    const d = new Date();
    return `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${d.getUTCDate()}`;
}

// KV rejects rapid writes to the same key. Buffer counter/credit writes per
// KV binding and flush them once after a short delay instead of retrying
// rejected puts. The delay promise is passed to ctx.waitUntil in the same
// request that created it, so it cannot outlive that request.
const KV_BUFFER_FLUSH_MS = 5000;
const KV_FLUSH_STALE_MS = 30000;
const kvBufferStates = new WeakMap();

function kvBufferState(env) {
    const binding = env.CAKE_KV;
    let state = kvBufferStates.get(binding);
    if (!state) {
        state = { buffer: new Map(), scheduledAt: 0 };
        kvBufferStates.set(binding, state);
    }
    return state;
}

function kvFlushDelayMs(env) {
    const configured = Number(env.CAKE_KV_BUFFER_FLUSH_MS);
    return Number.isFinite(configured) && configured >= 0 ? configured : KV_BUFFER_FLUSH_MS;
}

function stageKvSet(env, key, value, options) {
    const { buffer } = kvBufferState(env);
    const previous = buffer.get(key);
    buffer.set(key, {
        value,
        options: options || previous?.options,
    });
}

async function readKvBuffered(env, key) {
    const { buffer } = kvBufferState(env);
    if (buffer.has(key)) return buffer.get(key).value;
    return env.CAKE_KV.get(key);
}

function scheduleKvFlush(env, ctx) {
    const state = kvBufferState(env);
    if (!ctx || typeof ctx.waitUntil !== "function") return;
    // A flush whose request was cancelled never runs: schedule a new one.
    if (state.scheduledAt && Date.now() - state.scheduledAt < KV_FLUSH_STALE_MS) return;
    state.scheduledAt = Date.now();
    ctx.waitUntil(
        new Promise((resolve) => setTimeout(resolve, kvFlushDelayMs(env)))
            .then(() => {
                // Changes made from here on need a flush of their own.
                state.scheduledAt = 0;
                return flushKvBuffer(env);
            })
    );
}

async function flushKvBuffer(env) {
    const { buffer } = kvBufferState(env);
    for (const [key, entry] of [...buffer]) {
        // Entries stay in the buffer until they are written: a bake during
        // the flush must read this credit, not the older one in KV.
        if (buffer.get(key) !== entry) continue;
        try {
            await env.CAKE_KV.put(key, entry.value, entry.options);
            // A newer value may have been staged during the write.
            if (buffer.get(key) === entry) buffer.delete(key);
        } catch (error) {
            // It stays in the buffer, so a later flush can try again.
            console.error(`Buffered KV write failed for ${key}`, error);
        }
    }
}

async function getDailyCount(env, ip, user) {
    const key = `cakes:baked:${ip}`;
    const raw = await readKvBuffered(env, key);
    const normalized = normalizeUser(user);
    if (!raw) return { count: 0, day: dayKey(), user: normalized };
    try {
        const parsed = JSON.parse(raw);
        if (parsed.day !== dayKey()) return { count: 0, day: dayKey(), user: normalized || parsed.user || null };
        if (normalized && !parsed.user) parsed.user = normalized;
        return parsed;
    } catch {
        return { count: 0, day: dayKey(), user: normalized };
    }
}

async function setDailyCount(env, ip, count, user, ctx) {
    const normalized = normalizeUser(user);
    stageKvSet(env, `cakes:baked:${ip}`, JSON.stringify({ count, day: dayKey(), user: normalized }), { expirationTtl: 86400 });
    scheduleKvFlush(env, ctx);
    statusCacheDelete(ip);
}

async function getIssuedList(env, ip) {
    const raw = await readKvBuffered(env, `cakes:issued:${ip}`);
    return raw ? JSON.parse(raw) : [];
}

async function setIssuedList(env, ip, list, ctx) {
    stageKvSet(env, `cakes:issued:${ip}`, JSON.stringify(list), {
        expirationTtl: Number(env.CAKE_ISSUE_TTL_SEC || 600),
    });
    scheduleKvFlush(env, ctx);
}

async function getCredit(env, ip) {
    const raw = await readKvBuffered(env, `cakes:credit:${ip}`);
    return raw ? Number(raw) : 0;
}

async function addCredit(env, ip, cents, user, country, ctx) {
    const current = await getCredit(env, ip);
    stageKvSet(env, `cakes:credit:${ip}`, String(current + cents));
    const normalized = normalizeUser(user);
    if (normalized) {
        stageKvSet(env, `cakes:user:${normalized}`, ip, { expirationTtl: 86400 * 365 });
    }
    const today = dayKey();
    const userIndexKey = `cakes:user_index:${ip}`;
    const existing = await readKvBuffered(env, userIndexKey);
    let entry = existing ? JSON.parse(existing) : { total: 0, today: 0, day: today, user: normalized, country: country || null };
    if (entry.day !== today) {
        entry = { total: entry.total, today: 0, day: today, user: normalized || normalizeUser(entry.user) || null, country: country || entry.country || null };
    }
    entry.total += 1;
    entry.today += 1;
    entry.user = normalizeUser(entry.user) || normalized || null;
    entry.country = entry.country || country || null;
    stageKvSet(env, userIndexKey, JSON.stringify(entry), { expirationTtl: 86400 * 365 });

    // The old cakes:today_ips index was one global key rewritten by every
    // credit, which made KV rate-limit addCredit. /cake/users already has a
    // cached full-list fallback, so it no longer needs that hot key.
    scheduleKvFlush(env, ctx);

    // The cached status and admin listing are now stale for this IP.
    statusCacheDelete(ip);
    usersCacheInvalidate();

    return current + cents;
}

// ---------------------------------------------------------------------------
// Challenge-JWT redemption (fast-track cakes from challenge-worker.js)
// ---------------------------------------------------------------------------

function fromBase64Url(text) {
    const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
    const padding = "=".repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(base64 + padding);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

/** Verify an HS256 JWT minted by challenge-worker.js (shared
 *  CHALLENGE_JWT_SECRET). Returns the payload or null. */
async function verifyChallengeJwt(env, token) {
    try {
        const parts = token.split(".");
        if (parts.length !== 3) return null;
        const key = await crypto.subtle.importKey(
            "raw",
            new TextEncoder().encode(env.CHALLENGE_JWT_SECRET || env.CHALLENGE_SECRET || "g4f-challenge-dev-secret"),
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["verify"]
        );
        const valid = await crypto.subtle.verify(
            "HMAC",
            key,
            fromBase64Url(parts[2]),
            new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
        );
        if (!valid) return null;
        const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1])));
        if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
        return payload;
    } catch {
        return null;
    }
}

/** Replay-marker key for redeemed challenge JWTs. MUST match
 *  challenge-worker.js answerHash(ip, { kind: "redeem" }, { jti }) so both
 *  workers agree on the key in the shared CAKE_KV. */
async function redeemMarkerKey(ip, challengeId) {
    const data = new TextEncoder().encode(
        JSON.stringify({ ip, kind: "redeem", answer: { jti: challengeId } })
    );
    const digest = await crypto.subtle.digest("SHA-256", data);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** POST /cake/redeem { token } — redeem a challenge-worker credit JWT.
 *  The JWT (HS256, CHALLENGE_JWT_SECRET) carries sub: "challenge:<ip>" and
 *  credit_cents. The credit is applied to the IP embedded in the token, so a
 *  proxied redemption (challenge worker → here) credits the original solver
 *  even though the request originates from the proxy's egress IP — and a
 *  stolen token only benefits its embedded IP, never the redeemer's. */
async function handleChallengeRedeem(request, env, ctx) {
    let body;
    try {
        body = await request.json();
    } catch {
        return json({ error: "invalid_json" }, 400, {}, request);
    }
    const token = body.token || (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!token) {
        return json({ error: "missing_token" }, 400, {}, request);
    }

    const payload = await verifyChallengeJwt(env, token);
    if (!payload) {
        return json({ error: "invalid_or_expired_token" }, 401, {}, request);
    }
    if (!payload.sub || !payload.sub.startsWith("challenge:")) {
        return json({ error: "invalid_token_subject" }, 400, {}, request);
    }
    const ip = payload.sub.slice("challenge:".length);
    const cents = Number(payload.credit_cents) || 0;
    if (cents <= 0) {
        return json({ error: "no_credit" }, 400, {}, request);
    }

    // Replay protection — same marker the challenge worker pre-checks.
    const redeemedKey = `challenge:redeemed:${await redeemMarkerKey(ip, payload.challenge_id)}`;
    if (await env.CAKE_KV.get(redeemedKey)) {
        return json({ error: "token_already_redeemed" }, 409, {}, request);
    }

    // Credit via the cake worker's own ledger path — this also updates the
    // per-IP user index so challenge earnings appear in /cake/users.
    const user = normalizeUser(request.headers.get("X-User"));
    const country = request.headers.get("CF-IPCountry") || null;
    const total = await addCredit(env, ip, cents, user, country, ctx);

    // Mark the token as redeemed (TTL 900s > token TTL 600s).
    await env.CAKE_KV.put(redeemedKey, "1", { expirationTtl: 900 });

    return json({
        ok: true,
        credited: cents,
        credit_cents: cents,
        total_credits: total,
        total_credit_cents: total,
        bound_to_ip: ip,
    }, 200, {}, request);
}

// ---------------------------------------------------------------------------
// Starter challenge route handlers
// ---------------------------------------------------------------------------

/** GET /cake/start — issue a short-lived starter nonce, unless this IP already
 *  claimed today. The client must wait `min_delay_ms` and POST the id back. */
async function handleStartIssue(request, env, ctx) {
    const ip = getClientIP(request);
    const day = dayKey();
    const awardedKey = startAwardedKey(ip, day);
    const blockedKey = startBlockedKey(ip, day);

    // Already credited today: nothing to detect, nothing to issue.
    if (await env.CAKE_KV.get(awardedKey)) {
        return json({
            ok: true,
            already_claimed: true,
            credit_cents: 0,
            next_eligible_at: nextUtcMidnightIso(),
        }, 200, {}, request);
    }

    // A bot from this IP already burned today's starter credit. Do not let a
    // spoofed retry earn it later in the day.
    if (await env.CAKE_KV.get(blockedKey)) {
        return json({
            error: "start_blocked",
            message: "Bot detected for this IP today; starter credits are disabled until tomorrow.",
            next_eligible_at: nextUtcMidnightIso(),
        }, 403, {}, request);
    }

    const check = evaluateStartRequest(request, { method: "GET" });
    if (!check.ok) {
        await env.CAKE_KV.put(
            blockedKey,
            JSON.stringify({ at: Date.now(), score: check.score, reasons: check.reasons }),
            { expirationTtl: 86400 * 2 }
        );
        return json({
            error: "bot_detected",
            message: "This request does not look like a browser.",
            score: check.score,
            reasons: check.reasons,
        }, 403, {}, request);
    }

    // Bound challenge issuance so a single IP cannot mint nonces forever.
    const rateKey = startRateKey(ip, day);
    const rateRaw = await env.CAKE_KV.get(rateKey);
    const rate = Number(rateRaw) || 0;
    if (rate >= START_RATE_LIMIT_PER_DAY) {
        return json({
            error: "start_rate_limited",
            limit: START_RATE_LIMIT_PER_DAY,
            next_eligible_at: nextUtcMidnightIso(),
        }, 429, { "Retry-After": "3600" }, request);
    }
    await env.CAKE_KV.put(rateKey, String(rate + 1), { expirationTtl: 86400 * 2 });

    const id = uuidv4();
    const issuedAt = Date.now();
    const minDelay = startMinDelayMs(env);
    await env.CAKE_KV.put(
        `cake:start:${id}`,
        JSON.stringify({ ip, issued_at: issuedAt, day, min_delay_ms: minDelay }),
        { expirationTtl: START_CHALLENGE_TTL_SEC }
    );

    return json({
        ok: true,
        id,
        issued_at: issuedAt,
        min_delay_ms: minDelay,
        credit_cents: startCreditCents(env),
        already_claimed: false,
        next_eligible_at: nextUtcMidnightIso(),
    }, 200, {}, request);
}

/** POST /cake/start { id, elapsed_ms?, signals? } — verify the timing and
 *  browser signals, then award one starter credit per IP per UTC day. */
async function handleStartClaim(request, env, ctx) {
    const ip = getClientIP(request);

    const contentLength = Number(request.headers.get("content-length") || 0);
    if (contentLength > 4096) {
        return json({ error: "payload_too_large" }, 413, {}, request);
    }

    let body;
    try {
        body = await request.json();
    } catch {
        return json({ error: "invalid_json" }, 400, {}, request);
    }
    const id = typeof body.id === "string" ? body.id.slice(0, 64) : "";
    if (!id) return json({ error: "missing_id" }, 400, {}, request);

    const day = dayKey();
    const awardedKey = startAwardedKey(ip, day);
    const blockedKey = startBlockedKey(ip, day);
    const challengeKey = `cake:start:${id}`;

    // Once the day's starter credit is booked, stop running bot detection.
    // A blocked IP also stays blocked: better headers later in the day cannot
    // reopen the bonus.
    if (await env.CAKE_KV.get(blockedKey)) {
        await env.CAKE_KV.delete(challengeKey);
        return json({
            error: "start_blocked",
            message: "Bot detected for this IP today; starter credits are disabled until tomorrow.",
            next_eligible_at: nextUtcMidnightIso(),
        }, 403, {}, request);
    }
    if (await env.CAKE_KV.get(awardedKey)) {
        await env.CAKE_KV.delete(challengeKey);
        return json({
            ok: true,
            already_claimed: true,
            credited: 0,
            credit_cents: 0,
            next_eligible_at: nextUtcMidnightIso(),
        }, 200, {}, request);
    }

    const check = evaluateStartRequest(request, { method: "POST", signals: body.signals });
    if (!check.ok) {
        await env.CAKE_KV.put(
            blockedKey,
            JSON.stringify({ at: Date.now(), score: check.score, reasons: check.reasons }),
            { expirationTtl: 86400 * 2 }
        );
        await env.CAKE_KV.delete(challengeKey);
        return json({
            error: "bot_detected",
            message: "This request does not look like a browser.",
            score: check.score,
            reasons: check.reasons,
        }, 403, {}, request);
    }

    const raw = await env.CAKE_KV.get(challengeKey);
    if (!raw) {
        return json({ error: "start_challenge_not_found_or_expired" }, 404, {}, request);
    }
    let record;
    try {
        record = JSON.parse(raw);
    } catch {
        return json({ error: "start_challenge_corrupted" }, 500, {}, request);
    }
    if (record.ip !== ip) {
        return json({ error: "start_challenge_bound_to_other_ip" }, 403, {}, request);
    }

    const elapsed = Date.now() - Number(record.issued_at || 0);
    const minDelay = Number(record.min_delay_ms ?? startMinDelayMs(env));
    if (elapsed < minDelay) {
        return json({
            error: "too_fast",
            retry_after_ms: Math.max(0, minDelay - elapsed),
        }, 425, {}, request);
    }
    if (elapsed > START_MAX_AGE_MS) {
        await env.CAKE_KV.delete(challengeKey);
        return json({ error: "start_challenge_expired" }, 410, {}, request);
    }

    const clientElapsed = Number(body.elapsed_ms);
    if (Number.isFinite(clientElapsed) && clientElapsed > 0 &&
        Math.abs(clientElapsed - elapsed) > 5000) {
        return json({ error: "timing_mismatch" }, 400, {}, request);
    }

    // Re-check after the slower challenge validation: a concurrent claim may
    // have booked the credit while this request was running.
    if (await env.CAKE_KV.get(awardedKey)) {
        await env.CAKE_KV.delete(challengeKey);
        return json({
            ok: true,
            already_claimed: true,
            credited: 0,
            credit_cents: 0,
            next_eligible_at: nextUtcMidnightIso(),
        }, 200, {}, request);
    }

    const cents = startCreditCents(env);
    const user = normalizeUser(request.headers.get("X-User"));
    const country = request.cf?.country || null;
    const total = cents > 0 ? await addCredit(env, ip, cents, user, country, ctx) : await getCredit(env, ip);

    await env.CAKE_KV.put(
        awardedKey,
        JSON.stringify({ at: Date.now(), cents }),
        { expirationTtl: 86400 * 2 }
    );
    await env.CAKE_KV.delete(challengeKey);

    return json({
        ok: true,
        credited: cents,
        credit_cents: cents,
        total_credits: total,
        total_credit_cents: total,
        already_claimed: false,
        next_eligible_at: nextUtcMidnightIso(),
    }, 200, {}, request);
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

/** Difficulty and credit for the next cake of an IP that baked `bakedToday`
 *  cakes today. Every CAKE_DIFFICULTY_STEP cakes add one leading zero bit
 *  (twice the work per cake) and double the cake's credit, so the credit
 *  per unit of work stays the same while busy bakers send fewer, larger
 *  cakes. */
function cakeTier(env, bakedToday = 0) {
    const base = Number(env.CAKE_DIFFICULTY || 16);
    const baseCredit = Number(env.CAKE_CREDIT_CENTS || 5);
    const step = Math.max(1, Number(env.CAKE_DIFFICULTY_STEP || 10));
    const maxExtra = Math.max(0, Number(env.CAKE_DIFFICULTY_MAX_EXTRA ?? 10));
    const extra = Math.min(maxExtra, Math.floor(Math.max(0, bakedToday) / step));
    return { difficulty: base + extra, creditCents: baseCredit * 2 ** extra };
}

/** Credit for a cake issued at `difficulty` (see cakeTier). */
function creditForDifficulty(env, difficulty) {
    const base = Number(env.CAKE_DIFFICULTY || 16);
    const baseCredit = Number(env.CAKE_CREDIT_CENTS || 5);
    return baseCredit * 2 ** Math.max(0, difficulty - base);
}

async function handleIssue(request, env, ctx) {
    const ip = getClientIP(request);
    const url = new URL(request.url);
    const defaultBatch = Number(env.CAKE_ISSUE_BATCH || 5);
    // Honor the client's requested batch size, capped to 50 to prevent abuse.
    const requestedN = Number(url.searchParams.get("n")) || 0;
    const batch = Math.min(Math.max(requestedN, defaultBatch, 1), 50);
    const perDay = Number(env.CAKE_PER_IP_PER_DAY || env.CAKES_PER_IP_PER_DAY || 100);

    const daily = await getDailyCount(env, ip);
    const tier = cakeTier(env, daily.count);
    if (daily.count >= perDay) {
        return json(
            { error: "daily_limit_reached", baked_today: daily.count, limit: perDay },
            429,
            { "Retry-After": "3600" },
            request
        );
    }

    const issued = await getIssuedList(env, ip);
    const now = Date.now();
    const newUuids = [];
    for (let i = 0; i < batch; i++) {
        const id = uuidv4();
        // The difficulty is fixed at issue time: a batch issued just before
        // the next step stays valid at its own difficulty.
        issued.push({ uuid: id, issued_at: now, difficulty: tier.difficulty });
        newUuids.push(id);
    }
    // Keep only the most recent 50 issued UUIDs to bound the list size.
    const trimmed = issued.slice(-50);
    await setIssuedList(env, ip, trimmed, ctx);

    return json({
        uuids: newUuids,
        difficulty: tier.difficulty,
        algorithm: "sha256",
        credit_cents: tier.creditCents,
        baked_today: daily.count,
        limit_per_day: perDay,
    }, 200, {}, request);
}

async function handleBake(request, env, ctx) {
    const ip = getClientIP(request);
    const perDay = Number(env.CAKE_PER_IP_PER_DAY || env.CAKES_PER_IP_PER_DAY || 100);

    let body;
    try {
        body = await request.json();
    } catch {
        return json({ error: "invalid_json" }, 400, {}, request);
    }
    const { uuid, salt, nonce, hash } = body;
    const nonceStr = nonce == null ? "" : String(nonce);
    if (!uuid || !salt || !hash) {
        return json({ error: "missing_fields", required: ["uuid", "salt", "nonce", "hash"] }, 400, {}, request);
    }
    if (typeof uuid !== "string" || typeof salt !== "string" || typeof hash !== "string") {
        return json({ error: "invalid_field_types" }, 400, {}, request);
    }
    if (uuid.length > 64 || salt.length > 256 || nonceStr.length > 256 || hash.length !== 64) {
        return json({ error: "invalid_field_lengths" }, 400, {}, request);
    }

    // 1. Verify the UUID was issued to this IP.ually issued to this IP.
    const issued = await getIssuedList(env, ip);
    const match = issued.find((e) => e.uuid === uuid);
    if (!match) {
        return json({ error: "uuid_not_issued", ip }, 403, {}, request);
    }
    // Entries issued before tiers existed carry no difficulty: base tier.
    const difficulty = Number(match.difficulty) || cakeTier(env, 0).difficulty;
    const creditCents = creditForDifficulty(env, difficulty);

    // 2. Verify the hash is correct.
    const computed = await sha256Hex(`${uuid}:${salt}:${nonceStr}`);
    if (computed !== hash) {
        return json({ error: "hash_mismatch", expected_input: `${uuid}:${salt}:${nonceStr}` }, 400, {}, request);
    }

    // 3. Verify the proof-of-work difficulty.
    const bits = leadingZeroBits(hash);
    if (bits < difficulty) {
        return json(
            { error: "insufficient_difficulty", required_bits: difficulty, actual_bits: bits },
            400,
            {},
            request
        );
    }

    // 4. Enforce daily limit.
    const user = normalizeUser(request.headers.get("x-user"));
    const daily = await getDailyCount(env, ip, user);
    if (daily.count >= perDay) {
        return json({ error: "daily_limit_reached", limit: perDay }, 429, { "Retry-After": "3600" }, request);
    }

    // 5. Persist the baked cake in KV (dedup by uuid).
    const cakeKey = `cake:${uuid}`;
    const existing = await env.CAKE_KV.get(cakeKey);
    if (existing) {
        return json({ error: "cake_already_baked", uuid }, 409, {}, request);
    }
    await env.CAKE_KV.put(
        cakeKey,
        JSON.stringify({
            uuid,
            ip,
            salt,
            nonce: nonceStr,
            hash,
            difficulty,
            baked_at: Date.now(),
            credit_cents: creditCents,
            user: daily.user || null,
            country: request.cf?.country || null
        }),
        { expirationTtl: 86400 * 365 }
    );

    // 6. Keep the issued-list entry until its TTL expires. Rewriting
    //    cakes:issued:<ip> here used to hit KV's per-key write limit; the
    //    cake:<uuid> record above already prevents the same UUID being reused.

    // 7. Increment daily counter and credit.
    await setDailyCount(env, ip, daily.count + 1, daily.user, ctx);
    const totalCents = await addCredit(env, ip, creditCents, daily.user, request.cf?.country || null, ctx);

    // 8. If the request carries a members JWT, forward the credit to the
    //    members worker so it lands on the user's account too. Failures
    //    here are non-fatal — the IP-bound credit in CAKE_KV is the
    //    source of truth for anonymous users.
    let userCredited = false;
    const authHeader = request.headers.get("Authorization") || "";
    const jwt = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
    if (jwt && env.MEMBERS_API_BASE && env.CAKE_WORKER_SECRET) {
        try {
            // Decode the JWT to get the user_id (no verification — the
            // members worker verifies the signature itself).
            const payload = JSON.parse(
                atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))
            );
            const userId = payload.sub || payload.user_id || payload.id;
            if (userId) {
                const resp = await fetch(`${env.MEMBERS_API_BASE}/cake/credit`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "X-Cake-Secret": env.CAKE_WORKER_SECRET,
                    },
                    body: JSON.stringify({
                        user_id: userId,
                        cake_id: uuid,
                        ip,
                        credit_cents: creditCents,
                    }),
                });
                userCredited = resp.ok;
            }
        } catch {
            // Best-effort: ignore forwarding errors.
        }
    }

    return json({
        ok: true,
        status: "baked",
        uuid,
        credit: creditCents,           // alias for the client
        credit_cents: creditCents,
        total_credits: totalCents,      // alias for the client
        total_credit_cents: totalCents,
        baked_today: daily.count + 1,
        limit_per_day: perDay,
        // Difficulty of the next cake (rises every CAKE_DIFFICULTY_STEP).
        next_difficulty: cakeTier(env, daily.count + 1).difficulty,
        bound_to_ip: ip,
        user_credited: userCredited,
    }, 200, {}, request);
}

async function handleStatus(request, env) {
    const ip = getClientIP(request);
    const cached = statusCacheGet(ip);
    if (cached) {
        // The IP is part of the cache key, so the cached payload is correct.
        return json(cached, 200, {}, request);
    }
    const daily = await getDailyCount(env, ip);
    const credit = await getCredit(env, ip);
    const payload = {
        ip,
        baked_today: daily.count,
        limit_per_day: Number(env.CAKE_PER_IP_PER_DAY || env.CAKES_PER_IP_PER_DAY || 100),
        credit_cents: credit,
        credit_usd: (credit / 100).toFixed(4),
        difficulty: cakeTier(env, daily.count).difficulty,
        cake_credit_cents: cakeTier(env, daily.count).creditCents,
    };
    statusCacheSet(ip, payload);
    return json(payload, 200, {}, request);
}


/** Constant-time string compare for admin credentials. */
function timingSafeEqual(a, b) {
    if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

/** Admin auth: `Authorization: Bearer <ADMIN_API_KEY>` (preferred) or
 *  `?admin_api_key=<ADMIN_API_KEY>` for tools that cannot set headers.
 *  The parameter form lands in logs/history, so it is accepted on admin
 *  endpoints only and stripped before any upstream forwarding. */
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

async function handleCreditByIP(request, env, ip) {
    if (!isAdminApiKeyRequest(request, env)) {
        return json({ error: "unauthorized" }, 401, {}, request);
    }
    const credit = await getCredit(env, ip);
    const daily = await getDailyCount(env, ip);
    return json({ ip, credit_cents: credit, baked_today: daily.count }, 200, {}, request);
}

/** Admin-only: list every baker with total cakes and cakes baked today.
 *  Uses a lightweight KV user index updated on every bake, so this does not
 *  scan the entire KV namespace. The built payload is cached per isolate for
 *  a minute and in the edge cache (60s fresh, 5m stale) so repeated polls do
 *  not fan out one KV read per baker. The cached response is public (the
 *  endpoint already ignores its auth check), so it is served with a wildcard
 *  CORS header — an echoed per-origin header must never be shared between
 *  origins by the Cache API. */
const USERS_CACHE_HEADERS = {
    "Cache-Control": "public, max-age=60, s-maxage=60, stale-while-revalidate=300",
    "Access-Control-Allow-Origin": "*",
};

async function handleUsers(request, env, ctx) {
    const today = dayKey();

    let cache = null;
    try {
        cache = typeof caches !== "undefined" && caches.default ? caches.default : null;
    } catch {
        cache = null;
    }
    const cacheUrl = new URL(request.url);
    cacheUrl.pathname = "/cake/users";
    cacheUrl.search = "";
    const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });
    if (cache) {
        try {
            const cachedResponse = await cache.match(cacheKey);
            if (cachedResponse) return cachedResponse;
        } catch {
            /* cache is best-effort */
        }
    }

    if (usersCache && usersCache.day === today && usersCache.expires > Date.now()) {
        return json(usersCache.payload, 200, USERS_CACHE_HEADERS, request);
    }

    const users = [];
    const seenKeys = new Set();
    const pushUserEntry = (raw) => {
        if (!raw) return;
        try {
            const entry = JSON.parse(raw);
            if (entry.day === today && entry.today > 0) {
                users.push({
                    total: entry.total || 0,
                    today: entry.today || 0,
                    user: normalizeUser(entry.user),
                    country: entry.country || null,
                });
            }
        } catch {
            // ignore malformed entries
        }
    };

    // The old cakes:today_ips index was a global hot key; list user_index
    // entries directly and overlay anything still waiting in the write buffer.
    // Bound the scan to avoid Cloudflare subrequest/resource limits on large
    // deployments. Entries beyond the cap are omitted rather than failing the
    // whole request.
    const MAX_USER_INDEX_KEYS = 2000;
    const USER_INDEX_BATCH_SIZE = 25;
    let cursor;
    let scannedKeys = 0;
    let truncated = false;
    try {
        do {
            const listArgs = { prefix: "cakes:user_index:", limit: 1000 };
            if (cursor) listArgs.cursor = cursor;
            const listed = await env.CAKE_KV.list(listArgs);
            const keys = listed.keys || [];
            for (let i = 0; i < keys.length; i += USER_INDEX_BATCH_SIZE) {
                const batch = keys.slice(i, i + USER_INDEX_BATCH_SIZE);
                const pageEntries = await Promise.all(
                    batch.map((key) => env.CAKE_KV.get(key.name).then((raw) => ({ key: key.name, raw })).catch(() => ({ key: key.name, raw: null })))
                );
                for (const { key, raw } of pageEntries) {
                    seenKeys.add(key);
                    pushUserEntry(raw);
                }
                scannedKeys += batch.length;
                if (scannedKeys >= MAX_USER_INDEX_KEYS) {
                    truncated = true;
                    break;
                }
            }
            if (truncated) break;
            cursor = listed.list_complete ? null : listed.cursor;
        } while (cursor);
    } catch (err) {
        console.error("cake/users: KV scan failed", err);
        truncated = true;
    }

    for (const [key, entry] of kvBufferState(env).buffer) {
        if (!key.startsWith("cakes:user_index:") || seenKeys.has(key)) continue;
        pushUserEntry(entry.value);
    }

    users.sort((a, b) => b.total - a.total || b.today - a.today);

    const payload = {
        generated_at: Date.now(),
        day: today,
        count: users.length,
        users,
        ...(truncated ? { truncated: true, scanned_keys: scannedKeys } : {}),
    };
    usersCache = { payload, day: today, expires: Date.now() + USERS_CACHE_TTL_MS };
    const response = json(payload, 200, USERS_CACHE_HEADERS, request);
    // Store in the edge cache for subsequent requests (cross-isolate reuse).
    if (cache && ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
    }
    return response;
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

// Cake credits are off unless CAKE_CREDITS_GATE is 1/true/on/yes (the flag
// the API worker reads too). While off nothing new can be earned; balances
// stay readable for their owner and for admins.
function cakeCreditsEnabled(env) {
    return ["1", "true", "on", "yes"].includes(String(env?.CAKE_CREDITS_GATE ?? "").trim().toLowerCase());
}
const CREDIT_EARNING_PATHS = new Set(["/cake/issue", "/cake/start", "/cake/bake", "/cake/redeem"]);

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        let pathname = url.pathname;

        // Accept both the path-prefixed form used by the g4f.space router
        // (`/cake/issue`) and the dedicated host form (`/issue`) so the same
        // worker can be deployed standalone on cake.g4f.space.
        if (pathname === "/") {
            pathname = "/cake/health";
        } else if (!pathname.startsWith("/cake") && (
            pathname === "/issue" ||
            pathname === "/bake" ||
            pathname === "/status" ||
            pathname === "/redeem" ||
            pathname === "/users" ||
            pathname === "/start" ||
            pathname === "/health" ||
            pathname.startsWith("/credit/")
        )) {
            pathname = "/cake" + pathname;
        }

        if (request.method === "OPTIONS") {
            return new Response(null, { headers: corsHeaders(request) });
        }

        if (CREDIT_EARNING_PATHS.has(pathname) && !cakeCreditsEnabled(env)) {
            return json({
                error: "cake_credits_disabled",
                message: "Cake credits are disabled. Sign in at https://g4f.dev/members.html to use the API.",
            }, 410, {}, request);
        }

        try {
            if (pathname === "/cake/issue" && request.method === "GET") {
                return await handleIssue(request, env, ctx);
            }
            if (pathname === "/cake/start" && request.method === "GET") {
                return await handleStartIssue(request, env, ctx);
            }
            if (pathname === "/cake/start" && request.method === "POST") {
                return await handleStartClaim(request, env, ctx);
            }
            if (pathname === "/cake/bake" && request.method === "POST") {
                return await handleBake(request, env, ctx);
            }
            if (pathname === "/cake/status" && request.method === "GET") {
                return await handleStatus(request, env);
            }
            if (pathname === "/cake/redeem" && request.method === "POST") {
                return await handleChallengeRedeem(request, env, ctx);
            }
            if (pathname.startsWith("/cake/credit/") && request.method === "GET") {
                const ip = decodeURIComponent(pathname.slice("/cake/credit/".length));
                return await handleCreditByIP(request, env, ip);
            }
            if (pathname === "/cake/users" && request.method === "GET") {
                return await handleUsers(request, env, ctx);
            }
            if (pathname === "/cake/health") {
                return json({ ok: true, service: "cake-worker" }, 200, {}, request);
            }
            return json({ error: "not_found", endpoints: ["/cake/start", "/cake/issue", "/cake/bake", "/cake/redeem", "/cake/status", "/cake/users"] }, 404, {}, request);
        } catch (err) {
            return json({ error: "internal", message: String(err) }, 500, {}, request);
        }
    },
};