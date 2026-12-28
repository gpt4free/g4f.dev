/**
 * G4F Members Worker
 * 
 * Cloudflare Worker for managing OAuth authentication, users, and API keys
 * Uses R2 for persistent storage and KV for caching
 * 
 * Environment Variables Required:
 * - GITHUB_CLIENT_ID: GitHub OAuth App Client ID
 * - GITHUB_CLIENT_SECRET: GitHub OAuth App Client Secret
 * - DISCORD_CLIENT_ID: Discord OAuth App Client ID
 * - DISCORD_CLIENT_SECRET: Discord OAuth App Client Secret
 * - DISCORD_GUILD_ID: (optional) Support guild ID for instant free-tier upgrades
 * - DISCORD_GUILD_NAME: (optional) Display name for the support guild
 * - HUGGINGFACE_CLIENT_ID: HuggingFace OAuth Client ID
 * - HUGGINGFACE_CLIENT_SECRET: HuggingFace OAuth Client Secret
 * - AIRFORCE_CLIENT_ID: Airforce OAuth Client ID
 * - AIRFORCE_CLIENT_SECRET: Airforce OAuth Client Secret
 * - POLLINATIONS_CLIENT_ID: Pollinations App Key (pk_...) for OAuth authorization-code flow
 * - JWT_SECRET: Secret for signing JWT tokens
 * - SELF_OAUTH_CLIENTS: JSON string mapping client_id -> { secret, redirect_uris[], name } for self-hosted OAuth server
 * - MEMBERS_BUCKET: R2 bucket binding for user data
 * - MEMBERS_KV: KV namespace binding for caching
 * - API_KEY_SALT: Salt for generating API keys
 */

import { hasSessionCookie, isCsrfBlocked } from "./request-guards.js";

// The origin is resolved per request by getCorsHeaders(): echoing "*" together
// with "Access-Control-Allow-Credentials: true" makes browsers reject
// credentialed requests from g4f.dev and other first-party pages.
const CORS_HEADERS = {
    "Access-Control-Allow-Methods": "GET, HEAD, PUT, PATCH, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-User-Id, X-API-Key, x-workspace-secret, x-raw-blob",
    "Access-Control-Expose-Headers": "Content-Type, X-User-Id, Retry-After, X-User-Tier"
  };
  
  const OAUTH_REDIRECT_URI = "https://g4f.dev/members.html";

  // First-party members page for browsers that block third-party cookies.
  // The static page lives on g4f.dev; this worker serves a copy on
  // auth.g4f.space so the session cookie is first-party there.
  const MEMBERS_PAGE_URL = "https://g4f.dev/members.html";
  const MEMBERS_PAGE_CACHE_KEY = "https://auth.g4f.space/__g4f_members_page__";
  const MEMBERS_PAGE_CACHE_TTL = 300;
  const COOKIE_PROBE_NAME = "g4f_cookie_probe";
  
  // Extended rate limiting configuration with time windows
  const RATE_LIMITS = {
    // Window durations in milliseconds
    windows: {
      minute: 60 * 1000,
      hour: 60 * 60 * 1000,
      day: 24 * 60 * 60 * 1000
    },
    // Burst allowance multiplier for short-term limits
    burstMultiplier: 2
  };
  
const ADMIN_USERS = {
    discord: ["hlohaus789"],
    github: ["hlohaus"],
    huggingface: [],
    airforce: []
};
const EXTRA_CONTRIBUTERS = ["Screenmax1234", "kirill670", "georgedorn", "yakovexplorer", "tak-gamingYT", "sasaiber", "redac1ed", "AskingAcake", "tringtoblinbus", "Yatin-Code", "meow18838"];

const ALLOWED_REDIRECT_HOSTNAMES = ["localhost", "127.0.0.1", "g4f.dev", "gpt4free.github.io"];

// Discord community onboarding. Users who connect Discord and join the
// support server are upgraded from "new" to "free" immediately instead of
// waiting for the 24 hour account-age threshold.
const DISCORD_SUPPORT_INVITE = "https://discord.gg/qXA4Wf4Fsm";
const DISCORD_INVITE_CODE = "qXA4Wf4Fsm";
const DISCORD_API_BASE = "https://discord.com/api/v10";
const DISCORD_SUPPORT_GUILD_CACHE_KEY = "discord_support_guild";
const DISCORD_SUPPORT_GUILD_TTL = 7 * 24 * 60 * 60;
const DISCORD_OAUTH_SCOPES = "identify email guilds";
// A Discord identity may be connected to several G4F accounts. The legacy
// single-value lookup keys still point at the primary account (used by plain
// Discord sign-in); this index tracks every account that linked the identity.
const DISCORD_ACCOUNTS_INDEX_PREFIX = "discord_accounts:";

// Passkeys (WebAuthn). Credentials are indexed by their base64url id so a
// login can find the account without asking for a username. Challenges are
// short-lived and single-use. The RP ID defaults to g4f.space because the
// members page runs first-party on auth.g4f.space; deployments on other hosts
// can override WEBAUTHN_RP_ID / WEBAUTHN_ORIGINS.
const PASSKEY_CREDENTIAL_PREFIX = "passkey_credential:";
const PASSKEY_CHALLENGE_PREFIX = "passkey_challenge:";
const PASSKEY_CHALLENGE_TTL = 5 * 60;
// Temporary login keys without a session (client_credentials grant).
const TEMP_LOGIN_KEY_TTL = 7 * 24 * 60 * 60;
const PASSKEY_TIMEOUT_MS = 60 * 1000;
const DEFAULT_WEBAUTHN_RP_ID = "g4f.space";
const DEFAULT_WEBAUTHN_RP_NAME = "GPT4Free";
const DEFAULT_WEBAUTHN_ORIGINS = "https://auth.g4f.space,https://g4f.space";

// Hash-to-tier upgrade mappings for anonymous users
// Maps hash values to tier upgrades
const TIER_UPGRADE_HASHES = {
    // Example: hash -> tier mapping
    // "hash_value_1": "free",
    // "hash_value_2": "pro"
};

// HTML templates for the revoke-by-key endpoint
const REVOKE_BY_KEY_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Revoke API Key — G4F</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: linear-gradient(135deg, #0d1117 0%, #161b22 100%);
      color: #c9d1d9;
      min-height: 100vh;
      display: flex; align-items: center; justify-content: center;
    }
    .container {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 40px;
      max-width: 480px;
      width: 90%;
      box-shadow: 0 8px 32px rgba(0,0,0,0.4);
    }
    h1 {
      font-size: 1.5rem;
      margin-bottom: 8px;
      color: #f0f6fc;
    }
    p.subtitle {
      font-size: 0.9rem;
      color: #8b949e;
      margin-bottom: 24px;
    }
    label {
      display: block;
      font-size: 0.85rem;
      font-weight: 600;
      color: #c9d1d9;
      margin-bottom: 6px;
    }
    input[type="text"] {
      width: 100%;
      padding: 12px 16px;
      background: #0d1117;
      border: 1px solid #30363d;
      border-radius: 8px;
      color: #c9d1d9;
      font-size: 0.95rem;
      font-family: monospace;
      outline: none;
      transition: border-color 0.2s;
    }
    input[type="text"]:focus {
      border-color: #58a6ff;
      box-shadow: 0 0 0 3px rgba(88,166,255,0.15);
    }
    button {
      width: 100%;
      margin-top: 20px;
      padding: 12px;
      background: #da3633;
      color: #fff;
      border: none;
      border-radius: 8px;
      font-size: 0.95rem;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.2s;
    }
    button:hover { background: #f85149; }
    .note {
      margin-top: 16px;
      font-size: 0.8rem;
      color: #8b949e;
      text-align: center;
    }
    .note a { color: #58a6ff; text-decoration: none; }
    .note a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="container">
    <h1>🔑 Revoke API Key</h1>
    <p class="subtitle">Enter the full API key string to permanently revoke it. This action cannot be undone.</p>
    <form method="POST" action="/members/api/keys/revoke-by-key">
      <label for="api_key">API Key</label>
      <input type="text" id="api_key" name="api_key" placeholder="g4f_xxxxxxxx_…" required autofocus>
      <button type="submit">Revoke API Key</button>
    </form>
    <p class="note">
      You can also <a href="/members/api/keys">list your keys</a> and revoke by key ID.
    </p>
  </div>
</body>
</html>`;

function REVOKE_BY_KEY_RESULT_HTML(status, message) {
  const isSuccess = status === "success";
  const icon = isSuccess ? "✅" : "❌";
  const title = isSuccess ? "Key Revoked" : "Revocation Failed";
  const bgColor = isSuccess ? "#1a7f37" : "#da3633";
  // Escape the message — it can contain user-controlled data (key name, username)
  const safeMessage = escapeHtml(message);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} — G4F</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: linear-gradient(135deg, #0d1117 0%, #161b22 100%);
      color: #c9d1d9;
      min-height: 100vh;
      display: flex; align-items: center; justify-content: center;
    }
    .container {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 40px;
      max-width: 480px;
      width: 90%;
      box-shadow: 0 8px 32px rgba(0,0,0,0.4);
      text-align: center;
    }
    .icon { font-size: 3rem; margin-bottom: 16px; }
    h1 { font-size: 1.4rem; color: #f0f6fc; margin-bottom: 12px; }
    .message {
      font-size: 0.95rem;
      color: #8b949e;
      margin-bottom: 24px;
      line-height: 1.5;
    }
    .status-badge {
      display: inline-block;
      background: ${bgColor};
      color: #fff;
      padding: 4px 12px;
      border-radius: 20px;
      font-size: 0.8rem;
      font-weight: 600;
      margin-bottom: 16px;
    }
    a.button {
      display: inline-block;
      padding: 10px 24px;
      background: #21262d;
      color: #c9d1d9;
      border: 1px solid #30363d;
      border-radius: 8px;
      text-decoration: none;
      font-size: 0.9rem;
      transition: background 0.2s;
    }
    a.button:hover { background: #30363d; }
  </style>
</head>
<body>
  <div class="container">
    <div class="icon">${icon}</div>
    <div class="status-badge">${isSuccess ? "SUCCESS" : "ERROR"}</div>
    <h1>${title}</h1>
    <p class="message">${safeMessage}</p>
    <a class="button" href="/members/api/keys/revoke-by-key">← Try another key</a>
  </div>
</body>
</html>`;
}

function isAllowedCorsOrigin(origin) {
    if (!origin) return false;
    try {
        const parsed = new URL(origin);
        const host = parsed.hostname.toLowerCase();
        // g4f.local is the Android app's own origin; *.g4f.local are the
        // sandbox apps. The bare host does not match the suffix check.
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
            "Vary": "Origin"
        };
    }
    return {
        ...CORS_HEADERS,
        "Access-Control-Allow-Origin": "*",
        "Vary": "Origin"
    };
}

function isValidRedirect(url) {
    try {
        const parsed = new URL(url);
        return ALLOWED_REDIRECT_HOSTNAMES.includes(parsed.hostname) || parsed.hostname.endsWith(".g4f.space");
    } catch (e) {
        return false;
    }
}

function getSafeUser(user) {
    const safeUser = { ...user };
    delete safeUser.api_keys;
    delete safeUser.custom_servers;
    // Linked provider tokens stay server-side; the client only needs the
    // public identity fields to render the provider badges.
    if (safeUser.discord && typeof safeUser.discord === "object") {
        const { access_token, refresh_token, token_expires_at, ...publicDiscord } = safeUser.discord;
        safeUser.discord = publicDiscord;
    }
    if (safeUser.github && typeof safeUser.github === "object") {
        const { access_token, refresh_token, token_expires_at, ...publicGithub } = safeUser.github;
        safeUser.github = publicGithub;
    }
    // A passkey's public key is stored for signature verification only. Send
    // just the metadata the dashboard needs to list and remove credentials.
    if (Array.isArray(safeUser.passkeys)) {
        safeUser.passkeys = safeUser.passkeys.map((passkey) => ({
            id: passkey.id,
            name: passkey.name,
            created_at: passkey.created_at,
            last_used_at: passkey.last_used_at
        }));
    }
    return safeUser;
}

function getCookieValue(request, name) {
    const header = request.headers.get("Cookie") || "";
    for (const part of header.split(";")) {
        const trimmed = part.trim();
        const separator = trimmed.indexOf("=");
        if (separator === -1) continue;
        if (trimmed.slice(0, separator) === name) {
            return trimmed.slice(separator + 1);
        }
    }
    return null;
}

/**
 * Probe whether the browser accepts the SameSite=None auth cookie when the
 * members page is embedded on another site (for example g4f.dev). The client
 * calls this twice: ?set=<nonce> sets the probe, then ?expect=<nonce> checks
 * that it came back.
 */
function handleCookieCheck(request) {
    const url = new URL(request.url);
    const setValue = url.searchParams.get("set");
    const expectValue = url.searchParams.get("expect");
    const headers = {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        ...getCorsHeaders(request)
    };

    if (setValue && /^[A-Za-z0-9_-]{8,64}$/.test(setValue)) {
        headers["Set-Cookie"] =
            `${COOKIE_PROBE_NAME}=${setValue}; domain=${SESSION_COOKIE_DOMAIN}; ` +
            "Path=/; Max-Age=60; SameSite=None; Secure; HttpOnly";
    }

    const storedValue = getCookieValue(request, COOKIE_PROBE_NAME);
    const result = {
        cookies: expectValue ? storedValue === expectValue : Boolean(storedValue)
    };
    if (expectValue && !result.cookies) {
        result.reason = "cookie_blocked";
    }
    return new Response(JSON.stringify(result), { status: 200, headers });
}

/**
 * Serve the members page on auth.g4f.space. The page itself is static and
 * deployed to g4f.dev, so fetch it, add a <base> for its assets, and cache
 * the result. Running it on the auth host makes the session cookie
 * first-party for browsers that block third-party cookies.
 */
async function handleMembersPage(request, ctx) {
    if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method Not Allowed", {
            status: 405,
            headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" }
        });
    }

    const cache = globalThis.caches && globalThis.caches.default;
    const cacheKey = new Request(MEMBERS_PAGE_CACHE_KEY);
    let cached = null;
    if (cache) {
        try {
            cached = await cache.match(cacheKey);
        } catch (e) {
            // Cache API can be unavailable in local/preview runtimes.
        }
    }

    if (!cached) {
        let upstream = null;
        try {
            upstream = await fetch(MEMBERS_PAGE_URL, {
                cf: { cacheTtl: MEMBERS_PAGE_CACHE_TTL, cacheEverything: true }
            });
        } catch (e) {
            console.error("Failed to fetch the members page:", e);
        }

        if (!upstream || !upstream.ok) {
            return new Response("Members page is temporarily unavailable. Please try again.", {
                status: 502,
                headers: {
                    "Content-Type": "text/plain; charset=utf-8",
                    "Cache-Control": "no-store",
                    ...getCorsHeaders(request)
                }
            });
        }

        let html = await upstream.text();
        // if (!/<base\b/i.test(html)) {
            html = html.replace(/<head\b([^>]*)>/i, (match) => `${match}\n    <base href="https://g4f.dev/">`);
        // }
        // Keep the self-link on the first-party host instead of bouncing
        // back to g4f.dev via the <base>.
        html = html.replaceAll('href="/members.html"', 'href="https://auth.g4f.space/members.html"');

        cached = new Response(html, {
            status: 200,
            headers: {
                "Content-Type": "text/html; charset=utf-8",
                "Cache-Control": `public, max-age=${MEMBERS_PAGE_CACHE_TTL}`,
                ...getCorsHeaders(request)
            }
        });

        if (cache && ctx && typeof ctx.waitUntil === "function") {
            ctx.waitUntil(cache.put(cacheKey, cached.clone()).catch(() => {}));
        }
    }

    if (request.method === "HEAD") {
        return new Response(null, { status: cached.status, headers: cached.headers });
    }
    return new Response(cached.body, { status: cached.status, headers: cached.headers });
}

/**
 * Upgrade anonymous user tier based on hash value
 * @param {string} hashValue - The hash value to validate
 * @returns {string|null} The upgraded tier or null if hash is invalid
 */
/**
 * Calculate hash from username using simple algorithm
 * @param {string} username - The username to hash
 * @returns {string} The calculated hash
 */
async function calculateHashFromUsername(username) {
    if (!username || typeof username !== 'string') {
        return null;
    }
    // Use SubtleCrypto to generate SHA-256 hash from username
    const encoder = new TextEncoder();
    const data = encoder.encode(username);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    return hashHex;
}

function getUpgradedTierFromHash(hashValue) {
    if (!hashValue || typeof hashValue !== 'string') {
        return null;
    }
    // Check if hash exists in upgrade mappings
    const upgradedTier = TIER_UPGRADE_HASHES[hashValue];
    return upgradedTier || null;
}

/**
 * Fetch all contributors from GitHub API (handles pagination using Link header)
 * @param {Object} env - Environment variables containing GITHUB_TOKEN
 * @returns {Promise<string[]>} List of contributor usernames
 */
async function fetchContributors(env) {
    const contributors = [];
    let nextUrl = "https://api.github.com/repos/xtekky/gpt4free/contributors?per_page=100";
    
    const headers = { "User-Agent": "G4F-Members-Worker" };
    if (env.GITHUB_TOKEN) {
        headers["Authorization"] = `Bearer ${env.GITHUB_TOKEN}`;
    }
    
    try {
        while (nextUrl) {
            const response = await fetch(nextUrl, { headers });
            
            if (!response.ok) {
                console.error(`Failed to fetch contributors: ${response.status}`);
                break;
            }
            
            const data = await response.json();
            
            if (Array.isArray(data) && data.length > 0) {
                contributors.push(...data.map(user => user.login));
            }
            
            // Parse Link header for next page
            nextUrl = null;
            const linkHeader = response.headers.get("Link");
            if (linkHeader) {
                const links = linkHeader.split(",");
                for (const link of links) {
                    const match = link.match(/<([^>]+)>;\s*rel="next"/);
                    if (match) {
                        nextUrl = match[1];
                        break;
                    }
                }
            }
        }
        
        console.log(`Fetched ${contributors.length} contributors`);
        return contributors;
    } catch (error) {
        console.error("Failed to fetch contributors:", error);
        return contributors;
    }
}

/**
 * Fetch sponsors from GitHub Sponsors API
 * @returns {Promise<string[]>} List of sponsor usernames
 */
async function fetchSponsors() {
    try {
        const sponsorsUrl = "https://ghs.vercel.app/v3/sponsors/hlohaus";
        const response = await fetch(sponsorsUrl);
        if (!response.ok) return [];
        const data = await response.json();
        data.sponsors = data.sponsors || {};
        data.sponsors.current = data.sponsors.current || [];
        data.sponsors.past = data.sponsors.past || [];
        return data.sponsors.past.map(user => user.username)
            .concat(data.sponsors.current.map(user => user.username));
    } catch (error) {
        console.error("Failed to fetch sponsors:", error);
        return [];
    }
}

/**
 * Calculate user tier based on admin status, contributor status, sponsor status, and account age
 * For anonymous users, checks for hash-based tier upgrade from username
 * @param {Object} userData - User data object
 * @param {string[]} contributors - List of contributor usernames
 * @param {string[]} sponsors - List of sponsor usernames
 * @returns {Promise<string>} User tier: "admin", "pro", "sponsor", "free", "anonymous", or "new"
 */
async function calculateUserTier(userData, contributors, sponsors) {
    // Check admin status
    const adminList = ADMIN_USERS[userData.provider] || [];
    if (adminList.includes(userData.username)) {
        return "admin";
    }
    
    // Check for anonymous tier upgrade via username hash
    const usernameHash = await calculateHashFromUsername(userData.username);
    if (usernameHash) {
        const upgradedTier = getUpgradedTierFromHash(usernameHash);
        if (upgradedTier) {
            return upgradedTier;
        }
    }

    if (userData.provider === "github" && EXTRA_CONTRIBUTERS.includes(userData.username)) {
        return "pro";
    }

    // Check contributor status (GitHub only)
    if (userData.provider === "github" && contributors.includes(userData.username)) {
        return "pro";
    }

    // Preserve Pro tier granted via approved GitHub Pro-tier request
    if (userData.pro_approved === true) {
        return "pro";
    }
    
    // Check sponsor status (GitHub only)
    if (userData.provider === "github" && sponsors.includes(userData.username)) {
        return "sponsor";
    }

    // Members who connected Discord and joined the support server get the
    // free tier immediately (no 24 hour waiting period).
    if (userData.discord_joined === true) {
        return "free";
    }
    
    // Check account age (> 24 hours = free tier)
    if (userData.created_at) {
        const created = new Date(userData.created_at);
        const now = new Date();
        if ((now - created) > 24 * 60 * 60 * 1000) {
            return "free";
        }
    }
    
    return "new";
}
  
  // Rate limits for different user tiers (tokens and requests per window)
var USER_TIER_LIMITS = {
  new: {
    tokens: { perMinute: 1e5, perHour: 3e5, perDay: 1e6 },
    requests: { perMinute: 10, perHour: 100, perDay: 1e3 },
    days: { perTwelveDays: 12 },
    api_keys: 1,
    burstMultiplier: 1.5
  },
  free: {
    tokens: { perMinute: 2e5, perHour: 1e6, perDay: 5e6 },
    requests: { perMinute: 20, perHour: 200, perDay: 2e3 },
    days: { perTwelveDays: 12 },
    api_keys: 3,
    burstMultiplier: 1.5
  },
  sponsor: {
    tokens: { perMinute: 1e6, perHour: 5e6, perDay: 2e7 },
    requests: { perMinute: 100, perHour: 1e3, perDay: 1e4 },
    days: { perTwelveDays: 12 },
    api_keys: 10,
    burstMultiplier: 2
  },
  pro: {
    tokens: { perMinute: 1e6, perHour: 5e6, perDay: 2e7 },
    requests: { perMinute: 100, perHour: 1e3, perDay: 1e4 },
    days: { perTwelveDays: 12 },
    api_keys: 10,
    burstMultiplier: 2
  },
  admin: {
    tokens: { perMinute: 1e6, perHour: 5e6, perDay: 2e7 },
    requests: { perMinute: 100, perHour: 1e3, perDay: 1e4 },
    days: { perTwelveDays: 12 },
    api_keys: 10,
    burstMultiplier: 2
  },
  anonymous: {
    tokens: { perMinute: 1e6, perHour: 5e6, perDay: 1e8 },
    requests: { perMinute: 100, perHour: 2e3, perDay: 5e4 },
    days: { perTwelveDays: 12 },
    api_keys: 0,
    burstMultiplier: 1.5
  }
};
  
  // Legacy USER_TIERS for backwards compatibility
  const USER_TIERS = {
    new: {
        requests_per_day: USER_TIER_LIMITS.new.requests.perDay,
        tokens_per_day: USER_TIER_LIMITS.new.tokens.perDay,
        api_keys: USER_TIER_LIMITS.new.api_keys
    },
    free: {
        requests_per_day: USER_TIER_LIMITS.free.requests.perDay,
        tokens_per_day: USER_TIER_LIMITS.free.tokens.perDay,
        api_keys: USER_TIER_LIMITS.free.api_keys
    },
    sponsor: {
        requests_per_day: USER_TIER_LIMITS.sponsor.requests.perDay,
        tokens_per_day: USER_TIER_LIMITS.sponsor.tokens.perDay,
        api_keys: USER_TIER_LIMITS.sponsor.api_keys
    },
    pro: {
        requests_per_day: USER_TIER_LIMITS.pro.requests.perDay,
        tokens_per_day: USER_TIER_LIMITS.pro.tokens.perDay,
        api_keys: USER_TIER_LIMITS.pro.api_keys
    },
    admin: {
        requests_per_day: USER_TIER_LIMITS.admin.requests.perDay,
        tokens_per_day: USER_TIER_LIMITS.admin.tokens.perDay,
        api_keys: USER_TIER_LIMITS.admin.api_keys
    },
    anonymous: {
        requests_per_day: USER_TIER_LIMITS.anonymous.requests.perDay,
        tokens_per_day: USER_TIER_LIMITS.anonymous.tokens.perDay,
        api_keys: USER_TIER_LIMITS.anonymous.api_keys
    }
  };
  
  export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const pathname = url.pathname;
  
        // Handle CORS preflight
        if (request.method === "OPTIONS") {
            return new Response(null, { headers: getCorsHeaders(request) });
        }

        // CSRF: the session cookie is SameSite=None, so cross-site pages can
        // ride it on state-changing requests. When the cookie is the
        // credential (no Authorization header, which a cross-site page
        // cannot set), the Origin must be first-party. Bearer/API-key
        // clients and non-browser callers without an Origin are unaffected.
        if (!request.headers.has("Authorization") && hasSessionCookie(request) &&
            isCsrfBlocked(request, isAllowedCorsOrigin)) {
            return jsonResponse(
                { error: "Cross-site request blocked" }, 403, getCorsHeaders(request));
        }

        // First-party members page + third-party cookie probe. These are
        // intentionally handled before the auth/API routes so they work
        // without a session on the canonical auth host.
        if (pathname === "/members.html" || pathname === "/members/" || pathname === "/members") {
            return handleMembersPage(request, ctx);
        }
        if (pathname === "/members/api/cookie-check") {
            return handleCookieCheck(request);
        }
  
        try {
            // Per-IP gates for unauthenticated endpoints (KV cost + brute-force protection).
            // OAuth callbacks exchange codes and write user records — gate them hardest.
            if (pathname.includes("/callback")) {
                const gated = await gateUnauthenticatedRequest(request, env, "oauth_callback", 30, 60 * 1000);
                if (gated) return gated;
            } else if (pathname.startsWith("/members/auth/") || pathname.startsWith("/members/oauth/authorize")) {
                const gated = await gateUnauthenticatedRequest(request, env, "oauth_start", 30, 60 * 1000);
                if (gated) return gated;
            } else if (pathname === "/members/api/keys/revoke-by-key" || pathname === "/revoke") {
                // Brute-force protection for the revoke-by-key endpoint
                const gated = await gateUnauthenticatedRequest(request, env, "revoke", 10, 60 * 1000);
                if (gated) return gated;
            } else if (pathname === "/members/api/recent-users") {
                const gated = await gateUnauthenticatedRequest(request, env, "recent_users", 30, 60 * 1000);
                if (gated) return gated;
            } else if (
                pathname === "/members/api/recent-upgrades" ||
                pathname === "/members/api/recent-tier-upgrades" ||
                pathname === "/members/api/tier-upgrades"
            ) {
                const gated = await gateUnauthenticatedRequest(request, env, "recent_upgrades", 30, 60 * 1000);
                if (gated) return gated;
            } else if (pathname.startsWith("/members/api/auth/passkey/")) {
                // Passkey login has no session, so apply the same per-IP gate
                // used by other unauthenticated endpoints.
                const gated = await gateUnauthenticatedRequest(request, env, "passkey_auth", 20, 60 * 1000);
                if (gated) return gated;
            } else if (pathname.startsWith("/members/api/anonymous/")) {
                const gated = await gateUnauthenticatedRequest(request, env, "anon_upgrade", 20, 60 * 1000);
                if (gated) return gated;
            }

            // OAuth endpoints (both /auth/ and /oauth/ paths supported)
            if (pathname === "/members/auth/github" || pathname === "/members/oauth/github") {
                return await handleGitHubAuth(request, env, url);
            }
            if (pathname === "/members/auth/github/callback" || pathname === "/members/oauth/github/callback") {
                return await handleGitHubCallback(request, env, url);
            }
            if (pathname === "/members/auth/discord" || pathname === "/members/oauth/discord") {
                return await handleDiscordAuth(request, env, url);
            }
            if (pathname === "/members/auth/discord/callback" || pathname === "/members/oauth/discord/callback") {
                return await handleDiscordCallback(request, env, url);
            }
            if (pathname === "/members/auth/huggingface" || pathname === "/members/oauth/huggingface") {
                return await handleHuggingFaceAuth(request, env, url);
            }
            if (pathname === "/members/auth/huggingface/callback" || pathname === "/members/oauth/huggingface/callback") {
                return await handleHuggingFaceCallback(request, env, url);
            }
            if (pathname === "/members/auth/airforce" || pathname === "/members/oauth/airforce") {
                return await handleAirforceAuth(request, env, url);
            }
            if (pathname === "/members/auth/airforce/callback" || pathname === "/members/oauth/airforce/callback") {
                return await handleAirforceCallback(request, env, url);
            }
            if (pathname === "/members/auth/pollinations" || pathname === "/members/oauth/pollinations") {
                return await handlePollinationsAuth(request, env, url);
            }
            if (pathname === "/members/auth/pollinations/authorize" || pathname === "/members/oauth/pollinations/authorize") {
                return await handlePollinationsOAuthAuth(request, env, url);
            }
            if (pathname === "/members/auth/pollinations/callback" || pathname === "/members/oauth/pollinations/callback") {
                return await handlePollinationsOAuthCallback(request, env, url);
            }

            // Self-hosted OAuth server endpoints
            if (pathname === "/members/oauth/authorize") {
                return await handleSelfOAuthAuthorize(request, env, url);
            }
            if (pathname === "/members/oauth/authorize/callback") {
                return await handleSelfOAuthAuthorizeCallback(request, env, url);
            }
            if (pathname === "/members/oauth/token") {
                return await handleSelfOAuthToken(request, env, url);
            }
            if (pathname === "/members/oauth/revoke") {
                return await handleSelfOAuthRevoke(request, env);
            }
            if (pathname === "/members/oauth/userinfo") {
                return await handleSelfOAuthUserInfo(request, env);
            }

            // User management endpoints
            if (pathname === "/members/api/user") {
                return await handleGetUser(request, env);
            }
            if (pathname === "/members/api/user/update") {
                return await handleUpdateUser(request, env);
            }
            if (pathname === "/members/api/user/delete") {
                return await handleDeleteUser(request, env);
            }
            if (pathname === "/members/api/user/delete/cancel") {
                return await handleCancelDeleteUser(request, env);
            }
            if (pathname === "/members/api/user/unlink") {
                return await handleUnlinkProvider(request, env);
            }

            // WebAuthn passkeys: registration/management requires a session,
            // authentication starts a new one.
            if (pathname === "/members/api/user/passkeys") {
                return await handleListPasskeys(request, env);
            }
            if (pathname === "/members/api/user/passkeys/register/options") {
                return await handlePasskeyRegisterOptions(request, env);
            }
            if (pathname === "/members/api/user/passkeys/register/verify") {
                return await handlePasskeyRegisterVerify(request, env);
            }
            if (pathname === "/members/api/user/passkeys/remove") {
                return await handlePasskeyRemove(request, env);
            }
            if (pathname === "/members/api/auth/passkey/options") {
                return await handlePasskeyAuthOptions(request, env);
            }
            if (pathname === "/members/api/auth/passkey/verify") {
                return await handlePasskeyAuthVerify(request, env);
            }

            // Discord community onboarding / instant free-tier upgrade
            if (pathname === "/members/api/discord/status") {
                return await handleDiscordStatus(request, env);
            }
            if (pathname === "/members/api/discord/verify") {
                return await handleDiscordVerify(request, env);
            }

            // Pro tier request & automatic upgrade endpoints
            if (pathname === "/members/api/pro/status") {
                return await handleProStatus(request, env);
            }
            if (pathname === "/members/api/pro/upgrade") {
                return await handleProUpgradeWebhook(request, env);
            }
            if (pathname === "/members/api/pro/verify") {
                return await handleProVerify(request, env);
            }
  
            // Anonymous tier upgrade endpoint
            if (pathname.startsWith("/members/api/anonymous/")) {
                return await handleAnonymousTierUpgrade(pathname, request, env);
            }
  
            // API Key management endpoints
            if (pathname === "/members/api/keys") {
                return await handleListApiKeys(request, env);
            }
            if (pathname === "/members/api/keys/generate") {
                return await handleGenerateApiKey(request, env, ctx);
            }
            if (pathname === "/members/api/keys/revoke") {
                return await handleRevokeApiKey(request, env);
            }
            if (pathname === "/members/api/keys/revoke-by-key" || pathname === "/revoke") {
                return await handleRevokeApiKeyByKey(request, env);
            }
            if (pathname === "/members/api/keys/validate") {
                return await handleValidateApiKey(request, env);
            }
  
            // Public recent-users feed (used by the Discord live feed bot).
            // Returns the most recently created users (no auth required,
            // only public fields: username, provider, tier, created_at, avatar).
            if (pathname === "/members/api/recent-users") {
                return await handleGetRecentUsers(request, env);
            }

            // Public recent tier-upgrade feed (used by the Discord live feed
            // bot). Returns tier increases recorded by the worker, newest first.
            if (
                pathname === "/members/api/recent-upgrades" ||
                pathname === "/members/api/recent-tier-upgrades" ||
                pathname === "/members/api/tier-upgrades"
            ) {
                return await handleGetRecentTierUpgrades(request, env);
            }
  
            // Usage statistics endpoints
            if (pathname === "/members/api/usage") {
                return await handleGetUsage(request, env);
            }
            if (pathname === "/members/api/usage/history") {
                return await handleGetUsageHistory(request, env);
            }
            // if (pathname === "/members/api/usage/track") {
            //     return handleTrackUsage(request, env, ctx);
            // }
  
            // Extended rate limiting endpoints
            if (pathname === "/members/api/rate-limit") {
                return await handleGetRateLimit(request, env);
            }
            if (pathname === "/members/api/rate-limit/check") {
                return await handleCheckRateLimit(request, env);
            }
            // if (pathname === "/members/api/rate-limit/update") {
            //     return handleUpdateRateLimit(request, env, ctx);
            // }
  
            // Session management
            if (pathname === "/members/api/logout") {
                return await handleLogout(request, env);
            }
            if (pathname === "/members/api/session") {
                return await handleCheckSession(request, env);
            }
  
            // Secret conversation storage endpoints (encrypted, per-user)
            // Mirrors the Python API paths at /v1/secret/conversations*
            if (pathname === "/v1/secret/conversations") {
                if (request.method === "GET") {
                    return await handleListSecretConversations(request, env);
                } else if (request.method === "POST") {
                    return await handleSaveSecretConversation(request, env);
                }
            }
            if (pathname === "/v1/secret/conversations/sync" && request.method === "POST") {
                return await handleSyncSecretConversations(request, env);
            }
            if (pathname.startsWith("/v1/secret/conversations/") && pathname !== "/v1/secret/conversations/sync") {
                const conversationId = decodeURIComponent(pathname.replace("/v1/secret/conversations/", ""));
                if (request.method === "GET") {
                    return await handleGetSecretConversation(request, env, conversationId);
                } else if (request.method === "DELETE") {
                    return await handleDeleteSecretConversation(request, env, conversationId);
                }
            }

            if (pathname === "/members/api/jwt") {
                return await handleJwtRequest(request, env);
            }

            // Secret request endpoints (cross-device workspace secret sharing)
            // Mirrors the Python API paths at /v1/secret/request*
            if (pathname === "/v1/secret/request" && request.method === "POST") {
                return await handleCreateSecretRequest(request, env);
            }
            if (pathname === "/v1/secret/requests" && request.method === "GET") {
                return await handleListSecretRequests(request, env);
            }
            if (pathname === "/v1/secret/request/confirm" && request.method === "POST") {
                return await handleConfirmSecretRequest(request, env);
            }
            if (pathname.startsWith("/v1/secret/request/") && pathname !== "/v1/secret/request/confirm") {
                const requestId = pathname.replace("/v1/secret/request/", "");
                if (request.method === "GET") {
                    return await handlePollSecretRequest(request, env, requestId);
                } else if (request.method === "DELETE") {
                    return await handleDeleteSecretRequest(request, env, requestId);
                }
            }

            return jsonResponse({ error: "Not found" }, 404, getCorsHeaders(request));
        } catch (error) {
            console.error("Worker error:", error);
            // Never leak internal error details (stack traces, KV/R2 messages) to clients
            return jsonResponse({ error: "Internal server error" }, 500, getCorsHeaders(request));
        }
    },

    /**
     * Scheduled handler to update user tiers periodically
     * Configure in wrangler.toml with cron trigger, e.g.:
     * [triggers]
     * crons = ["0 * * * *"]  # Run every hour
     */
    async scheduled(event, env, ctx) {
        console.log("Starting scheduled tier update...");
        
        try {
            const CRON_CURSOR_KEY = "cron:tier_update_cursor";
            const CRON_TIER_LISTS_CACHE_KEY = "cron:tier_lists_cache";
            const batchSize = Math.max(
                1,
                Math.min(parseInt(env.CRON_USER_BATCH_SIZE || "8", 10) || 8, 100)
            );

            // Fetch contributors and sponsors (cached in KV for 1 hour to stay
            // within Cloudflare Workers' per-invocation subrequest limit).
            let contributors = null;
            let sponsors = null;
            if (env.MEMBERS_KV) {
                try {
                    const cachedLists = await env.MEMBERS_KV.get(CRON_TIER_LISTS_CACHE_KEY, { type: "json" });
                    if (cachedLists && Array.isArray(cachedLists.contributors) && Array.isArray(cachedLists.sponsors)) {
                        contributors = cachedLists.contributors;
                        sponsors = cachedLists.sponsors;
                    }
                } catch (e) { /* fall through to fetch */ }
            }
            if (!contributors || !sponsors) {
                [contributors, sponsors] = await Promise.all([
                    fetchContributors(env),
                    fetchSponsors()
                ]);
                if (env.MEMBERS_KV) {
                    try {
                        await env.MEMBERS_KV.put(
                            CRON_TIER_LISTS_CACHE_KEY,
                            JSON.stringify({ contributors, sponsors }),
                            { expirationTtl: 3600 }
                        );
                    } catch (e) { /* non-fatal */ }
                }
            }
            
            console.log(`Loaded ${contributors.length} contributors and ${sponsors.length} sponsors`);

            // Process one bounded batch of users per invocation using a persisted
            // R2 cursor so large user buckets never exceed Cloudflare's API
            // request limit per Worker invocation.
            let cursor = undefined;
            if (env.MEMBERS_KV) {
                try {
                    cursor = (await env.MEMBERS_KV.get(CRON_CURSOR_KEY)) || undefined;
                } catch (e) { /* start from beginning */ }
            }

            const listResult = await env.MEMBERS_BUCKET.list({
                prefix: "users/",
                limit: batchSize,
                ...(cursor ? { cursor } : {})
            });
            let updatedCount = 0;
            let errorCount = 0;
            let deletedCount = 0;
            let unusedCount = 0;
            const tierUpgrades = [];
            
            if (listResult && Array.isArray(listResult.objects)) {
                for (const object of listResult.objects) {
                    try {
                        // Skip non-JSON files
                        if (!object.key.endsWith('.json')) continue;
                        
                        const userObject = await env.MEMBERS_BUCKET.get(object.key);
                        if (!userObject) continue;
                        
                        const user = await userObject.json();

                        // Process scheduled account deletions after the 24h grace period
                        if (user.scheduled_deletion) {
                            const deletionTime = new Date(user.scheduled_deletion);
                            if (deletionTime <= new Date()) {
                                console.log(`Deleting user ${user.username} (${user.provider}) — grace period elapsed`);
                                await performUserDeletion(env, user);
                                deletedCount++;
                                continue;
                            }
                        }

                        // Remove unused users — no login and no API key usage
                        // within UNUSED_USER_DAYS. Admins are never removed.
                        if (isUserUnused(user)) {
                            console.log(`Deleting unused user ${user.username} (${user.provider}) — inactive for over ${UNUSED_USER_DAYS} days`);
                            await performUserDeletion(env, user);
                            unusedCount++;
                            continue;
                        }

                        // Repair missing lookup indexes only when username is missing
                        // to avoid extra KV round-trips on every user every run.
                        if (!user.username) {
                            const lookupChanged = await ensureUserLookupIndexes(env, user);
                            if (lookupChanged) {
                                await saveUser(env, user, { justRead: true });
                            }
                        }

                        const newTier = await calculateUserTier(user, contributors, sponsors);

                        if (user.tier !== newTier) {
                            const oldTier = user.tier;
                            user.tier = newTier;
                            user.updated_at = new Date().toISOString();

                            // Save to R2 (compact JSON) + refresh KV caches
                            await saveUser(env, user, { justRead: true });

                            // Update API key tier in KV
                            for (const keyData of user.api_keys || []) {
                                const keyInfo = await getAuthKv(env, `api_key:${keyData.key_hash}`);
                                if (keyInfo) {
                                    const parsed = JSON.parse(keyInfo);
                                    parsed.tier = newTier;
                                    await env.MEMBERS_KV.put(
                                        `api_key:${keyData.key_hash}`,
                                        JSON.stringify(parsed)
                                    );
                                }
                            }
                            
                            console.log(`Updated user ${user.username} (${user.provider}): ${oldTier} -> ${newTier}`);
                            updatedCount++;

                            if (isTierUpgrade(oldTier, newTier)) {
                                tierUpgrades.push({
                                    user,
                                    previousTier: oldTier,
                                    tier: newTier,
                                    upgraded_at: user.updated_at,
                                    source: "scheduled"
                                });
                            }
                        }
                    } catch (userError) {
                        console.error(`Error processing user ${object.key}:`, userError);
                        errorCount++;
                    }
                }
            }

            if (tierUpgrades.length) {
                await recordTierUpgrades(env, tierUpgrades);
            }

            if (env.MEMBERS_KV) {
                try {
                    if (listResult && listResult.truncated && listResult.cursor) {
                        await env.MEMBERS_KV.put(CRON_CURSOR_KEY, listResult.cursor, {
                            expirationTtl: 24 * 60 * 60
                        });
                    } else if (cursor) {
                        await env.MEMBERS_KV.delete(CRON_CURSOR_KEY);
                    }
                } catch (e) {
                    console.error("Failed to persist cron cursor:", e);
                }
            }
            
            console.log(`Scheduled tier update batch complete: ${updatedCount} users updated, ${deletedCount} deleted, ${unusedCount} unused removed, ${errorCount} errors${listResult?.truncated ? " (more remaining)" : " (scan complete)"}`);

            // Proactively refresh the recent-users feed cache from the KV
            // registration index so public requests stay on the fast path
            // without triggering an expensive R2 scan.
            if (env.MEMBERS_KV) {
                try {
                    const index = await readRecentUserIndex(env);
                    if (index && index.length > 0) {
                        await env.MEMBERS_KV.put(
                            RECENT_USERS_CACHE_KEY,
                            JSON.stringify({ users: index }),
                            { expirationTtl: RECENT_USERS_CACHE_TTL }
                        );
                    } else if (env.MEMBERS_BUCKET) {
                        const users = await refreshRecentUsersCache(env, 20);
                        await env.MEMBERS_KV.put(RECENT_USERS_CACHE_KEY, JSON.stringify({ users }), {
                            expirationTtl: RECENT_USERS_CACHE_TTL
                        });
                        await env.MEMBERS_KV.put(RECENT_USERS_INDEX_KEY, JSON.stringify({ users: users.slice(0, RECENT_USERS_INDEX_MAX) }), {
                            expirationTtl: 30 * 24 * 60 * 60
                        });
                    }
                } catch (e) {
                    console.error("Failed to refresh recent-users cache:", e);
                }
            }
        } catch (error) {
            console.error("Scheduled tier update failed:", error);
        }
    }
  };
  
  // ============================================
  // Unauthenticated endpoint gating (per-IP)
  // ============================================

  /**
   * Simple per-IP rate limit for unauthenticated endpoints (KV backed).
   * Prevents KV/R2 cost abuse and brute-forcing of public endpoints.
   * Returns null when allowed, or a 429 Response when the limit is hit.
   */
  async function gateUnauthenticatedRequest(request, env, bucket, max, windowMs) {
    if (!env.MEMBERS_KV) return null;
    const ip = getClientIP(request);
    if (!ip) return null;
    const key = `ip_gate:${bucket}:${ip}`;
    const now = Date.now();
    let data = { count: 0, timestamp: now };
    try {
      const raw = await env.MEMBERS_KV.get(key);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (now - parsed.timestamp < windowMs) data = parsed;
      }
    } catch (e) { /* start fresh on parse errors */ }
    data.count += 1;
    data.timestamp = data.timestamp || now;
    const ttl = Math.max(60, Math.ceil(windowMs / 1000));
    await env.MEMBERS_KV.put(key, JSON.stringify(data), { expirationTtl: ttl });
    if (data.count > max) {
      const retryAfter = Math.max(1, Math.ceil((windowMs - (now - data.timestamp)) / 1000));
      return jsonResponse(
        { error: "Too many requests", retry_after: retryAfter },
        429,
        { "Retry-After": retryAfter.toString(), ...getCorsHeaders(request) }
      );
    }
    return null;
  }

  function getClientIP(request) {
    return request.headers.get("CF-Connecting-IP") ||
           request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
           null;
  }

  // ============================================
  // OAuth Handlers
  // ============================================
  
  // The state saved when the login started, or null when it is missing: it
  // expires after 10 minutes and is deleted by the first callback, so a slow
  // login, a reload or the back button all end up here without one.
  async function readOAuthState(env, state) {
    const stored = await env.MEMBERS_KV.get(`oauth_state:${state}`);
    if (!stored) return null;
    try {
        return JSON.parse(stored);
    } catch {
        // Legacy format: just the provider string
        return { provider: stored, redirect: null };
    }
  }

  async function handleGitHubAuth(request, env, url) {
    const state = generateState();
    const scope = "user:email read:user";
    const redirect = url.searchParams.get("redirect") || null;
    const conversation = url.searchParams.get("conversation") || null;
    const wantsLink = url.searchParams.get("link") === "1" || url.searchParams.get("link") === "true";

    let linkUserId = null;
    if (wantsLink) {
        const currentUser = await authenticateRequest(request, env);
        if (!currentUser) {
            return redirectWithError("Sign in to your G4F account before connecting GitHub");
        }
        linkUserId = currentUser.id;
    }

    const authUrl = new URL("https://github.com/login/oauth/authorize");
    authUrl.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
    authUrl.searchParams.set("redirect_uri", `${url.origin}/members/auth/github/callback`);
    authUrl.searchParams.set("scope", scope);
    authUrl.searchParams.set("state", state);
  
    // Store state in KV for verification, include redirect URL if present
    const stateData = JSON.stringify({ provider: "github", redirect, conversation, linkUserId });
    await env.MEMBERS_KV.put(`oauth_state:${state}`, stateData, { expirationTtl: 600 });
  
    return Response.redirect(authUrl.toString(), 302);
  }
  
  async function handleGitHubCallback(request, env, url) {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
  
    if (!code || !state) {
        return redirectWithError("Missing code or state parameter");
    }
  
    // Verify state and get redirect URL if present
    const stateData = await readOAuthState(env, state);
    if (!stateData) {
        return redirectWithError("Your sign-in has expired or was already used. Please try again.");
    }
    if (stateData.provider !== "github") {
        return redirectWithError("Invalid state parameter");
    }
    await env.MEMBERS_KV.delete(`oauth_state:${state}`);
    const externalRedirect = stateData.redirect;
  
    // Exchange code for access token
    const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: {
            "Accept": "application/json",
            "Content-Type": "application/json"
        },
        body: JSON.stringify({
            client_id: env.GITHUB_CLIENT_ID,
            client_secret: env.GITHUB_CLIENT_SECRET,
            code: code,
            redirect_uri: `${url.origin}/members/auth/github/callback`
        })
    });
  
    const tokenData = await tokenResponse.json();
    if (tokenData.error) {
        return redirectWithError(tokenData.error_description || tokenData.error);
    }
  
    // Get user info from GitHub
    const userResponse = await fetch("https://api.github.com/user", {
        headers: {
            "Authorization": `Bearer ${tokenData.access_token}`,
            "User-Agent": "G4F-Members-Worker"
        }
    });
    const githubUser = await userResponse.json();
  
    // Get user email
    const emailResponse = await fetch("https://api.github.com/user/emails", {
        headers: {
            "Authorization": `Bearer ${tokenData.access_token}`,
            "User-Agent": "G4F-Members-Worker"
        }
    });
    const emails = await emailResponse.json();
    const primaryEmail = emails.find(e => e.primary)?.email || emails[0]?.email;
  
    // Create, update, or link user
    let user;
    if (stateData.linkUserId) {
        const linked = await linkGitHubToUser(env, stateData.linkUserId, {
            id: githubUser.id,
            username: githubUser.login,
            name: githubUser.name || githubUser.login,
            email: primaryEmail,
            avatar: githubUser.avatar_url,
            access_token: tokenData.access_token
        });
        if (linked.error) {
            return redirectWithError(linked.error);
        }
        user = linked.user;
    } else {
        user = await createOrUpdateUser(env, {
            provider: "github",
            provider_id: githubUser.id,
            username: githubUser.login,
            name: githubUser.name || githubUser.login,
            email: primaryEmail,
            avatar: githubUser.avatar_url,
            access_token: tokenData.access_token
        });
    }
  
    // Generate session token
    const { sessionToken, expires } = await createSession(env, user.id);
  
    // Only the central OAuth authorize/callback hop may receive the session
    // via redirect; everything else falls back to the native members login.
    if (externalRedirect) {
        try {
            const redirectUrl = new URL(externalRedirect);
            if (isValidRedirect(redirectUrl) && redirectUrl.pathname === "/members/oauth/authorize/callback") {
                const authReqId = redirectUrl.searchParams.get("self_oauth_req");
                if (authReqId) {
                    const authReqRaw = await env.MEMBERS_KV.get(`self_oauth_req:${authReqId}`);
                    if (authReqRaw) {
                        const authReq = JSON.parse(authReqRaw);
                        authReq.userId = user.id;
                        authReq.sessionToken = sessionToken;
                        await env.MEMBERS_KV.put(`self_oauth_req:${authReqId}`, JSON.stringify(authReq), { expirationTtl: 600 });
                    }
                }
                return redirectWithSessionToExternal(request, sessionToken, user, externalRedirect, stateData.conversation, expires);
            }
        } catch (e) {
            console.error("Invalid redirect URL:", e);
        }
    }

    return redirectWithSession(request, sessionToken, user, expires);
  }

  async function handleDiscordAuth(request, env, url) {
    const state = generateState();
    const redirect = url.searchParams.get("redirect") || null;
    const conversation = url.searchParams.get("conversation") || null;
    const wantsLink = url.searchParams.get("link") === "1" || url.searchParams.get("link") === "true";

    // Discord can be used to sign in or to connect the community account to an
    // existing G4F account. Linking requires an active session so we know
    // which member should receive the Discord identity.
    let linkUserId = null;
    if (wantsLink) {
        const currentUser = await authenticateRequest(request, env);
        if (!currentUser) {
            return redirectWithError("Sign in to your G4F account before connecting Discord");
        }
        linkUserId = currentUser.id;
    }

    const authUrl = new URL("https://discord.com/api/oauth2/authorize");
    authUrl.searchParams.set("client_id", env.DISCORD_CLIENT_ID);
    authUrl.searchParams.set("redirect_uri", `${url.origin}/members/auth/discord/callback`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", DISCORD_OAUTH_SCOPES);
    authUrl.searchParams.set("state", state);
  
    const stateData = JSON.stringify({ provider: "discord", redirect, conversation, linkUserId });
    await env.MEMBERS_KV.put(`oauth_state:${state}`, stateData, { expirationTtl: 600 });
  
    return Response.redirect(authUrl.toString(), 302);
  }
  
  async function handleDiscordCallback(request, env, url) {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
  
    if (!code || !state) {
        return redirectWithError("Missing code or state parameter");
    }
  
    const stateData = await readOAuthState(env, state);
    if (!stateData) {
        return redirectWithError("Your sign-in has expired or was already used. Please try again.");
    }
    if (stateData.provider !== "discord") {
        return redirectWithError("Invalid state parameter");
    }
    await env.MEMBERS_KV.delete(`oauth_state:${state}`);
    const externalRedirect = stateData.redirect;
  
    // Exchange code for access token
    const tokenResponse = await fetch("https://discord.com/api/oauth2/token", {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({
            client_id: env.DISCORD_CLIENT_ID,
            client_secret: env.DISCORD_CLIENT_SECRET,
            grant_type: "authorization_code",
            code: code,
            redirect_uri: `${url.origin}/members/auth/discord/callback`
        })
    });
  
    const tokenData = await tokenResponse.json();
    if (tokenData.error) {
        return redirectWithError(tokenData.error_description || tokenData.error);
    }
  
    // Get user info from Discord
    const userResponse = await fetch("https://discord.com/api/users/@me", {
        headers: {
            "Authorization": `Bearer ${tokenData.access_token}`
        }
    });
    const discordUser = await userResponse.json();

    const discordProfile = {
        id: discordUser.id,
        username: discordUser.username,
        name: discordUser.global_name || discordUser.username,
        email: discordUser.email || null,
        avatar: discordUser.avatar
            ? `https://cdn.discordapp.com/avatars/${discordUser.id}/${discordUser.avatar}.png`
            : null,
        access_token: tokenData.access_token,
        refresh_token: tokenData.refresh_token || null,
        token_expires_at: Date.now() + Math.max(60, tokenData.expires_in || 7 * 24 * 60 * 60) * 1000,
        scope: tokenData.scope || DISCORD_OAUTH_SCOPES
    };

    // Linking an existing account keeps the current G4F identity and session,
    // so a GitHub/HuggingFace user can add Discord without creating a second
    // account.
    let user;
    if (stateData.linkUserId) {
        const linked = await linkDiscordToUser(env, stateData.linkUserId, discordProfile);
        if (linked.error) {
            return redirectWithError(linked.error);
        }
        user = linked.user;
    } else {
        user = await createOrUpdateUser(env, {
            provider: "discord",
            provider_id: discordUser.id,
            username: discordUser.username,
            name: discordUser.global_name || discordUser.username,
            email: discordUser.email,
            avatar: discordProfile.avatar,
            access_token: tokenData.access_token,
            refresh_token: tokenData.refresh_token || null,
            token_expires_at: discordProfile.token_expires_at,
            discord_id: discordUser.id,
            discord_scope: discordProfile.scope
        });
    }
  
    const { sessionToken, expires } = await createSession(env, user.id);
  
    // Only the central OAuth authorize/callback hop may receive the session
    // via redirect; everything else falls back to the native members login.
    if (externalRedirect) {
        try {
            const redirectUrl = new URL(externalRedirect);
            if (isValidRedirect(redirectUrl) && redirectUrl.pathname === "/members/oauth/authorize/callback") {
                const authReqId = redirectUrl.searchParams.get("self_oauth_req");
                if (authReqId) {
                    const authReqRaw = await env.MEMBERS_KV.get(`self_oauth_req:${authReqId}`);
                    if (authReqRaw) {
                        const authReq = JSON.parse(authReqRaw);
                        authReq.userId = user.id;
                        authReq.sessionToken = sessionToken;
                        await env.MEMBERS_KV.put(`self_oauth_req:${authReqId}`, JSON.stringify(authReq), { expirationTtl: 600 });
                    }
                }
                return redirectWithSessionToExternal(request, sessionToken, user, externalRedirect, stateData.conversation, expires);
            }
        } catch (e) {
            console.error("Invalid redirect URL:", e);
        }
    }

    return redirectWithSession(request, sessionToken, user, expires);
  }

  async function handleHuggingFaceAuth(request, env, url) {
    const user = await authenticateRequest(request, env);
    const state = generateState();
    const scope = "inference-api";
    const redirect = url.searchParams.get("redirect") || null;
    const conversation = url.searchParams.get("conversation") || null;

    const authUrl = new URL("https://huggingface.co/oauth/authorize");
    authUrl.searchParams.set("client_id", env.HUGGINGFACE_CLIENT_ID);
    authUrl.searchParams.set("redirect_uri", `${url.origin}/members/auth/huggingface/callback`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", scope);
    authUrl.searchParams.set("state", state);
  
    const stateData = JSON.stringify({ provider: "huggingface", redirect, conversation, user: getSafeUser(user) });
    await env.MEMBERS_KV.put(`oauth_state:${state}`, stateData, { expirationTtl: 600 });
  
    return Response.redirect(authUrl.toString(), 302);
  }
  
  async function handleHuggingFaceCallback(request, env, url) {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
  
    if (!code || !state) {
        return redirectWithError("Missing code or state parameter");
    }
  
    const stateData = await readOAuthState(env, state);
    if (!stateData) {
        return redirectWithError("Your sign-in has expired or was already used. Please try again.");
    }
    if (stateData.provider !== "huggingface") {
        return redirectWithError("Invalid state parameter");
    }
    await env.MEMBERS_KV.delete(`oauth_state:${state}`);
    const externalRedirect = stateData.redirect;
  
    // Exchange code for access token
    const tokenResponse = await fetch("https://huggingface.co/oauth/token", {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({
            client_id: env.HUGGINGFACE_CLIENT_ID,
            client_secret: env.HUGGINGFACE_CLIENT_SECRET,
            grant_type: "authorization_code",
            code: code,
            redirect_uri: `${url.origin}/members/auth/huggingface/callback`
        })
    });
  
    const tokenData = await tokenResponse.json();
    if (tokenData.error) {
        return redirectWithError(tokenData.error_description || tokenData.error);
    }
  
    // Get user info from HuggingFace
    const userResponse = await fetch("https://huggingface.co/api/whoami-v2", {
        headers: {
            "Authorization": `Bearer ${tokenData.access_token}`
        }
    });
    const hfUser = await userResponse.json();
  
    const user = await createOrUpdateUser(env, {
        provider: stateData.user?.provider || "huggingface",
        username: stateData.user?.username || hfUser.name,
        name: stateData.user?.name || hfUser.fullname || hfUser.name,
        email: stateData.user?.email || hfUser.email,
        avatar: stateData.user?.avatar || `https://huggingface.co${hfUser.avatarUrl}`,
        huggingface: {
            ...hfUser,
            ...tokenData,
            expires: Math.floor(Date.now() / 1000) + tokenData.expires_in
        }
    });
  
    const { sessionToken, expires } = await createSession(env, user.id);
  
    // Only the central OAuth authorize/callback hop may receive the session
    // via redirect; everything else falls back to the native members login.
    if (externalRedirect) {
        try {
            const redirectUrl = new URL(externalRedirect);
            if (isValidRedirect(redirectUrl) && redirectUrl.pathname === "/members/oauth/authorize/callback") {
                const authReqId = redirectUrl.searchParams.get("self_oauth_req");
                if (authReqId) {
                    const authReqRaw = await env.MEMBERS_KV.get(`self_oauth_req:${authReqId}`);
                    if (authReqRaw) {
                        const authReq = JSON.parse(authReqRaw);
                        authReq.userId = user.id;
                        authReq.sessionToken = sessionToken;
                        await env.MEMBERS_KV.put(`self_oauth_req:${authReqId}`, JSON.stringify(authReq), { expirationTtl: 600 });
                    }
                }
                return redirectWithSessionToExternal(request, sessionToken, user, externalRedirect, tokenData.conversation, expires);
            }
        } catch (e) {
            console.error("Invalid redirect URL:", e);
        }
    }

    return redirectWithSession(request, sessionToken, user, expires);
  }

  async function handleAirforceAuth(request, env, url) {
    const user = await authenticateRequest(request, env);
    const state = generateState();
    const scope = "profile chat images";
    const redirect = url.searchParams.get("redirect") || null;
    const conversation = url.searchParams.get("conversation") || null;
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = await generateCodeChallenge(codeVerifier);

    const authUrl = new URL("https://api.airforce/oauth/authorize");
    authUrl.searchParams.set("client_id", env.AIRFORCE_CLIENT_ID);
    authUrl.searchParams.set("redirect_uri", `${url.origin}/members/auth/airforce/callback`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", scope);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const stateData = JSON.stringify({ provider: "airforce", redirect, conversation, codeVerifier, user: getSafeUser(user) });
    await env.MEMBERS_KV.put(`oauth_state:${state}`, stateData, { expirationTtl: 600 });

    return Response.redirect(authUrl.toString(), 302);
  }

  async function handleAirforceCallback(request, env, url) {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const error = url.searchParams.get("error");

    if (error) {
        return redirectWithError(error);
    }

    if (!code || !state) {
        return redirectWithError("Missing code or state parameter");
    }

    const stateData = await readOAuthState(env, state);
    if (!stateData) {
        return redirectWithError("Your sign-in has expired or was already used. Please try again.");
    }
    if (stateData.provider !== "airforce" || !stateData.codeVerifier) {
        return redirectWithError("Invalid state parameter");
    }
    await env.MEMBERS_KV.delete(`oauth_state:${state}`);
    const externalRedirect = stateData.redirect;

    const tokenResponse = await fetch("https://api.airforce/oauth/token", {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json"
        },
        body: new URLSearchParams({
            client_id: env.AIRFORCE_CLIENT_ID,
            client_secret: env.AIRFORCE_CLIENT_SECRET,
            grant_type: "authorization_code",
            code,
            redirect_uri: `${url.origin}/members/auth/airforce/callback`,
            code_verifier: stateData.codeVerifier
        })
    });

    const tokenData = await tokenResponse.json();
    if (!tokenResponse.ok || tokenData.error || !tokenData.access_token) {
        return redirectWithError(tokenData.error_description || tokenData.error || "Failed to exchange authorization code");
    }

    const userResponse = await fetch("https://api.airforce/oauth/userinfo", {
        headers: {
            "Authorization": `Bearer ${tokenData.access_token}`,
            "Accept": "application/json"
        }
    });
    const airforceUser = await userResponse.json();

    if (!userResponse.ok) {
        return redirectWithError(airforceUser.error_description || airforceUser.error || "Failed to fetch user profile");
    }

    let provider;
    let username;

    if (stateData.user?.provider && stateData.user?.username) {
        provider = stateData.user.provider;
        username = stateData.user.username;
    } else if (airforceUser.github_username) {
        provider = "github";
        username = airforceUser.github_username;
    } else if (airforceUser.discord_username) {
        provider = "discord";
        username = airforceUser.discord_username;
    } else {
        provider = "airforce";
        username = airforceUser.username;
    }

    const user = await createOrUpdateUser(env, {
        provider,
        username,
        name: stateData.user?.name || airforceUser.name || username,
        email: stateData.user?.email || airforceUser.email,
        avatar: stateData.user?.avatar || airforceUser.picture || airforceUser.avatar_url || airforceUser.avatar,
        airforce: {
            ...airforceUser,
            ...tokenData,
            expires: Math.floor(Date.now() / 1000) + tokenData.expires_in
        }
    });

    const { sessionToken, expires } = await createSession(env, user.id);

    // Only the central OAuth authorize/callback hop may receive the session
    // via redirect; everything else falls back to the native members login.
    if (externalRedirect) {
        try {
            const redirectUrl = new URL(externalRedirect);
            if (isValidRedirect(redirectUrl) && redirectUrl.pathname === "/members/oauth/authorize/callback") {
                const authReqId = redirectUrl.searchParams.get("self_oauth_req");
                if (authReqId) {
                    const authReqRaw = await env.MEMBERS_KV.get(`self_oauth_req:${authReqId}`);
                    if (authReqRaw) {
                        const authReq = JSON.parse(authReqRaw);
                        authReq.userId = user.id;
                        authReq.sessionToken = sessionToken;
                        await env.MEMBERS_KV.put(`self_oauth_req:${authReqId}`, JSON.stringify(authReq), { expirationTtl: 600 });
                    }
                }
                return redirectWithSessionToExternal(request, sessionToken, user, externalRedirect, stateData.conversation, expires);
            }
        } catch (e) {
            console.error("Invalid redirect URL:", e);
        }
    }

    return redirectWithSession(request, sessionToken, user, expires);
  }

  /**
   * Pollinations accounts sign in with GitHub or Google. A Google account has
   * no GitHub login (preferred_username / githubUsername is empty) and a
   * googleusercontent.com avatar or a Gmail address: it is stored with
   * provider "google" and the email address as username, minus a
   * @gmail.com/@googlemail.com suffix (the local part is the username;
   * other Google domains keep the full address to avoid collisions).
   * Returns { provider, username } or null when no identity can be derived.
   */
  function isGoogleAvatar(url) {
      try { return /(^|\.)googleusercontent\.com$/i.test(new URL(url).hostname); } catch { return false; }
  }
  function googleUsername(mail) {
      return mail.replace(/@(gmail|googlemail)\.com$/, "");
  }
  function pollinationsIdentity({ githubUsername, email, picture }) {
      if (githubUsername) return { provider: "github", username: githubUsername };
      const mail = typeof email === "string" ? email.trim().toLowerCase() : "";
      if (mail && (isGoogleAvatar(picture) || /@(gmail|googlemail)\.com$/.test(mail))) {
          return { provider: "google", username: googleUsername(mail) };
      }
      return null;
  }

  /**
   * Point the google:<username> lookup at an existing account so the login
   * updates it instead of creating a duplicate. Legacy keys, in order:
   * google:<full email> (before the @gmail.com suffix was stripped from
   * usernames) and github:<pollinations sub> (before Google detection).
   * The legacy alias is dropped; createOrUpdateUser then rewrites the
   * stored username and lookup indexes to the stripped form.
   */
  async function migratePollinationsGoogleLookup(env, sub, username, email) {
      if (!username) return;
      const newKey = `user_lookup:google:${username}`;
      if (await env.MEMBERS_KV.get(newKey)) return;
      const legacyKeys = [];
      const mail = typeof email === "string" ? email.trim().toLowerCase() : "";
      if (mail && mail !== username) legacyKeys.push(`user_lookup:google:${mail}`);
      if (sub) legacyKeys.push(`user_lookup:github:${sub}`);
      for (const oldKey of legacyKeys) {
          const userId = await env.MEMBERS_KV.get(oldKey);
          if (!userId) continue;
          await env.MEMBERS_KV.put(newKey, userId);
          await env.MEMBERS_KV.delete(oldKey);
          return;
      }
  }

  /**
   * Fetch user profile from Pollinations API.
   * @param {string} apiKey - Pollinations API key
   * @returns {Promise<Object|null>} Profile object or null on failure
   */
  async function fetchPollinationsProfile(apiKey) {
      let expires;
      try {
          const response = await fetch("https://gen.pollinations.ai/account/key", {
              headers: {
                  "Authorization": `Bearer ${apiKey}`
              }
          });
          const key_data = response.ok ? (await response.json()) : null;
          if (key_data.expiresAt) {
              expires = Math.floor(Date.parse(key_data.expiresAt)/1000);
          }
      } catch (e) {}
      try {
          const response = await fetch("https://gen.pollinations.ai/account/profile", {
              headers: {
                  "Authorization": `Bearer ${apiKey}`
              }
          });
          if (!response.ok) return null;
          return {...await response.json(), expires}
      } catch (e) {
          console.error("Failed to fetch Pollinations profile:", e);
          return null;
      }
  }

  /**
   * POST /members/auth/pollinations
   * Authenticate using a Pollinations API key.
   * Pollinations uses GitHub as identity provider, so the profile response
   * contains GitHub username/id which is used to create or link the account.
   *
   * Body: { "api_key": "<pollinations_api_key>" }
   * OR:   Authorization: Bearer <pollinations_api_key>
   */
  async function handlePollinationsAuth(request, env, url) {
      if (request.method !== "POST") {
          return jsonResponse({ error: "Method not allowed" }, 405, getCorsHeaders(request));
      }
  
      // Accept key from body or Authorization header
      let pollinationsKey;
      try {
          const body = await request.json();
          pollinationsKey = body.api_key;
      } catch {
          // ignore JSON parse errors
      }
      if (!pollinationsKey) {
          pollinationsKey = request.headers.get("Authorization")?.replace("Bearer ", "");
      }
      if (!pollinationsKey) {
          return jsonResponse({ error: "api_key is required" }, 400, getCorsHeaders(request));
      }
  
      // Validate key by fetching the Pollinations profile
      const profile = await fetchPollinationsProfile(pollinationsKey);
      if (!profile) {
          return jsonResponse({ error: "Invalid Pollinations API key" }, 401, getCorsHeaders(request));
      }
  
      // Pollinations profile includes GitHub identity fields; Google
      // accounts only carry their email address.
      const identity = pollinationsIdentity({ githubUsername: profile.githubUsername, email: profile.email, picture: profile.image });
      if (!identity) {
          return jsonResponse({ error: "Pollinations profile missing GitHub or Google identity" }, 502, getCorsHeaders(request));
      }

      if (identity.provider === "google") {
          await migratePollinationsGoogleLookup(env, profile.sub, identity.username, profile.email);
      }

      // Create or update the user, linked to the GitHub / Google identity
      const user = await createOrUpdateUser(env, {
          provider: identity.provider,
          username: identity.username,
          name: profile.name || identity.username,
          email: profile.email || null,
          avatar: profile.image || null,
          pollinations: {...profile, api_key: pollinationsKey}
      });
  
      const { sessionToken, expires } = await createSession(env, user.id);
  
      // Return JSON session for programmatic use
      const safeUser = getSafeUser(user);
  
      const cookie = buildSessionCookie(sessionToken);
  
      return new Response(JSON.stringify({ session: sessionToken, user: safeUser }), {
          status: 200,
          headers: {
              "Content-Type": "application/json",
              "Set-Cookie": cookie,
              ...getCorsHeaders(request)
          }
      });
  }

  /**
   * GET /members/auth/pollinations/authorize
   * Redirects the user to Pollinations' OAuth 2.0 authorization endpoint
   * using the authorization-code flow with PKCE (S256).
   *
   * Requires the POLLINATIONS_CLIENT_ID env var (a pk_... publishable key).
   * Supports the same "redirect" and "conversation" params as the other providers.
   */
  async function handlePollinationsOAuthAuth(request, env, url) {
      if (!env.POLLINATIONS_CLIENT_ID) {
          return redirectWithError("Pollinations OAuth is not configured (missing POLLINATIONS_CLIENT_ID)");
      }

      const state = generateState();
      const scope = "profile usage";
      const redirect = url.searchParams.get("redirect") || null;
      const conversation = url.searchParams.get("conversation") || null;
      const codeVerifier = generateCodeVerifier();
      const codeChallenge = await generateCodeChallenge(codeVerifier);

      const authUrl = new URL("https://enter.pollinations.ai/authorize");
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", env.POLLINATIONS_CLIENT_ID);
      authUrl.searchParams.set("redirect_uri", `${url.origin}/members/auth/pollinations/callback`);
      authUrl.searchParams.set("scope", scope);
      authUrl.searchParams.set("state", state);
      authUrl.searchParams.set("code_challenge", codeChallenge);
      authUrl.searchParams.set("code_challenge_method", "S256");

      const stateData = JSON.stringify({ provider: "pollinations", redirect, conversation, codeVerifier });
      await env.MEMBERS_KV.put(`oauth_state:${state}`, stateData, { expirationTtl: 600 });

      return Response.redirect(authUrl.toString(), 302);
  }

  /**
   * GET /members/auth/pollinations/callback
   * Handles the OAuth 2.0 authorization-code callback from Pollinations.
   * Exchanges the code for an access_token (sk_...), fetches the userinfo,
   * and creates/updates the g4f user account.
   */
  async function handlePollinationsOAuthCallback(request, env, url) {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const error = url.searchParams.get("error");

      if (error) {
          return redirectWithError(error);
      }

      if (!code || !state) {
          return redirectWithError("Missing code or state parameter");
      }

      const stateData = await readOAuthState(env, state);
      if (!stateData) {
          return redirectWithError("Your sign-in has expired or was already used. Please try again.");
      }
      if (stateData.provider !== "pollinations" || !stateData.codeVerifier) {
          return redirectWithError("Invalid state parameter");
      }
      await env.MEMBERS_KV.delete(`oauth_state:${state}`);
      const externalRedirect = stateData.redirect;

      // Exchange the authorization code for an access token
      const tokenResponse = await fetch("https://enter.pollinations.ai/api/oauth/token", {
          method: "POST",
          headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              "Accept": "application/json"
          },
          body: new URLSearchParams({
              grant_type: "authorization_code",
              code,
              client_id: env.POLLINATIONS_CLIENT_ID,
              redirect_uri: `${url.origin}/members/auth/pollinations/callback`,
              code_verifier: stateData.codeVerifier
          })
      });

      const tokenData = await tokenResponse.json();
      if (!tokenResponse.ok || tokenData.error || !tokenData.access_token) {
          return redirectWithError(tokenData.error_description || tokenData.error || "Failed to exchange authorization code");
      }

      // Fetch user info from Pollinations userinfo endpoint
      const userResponse = await fetch("https://enter.pollinations.ai/api/oauth/userinfo", {
          headers: {
              "Authorization": `Bearer ${tokenData.access_token}`,
              "Accept": "application/json"
          }
      });
      const pollinationsUser = await userResponse.json();

      if (!userResponse.ok) {
          return redirectWithError(pollinationsUser.error_description || pollinationsUser.error || "Failed to fetch user profile");
      }

      // Pollinations signs in with GitHub or Google; userinfo returns
      // sub (user-id), preferred_username (GitHub login, null for Google),
      // name, email, picture
      let identity = pollinationsIdentity({ githubUsername: pollinationsUser.preferred_username, email: pollinationsUser.email, picture: pollinationsUser.picture });
      if (identity && identity.provider === "google") {
          await migratePollinationsGoogleLookup(env, pollinationsUser.sub, identity.username, pollinationsUser.email);
      }
      if (!identity && pollinationsUser.sub) {
          identity = { provider: "github", username: pollinationsUser.sub }; // previous behaviour
      }
      if (!identity) {
          return redirectWithError("Pollinations profile missing username");
      }
      const username = identity.username;

      const user = await createOrUpdateUser(env, {
          provider: identity.provider,
          username,
          name: pollinationsUser.name || username,
          email: pollinationsUser.email || null,
          avatar: pollinationsUser.picture || null,
          pollinations: {
              ...pollinationsUser,
              ...tokenData,
              expires: Math.floor(Date.now() / 1000) + (tokenData.expires_in || 604800)
          }
      });

      const { sessionToken, expires } = await createSession(env, user.id);

      // Only the central OAuth authorize/callback hop may receive the session
      // via redirect; everything else falls back to the native members login.
      if (externalRedirect) {
          try {
              const redirectUrl = new URL(externalRedirect);
              if (isValidRedirect(redirectUrl) && redirectUrl.pathname === "/members/oauth/authorize/callback") {
                  const authReqId = redirectUrl.searchParams.get("self_oauth_req");
                  if (authReqId) {
                      const authReqRaw = await env.MEMBERS_KV.get(`self_oauth_req:${authReqId}`);
                      if (authReqRaw) {
                          const authReq = JSON.parse(authReqRaw);
                          authReq.userId = user.id;
                          authReq.sessionToken = sessionToken;
                          await env.MEMBERS_KV.put(`self_oauth_req:${authReqId}`, JSON.stringify(authReq), { expirationTtl: 600 });
                      }
                  }
                  return redirectWithSessionToExternal(request, sessionToken, user, externalRedirect, stateData.conversation, expires);
              }
          } catch (e) {
              console.error("Invalid redirect URL:", e);
          }
      }

      return redirectWithSession(request, sessionToken, user, expires);
  }
  
  // ============================================
  // Self-hosted OAuth Server
  // ============================================

  /**
   * GET /members/oauth/authorize
   *
   * Standard OAuth 2.0 authorization endpoint. Third-party clients redirect
   * users here to log in with their g4f.dev account.
   *
   * Required query params:
   *   response_type=code
   *   client_id=<registered_client_id>
   *   redirect_uri=<pre-registered redirect URI>
   *
   * Optional:
   *   state=<opaque string echoed back>
   *   scope=<space-separated scopes, currently ignored>
   *   code_challenge + code_challenge_method=S256  (PKCE)
   *
   * Flow:
   *  - If the user already has a valid g4f_session cookie, immediately issue
   *    a code and redirect back.
   *  - Otherwise, render a minimal login-chooser page that lets the user pick
   *    a provider (GitHub / Discord / HuggingFace / Airforce).  Each link
   *    kicks off the corresponding provider flow with an extra "oauth_state"
   *    param that ties it back to this authorization request.
   */
  async function handleSelfOAuthAuthorize(request, env, url) {
      const responseType = url.searchParams.get("response_type");
      const clientId = url.searchParams.get("client_id");
      const redirectUri = url.searchParams.get("redirect_uri");
      const state = url.searchParams.get("state") || "";
      const codeChallenge = url.searchParams.get("code_challenge") || null;
      const codeChallengeMethod = url.searchParams.get("code_challenge_method") || null;

      // Validate required parameters
      if (responseType !== "code") {
          return jsonResponse({ error: "unsupported_response_type" }, 400, getCorsHeaders(request));
      }
      if (!clientId) {
          return jsonResponse({ error: "invalid_request", error_description: "client_id is required" }, 400, getCorsHeaders(request));
      }
      if (!redirectUri) {
          return jsonResponse({ error: "invalid_request", error_description: "redirect_uri is required" }, 400, getCorsHeaders(request));
      }

      // Look up registered client
      const client = await getSelfOAuthClient(env, clientId);
      if (!client) {
          return jsonResponse({ error: "invalid_client", error_description: "Unknown client_id" }, 401, getCorsHeaders(request));
      }

      // Validate redirect_uri
      if (!client.redirect_uris.includes(redirectUri) && !isValidRedirect(redirectUri)) {
          return jsonResponse({ error: "invalid_request", error_description: "redirect_uri mismatch" }, 400, getCorsHeaders(request));
      }

      // Pending authorization context stored in KV
      const authRequestId = generateState();
      const authRequest = { clientId, redirectUri, state, codeChallenge, codeChallengeMethod };
      await env.MEMBERS_KV.put(
          `self_oauth_req:${authRequestId}`,
          JSON.stringify(authRequest),
          { expirationTtl: 600 } // 10 minutes
      );

      // If the user already has a session, skip the login page
      const user = await authenticateRequest(request, env);
      if (user) {
          return issueSelfOAuthCode(env, authRequestId, authRequest, user);
      }

      // Render a login-chooser page
      const base = `${url.origin}/members`;
      const callbackUrl = `${url.origin}/members/oauth/authorize/callback?self_oauth_req=${authRequestId}`;
      const q = `?redirect=${encodeURIComponent(callbackUrl)}`;

      const clientName = escapeHtml(client.name || clientId);

      // Provider button definitions (label, css class, href suffix, inner HTML)
      const PROVIDER_BUTTONS = {
          github: {
              label: "Continue with GitHub",
              cls: "github",
              href: `${base}/auth/github${q}`,
              icon: `<svg width="18" height="18" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>`
          },
          discord: {
              label: "Continue with Discord",
              cls: "discord",
              href: `${base}/auth/discord${q}`,
              icon: `<svg width="18" height="18" viewBox="0 0 127.14 96.36" fill="currentColor"><path d="M107.7 8.07A105.15 105.15 0 0081.47 0a72.06 72.06 0 00-3.36 6.83 97.68 97.68 0 00-29.11 0A72.37 72.37 0 0045.64 0a105.89 105.89 0 00-26.25 8.09C2.79 32.65-1.71 56.6.54 80.21a105.73 105.73 0 0032.17 16.15 77.7 77.7 0 006.89-11.11 68.42 68.42 0 01-10.85-5.18c.91-.66 1.8-1.34 2.66-2a75.57 75.57 0 0064.32 0c.87.71 1.76 1.39 2.66 2a68.68 68.68 0 01-10.87 5.19 77 77 0 006.89 11.1 105.25 105.25 0 0032.19-16.14c2.64-27.38-4.51-51.11-18.9-72.15zM42.45 65.69C36.18 65.69 31 60 31 53s5-12.74 11.43-12.74S54 46 53.89 53s-5.05 12.69-11.44 12.69zm42.24 0C78.41 65.69 73.25 60 73.25 53s5-12.74 11.44-12.74S96.23 46 96.12 53s-5.04 12.69-11.43 12.69z"/></svg>`
          },
          huggingface: {
              label: "Continue with HuggingFace",
              cls: "huggingface",
              href: `${base}/auth/huggingface${q}`,
              icon: "🤗"
          },
          airforce: {
              label: "Continue with Airforce",
              cls: "airforce",
              href: `${base}/auth/airforce${q}`,
              icon: "✈️"
          },
          pollinations: {
              label: "Continue with Pollinations",
              cls: "pollinations",
              href: `${base}/auth/pollinations/authorize${q}`,
              icon: "🌻"
          }
      };

      // Determine which providers to show.
      // client.provider can be a string (single provider) or an array.
      // When omitted, all providers are shown.
      let providersToShow = Object.keys(PROVIDER_BUTTONS);
      if (client.provider) {
          const requested = Array.isArray(client.provider) ? client.provider : [client.provider];
          providersToShow = requested.filter(p => PROVIDER_BUTTONS[p]);
          if (providersToShow.length === 0) {
              return jsonResponse({ error: "invalid_client", error_description: "Client configured with no valid providers" }, 500, getCorsHeaders(request));
          }
      }

      // Icon and label are separate elements: framework.js translates text
      // nodes by their exact text, so "Continue with GitHub" must not share
      // a node with the icon (snippets: dist/js/snippets/oauth.json).
      const buttonsHtml = providersToShow.map(p => {
          const b = PROVIDER_BUTTONS[p];
          return `      <a class="btn provider ${b.cls}" href="${b.href}">
        <span class="provider-icon notranslate" aria-hidden="true">${b.icon}</span>
        <span>${b.label}</span>
      </a>`;
      }).join("\n");

      const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex">
  <meta name="theme-color" content="#0a0a0b">
  <title>Sign in to GPT4Free</title>
  <link rel="icon" href="https://g4f.dev/dist/img/g4f.svg" type="image/svg+xml">
  <link rel="stylesheet" href="https://g4f.dev/dist/css/site.css">
  <script>try{var t=localStorage.getItem("g4f-theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}</script>
  <script src="https://g4f.dev/dist/js/framework.js" defer></script>
  <style>
    body {
      min-height: 100vh; margin: 0;
      display: flex; align-items: center; justify-content: center;
      padding: 24px 16px;
      background:
        radial-gradient(600px 300px at 50% -10%, var(--accent-soft), transparent 70%),
        var(--bg);
    }
    .auth-card {
      width: 100%; max-width: 400px;
      padding: 36px 32px 28px;
      background: var(--bg-raised);
      border: 1px solid var(--line-strong);
      border-radius: var(--radius-lg);
      box-shadow: var(--shadow-lg);
      text-align: center;
    }
    .auth-logo { width: 44px; height: 44px; margin: 0 auto 18px; display: block; }
    .auth-card h1 { font-size: 22px; font-weight: 650; letter-spacing: -0.01em; margin: 0 0 6px; color: var(--text); }
    .auth-sub { margin: 0 0 26px; font-size: 14px; color: var(--text-2); }
    .auth-sub strong { color: var(--text); font-weight: 600; }
    .providers { display: grid; gap: 10px; }
    .btn.provider { --btn-h: 44px; width: 100%; justify-content: flex-start; gap: 12px; padding: 0 16px; text-decoration: none; }
    .btn.provider > span:last-child { flex: 1; text-align: center; margin-right: 30px; }
    .provider-icon { display: inline-flex; width: 18px; height: 18px; align-items: center; justify-content: center; font-size: 17px; line-height: 1; }
    .provider-icon svg { width: 18px; height: 18px; }
    .btn.provider.github .provider-icon { color: var(--text); }
    .btn.provider.discord .provider-icon { color: #5865f2; }
    .btn.provider:focus-visible { outline: none; box-shadow: var(--ring); }
    .auth-legal { margin: 22px 0 0; font-size: 12px; line-height: 1.5; color: var(--text-3); }
    .auth-legal a { color: var(--text-2); text-decoration: underline; text-underline-offset: 2px; }
    .auth-legal a:hover { color: var(--accent-text); }
  </style>
</head>
<body class="translate">
  <main class="auth-card">
    <img class="auth-logo" src="https://g4f.dev/dist/img/g4f.svg" alt="GPT4Free" width="44" height="44">
    <h1>Sign in to GPT4Free</h1>
    <p class="auth-sub"><span>to continue to</span> <strong class="notranslate">${clientName}</strong></p>
    <div class="providers">
${buttonsHtml}
    </div>
    <p class="auth-legal">By signing in, you agree to our <a href="https://g4f.dev/terms.html" target="_blank" rel="noopener noreferrer">Terms of Service</a> and <a href="https://g4f.dev/privacy.html" target="_blank" rel="noopener noreferrer">Privacy Policy</a>.</p>
  </main>
</body>
</html>`;

      return new Response(html, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8", ...getCorsHeaders(request) }
      });
  }

  /**
   * GET /members/oauth/authorize/callback
   *
   * Internal redirect target used by the login-chooser page above.
   * After a provider's callback sets the g4f_session cookie and redirects here,
   * we authenticate the now-logged-in user and complete the authorization flow.
   */
  async function handleSelfOAuthAuthorizeCallback(request, env, url) {
      const authRequestId = url.searchParams.get("self_oauth_req");
      if (!authRequestId) {
          return jsonResponse({ error: "invalid_request", error_description: "Missing self_oauth_req" }, 400, getCorsHeaders(request));
      }

      const authRequestRaw = await env.MEMBERS_KV.get(`self_oauth_req:${authRequestId}`);
      if (!authRequestRaw) {
          return jsonResponse({ error: "invalid_request", error_description: "Authorization request expired or not found" }, 400, getCorsHeaders(request));
      }

      const authRequest = JSON.parse(authRequestRaw);

      let user = await authenticateRequest(request, env);
      const sessionToken = url.searchParams.get("session") || authRequest.sessionToken;

      if (!user && sessionToken) {
          const sessionData = await getAuthKv(env, `session:${sessionToken}`);
          if (sessionData) {
              const session = JSON.parse(sessionData);
              if (new Date(session.expires_at) > new Date()) {
                  user = await getUser(env, session.user_id);
              }
          }
      }

      if (!user && authRequest.userId) {
          user = await getUser(env, authRequest.userId);
      }

      if (!user) {
          // Not yet authenticated — redirect back to the authorize page
          const authorizeUrl = new URL(`${url.origin}/members/oauth/authorize`);
          authorizeUrl.searchParams.set("response_type", "code");
          authorizeUrl.searchParams.set("client_id", authRequest.clientId);
          authorizeUrl.searchParams.set("redirect_uri", authRequest.redirectUri);
          if (authRequest.state) authorizeUrl.searchParams.set("state", authRequest.state);
          if (authRequest.codeChallenge) {
              authorizeUrl.searchParams.set("code_challenge", authRequest.codeChallenge);
              authorizeUrl.searchParams.set("code_challenge_method", authRequest.codeChallengeMethod);
          }
          return Response.redirect(authorizeUrl.toString(), 302);
      }

      return issueSelfOAuthCode(env, authRequestId, authRequest, user, sessionToken);
  }

  /**
   * Issue an authorization code and redirect back to the client's redirect_uri.
   */
  async function issueSelfOAuthCode(env, authRequestId, authRequest, user, sessionToken = null) {
      const code = generateState(); // cryptographically random 64-char hex string
      const codeData = {
          userId: user.id,
          clientId: authRequest.clientId,
          redirectUri: authRequest.redirectUri,
          codeChallenge: authRequest.codeChallenge || null,
          codeChallengeMethod: authRequest.codeChallengeMethod || null,
          issuedAt: Date.now()
      };

      await env.MEMBERS_KV.put(
          `self_oauth_code:${code}`,
          JSON.stringify(codeData),
          { expirationTtl: 120 } // 2 minutes — code must be exchanged quickly
      );

      // Clean up the pending authorization request
      await env.MEMBERS_KV.delete(`self_oauth_req:${authRequestId}`);

      const redirect = new URL(authRequest.redirectUri);
      redirect.searchParams.set("code", code);
      if (authRequest.state) redirect.searchParams.set("state", authRequest.state);

      const headers = {
          "Location": redirect.toString()
      };
      if (sessionToken) {
          headers["Set-Cookie"] = buildSessionCookie(sessionToken);
      }

      return new Response(null, {
          status: 302,
          headers
      });
  }

  /**
   * POST /members/oauth/token
   *
   * Standard OAuth 2.0 token endpoint. Supports:
   *   grant_type=authorization_code  — exchange a code for an access token
   *   grant_type=refresh_token       — not supported (stateless sessions)
   *   grant_type=client_credentials  — issue a token for the client itself
   *
   * Returns a JSON body compatible with RFC 6749 §5.1:
   *   { access_token, token_type, expires_in, scope }
   *
   * The issued access_token is a g4f session token that can be used in
   *   Authorization: Bearer <access_token>
   * on all other /members/api/* endpoints.
   */
  async function handleSelfOAuthToken(request, env, url) {
      if (request.method !== "POST") {
          return jsonResponse({ error: "method_not_allowed" }, 405, getCorsHeaders(request));
      }

      // Parse body — accept both application/json and application/x-www-form-urlencoded
      let params = {};
      const contentType = request.headers.get("Content-Type") || "";
      try {
          if (contentType.includes("application/json")) {
              params = await request.json();
          } else {
              const form = await request.formData();
              for (const [k, v] of form.entries()) params[k] = v;
          }
      } catch {
          return jsonResponse({ error: "invalid_request", error_description: "Could not parse request body" }, 400, getCorsHeaders(request));
      }

      const grantType = params.grant_type;
      const clientId = params.client_id;
      const clientSecret = params.client_secret;

      if (!clientId || !clientSecret) {
          return jsonResponse({ error: "invalid_client", error_description: "client_id and client_secret are required" }, 401, getCorsHeaders(request));
      }

      const client = await getSelfOAuthClient(env, clientId);
      if (!client || client.secret !== clientSecret) {
          return jsonResponse({ error: "invalid_client", error_description: "Invalid client credentials" }, 401, getCorsHeaders(request));
      }

      // ── authorization_code grant ───────────────────────────────────────────
      if (grantType === "authorization_code") {
          const code = params.code;
          const redirectUri = params.redirect_uri;
          const codeVerifier = params.code_verifier || null;

          if (!code || !redirectUri) {
              return jsonResponse({ error: "invalid_request", error_description: "code and redirect_uri are required" }, 400, getCorsHeaders(request));
          }

          const codeDataRaw = await env.MEMBERS_KV.get(`self_oauth_code:${code}`);
          if (!codeDataRaw) {
              return jsonResponse({ error: "invalid_grant", error_description: "Authorization code expired or not found" }, 400, getCorsHeaders(request));
          }

          const codeData = JSON.parse(codeDataRaw);

          // Verify binding claims
          if (codeData.clientId !== clientId) {
              return jsonResponse({ error: "invalid_grant", error_description: "code was issued to a different client" }, 400, getCorsHeaders(request));
          }
          if (codeData.redirectUri !== redirectUri) {
              return jsonResponse({ error: "invalid_grant", error_description: "redirect_uri mismatch" }, 400, getCorsHeaders(request));
          }

          // PKCE verification
          if (codeData.codeChallenge) {
              if (!codeVerifier) {
                  return jsonResponse({ error: "invalid_grant", error_description: "code_verifier required" }, 400, getCorsHeaders(request));
              }
              const expectedChallenge = await generateCodeChallenge(codeVerifier);
              if (expectedChallenge !== codeData.codeChallenge) {
                  return jsonResponse({ error: "invalid_grant", error_description: "code_verifier mismatch" }, 400, getCorsHeaders(request));
              }
          }

          // Codes are single-use
          await env.MEMBERS_KV.delete(`self_oauth_code:${code}`);

          const user = await getUser(env, codeData.userId);
          if (!user) {
              return jsonResponse({ error: "invalid_grant", error_description: "User not found" }, 400, getCorsHeaders(request));
          }

          // The session first: the temporary key is linked to it, so the
          // key lives as long as the session (also when it is extended).
          const session = await createSession(env, user.id);
          const sessionToken = session.sessionToken;
          const { apiKey, expires } = await createTempLoginKey(env, user, session);

          // Set refreshed session cookie
          const cookieHeader = sessionToken
                ? buildSessionCookie(sessionToken)
                : null;

          const headers = {
             "Content-Type": "application/json",
             ...getCorsHeaders(request)
          };
          if (cookieHeader) {
             headers["Set-Cookie"] = cookieHeader;
          }
          return jsonResponse({
              access_token: apiKey,
              token_type: "bearer",
              expires_in: expires - Math.floor(Date.now() / 1000),
              scope: "profile",
              user: getSafeUser(user)
          }, 200, headers);
      }

      // ── client_credentials grant ───────────────────────────────────────────
      if (grantType === "client_credentials") {
          // Issue a temp key for the g4f user linked to this client, if configured
          if (!client.user_id) {
              return jsonResponse({ error: "unauthorized_client", error_description: "No user linked to this client" }, 400, getCorsHeaders(request));
          }

          const user = await getUser(env, client.user_id);
          if (!user) {
              return jsonResponse({ error: "invalid_client", error_description: "Linked user not found" }, 400, getCorsHeaders(request));
          }

          const { apiKey, expires } = await createTempLoginKey(env, user);

          return jsonResponse({
              access_token: apiKey,
              token_type: "bearer",
              expires_in: expires - Math.floor(Date.now() / 1000),
              scope: "profile"
          }, 200, getCorsHeaders(request));
      }

      return jsonResponse({ error: "unsupported_grant_type" }, 400, getCorsHeaders(request));
  }

  /**
   * Create a Temporary Login Key (an API key with is_temporary: true) for a
   * user and persist it in KV + the user record.  Used by the self-hosted
   * OAuth token endpoint as the access_token issued to clients.
   *
   * With a session ({sessionToken, expires} from createSession) the key
   * expires with that session and is extended whenever the session is
   * (see refreshSessionExpiry), so it never stops working while the
   * session is still valid.
   *
   * @returns {Promise<{apiKey: string, expires: number}>} the raw API key
   *   string (to return as access_token) and the expiry as a unix timestamp.
   */
  async function createTempLoginKey(env, user, session = null) {
      const apiKey = await generateApiKey(env, user.id);
      const keyHash = await hashApiKey(apiKey);
      const keyPrefix = apiKey.substring(0, 8);
      const expires = session && session.expires
          ? session.expires * 1000
          : Date.now() + TEMP_LOGIN_KEY_TTL * 1000;
      const expirationTtl = Math.max(60, Math.ceil((expires - Date.now()) / 1000));

      const keyData = {
          id: generateKeyId(),
          name: "Temporary Login Key",
          key_hash: keyHash,
          prefix: keyPrefix,
          user_id: user.id,
          created_at: new Date().toISOString(),
          last_used: null,
          is_temporary: true,
          expires_at: new Date(expires).toISOString(),
          usage: { requests: 0, tokens: 0 }
      };

      // Store API key mapping in KV for fast lookup (24h TTL)
      await env.MEMBERS_KV.put(
          `api_key:${keyHash}`,
          JSON.stringify({
              user_id: user.id,
              key_id: keyData.id,
              tier: user.tier,
              is_temporary: true,
              expires_at: keyData.expires_at,
              expires: Math.floor(expires / 1000)
          }),
          { expirationTtl }
      );

      // Add to user's API keys
      user = await getStoredUser(env, user.id) || user;
      user.api_keys = user.api_keys || [];
      user.api_keys.push(keyData);
      user.updated_at = new Date().toISOString();
      await saveUser(env, user);

      if (session && session.sessionToken) {
          await linkTempKeyToSession(env, session.sessionToken, keyHash);
      }

      return { apiKey, expires: Math.floor(expires / 1000) };
  }

  /** Remember a temporary key in its session, so extending the session
   *  extends the key too. */
  async function linkTempKeyToSession(env, sessionToken, keyHash) {
      const raw = await env.MEMBERS_KV.get(`session:${sessionToken}`);
      if (!raw) return;
      const session = JSON.parse(raw);
      session.temp_key_hashes = [...new Set([...(session.temp_key_hashes || []), keyHash])];
      const ttl = Math.max(60, Math.ceil((new Date(session.expires_at).getTime() - Date.now()) / 1000));
      await env.MEMBERS_KV.put(`session:${sessionToken}`, JSON.stringify(session), { expirationTtl: ttl });
      invalidateAuthKv(`session:${sessionToken}`);
  }

  /** Move the expiry of a session's temporary keys to the session's. Keys
   *  that are gone (revoked or deleted) are dropped from the session. */
  async function extendSessionTempKeys(env, session, expiresAtMs) {
      const hashes = session.temp_key_hashes || [];
      if (!hashes.length) return hashes;
      const expiresAt = new Date(expiresAtMs).toISOString();
      const expirationTtl = Math.max(60, Math.ceil((expiresAtMs - Date.now()) / 1000));
      const alive = [];
      for (const keyHash of hashes) {
          const raw = await env.MEMBERS_KV.get(`api_key:${keyHash}`);
          if (!raw) continue;
          const info = JSON.parse(raw);
          info.expires_at = expiresAt;
          info.expires = Math.floor(expiresAtMs / 1000);
          await env.MEMBERS_KV.put(`api_key:${keyHash}`, JSON.stringify(info), { expirationTtl });
          invalidateAuthKv(`api_key:${keyHash}`);
          alive.push(keyHash);
      }
      if (alive.length && session.user_id) {
          const user = await getStoredUser(env, session.user_id);
          if (user && Array.isArray(user.api_keys)) {
              let changed = false;
              for (const key of user.api_keys) {
                  if (alive.includes(key.key_hash) && key.is_temporary) {
                      key.expires_at = expiresAt;
                      changed = true;
                  }
              }
              if (changed) {
                  user.updated_at = new Date().toISOString();
                  await saveUser(env, user);
              }
          }
      }
      return alive;
  }

  /**
   * Resolve a bearer access_token to a user by treating it as a Temporary
   * Login Key (API key).  Returns null if the key is missing, expired, or
   * not marked temporary.
   */
  async function resolveTempLoginKey(env, token) {
      if (!token || !token.startsWith("g4f_")) return null;

      const keyHash = await hashApiKey(token);
      const keyDataStr = await getAuthKv(env, `api_key:${keyHash}`);
      if (!keyDataStr) return null;

      let keyInfo;
      try {
          keyInfo = JSON.parse(keyDataStr);
      } catch {
          return null;
      }

      // Only temporary login keys are valid as OAuth access tokens
      if (!keyInfo.is_temporary) return null;

      // Check expiry
      if (keyInfo.expires_at && new Date(keyInfo.expires_at) <= new Date()) {
          return null;
      }

      const user = await getUser(env, keyInfo.user_id);
      if (!user) return null;

      return { user, keyHash, keyId: keyInfo.key_id };
  }

  /**
   * Look up a registered OAuth client from the SELF_OAUTH_CLIENTS env var.
   *
   * SELF_OAUTH_CLIENTS should be a JSON object:
   * {
   *   "<client_id>": {
   *     "secret": "<client_secret>",
   *     "redirect_uris": ["https://example.com/callback"],
   *     "name": "My App",
   *     "user_id": "<optional g4f user id for client_credentials>",
   *     "provider": "<optional: single provider to show on the login-chooser page>"
   *   }
   * }
   */
  /**
   * Built-in first-party OAuth clients. These are always available, even
   * when SELF_OAUTH_CLIENTS is not configured. The secret is public by
   * design - browser clients cannot hold secrets; PKCE protects the code.
   */
  const BUILTIN_OAUTH_CLIENTS = {
      "g4f-web": {
          secret: "5594a516-0da6-4167-bcaa-132e715c54a3",
          redirect_uris: [],
          name: "G4F Web"
      },
      "g4f-web-pollinations": {
          secret: "5594a516-0da6-4167-bcaa-132e715c54a3",
          redirect_uris: [],
          name: "G4F Web",
          provider: "pollinations"
      },
      "g4f-web-airforce": {
          secret: "5594a516-0da6-4167-bcaa-132e715c54a3",
          redirect_uris: [],
          name: "G4F Web",
          provider: "airforce"
      },
      "g4f-web-huggingface": {
          secret: "5594a516-0da6-4167-bcaa-132e715c54a3",
          redirect_uris: [],
          name: "G4F Web",
          provider: "huggingface"
      }
  };

  async function getSelfOAuthClient(env, clientId) {
      try {
          if (BUILTIN_OAUTH_CLIENTS[clientId]) return BUILTIN_OAUTH_CLIENTS[clientId];
          if (!env.SELF_OAUTH_CLIENTS) return null;
          const clients = JSON.parse(env.SELF_OAUTH_CLIENTS);
          return clients[clientId] || null;
      } catch {
          return null;
      }
  }

  /**
   * POST /members/oauth/revoke  (RFC 7009)
   *
   * Revokes an active access token.  Accepts both OAuth access tokens
   * (temporary login keys, g4f_...) and session tokens (gfs_...).  The client
   * must authenticate itself with client_id + client_secret.  Revoking an
   * already-expired or unknown token returns 200 per the RFC.
   *
   * Body (form-encoded or JSON):
   *   token          — the access_token to revoke
   *   token_type_hint — optional, "access_token" assumed
   *   client_id
   *   client_secret
   */
  async function handleSelfOAuthRevoke(request, env) {
      if (request.method !== "POST") {
          return jsonResponse({ error: "method_not_allowed" }, 405, getCorsHeaders(request));
      }

      let params = {};
      const contentType = request.headers.get("Content-Type") || "";
      try {
          if (contentType.includes("application/json")) {
              params = await request.json();
          } else {
              const form = await request.formData();
              for (const [k, v] of form.entries()) params[k] = v;
          }
      } catch {
          return jsonResponse({ error: "invalid_request", error_description: "Could not parse request body" }, 400, getCorsHeaders(request));
      }

      const clientId = params.client_id;
      const clientSecret = params.client_secret;

      if (!clientId || !clientSecret) {
          return jsonResponse({ error: "invalid_client", error_description: "client_id and client_secret are required" }, 401, getCorsHeaders(request));
      }

      const client = await getSelfOAuthClient(env, clientId);
      if (!client || client.secret !== clientSecret) {
          return jsonResponse({ error: "invalid_client", error_description: "Invalid client credentials" }, 401, getCorsHeaders(request));
      }

      const token = params.token;
      if (token) {
          if (token.startsWith("gfs_")) {
              // Session token — delete the session and drop it from the
              // owner's session index so it can no longer be used.
              const sessionDataStr = await getAuthKv(env, `session:${token}`);
              if (sessionDataStr) {
                  try {
                      const session = JSON.parse(sessionDataStr);
                      if (session.user_id) {
                          const sessionsKey = `user_sessions:${session.user_id}`;
                          const sessionsList = await env.MEMBERS_KV.get(sessionsKey);
                          if (sessionsList) {
                              const remaining = JSON.parse(sessionsList).filter(t => t !== token);
                              if (remaining.length > 0) {
                                  await env.MEMBERS_KV.put(sessionsKey, JSON.stringify(remaining), { expirationTtl: 7 * 24 * 60 * 60 });
                              } else {
                                  await env.MEMBERS_KV.delete(sessionsKey);
                              }
                          }
                      }
                  } catch (e) { /* ignore malformed session data */ }
                  await env.MEMBERS_KV.delete(`session:${token}`);
              }
          } else {
              // Resolve as a temp login key and revoke it — per RFC 7009 §2.2 always return 200
              const resolved = await resolveTempLoginKey(env, token);
              if (resolved) {
                  await deleteApiKeyLookup(env, resolved.keyHash);
                  // Remove from user's api_keys list
                  const user = await getStoredUser(env, resolved.user.id) || resolved.user;
                  const keyIndex = (user.api_keys || []).findIndex(k => k.id === resolved.keyId);
                  if (keyIndex !== -1) {
                      user.api_keys.splice(keyIndex, 1);
                      user.updated_at = new Date().toISOString();
                      await saveUser(env, user);
                  }
              }
          }
      }

      // Clear the session cookie on logout — same attributes as when set
      return new Response(null, {
          status: 200,
          headers: {
              "Set-Cookie": buildClearSessionCookie(),
              ...getCorsHeaders(request)
          }
      });
  }

  /**
   * GET /members/oauth/userinfo  (OpenID Connect §5.3 / OAuth 2.0)
   *
   * Returns claims about the authenticated user.  Accepts the access token
   * either as a Bearer token in the Authorization header or as a query/body
   * parameter named `access_token`.
   *
   * Response fields follow the OIDC standard claims naming:
   *   sub, name, email, picture, preferred_username, profile
   */
  async function handleSelfOAuthUserInfo(request, env) {
      // Extract token from Authorization header or query param
      let token = request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
      if (!token) {
          const reqUrl = new URL(request.url);
          token = reqUrl.searchParams.get("access_token") || null;
      }
      if (!token && request.method === "POST") {
          try {
              const ct = request.headers.get("Content-Type") || "";
              if (ct.includes("application/json")) {
                  const body = await request.json();
                  token = body.access_token || null;
              } else {
                  const form = await request.formData();
                  token = form.get("access_token") || null;
              }
          } catch { /* ignore */ }
      }

      if (!token) {
          return jsonResponse({ error: "invalid_token", error_description: "Missing access token" }, 401, getCorsHeaders(request));
      }

      // Validate as a temporary login key (issued by the OAuth token endpoint)
      const resolved = await resolveTempLoginKey(env, token);
      if (!resolved) {
          return jsonResponse({ error: "invalid_token", error_description: "Token not found, expired, or not a valid OAuth token" }, 401, getCorsHeaders(request));
      }

      const user = resolved.user;

      return jsonResponse({
          sub: user.id,
          name: user.name || user.username,
          preferred_username: user.username,
          email: user.email || null,
          picture: user.avatar || null,
          profile: `https://g4f.dev/members.html`,
          provider: user.provider,
          tier: user.tier
      }, 200, getCorsHeaders(request));
  }

  /** Escape HTML special chars for safe insertion into templates */
  function escapeHtml(str) {
      return String(str)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
  }

  // ============================================
  // Discord community onboarding
  // ============================================

  /**
   * Resolve the G4F support guild. A configured DISCORD_GUILD_ID wins;
   * otherwise the public invite is resolved through Discord's API and cached
   * in KV so verification does not hit Discord on every request.
   */
  async function getDiscordSupportGuild(env) {
    if (env.DISCORD_GUILD_ID) {
      return {
        id: String(env.DISCORD_GUILD_ID),
        name: env.DISCORD_GUILD_NAME || "G4F Support",
        invite: DISCORD_SUPPORT_INVITE
      };
    }

    try {
      const cached = await env.MEMBERS_KV.get(DISCORD_SUPPORT_GUILD_CACHE_KEY, { type: "json" });
      if (cached && cached.id) return { ...cached, invite: DISCORD_SUPPORT_INVITE };
    } catch (e) { /* resolve below */ }

    try {
      const response = await fetch(`${DISCORD_API_BASE}/invites/${DISCORD_INVITE_CODE}?with_counts=true`);
      if (response.ok) {
        const invite = await response.json();
        if (invite.guild && invite.guild.id) {
          const guild = {
            id: String(invite.guild.id),
            name: invite.guild.name || "G4F Support",
            invite: DISCORD_SUPPORT_INVITE
          };
          try {
            await env.MEMBERS_KV.put(
              DISCORD_SUPPORT_GUILD_CACHE_KEY,
              JSON.stringify(guild),
              { expirationTtl: DISCORD_SUPPORT_GUILD_TTL }
            );
          } catch (e) { /* cache is best-effort */ }
          return guild;
        }
      }
    } catch (e) {
      console.error("Failed to resolve Discord support guild:", e);
    }

    return { id: null, name: "G4F Support", invite: DISCORD_SUPPORT_INVITE };
  }

  /**
   * Return the Discord identity/tokens for a member. Discord is either the
   * main login provider (top-level fields) or a linked identity (`user.discord`).
   */
  function getDiscordLink(user) {
    if (!user) return null;
    const mainIsDiscord = user.provider === "discord";
    const linked = user.discord && typeof user.discord === "object" ? user.discord : null;
    // Prefer the main provider record when Discord is the login provider;
    // a stale linked object must not shadow freshly refreshed tokens.
    const source = mainIsDiscord ? user : linked;
    if (!source) return null;

    const accessToken = source.access_token || (mainIsDiscord ? user.access_token : null);
    const refreshToken = source.refresh_token || (mainIsDiscord ? user.refresh_token : null);
    const expiresAt = source.token_expires_at || source.discord_token_expires_at ||
      (mainIsDiscord ? user.token_expires_at || user.discord_token_expires_at : null);

    const discordId = linked
      ? (linked.id || linked.discord_id || null)
      : (mainIsDiscord ? (user.discord_id || null) : null);

    if (!discordId && !source.username && !accessToken) return null;
    return {
      id: discordId,
      username: source.username || (mainIsDiscord ? user.username : null) || null,
      name: source.name || (mainIsDiscord ? user.name : null) || null,
      avatar: source.avatar || (mainIsDiscord ? user.avatar : null) || null,
      access_token: accessToken || null,
      refresh_token: refreshToken || null,
      token_expires_at: expiresAt || null,
      scope: source.scope || (mainIsDiscord ? user.discord_scope : null) || null,
      main: mainIsDiscord && !linked
    };
  }

  /**
   * Persist refreshed Discord tokens on the user record. Discord is the main
   * provider or a linked identity, so keep the two storage shapes in sync.
   */
  function applyDiscordTokens(user, tokens) {
    if (!user || !tokens || !tokens.access_token) return;
    if (user.provider === "discord") {
      user.access_token = tokens.access_token;
      user.refresh_token = tokens.refresh_token || user.refresh_token || null;
      user.token_expires_at = tokens.token_expires_at || user.token_expires_at || null;
      if (tokens.scope) user.discord_scope = tokens.scope;
    } else {
      user.discord = {
        ...(user.discord || {}),
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token || (user.discord && user.discord.refresh_token) || null,
        token_expires_at: tokens.token_expires_at || (user.discord && user.discord.token_expires_at) || null,
        scope: tokens.scope || (user.discord && user.discord.scope) || null
      };
    }
  }

  async function refreshDiscordToken(env, link) {
    if (!link || !link.refresh_token) return null;
    try {
      const response = await fetch("https://discord.com/api/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: env.DISCORD_CLIENT_ID,
          client_secret: env.DISCORD_CLIENT_SECRET,
          grant_type: "refresh_token",
          refresh_token: link.refresh_token
        })
      });
      const data = await response.json();
      if (!response.ok || !data.access_token) return null;
      return {
        access_token: data.access_token,
        refresh_token: data.refresh_token || link.refresh_token,
        token_expires_at: Date.now() + Math.max(60, data.expires_in || 7 * 24 * 60 * 60) * 1000,
        scope: data.scope || link.scope || null
      };
    } catch (e) {
      console.error("Discord token refresh failed:", e);
      return null;
    }
  }

  /**
   * Check whether a member has connected Discord and joined the support guild.
   * Uses the `guilds` OAuth scope so no bot token is required.
   */
  async function checkDiscordMembership(env, user) {
    const link = getDiscordLink(user);
    const invite = DISCORD_SUPPORT_INVITE;
    if (!link || !link.access_token) {
      return {
        connected: false,
        joined: false,
        needs_reconnect: false,
        invite,
        tier: user.tier,
        discord: null,
        reason: "not_connected"
      };
    }

    const discordPublic = {
      id: link.id,
      username: link.username,
      name: link.name,
      avatar: link.avatar
    };
    let accessToken = link.access_token;
    let newTokens = null;

    // Refresh proactively when the token is close to expiry.
    if (link.token_expires_at && Date.now() > Number(link.token_expires_at) - 60 * 1000) {
      const refreshed = await refreshDiscordToken(env, link);
      if (refreshed) {
        accessToken = refreshed.access_token;
        applyDiscordTokens(user, refreshed);
        newTokens = refreshed;
      }
    }

    const fetchGuilds = () => fetch(`${DISCORD_API_BASE}/users/@me/guilds`, {
      headers: { "Authorization": `Bearer ${accessToken}` }
    });

    let response = await fetchGuilds();
    if (response.status === 401) {
      const refreshed = await refreshDiscordToken(env, { ...link, access_token: accessToken });
      if (refreshed) {
        accessToken = refreshed.access_token;
        applyDiscordTokens(user, refreshed);
        newTokens = refreshed;
        response = await fetchGuilds();
      }
    }

    if (newTokens) {
      const stored = await getStoredUser(env, user.id);
      if (stored) {
        applyDiscordTokens(stored, newTokens);
        stored.updated_at = new Date().toISOString();
        await saveUser(env, stored);
      }
    }

    if (!response.ok) {
      return {
        connected: true,
        joined: false,
        needs_reconnect: response.status === 401 || response.status === 403,
        invite,
        tier: user.tier,
        discord: discordPublic,
        reason: response.status === 403 ? "missing_guilds_scope" : "discord_error"
      };
    }

    let guilds = [];
    try {
      guilds = await response.json();
    } catch (e) {
      guilds = [];
    }

    const supportGuild = await getDiscordSupportGuild(env);
    const joined = supportGuild.id
      ? Array.isArray(guilds) && guilds.some((guild) => guild && String(guild.id) === String(supportGuild.id))
      : false;

    return {
      connected: true,
      joined,
      needs_reconnect: false,
      invite,
      guild: supportGuild,
      tier: user.tier,
      discord: discordPublic,
      reason: joined ? "joined" : "not_joined"
    };
  }

  /**
   * Attach a Discord identity to an existing member (used by ?link=1 OAuth).
   * The same Discord identity can be linked to multiple G4F accounts; each
   * account keeps its own tokens and can verify guild membership separately.
   */
  async function linkDiscordToUser(env, userId, profile) {
    const user = await getStoredUser(env, userId);
    if (!user) return { error: "G4F account not found" };
    if (!profile || !profile.username) return { error: "Discord profile is incomplete" };

    const previousLink = getDiscordLink(user);
    // A Discord login uses the top-level identity; a stale linked object must
    // not make us release the wrong multi-account index entry.
    const previousId = user.provider === "discord"
      ? (user.discord_id || (previousLink && previousLink.id))
      : (previousLink && previousLink.id);
    const previousUsername = user.provider === "discord"
      ? user.username
      : (previousLink && previousLink.username);
    const profileId = profile.id ? String(profile.id) : null;

    const now = new Date().toISOString();
    if (user.provider === "discord") {
      user.username = profile.username || user.username;
      user.name = profile.name || user.name;
      user.email = profile.email || user.email;
      user.avatar = profile.avatar || user.avatar;
      user.access_token = profile.access_token;
      user.refresh_token = profile.refresh_token || null;
      user.token_expires_at = profile.token_expires_at || null;
      user.discord_id = profile.id || user.discord_id || null;
      user.discord_scope = profile.scope || DISCORD_OAUTH_SCOPES;
    } else {
      user.discord = {
        id: profileId,
        username: profile.username,
        name: profile.name || profile.username,
        email: profile.email || null,
        avatar: profile.avatar || null,
        access_token: profile.access_token,
        refresh_token: profile.refresh_token || null,
        token_expires_at: profile.token_expires_at || null,
        scope: profile.scope || DISCORD_OAUTH_SCOPES,
        linked_at: now
      };
    }
    user.updated_at = now;
    await saveUser(env, user);

    // Replacing a Discord identity releases the old one before indexing the
    // new one, without taking the primary slot from a different member.
    if (previousId && previousId !== profileId) {
      await unregisterDiscordAccount(env, user.id, { id: previousId, username: previousUsername });
    }
    if (previousUsername && previousUsername !== profile.username) {
      const oldKey = `user_lookup:discord:${previousUsername}`;
      if (await env.MEMBERS_KV.get(oldKey) === user.id) {
        await env.MEMBERS_KV.delete(oldKey);
      }
    }
    await registerDiscordAccount(env, user.id, { id: profileId, username: profile.username });
    return { user };
  }

  async function updateApiKeyCacheTier(env, user, tier) {
    for (const keyData of user.api_keys || []) {
      const keyInfo = await getAuthKv(env, `api_key:${keyData.key_hash}`);
      if (!keyInfo) continue;
      try {
        const parsed = JSON.parse(keyInfo);
        parsed.tier = tier;
        await env.MEMBERS_KV.put(`api_key:${keyData.key_hash}`, JSON.stringify(parsed));
      } catch (e) { /* ignore malformed cache entries */ }
    }
  }

  /**
   * GET /members/api/discord/status
   * Reports whether Discord is connected and the support guild was joined.
   */
  async function handleDiscordStatus(request, env) {
    const user = await authenticateRequest(request, env);
    if (!user) {
      return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
    }

    const membership = await checkDiscordMembership(env, user);
    return jsonResponse({
      ...membership,
      invite: DISCORD_SUPPORT_INVITE,
      // Keep the connect prompt visible for accounts that have not linked
      // Discord yet, even when their tier is already above "new".
      can_upgrade: user.tier === "new" || user.tier === "anonymous" || !membership.connected
    }, 200, getCorsHeaders(request));
  }

  /**
   * POST /members/api/discord/verify
   * Re-checks Discord + guild membership and upgrades "new"/"anonymous" to
   * the free tier immediately when the support server was joined.
   */
  async function handleDiscordVerify(request, env) {
    const user = await authenticateRequest(request, env);
    if (!user) {
      return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
    }
    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405, getCorsHeaders(request));
    }

    const membership = await checkDiscordMembership(env, user);
    if (!membership.connected) {
      return jsonResponse({
        error: "Connect Discord first",
        ...membership,
        invite: DISCORD_SUPPORT_INVITE
      }, 400, getCorsHeaders(request));
    }
    if (membership.needs_reconnect) {
      return jsonResponse({
        error: "Discord needs to be reconnected with guild access",
        ...membership,
        invite: DISCORD_SUPPORT_INVITE
      }, 409, getCorsHeaders(request));
    }
    if (!membership.joined) {
      return jsonResponse({
        error: "Join the G4F support server first",
        ...membership,
        invite: DISCORD_SUPPORT_INVITE
      }, 403, getCorsHeaders(request));
    }

    const previousTier = user.tier;
    let upgraded = false;
    if (previousTier === "new" || previousTier === "anonymous") {
      user.tier = "free";
      upgraded = true;
      await updateApiKeyCacheTier(env, user, "free");
    }

    user.discord_joined = true;
    user.discord_joined_at = new Date().toISOString();
    user.discord_guild_id = membership.guild && membership.guild.id ? String(membership.guild.id) : null;
    user.updated_at = user.discord_joined_at;
    await saveUser(env, user);

    if (upgraded) {
      await recordTierUpgrade(env, user, previousTier, user.tier, {
        upgraded_at: user.discord_joined_at,
        source: "discord"
      });
    }

    return jsonResponse({
      verified: true,
      joined: true,
      upgraded,
      previous_tier: previousTier,
      tier: user.tier,
      guild: membership.guild,
      invite: DISCORD_SUPPORT_INVITE,
      user: getSafeUser(user)
    }, 200, getCorsHeaders(request));
  }

  // ============================================
  // Pro Tier Request & Automatic Upgrade
  // ============================================

  const PRO_REQUEST_REPO = "gpt4free/g4f.dev";
  const PRO_REQUEST_TEMPLATE = "pro-tier-request.yml";

  function getLinkedGitHubUsername(user) {
    if (!user) return null;
    if (user.provider === "github") {
      return user.username || (user.github && user.github.username) || user.name || null;
    }
    if (user.github && user.github.username) {
      return user.github.username;
    }
    return null;
  }

  function buildProIssueUrl(user) {
    const base = `https://github.com/${PRO_REQUEST_REPO}/issues/new`;
    const params = new URLSearchParams({ template: PRO_REQUEST_TEMPLATE });
    if (user && user.id) {
      params.set("g4f_user_id", user.id);
    }
    return `${base}?${params.toString()}`;
  }

  /**
   * Attach a GitHub identity to an existing member (used by ?link=1 OAuth).
   */
  async function linkGitHubToUser(env, userId, profile) {
    const user = await getStoredUser(env, userId);
    if (!user) return { error: "G4F account not found" };
    if (!profile || !profile.username) return { error: "GitHub profile is incomplete" };

    const lookupKey = `user_lookup:github:${profile.username}`;
    const idLookupKey = profile.id ? `user_lookup_id:github:${profile.id}` : null;
    const existingByUsername = await env.MEMBERS_KV.get(lookupKey);
    const existingById = idLookupKey ? await env.MEMBERS_KV.get(idLookupKey) : null;
    const existingId = existingByUsername || existingById;
    if (existingId && existingId !== user.id) {
      const existingUser = await getUser(env, existingId);
      if (existingUser) {
        return {
          error: `This GitHub account (@${profile.username}) is already linked to another G4F account. Sign in with GitHub directly or unlink it from the other account first.`
        };
      }
    }

    const previousUsername = user.provider === "github" ? user.username : null;
    const now = new Date().toISOString();

    if (user.provider === "github") {
      user.username = profile.username || user.username;
      user.name = profile.name || user.name;
      user.email = profile.email || user.email;
      user.avatar = profile.avatar || user.avatar;
      user.access_token = profile.access_token;
      user.github_id = profile.id || user.github_id || null;
    } else {
      user.github = {
        id: profile.id || null,
        username: profile.username,
        name: profile.name || profile.username,
        email: profile.email || null,
        avatar: profile.avatar || null,
        access_token: profile.access_token,
        linked_at: now
      };
    }
    user.updated_at = now;

    if (previousUsername && previousUsername !== profile.username) {
      const oldKey = `user_lookup:github:${previousUsername}`;
      const oldValue = await env.MEMBERS_KV.get(oldKey);
      if (oldValue === user.id) {
        await env.MEMBERS_KV.delete(oldKey);
      }
    }

    await env.MEMBERS_KV.put(lookupKey, user.id);
    if (profile.id) {
      await env.MEMBERS_KV.put(`user_lookup_id:github:${profile.id}`, user.id);
    }
    await saveUser(env, user);
    return { user };
  }

  /**
   * Constant-time string comparison for webhook bearer tokens.
   */
  function timingSafeEqualString(a, b) {
    if (typeof a !== "string" || typeof b !== "string") return false;
    const aBytes = new TextEncoder().encode(a);
    const bBytes = new TextEncoder().encode(b);
    if (aBytes.length !== bBytes.length) return false;
    let diff = 0;
    for (let i = 0; i < aBytes.length; i++) {
      diff |= aBytes[i] ^ bBytes[i];
    }
    return diff === 0;
  }

  /**
   * Apply a Pro tier upgrade to a user record and refresh KV + API key caches.
   */
  async function applyProUpgrade(env, user, metadata = {}) {
    user = await getStoredUser(env, user.id) || user;
    const previousTier = user.tier;
    const now = new Date().toISOString();
    const upgraded = !["pro", "sponsor", "admin"].includes(previousTier);

    if (upgraded) {
      user.tier = "pro";
      await updateApiKeyCacheTier(env, user, "pro");
    }

    user.pro_approved = true;
    user.pro_approved_at = user.pro_approved_at || now;
    if (metadata.issue_number != null) user.pro_issue_number = metadata.issue_number;
    if (metadata.issue_url) user.pro_issue_url = metadata.issue_url;
    if (metadata.reason) user.pro_review_reason = metadata.reason;
    if (metadata.model) user.pro_review_model = metadata.model;
    user.updated_at = now;

    await saveUser(env, user);

    if (upgraded) {
      await recordTierUpgrade(env, user, previousTier, user.tier, {
        upgraded_at: now,
        source: "pro"
      });
    }

    return { upgraded, previousTier, user };
  }

  /**
   * GET /members/api/pro/status
   * Reports whether GitHub is linked and whether the user can request/verify Pro.
   */
  async function handleProStatus(request, env) {
    const user = await authenticateRequest(request, env);
    if (!user) {
      return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
    }

    const githubUsername = getLinkedGitHubUsername(user);
    const alreadyPro = ["pro", "sponsor", "admin"].includes(user.tier) || user.pro_approved === true;

    return jsonResponse({
      tier: user.tier,
      pro_approved: user.pro_approved === true,
      github_connected: !!githubUsername,
      github_username: githubUsername,
      can_upgrade: !alreadyPro,
      issue_url: buildProIssueUrl(user),
      pro_issue_url: user.pro_issue_url || null,
      repo: PRO_REQUEST_REPO
    }, 200, getCorsHeaders(request));
  }

  /**
   * POST /members/api/pro/upgrade
   * Protected webhook called by the GitHub Actions decision model workflow
   * when a pro-tier-request issue is approved.
   */
  async function handleProUpgradeWebhook(request, env) {
    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405, getCorsHeaders(request));
    }

    const secret = env.PRO_UPGRADE_SECRET;
    if (!secret) {
      return jsonResponse({ error: "PRO_UPGRADE_SECRET is not configured" }, 503, getCorsHeaders(request));
    }

    const authHeader = request.headers.get("Authorization") || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!token || !timingSafeEqualString(token, secret)) {
      return jsonResponse({ error: "Forbidden" }, 403, getCorsHeaders(request));
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400, getCorsHeaders(request));
    }

    const githubUsername = normalizeLookupValue(body.github_username);
    const githubId = normalizeLookupValue(body.github_id);
    const userIdParam = normalizeLookupValue(body.user_id);

    if (!githubUsername && !githubId) {
      return jsonResponse({ error: "github_username or github_id is required" }, 400, getCorsHeaders(request));
    }

    let user = null;
    for (const key of userLookupKeys("github", githubUsername, githubId)) {
      const foundId = await env.MEMBERS_KV.get(key);
      if (foundId) {
        user = await getUser(env, foundId);
        if (user) break;
      }
    }

    if (!user && userIdParam) {
      const candidate = await getUser(env, userIdParam);
      const candidateGithub = getLinkedGitHubUsername(candidate);
      if (candidate && candidateGithub && githubUsername &&
          candidateGithub.toLowerCase() === githubUsername.toLowerCase()) {
        user = candidate;
      }
    }

    if (!user) {
      user = await findUserByProviderIdentity(env, "github", githubId, null);
    }

    if (!user) {
      return jsonResponse({
        error: "No G4F account found linked to this GitHub user",
        github_username: githubUsername || null
      }, 404, getCorsHeaders(request));
    }

    const result = await applyProUpgrade(env, user, {
      issue_number: body.issue_number,
      issue_url: body.issue_url,
      reason: body.reason,
      model: body.model
    });

    return jsonResponse({
      upgraded: result.upgraded,
      previous_tier: result.previousTier,
      tier: result.user.tier,
      user_id: result.user.id,
      github_username: getLinkedGitHubUsername(result.user)
    }, 200, getCorsHeaders(request));
  }

  /**
   * POST /members/api/pro/verify
   * Pull-based fallback: checks GitHub Issues on gpt4free/g4f.dev for an
   * approved pro-tier-request authored by the user's linked GitHub account.
   */
  async function handleProVerify(request, env) {
    const user = await authenticateRequest(request, env);
    if (!user) {
      return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
    }
    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405, getCorsHeaders(request));
    }

    const githubUsername = getLinkedGitHubUsername(user);
    if (!githubUsername) {
      return jsonResponse({
        error: "Connect GitHub first",
        github_connected: false,
        issue_url: buildProIssueUrl(user)
      }, 400, getCorsHeaders(request));
    }

    if (["pro", "sponsor", "admin"].includes(user.tier) || user.pro_approved === true) {
      return jsonResponse({
        verified: true,
        upgraded: false,
        tier: user.tier,
        github_connected: true,
        github_username: githubUsername,
        user: getSafeUser(user)
      }, 200, getCorsHeaders(request));
    }

    const headers = {
      "Accept": "application/vnd.github+json",
      "User-Agent": "G4F-Members-Worker"
    };
    if (env.GITHUB_TOKEN) {
      headers["Authorization"] = `Bearer ${env.GITHUB_TOKEN}`;
    }

    const issuesUrl = `https://api.github.com/repos/${PRO_REQUEST_REPO}/issues?` +
      new URLSearchParams({
        creator: githubUsername,
        labels: "pro-tier-request",
        state: "all",
        per_page: "10"
      }).toString();

    let issues;
    try {
      const resp = await fetch(issuesUrl, { headers });
      if (!resp.ok) {
        let detail = "";
        try {
          const errBody = await resp.json();
          if (errBody && typeof errBody.message === "string") {
            detail = errBody.message;
          }
        } catch {
          // Ignore parse errors from non-JSON GitHub error responses.
        }
        return jsonResponse({
          error: `GitHub API returned ${resp.status}`,
          ...(detail ? { detail } : {}),
          github_connected: true,
          github_username: githubUsername
        }, 502, getCorsHeaders(request));
      }
      issues = await resp.json();
    } catch (err) {
      return jsonResponse({
        error: `Failed to query GitHub issues: ${err.message}`,
        github_connected: true,
        github_username: githubUsername
      }, 502, getCorsHeaders(request));
    }

    const matchingIssues = Array.isArray(issues)
      ? issues.filter((issue) =>
          !issue.pull_request &&
          issue.user &&
          issue.user.login &&
          issue.user.login.toLowerCase() === githubUsername.toLowerCase()
        )
      : [];

    const approvedIssue = matchingIssues.find((issue) =>
      Array.isArray(issue.labels) &&
      issue.labels.some((label) => (typeof label === "string" ? label : label.name) === "pro-approved")
    );

    if (approvedIssue) {
      const result = await applyProUpgrade(env, user, {
        issue_number: approvedIssue.number,
        issue_url: approvedIssue.html_url
      });
      return jsonResponse({
        verified: true,
        upgraded: result.upgraded,
        previous_tier: result.previousTier,
        tier: result.user.tier,
        github_connected: true,
        github_username: githubUsername,
        issue_number: approvedIssue.number,
        issue_url: approvedIssue.html_url,
        user: getSafeUser(result.user)
      }, 200, getCorsHeaders(request));
    }

    const latestIssue = matchingIssues[0] || null;
    const latestLabels = latestIssue && Array.isArray(latestIssue.labels)
      ? latestIssue.labels.map((l) => (typeof l === "string" ? l : l.name))
      : [];
    let status = "none";
    if (latestIssue) {
      if (latestLabels.includes("pro-rejected")) status = "rejected";
      else if (latestLabels.includes("needs-info")) status = "needs_info";
      else status = "pending";
    }

    return jsonResponse({
      verified: false,
      upgraded: false,
      status,
      github_connected: true,
      github_username: githubUsername,
      issue_url: latestIssue ? latestIssue.html_url : buildProIssueUrl(user),
      message: status === "rejected"
        ? "Your latest Pro tier request was not approved."
        : status === "needs_info"
          ? "Your Pro tier ticket needs more information. Please update the GitHub issue."
          : status === "pending"
            ? "Your Pro tier ticket is still being reviewed. Please wait a moment and try again."
            : "No approved Pro tier request issue found for your GitHub account."
    }, 200, getCorsHeaders(request));
  }

  // ============================================
  // User Management
  // ============================================

  function normalizeLookupValue(value) {
    if (value === undefined || value === null) return "";
    return String(value).trim();
  }

  /**
   * Resolve the provider's stable account id from the login payload.
   * Usernames can change (GitHub/Discord renames), so the id is the safer
   * lookup key. Providers use different field names for the same concept.
   */
  function getUserProviderId(userData) {
    if (!userData) return "";
    const explicit = normalizeLookupValue(userData.provider_id ?? userData.providerId);
    if (explicit) return explicit;

    const byProvider = {
      discord: [userData.discord_id, userData.discord && userData.discord.id],
      github: [userData.github_id, userData.github && userData.github.id],
      huggingface: [userData.huggingface_id, userData.huggingface && userData.huggingface.id],
      airforce: [userData.airforce_id, userData.airforce && userData.airforce.id],
      // Google identities arrive through Pollinations; its sub is stable.
      google: [userData.google_id, userData.pollinations && userData.pollinations.sub],
      pollinations: [
        userData.pollinations_id,
        userData.pollinations && userData.pollinations.id,
        userData.pollinations && userData.pollinations.sub
      ]
    };
    const candidates = byProvider[userData.provider] || [];
    for (const candidate of candidates) {
      const value = normalizeLookupValue(candidate);
      if (value) return value;
    }
    return "";
  }

  /**
   * A stable username for providers that do not return one. Derived from the
   * provider id (or email) so the same identity keeps finding its account.
   */
  function buildFallbackUsername(userData, provider, providerId) {
    const basis = providerId ||
      normalizeLookupValue(userData && userData.email) ||
      normalizeLookupValue(userData && userData.name);
    const safeBasis = (basis || generateUserId().slice(2))
      .replace(/\s+/g, "-")
      .replace(/[^\w.@+-]/g, "-")
      .slice(0, 64);
    return `${provider || "user"}-${safeBasis}`;
  }

  function userLookupKeys(provider, username, providerId) {
    const keys = [];
    if (provider && username) {
      keys.push(`user_lookup:${provider}:${username}`);
    }
    if (provider && providerId) {
      keys.push(`user_lookup_id:${provider}:${providerId}`);
    }
    return keys;
  }

  // Discord is the only provider that can be linked to multiple accounts.
  // `user_lookup_id:discord:<id>` / `user_lookup:discord:<name>` keep pointing
  // at the primary account, while `discord_accounts:<id>` lists every member
  // that connected the identity via the authenticated ?link=1 flow.
  function discordAccountsKey(providerId) {
    return `${DISCORD_ACCOUNTS_INDEX_PREFIX}${providerId}`;
  }

  async function readDiscordAccountIds(env, providerId, legacyOwner) {
    if (!providerId) return [];
    const raw = await env.MEMBERS_KV.get(discordAccountsKey(providerId));
    let ids;
    if (!raw) {
      ids = legacyOwner ? [legacyOwner] : [];
    } else {
      try {
        ids = JSON.parse(raw);
      } catch (e) {
        ids = [raw];
      }
    }
    if (!Array.isArray(ids)) ids = [ids];
    return [...new Set(ids.filter(Boolean).map(String))];
  }

  async function writeDiscordAccountIds(env, providerId, ids) {
    if (!providerId) return;
    await env.MEMBERS_KV.put(
      discordAccountsKey(providerId),
      JSON.stringify([...new Set(ids.filter(Boolean).map(String))])
    );
  }

  /**
   * Register a Discord identity for a member without stealing the primary
   * account from another member. The first account recorded stays primary, so
   * signing in with Discord alone always opens the same G4F account.
   */
  async function registerDiscordAccount(env, memberId, profile) {
    const providerId = normalizeLookupValue(profile && profile.id);
    const username = normalizeLookupValue(profile && profile.username);
    const idKey = providerId ? `user_lookup_id:discord:${providerId}` : null;
    const nameKey = username ? `user_lookup:discord:${username}` : null;
    const idOwner = idKey ? await env.MEMBERS_KV.get(idKey) : null;
    const nameOwner = nameKey ? await env.MEMBERS_KV.get(nameKey) : null;

    const ids = await readDiscordAccountIds(env, providerId, idOwner);
    if (!ids.includes(memberId)) ids.push(memberId);
    const primaryId = ids[0];
    await writeDiscordAccountIds(env, providerId, ids);

    if (idKey && (!idOwner || ids.includes(idOwner))) {
      await env.MEMBERS_KV.put(idKey, primaryId);
    }
    // Only refresh the username alias when it belongs to this Discord
    // identity; a different identity that happens to use the name wins.
    if (nameKey && (!nameOwner || ids.includes(nameOwner))) {
      await env.MEMBERS_KV.put(nameKey, primaryId);
    }
  }

  /**
   * Remove a member from a Discord identity. The single-value lookup keys are
   * handed to the next linked account, or deleted when this was the last one.
   */
  async function unregisterDiscordAccount(env, memberId, profile) {
    const providerId = normalizeLookupValue(profile && profile.id);
    const username = normalizeLookupValue(profile && profile.username);
    const idKey = providerId ? `user_lookup_id:discord:${providerId}` : null;
    const nameKey = username ? `user_lookup:discord:${username}` : null;
    const idOwner = idKey ? await env.MEMBERS_KV.get(idKey) : null;
    const nameOwner = nameKey ? await env.MEMBERS_KV.get(nameKey) : null;

    const ids = (await readDiscordAccountIds(env, providerId, idOwner)).filter((id) => id !== memberId);
    if (ids.length) {
      await writeDiscordAccountIds(env, providerId, ids);
      if (idKey && (!idOwner || ids.includes(idOwner))) {
        await env.MEMBERS_KV.put(idKey, ids[0]);
      }
      if (nameKey && (!nameOwner || ids.includes(nameOwner))) {
        await env.MEMBERS_KV.put(nameKey, ids[0]);
      }
      return;
    }

    if (providerId) await env.MEMBERS_KV.delete(discordAccountsKey(providerId));
    if (idKey && (!idOwner || idOwner === memberId)) await env.MEMBERS_KV.delete(idKey);
    if (nameKey && (!nameOwner || nameOwner === memberId)) await env.MEMBERS_KV.delete(nameKey);
  }

  /**
   * Repair lookup indexes for a stored user. Runs during the scheduled scan
   * so accounts created before the index existed become reachable again.
   * Only writes missing keys and never overwrites another user's index.
   */
  async function ensureUserLookupIndexes(env, user) {
    if (!user || !user.id) return false;
    const provider = normalizeLookupValue(user.provider);
    const providerId = getUserProviderId(user);
    let changed = false;

    let username = normalizeLookupValue(user.username);
    if (!username && provider) {
      username = buildFallbackUsername(user, provider, providerId);
      user.username = username;
      changed = true;
    }

    for (const key of userLookupKeys(provider, username, providerId)) {
      const existing = await env.MEMBERS_KV.get(key);
      if (!existing) {
        await env.MEMBERS_KV.put(key, user.id);
      } else if (existing !== user.id) {
        console.warn(`Lookup index collision for ${key}: keeping ${existing}`);
      }
    }
    return changed;
  }

  /**
   * Find a legacy user whose lookup index was never written (for example a
   * provider profile without a username). Only used as a last resort, so the
   * scoped R2 scan does not run for normal logins.
   */
  async function findUserByProviderIdentity(env, provider, providerId, email) {
    if (!provider || (!providerId && !email)) return null;
    const targetId = normalizeLookupValue(providerId);
    const targetEmail = normalizeLookupValue(email).toLowerCase();
    let listResult = await env.MEMBERS_BUCKET.list({ prefix: "users/", limit: 100 });

    while (listResult && Array.isArray(listResult.objects)) {
      for (const object of listResult.objects) {
        if (!object.key.endsWith(".json")) continue;
        const userObject = await env.MEMBERS_BUCKET.get(object.key);
        if (!userObject) continue;
        let candidate;
        try {
          candidate = await userObject.json();
        } catch {
          continue;
        }
        if (!candidate || candidate.provider !== provider) continue;

        const candidateId = getUserProviderId(candidate);
        if (targetId && candidateId && candidateId === targetId) return candidate;
        if (targetEmail && normalizeLookupValue(candidate.email).toLowerCase() === targetEmail) {
          return candidate;
        }
      }

      if (!listResult.truncated || !listResult.cursor) break;
      listResult = await env.MEMBERS_BUCKET.list({
        prefix: "users/",
        limit: 100,
        cursor: listResult.cursor
      });
    }
    return null;
  }

  async function createOrUpdateUser(env, userData) {
    // A missing username used to skip the lookup entirely (and then store
    // "undefined" as the index), so every login created a new account.
    // Always derive a lookup username and prefer the stable provider id.
    const provider = normalizeLookupValue(userData.provider);
    const suppliedUsername = normalizeLookupValue(userData.username);
    const providerId = getUserProviderId(userData);
    const lookupUsername = suppliedUsername ||
      buildFallbackUsername(userData, provider, providerId);

    let userId = null;
    for (const key of userLookupKeys(provider, lookupUsername, providerId)) {
      const existingId = await env.MEMBERS_KV.get(key);
      if (existingId) {
        userId = existingId;
        break;
      }
    }

    const now = new Date().toISOString();
    let user;
    let previousUsername = "";

    if (userId) {
        // Update existing user
        user = await getStoredUser(env, userId);
        if (user) {
            const storedUsername = normalizeLookupValue(user.username);
            previousUsername = storedUsername;
            user = { ...user, ...userData };
            if (!suppliedUsername && storedUsername) {
                // Provider supplied no username — keep the stored one
                user.username = storedUsername;
            } else if (!normalizeLookupValue(user.username)) {
                user.username = lookupUsername;
            }
            if (!user.provider_id && providerId) {
                user.provider_id = providerId;
            }
            user.updated_at = now;
            user.last_login = now;
            // Tier is updated by scheduled handler, not on login
        }
    }

    if (!user && !suppliedUsername) {
        // Legacy records without a lookup index: recover by provider id/email
        // instead of silently creating a duplicate account.
        user = await findUserByProviderIdentity(env, provider, providerId, userData.email);
        if (user) {
            userId = user.id;
            user = { ...user, ...userData };
            user.username = normalizeLookupValue(user.username) || lookupUsername;
            if (!user.provider_id && providerId) {
                user.provider_id = providerId;
            }
            user.updated_at = now;
            user.last_login = now;
        }
    }

    if (!user) {
        // Create new user
        userId = generateUserId();
        user = {
            id: userId,
            ...userData,
            username: suppliedUsername || lookupUsername,
            tier: "new",  // Tier is updated by scheduled handler
            secret: generateUserSecret(),  // Per-user secret for cross-device workspace sharing
            api_keys: [],
            created_at: now,
            updated_at: now,
            last_login: now,
            usage: {
                requests_today: 0,
                tokens_today: 0,
                total_requests: 0,
                total_tokens: 0,
                last_reset: now
            }
        };
        if (providerId) {
            user.provider_id = providerId;
        }
        // New member — record it in the recent-users index (newest first)
        // and drop the cached feed so the next request rebuilds it
        await pushRecentUserIndex(env, {
          id: user.id,
          username: user.username,
          provider: user.provider,
          tier: user.tier,
          created_at: user.created_at,
          avatar: user.avatar || null
        });
        await env.MEMBERS_KV.delete(RECENT_USERS_CACHE_KEY);
    } else if (!user.secret) {
        // Backfill secret for existing users who don't have one yet
        user.secret = generateUserSecret();
        user.updated_at = now;
    }

    // Store the username and stable-id lookup indexes for this user. Discord
    // keeps a single primary account for sign-in even when the identity is
    // connected to other members through ?link=1.
    const finalUsername = normalizeLookupValue(user.username) || lookupUsername;
    const finalProviderId = getUserProviderId(user) || providerId;
    const finalKeys = userLookupKeys(user.provider, finalUsername, finalProviderId);
    if (user.provider === "discord") {
        await registerDiscordAccount(env, user.id, { id: finalProviderId, username: finalUsername });
    } else {
        for (const key of finalKeys) {
            await env.MEMBERS_KV.put(key, user.id);
        }
    }

    // Drop a stale username alias after a provider-side rename so it cannot
    // point a future account with the old username at this user.
    if (previousUsername && previousUsername !== finalUsername) {
        const oldKey = `user_lookup:${user.provider}:${previousUsername}`;
        if (!finalKeys.includes(oldKey)) {
            const oldValue = await env.MEMBERS_KV.get(oldKey);
            if (oldValue === user.id) {
                await env.MEMBERS_KV.delete(oldKey);
            }
        }
    }

    // Save user to R2 + refresh KV/memo caches (single write, was duplicated
    // on the secret-backfill path)
    await saveUser(env, user);

    return user;
  }

  async function getUser(env, userId) {
    // Layer 1: per-isolate in-memory memo cache (avoids KV read latency/cost
    // for hot users within the same worker instance)
    const memo = userMemoryCache.get(userId);
    const now = Date.now();
    if (memo && now - memo.time < USER_CACHE_TTL) {
      return memo.value;
    }

    // Layer 2: KV cache
    const cached = await env.MEMBERS_KV.get(`user:${userId}`);
    if (cached) {
        const user = JSON.parse(cached);
        memoizeUser(user);
        return user;
    }

    // Layer 3: R2 fallback
    const object = await env.MEMBERS_BUCKET.get(`users/${userId}.json`);
    if (!object) {
        return null;
    }

    const user = await object.json();

    // Cache for next time
    await env.MEMBERS_KV.put(`user:${userId}`, JSON.stringify(user), { expirationTtl: 3600 });
    memoizeUser(user);

    return user;
  }

  // Per-isolate memo cache for hot users (60s TTL, bounded size).
  // Mirrors the api-worker pattern; drastically cuts KV reads for
  // session-authenticated requests from the same browser.
  const USER_CACHE_TTL = 60 * 1000;
  const USER_CACHE_MAX = 500;
  const AUTH_KV_CACHE_TTL = 30 * 1000;
  const AUTH_KV_CACHE_MAX = 500;
  const userMemoryCache = new Map();
  const authKvMemoryCache = new Map();

  async function getAuthKv(env, key) {
    const now = Date.now();
    const memo = authKvMemoryCache.get(key);
    if (memo && now - memo.time < AUTH_KV_CACHE_TTL) {
      return memo.value;
    }
    const value = await env.MEMBERS_KV.get(key);
    if (value) {
      if (authKvMemoryCache.size >= AUTH_KV_CACHE_MAX && !authKvMemoryCache.has(key)) {
        authKvMemoryCache.delete(authKvMemoryCache.keys().next().value);
      }
      authKvMemoryCache.set(key, { time: now, value });
    }
    return value;
  }

  function invalidateAuthKv(key) {
    authKvMemoryCache.delete(key);
  }

  // A revoked key must not live on in this isolate's copy.
  async function deleteApiKeyLookup(env, keyHash) {
    await env.MEMBERS_KV.delete(`api_key:${keyHash}`);
    invalidateAuthKv(`api_key:${keyHash}`);
  }

  function memoizeUser(user) {
    if (!user || !user.id) return;
    if (userMemoryCache.size >= USER_CACHE_MAX && !userMemoryCache.has(user.id)) {
      // Evict the oldest entry (Map preserves insertion order)
      const oldest = userMemoryCache.keys().next().value;
      userMemoryCache.delete(oldest);
    }
    userMemoryCache.set(user.id, { time: Date.now(), value: user });
  }

  // The user record as it is stored right now. getUser() may answer from the
  // memo or the KV copy; saving a changed copy of an outdated record undid
  // what another isolate or the API worker had stored in the meantime. R2
  // reads are strongly consistent, so changes start from here.
  async function getStoredUser(env, userId) {
    const object = await env.MEMBERS_BUCKET.get(`users/${userId}.json`);
    return object ? await object.json() : null;
  }

  // justRead: the caller has read this record from R2 a moment ago (the
  // scheduled job, which has a budget of requests per run).
  async function saveUser(env, user, { justRead = false } = {}) {
    // Custom servers belong to the API worker, nothing here changes them:
    // keep the stored list (also when it was emptied), not our copy of it.
    const stored = justRead ? null : await getStoredUser(env, user.id);
    if (stored) {
      if (stored.custom_servers === undefined) delete user.custom_servers;
      else user.custom_servers = stored.custom_servers;
    }

    // Compact JSON — pretty-printing doubled the stored size for no benefit
    const serialized = JSON.stringify(user);
    await env.MEMBERS_BUCKET.put(
        `users/${user.id}.json`,
        serialized,
        {
            httpMetadata: {
                contentType: "application/json"
            }
        }
    );

    // Update caches
    await env.MEMBERS_KV.put(`user:${user.id}`, serialized, { expirationTtl: 3600 });
    memoizeUser(user);
  }

  // Public recent-users feed — returns the most recently created users.
  // No authentication required. Only public fields are exposed:
  //   username, provider, tier, created_at, avatar
  // Used by the g4f Discord bot's live feed to announce new members.
  //
  // The feed is cached in KV (60s) and refreshed in the background so
  // callers never pay for a full R2 scan — previously every request
  // fetched up to hundreds of user objects from R2.
  const RECENT_USERS_CACHE_KEY = "recent_users_cache";
  const RECENT_USERS_CACHE_TTL = 60; // seconds
  // Newest-first index of recently created users, maintained on registration
  // so the feed never needs a full R2 scan to see new members.
  const RECENT_USERS_INDEX_KEY = "recent_users_index";
  const RECENT_USERS_INDEX_MAX = 100;

  // Newest-first index of tier upgrades, maintained whenever a member moves
  // to a higher tier (scheduled age upgrade, Discord verification, Pro grant).
  const RECENT_UPGRADES_INDEX_KEY = "recent_tier_upgrades_index";
  const RECENT_UPGRADES_INDEX_MAX = 100;
  const TIER_RANK = {
    anonymous: 0,
    new: 1,
    free: 2,
    sponsor: 3,
    pro: 4,
    admin: 5
  };

  function isTierUpgrade(previousTier, tier) {
    if (!tier || previousTier === tier) return false;
    const previousRank = TIER_RANK[previousTier];
    const nextRank = TIER_RANK[tier];
    if (previousRank === undefined || nextRank === undefined) return false;
    return nextRank > previousRank;
  }

  async function readRecentUserIndex(env) {
    try {
      const cached = await env.MEMBERS_KV.get(RECENT_USERS_INDEX_KEY, { type: "json" });
      if (cached && Array.isArray(cached.users)) return cached.users;
    } catch (e) { /* rebuild below */ }
    return null;
  }

  async function pushRecentUserIndex(env, entry) {
    const existing = (await readRecentUserIndex(env)) || [];
    const merged = [
      entry,
      ...existing.filter(u => u && u.id !== entry.id)
    ].slice(0, RECENT_USERS_INDEX_MAX);
    // Keep newest-first even if registrations arrive out of order
    merged.sort((a, b) => {
      const ta = a && a.created_at ? new Date(a.created_at).getTime() : 0;
      const tb = b && b.created_at ? new Date(b.created_at).getTime() : 0;
      return tb - ta;
    });
    await env.MEMBERS_KV.put(RECENT_USERS_INDEX_KEY, JSON.stringify({ users: merged }), {
      expirationTtl: 30 * 24 * 60 * 60
    });
  }

  async function readRecentUpgradeIndex(env) {
    try {
      const cached = await env.MEMBERS_KV.get(RECENT_UPGRADES_INDEX_KEY, { type: "json" });
      if (cached && Array.isArray(cached.upgrades)) return cached.upgrades;
    } catch (e) { /* no index yet */ }
    return [];
  }

  /**
   * Record one or more tier upgrades in the public recent-upgrades feed.
   *
   * The index is read and written once per batch so scheduled tier updates
   * stay within Cloudflare's per-invocation request budget.
   */
  async function recordTierUpgrades(env, upgrades) {
    if (!env.MEMBERS_KV || !Array.isArray(upgrades) || !upgrades.length) return;
    const entries = [];
    for (const upgrade of upgrades) {
      if (!upgrade || !upgrade.user || !isTierUpgrade(upgrade.previousTier, upgrade.tier)) {
        continue;
      }
      const user = upgrade.user;
      const upgradedAt = upgrade.upgraded_at || new Date().toISOString();
      const entry = {
        event_id: `${user.id}:${upgradedAt}`,
        user_id: user.id,
        username: user.username || null,
        provider: user.provider || null,
        previous_tier: upgrade.previousTier || null,
        tier: upgrade.tier,
        upgraded_at: upgradedAt,
        avatar: user.avatar || null
      };
      if (upgrade.source) entry.source = upgrade.source;
      entries.push(entry);
    }
    if (!entries.length) return;

    try {
      const existing = await readRecentUpgradeIndex(env);
      const eventIds = new Set(entries.map((entry) => entry.event_id));
      const merged = [
        ...entries,
        ...existing.filter((entry) => entry && !eventIds.has(entry.event_id))
      ].slice(0, RECENT_UPGRADES_INDEX_MAX);
      merged.sort((a, b) => {
        const ta = a && a.upgraded_at ? new Date(a.upgraded_at).getTime() : 0;
        const tb = b && b.upgraded_at ? new Date(b.upgraded_at).getTime() : 0;
        return tb - ta;
      });
      await env.MEMBERS_KV.put(
        RECENT_UPGRADES_INDEX_KEY,
        JSON.stringify({ upgrades: merged }),
        { expirationTtl: 30 * 24 * 60 * 60 }
      );
    } catch (e) {
      console.error("Failed to record tier upgrade:", e);
    }
  }

  async function recordTierUpgrade(env, user, previousTier, tier, metadata = {}) {
    await recordTierUpgrades(env, [{
      user,
      previousTier,
      tier,
      upgraded_at: metadata.upgraded_at,
      source: metadata.source
    }]);
  }

  async function refreshRecentUsersCache(env, limit) {
    const users = [];
    // R2 lists keys in ascending order and user ids are timestamp-prefixed
    // ("u_<ms-base36><random>"), so the newest users sit at the END of the
    // listing. Paginate to the end (keeping a rolling window of the last
    // keys) and read newest-first — reading only the first page returned
    // the oldest accounts, which froze the feed on stale users.
    const keys = [];
    let listResult = null;
    let cursor;
    let pages = 0;
    do {
      listResult = await env.MEMBERS_BUCKET.list({ prefix: "users/", limit: 200, cursor });
      for (const object of listResult.objects) {
        if (!object.key.endsWith('.json')) continue;
        keys.push(object.key);
        if (keys.length > limit * 4) keys.shift();
      }
      cursor = listResult.truncated ? listResult.cursor : undefined;
      pages++;
    } while (cursor && pages < 100);

    for (let i = keys.length - 1; i >= 0 && users.length < limit; i--) {
      try {
        const userObject = await env.MEMBERS_BUCKET.get(keys[i]);
        if (!userObject) continue;
        const user = await userObject.json();
        users.push({
          id: user.id,
          username: user.username,
          provider: user.provider,
          tier: user.tier,
          created_at: user.created_at,
          avatar: user.avatar || null
        });
      } catch (e) {
        // skip malformed entries
      }
    }

    users.sort((a, b) => {
      const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
      const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
      return tb - ta;
    });
    return users.slice(0, limit);
  }

  async function handleGetRecentUsers(request, env) {
    const url = new URL(request.url);
    const limit = Math.min(parseInt(url.searchParams.get("limit") || "20", 10) || 20, 100);

    if (!env.MEMBERS_BUCKET) {
      return jsonResponse({ users: [] }, 200, getCorsHeaders(request));
    }

    // Serve from the KV cache when fresh
    try {
      const cached = await env.MEMBERS_KV.get(RECENT_USERS_CACHE_KEY, { type: "json" });
      if (cached && Array.isArray(cached.users)) {
        return jsonResponse({ users: cached.users.slice(0, limit) }, 200, {
          "Cache-Control": "public, max-age=60",
          ...getCorsHeaders(request)
        });
      }
    } catch (e) { /* fall through to rebuild */ }

    // Prefer the registration-time index (newest first, maintained on
    // every new signup); fall back to a full R2 scan when missing.
    const indexed = await readRecentUserIndex(env);
    if (indexed && indexed.length) {
      // The copy serves every limit, so it holds the whole index.
      await env.MEMBERS_KV.put(RECENT_USERS_CACHE_KEY, JSON.stringify({ users: indexed }), {
        expirationTtl: RECENT_USERS_CACHE_TTL
      });
      return jsonResponse({ users: indexed.slice(0, limit) }, 200, {
        "Cache-Control": "public, max-age=60",
        ...getCorsHeaders(request)
      });
    }

    // Rebuild synchronously on cache miss, then cache for next time
    const users = await refreshRecentUsersCache(env, Math.max(limit, 20));
    await env.MEMBERS_KV.put(RECENT_USERS_CACHE_KEY, JSON.stringify({ users }), {
      expirationTtl: RECENT_USERS_CACHE_TTL
    });

    return jsonResponse({ users: users.slice(0, limit) }, 200, {
      "Cache-Control": "public, max-age=60",
      ...getCorsHeaders(request)
    });
  }

  async function handleGetRecentTierUpgrades(request, env) {
    const url = new URL(request.url);
    const limit = Math.min(parseInt(url.searchParams.get("limit") || "20", 10) || 20, 100);

    if (!env.MEMBERS_KV) {
      return jsonResponse({ upgrades: [] }, 200, getCorsHeaders(request));
    }

    const upgrades = await readRecentUpgradeIndex(env);
    return jsonResponse({ upgrades: upgrades.slice(0, limit) }, 200, {
      "Cache-Control": "public, max-age=30",
      ...getCorsHeaders(request)
    });
  }

  async function handleGetUser(request, env) {
    const user = await authenticateRequest(request, env);
    if (!user) {
        return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
    }
  
    // Remove sensitive data before returning
    const safeUser = getSafeUser(user);
  
    return jsonResponse({ user: safeUser }, 200, getCorsHeaders(request));
  }
  
  async function handleUpdateUser(request, env) {
    const user = await authenticateRequest(request, env);
    if (!user) {
        return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
    }
  
    if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405, getCorsHeaders(request));
    }
  
    let body;
    try {
        body = await request.json();
    } catch (e) {
        return jsonResponse({ error: "Invalid JSON body" }, 400, getCorsHeaders(request));
    }
    const allowedFields = ["name", "email"];

    for (const field of allowedFields) {
        if (body[field] !== undefined) {
            user[field] = body[field];
        }
    }

    user.updated_at = new Date().toISOString();
    await saveUser(env, user);
  
    return jsonResponse({ user: getSafeUser(user), message: "User updated successfully" }, 200, getCorsHeaders(request));
  }
  
  async function handleDeleteUser(request, env) {
    const user = await authenticateRequest(request, env);
    if (!user) {
        return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
    }
  
    if (request.method !== "POST" && request.method !== "DELETE") {
        return jsonResponse({ error: "Method not allowed" }, 405, getCorsHeaders(request));
    }
  
    // Parse body to check for immediate flag (admin override) or confirm flag
    let body = {};
    try {
        body = await request.json();
    } catch {
        // No body or invalid JSON — default to scheduled deletion
    }
  
    // Schedule deletion with a 24-hour grace period so the user can cancel
    const now = new Date();
    const deletionAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    user.scheduled_deletion = deletionAt.toISOString();
    user.updated_at = now.toISOString();
    await saveUser(env, user);
  
    return jsonResponse({
        message: "Account deletion scheduled. You have 24 hours to cancel.",
        scheduled_deletion: user.scheduled_deletion,
        can_cancel_until: user.scheduled_deletion
    }, 200, getCorsHeaders(request));
  }
  
  /**
   * POST /members/api/user/delete/cancel
   * Cancel a previously scheduled account deletion.
   */
  async function handleCancelDeleteUser(request, env) {
    const user = await authenticateRequest(request, env);
    if (!user) {
        return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
    }
  
    if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405, getCorsHeaders(request));
    }
  
    if (!user.scheduled_deletion) {
        return jsonResponse({ error: "No scheduled deletion to cancel" }, 400, getCorsHeaders(request));
    }
  
    delete user.scheduled_deletion;
    user.updated_at = new Date().toISOString();
    await saveUser(env, user);
  
    return jsonResponse({ message: "Account deletion cancelled" }, 200, getCorsHeaders(request));
  }
  
  // Users without any login or API key activity for this many days are
  // considered unused and removed by the scheduled handler
  const UNUSED_USER_DAYS = 90;

  /**
   * Check whether a user is unused: no login and no API key usage within
   * UNUSED_USER_DAYS. Admin accounts are never considered unused.
   */
  function isUserUnused(user) {
    const adminList = ADMIN_USERS[user.provider] || [];
    if (adminList.includes(user.username)) return false;

    let lastActive = user.last_login || user.created_at;
    for (const keyData of user.api_keys || []) {
        if (keyData.last_used && keyData.last_used > lastActive) {
            lastActive = keyData.last_used;
        }
    }
    if (!lastActive) return false;

    return (Date.now() - new Date(lastActive).getTime()) > UNUSED_USER_DAYS * 24 * 60 * 60 * 1000;
  }

  /**
   * Actually perform the deletion of a user. Called by the scheduled handler
   * once the grace period has elapsed, or by handleDeleteUser for immediate
   * admin overrides.
   */
  async function performUserDeletion(env, user) {
    // Delete user data
    await env.MEMBERS_BUCKET.delete(`users/${user.id}.json`);
    await env.MEMBERS_KV.delete(`user:${user.id}`);

    // Delete lookup indexes (username and stable provider id)
    for (const key of userLookupKeys(user.provider, user.username, getUserProviderId(user))) {
        await env.MEMBERS_KV.delete(key);
    }
  
    // Delete lookups for any linked providers
    const linkedProviders = ["github", "discord", "huggingface", "airforce", "pollinations"];
    for (const provider of linkedProviders) {
        if (user[provider]) {
            const linked = user[provider];
            if (provider === "discord") {
                await unregisterDiscordAccount(env, user.id, {
                    id: linked.id || linked.discord_id || getUserProviderId({ ...linked, provider }),
                    username: linked.username
                });
            } else {
                for (const key of userLookupKeys(provider, linked.username, getUserProviderId({
                    ...linked,
                    provider
                }))) {
                    await env.MEMBERS_KV.delete(key);
                }
            }
        }
    }
    // A Discord login is the main provider, not a linked one.
    if (user.provider === "discord") {
        await unregisterDiscordAccount(env, user.id, {
            id: getUserProviderId(user) || user.discord_id,
            username: user.username
        });
    }
  
    // Delete all API keys
    for (const keyData of user.api_keys || []) {
        await deleteApiKeyLookup(env, keyData.key_hash);
    }

    // Delete passkey login indexes; without these a deleted credential could
    // still resolve to this (now removed) account.
    for (const passkey of user.passkeys || []) {
        await env.MEMBERS_KV.delete(passkeyCredentialKey(passkey.id));
    }

    // Delete all sessions for this user (tracked via user_sessions index)
    const sessionsKey = `user_sessions:${user.id}`;
    const sessionsList = await env.MEMBERS_KV.get(sessionsKey);
    if (sessionsList) {
        const sessionTokens = JSON.parse(sessionsList);
        for (const token of sessionTokens) {
            await env.MEMBERS_KV.delete(`session:${token}`);
        }
    }
    await env.MEMBERS_KV.delete(sessionsKey);
  }
  
  /**
   * POST /members/api/user/unlink
   * Remove the link to a secondary provider while keeping the main provider.
   * Body: { "provider": "<github|discord|huggingface|airforce|pollinations>" }
   */
  async function handleUnlinkProvider(request, env) {
    const user = await authenticateRequest(request, env);
    if (!user) {
        return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
    }
  
    if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405, getCorsHeaders(request));
    }
  
    let body;
    try {
        body = await request.json();
    } catch {
        return jsonResponse({ error: "Invalid JSON body" }, 400, getCorsHeaders(request));
    }
  
    const provider = body.provider;
    if (!provider) {
        return jsonResponse({ error: "Missing required field: provider" }, 400, getCorsHeaders(request));
    }
  
    // The main provider cannot be unlinked
    if (provider === user.provider) {
        return jsonResponse({ error: "Cannot unlink the main provider. Set a different main provider first." }, 400, getCorsHeaders(request));
    }
  
    if (!user[provider]) {
        return jsonResponse({ error: `Provider ${provider} is not linked to your account` }, 400, getCorsHeaders(request));
    }
  
    // Remove the provider link and its lookup indexes. Discord can be shared,
    // so only release its lookup keys when no other account still uses it.
    const linkedData = user[provider];
    if (linkedData) {
        if (provider === "discord") {
            await unregisterDiscordAccount(env, user.id, {
                id: linkedData.id || linkedData.discord_id || getUserProviderId({ ...linkedData, provider }),
                username: linkedData.username
            });
        } else {
            const linkedIdentity = { ...linkedData, provider };
            for (const key of userLookupKeys(
                provider,
                linkedData.username,
                getUserProviderId(linkedIdentity)
            )) {
                await env.MEMBERS_KV.delete(key);
            }
        }
    }
    delete user[provider];
    user.updated_at = new Date().toISOString();
    await saveUser(env, user);
  
    const safeUser = getSafeUser(user);
    return jsonResponse({ user: safeUser, message: `Provider ${provider} unlinked successfully` }, 200, getCorsHeaders(request));
  }

  /**
   * Handle POST /members/api/anonymous/upgrade
   * Upgrade anonymous tier based on username (calculates hash) or direct hash value
   * Body: { "username": "user_name" } OR { "hash": "hash_value" }
   */
  async function handleAnonymousTierUpgrade(pathname, request, env) {
    let hashValue;
    let username;
    if (request.method === "POST") {
        let body;
        try {
            body = await request.json();
        } catch (e) {
            return jsonResponse({ error: "Invalid JSON body" }, 400, getCorsHeaders(request));
        }
        
        hashValue = body.hash;

        // If username provided, calculate hash from it
        if (body.username && !hashValue) {
            hashValue = await calculateHashFromUsername(body.username);
        }
        
        if (!hashValue) {
            return jsonResponse({ error: "Missing required field: username or hash" }, 400, getCorsHeaders(request));
        }
    } else {
        username = pathname.split("/").pop();
        hashValue = await calculateHashFromUsername(username);
    }
    
    // Return tier information and limits
    const upgradedTier = 'anonymous';
    const tierLimits = USER_TIER_LIMITS[upgradedTier];
    const tierInfo = {
        hash: hashValue,
        tier: upgradedTier,
        limits: tierLimits,
    };
    
    return jsonResponse(tierInfo, 200, getCorsHeaders(request));
  }
  
  // ============================================
  // API Key Management
  // ============================================
  
  async function handleListApiKeys(request, env) {
    const user = await authenticateRequest(request, env);
    if (!user) {
        return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
    }
  
    // Return API keys without the actual key values (only metadata)
    const keys = (user.api_keys || []).map(k => ({
        id: k.id,
        name: k.name,
        prefix: k.prefix,
        created_at: k.created_at,
        last_used: k.last_used,
        expires_at: k.expires_at,
        usage: k.usage
    }));
  
    return jsonResponse({ api_keys: keys }, 200, getCorsHeaders(request));
  }
  
  const MAX_API_KEY_DAYS = 3650;

  async function handleGenerateApiKey(request, env, ctx) {
    const user = await authenticateRequest(request, env);
    if (!user) {
        return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
    }
  
    if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405, getCorsHeaders(request));
    }
  
    // Before a key is revoked for the new one.
    const body = await request.json().catch(() => null) || {};
    const expiresDays = body.expires_days || 90;
    if (!(expiresDays >= 1 && expiresDays <= MAX_API_KEY_DAYS)) {
        return jsonResponse({ error: `expires_days must be between 1 and ${MAX_API_KEY_DAYS}` }, 400, getCorsHeaders(request));
    }

    const tierLimits = USER_TIERS[user.tier] || USER_TIERS.new;
    let revokedKey = null;
  
    // Automatically revoke oldest API key if at limit
    if ((user.api_keys || []).length >= tierLimits.api_keys) {
        // Sort by created_at and revoke the oldest key
        const sortedKeys = [...(user.api_keys || [])].sort(
            (a, b) => new Date(a.created_at) - new Date(b.created_at)
        );
        const oldestKey = sortedKeys[0];
  
        if (oldestKey) {
            // Remove from KV lookup
            await deleteApiKeyLookup(env, oldestKey.key_hash);
  
            // Remove from user's keys
            const keyIndex = user.api_keys.findIndex(k => k.id === oldestKey.id);
            if (keyIndex !== -1) {
                user.api_keys.splice(keyIndex, 1);
            }
  
            // Archive in R2 for audit trail
            await env.MEMBERS_BUCKET.put(
                `api_keys/${user.id}/${oldestKey.id}_revoked.json`,
                JSON.stringify({
                    ...oldestKey,
                    revoked_at: new Date().toISOString(),
                    revoked_reason: "auto_revoked_on_new_key_generation"
                }, null, 2),
                {
                    httpMetadata: { contentType: "application/json" }
                }
            );
  
            revokedKey = {
                id: oldestKey.id,
                name: oldestKey.name,
                prefix: oldestKey.prefix
            };
        }
    }
  
    const keyName = body.name || `API Key ${(user.api_keys || []).length + 1}`;
  
    // Generate unique API key
    const apiKey = await generateApiKey(env, user.id);
    const keyHash = await hashApiKey(apiKey);
    const keyPrefix = apiKey.substring(0, 8);
    const expirationTtl = Math.round(expiresDays * 24 * 60 * 60);
    const expires = Date.now() + expirationTtl * 1000;
  
    const keyData = {
        id: generateKeyId(),
        name: keyName,
        key_hash: keyHash,
        prefix: keyPrefix,
        user_id: user.id,
        created_at: new Date().toISOString(),
        expires_at: new Date(expires).toISOString(),
        last_used: null,
        usage: {
            requests: 0,
            tokens: 0
        }
    };
  
    // Store API key mapping in KV for fast lookup
    await env.MEMBERS_KV.put(`api_key:${keyHash}`, JSON.stringify({
        user_id: user.id,
        key_id: keyData.id,
        tier: user.tier,
        username: user.username,
        expires_at: keyData.expires_at,
        expires: Math.floor(expires / 1000)
    }), { expirationTtl: expirationTtl });
  
    // Add to user's API keys
    user.api_keys = user.api_keys || [];
    user.api_keys.push(keyData);
    user.updated_at = new Date().toISOString();
    await saveUser(env, user);
  
    // Store API key in R2 for auditing
    await env.MEMBERS_BUCKET.put(
        `api_keys/${user.id}/${keyData.id}.json`,
        JSON.stringify({
            ...keyData,
            user_id: user.id,
            user_email: user.email
        }, null, 2),
        {
            httpMetadata: { contentType: "application/json" }
        }
    );
  
    const response = {
        message: "API key generated successfully",
        api_key: apiKey,
        key_data: {
            id: keyData.id,
            name: keyData.name,
            prefix: keyPrefix,
            created_at: keyData.created_at,
            expires_at: keyData.expires_at
        },
        expires: Math.floor(expires / 1000),
        warning: "Save this API key now. You won't be able to see it again!"
    };
  
    if (revokedKey) {
        response.revoked_key = revokedKey;
        response.message = "API key generated successfully. Old key was automatically revoked.";
    }
  
    return jsonResponse(response, 200, getCorsHeaders(request));
  }
  
  async function handleRevokeApiKey(request, env) {
    const user = await authenticateRequest(request, env);
    if (!user) {
        return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
    }
  
    if (request.method !== "POST" && request.method !== "DELETE") {
        return jsonResponse({ error: "Method not allowed" }, 405, getCorsHeaders(request));
    }
  
const body = await request.json().catch(() => ({}));
    const keyId = body.key_id;
  
    if (!keyId) {
        return jsonResponse({ error: "key_id is required" }, 400, getCorsHeaders(request));
    }
  
    const keyIndex = (user.api_keys || []).findIndex(k => k.id === keyId);
    if (keyIndex === -1) {
        return jsonResponse({ error: "API key not found" }, 404, getCorsHeaders(request));
    }
  
    const keyData = user.api_keys[keyIndex];
  
    // Remove from KV lookup
    await deleteApiKeyLookup(env, keyData.key_hash);
  
    // Remove from user's keys
    user.api_keys.splice(keyIndex, 1);
    user.updated_at = new Date().toISOString();
    await saveUser(env, user);
  
    // Archive in R2 (don't delete for audit trail)
    await env.MEMBERS_BUCKET.put(
      `api_keys/${user.id}/${keyData.id}_revoked.json`,
      JSON.stringify({
        ...keyData,
        revoked_at: new Date().toISOString()
      }, null, 2),
      { httpMetadata: { contentType: "application/json" } }
    );
  
    return jsonResponse({ message: "API key revoked successfully" }, 200, getCorsHeaders(request));
  }

  /**
   * Handle GET/POST /members/api/keys/revoke-by-key
   * GET: Returns an HTML form to input the API key string
   * POST: Accepts the API key string, hashes it, looks up the owner, and revokes it
   */
  async function handleRevokeApiKeyByKey(request, env) {
    if (request.method === "GET") {
      return new Response(REVOKE_BY_KEY_HTML, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          ...getCorsHeaders(request)
        }
      });
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405, getCorsHeaders(request));
    }

    let apiKey;
    const contentType = request.headers.get("Content-Type") || "";

    if (contentType.includes("application/json")) {
      const body = await request.json();
      apiKey = body.api_key;
    } else {
      // Parse form-encoded body
      const formData = await request.formData();
      apiKey = formData.get("api_key");
    }

    if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
      return new Response(REVOKE_BY_KEY_RESULT_HTML("error", "No API key provided"), {
        status: 400,
        headers: { "Content-Type": "text/html; charset=utf-8", ...getCorsHeaders(request) }
      });
    }

    apiKey = apiKey.trim();
    const keyHash = await hashApiKey(apiKey);
    const keyDataStr = await getAuthKv(env, `api_key:${keyHash}`);

    if (!keyDataStr) {
      return new Response(REVOKE_BY_KEY_RESULT_HTML("error", "Invalid API key — not found in system"), {
        status: 404,
        headers: { "Content-Type": "text/html; charset=utf-8", ...getCorsHeaders(request) }
      });
    }

    const { user_id, key_id } = JSON.parse(keyDataStr);
    const user = await getStoredUser(env, user_id);

    if (!user) {
      return new Response(REVOKE_BY_KEY_RESULT_HTML("error", "User associated with this key no longer exists"), {
        status: 404,
        headers: { "Content-Type": "text/html; charset=utf-8", ...getCorsHeaders(request) }
      });
    }

    // Find the key in user's api_keys
    const keyIndex = (user.api_keys || []).findIndex(k => k.id === key_id);
    if (keyIndex === -1) {
      // Key mapping exists but not in user's list — clean up the orphaned mapping
      await deleteApiKeyLookup(env, keyHash);
      return new Response(REVOKE_BY_KEY_RESULT_HTML("error", "API key mapping was orphaned — cleaned up"), {
        status: 404,
        headers: { "Content-Type": "text/html; charset=utf-8", ...getCorsHeaders(request) }
      });
    }

    const keyData = user.api_keys[keyIndex];

    // Remove from KV lookup
    await deleteApiKeyLookup(env, keyHash);

    // Remove from user's keys
    user.api_keys.splice(keyIndex, 1);
    user.updated_at = new Date().toISOString();
    await saveUser(env, user);

    // Archive in R2 for audit trail
    await env.MEMBERS_BUCKET.put(
      `api_keys/${user.id}/${keyData.id}_revoked.json`,
      JSON.stringify({
        ...keyData,
        revoked_at: new Date().toISOString(),
        revoked_reason: "revoked_by_key_value"
      }, null, 2),
      { httpMetadata: { contentType: "application/json" } }
    );

    return new Response(
      REVOKE_BY_KEY_RESULT_HTML("success", `API key "${keyData.name}" (prefix: ${keyData.prefix}…) revoked successfully for user ${user.username}`),
      {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8", ...getCorsHeaders(request) }
      }
    );
  }

  async function handleValidateApiKey(request, env) {
    const apiKey = request.headers.get("X-API-Key") || 
                   request.headers.get("Authorization")?.replace("Bearer ", "");
  
    if (!apiKey) {
        return jsonResponse({ valid: false, error: "No API key provided" }, 401, getCorsHeaders(request));
    }
  
    const keyHash = await hashApiKey(apiKey);
    const keyData = await getAuthKv(env, `api_key:${keyHash}`);
  
    if (!keyData) {
        return jsonResponse({ valid: false, error: "Invalid API key" }, 401, getCorsHeaders(request));
    }
  
    const { user_id, key_id, expires } = JSON.parse(keyData);
    const user = await getUser(env, user_id);
  
    if (!user) {
        return jsonResponse({ valid: false, error: "User not found" }, 401, getCorsHeaders(request));
    }
  
    // Update last_used timestamp — throttled to one write per hour per key
    // to avoid an R2+KV write on every validation call
    const isUnusedForAnHour = (key) => key &&
        Date.now() - (key.last_used ? new Date(key.last_used).getTime() : 0) > 60 * 60 * 1000;
    if (isUnusedForAnHour((user.api_keys || []).find(k => k.id === key_id))) {
        const stored = await getStoredUser(env, user_id);
        const key = stored && (stored.api_keys || []).find(k => k.id === key_id);
        if (isUnusedForAnHour(key)) {
            key.last_used = new Date().toISOString();
            await saveUser(env, stored);
        }
    }
  
    return jsonResponse({
        valid: true,
        user_id: user.id,
        tier: user.tier,
        username: user.username,
        limits: USER_TIERS[user.tier] || USER_TIERS.new,
        expires
    }, 200, getCorsHeaders(request));
  }
  
  // ============================================
  // Usage Tracking
  // ============================================
  
  async function handleGetUsage(request, env) {
    const user = await authenticateRequest(request, env);
    if (!user) {
        return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
    }
  
    // Initialize usage if not present
    if (!user.usage) {
        user.usage = {
            requests_today: 0,
            tokens_today: 0,
            total_requests: 0,
            total_tokens: 0,
            last_reset: new Date().toISOString()
        };
    }
  
    const now = Date.now();
    let requestsToday = 0;
    let tokensToday = 0;
  
    // Get actual usage from rate limit counters in KV
    if (env.MEMBERS_KV) {
        const dayKey = `rate_limit:${user.id}:day`;
        const dayData = await env.MEMBERS_KV.get(dayKey);
        if (dayData) {
            const data = JSON.parse(dayData);
            // Check if it's still within the day window
            if (now - data.timestamp < RATE_LIMITS.windows.day) {
                requestsToday = data.requests || 0;
                tokensToday = data.tokens || 0;
            }
        }
    }
  
    const tierLimits = USER_TIERS[user.tier] || USER_TIERS.new;
  
    return jsonResponse({
        usage: {
            requests_today: requestsToday,
            tokens_today: tokensToday,
            total_requests: user.usage.total_requests || 0,
            total_tokens: user.usage.total_tokens || 0
        },
        limits: {
            requests_per_day: tierLimits.requests_per_day,
            tokens_per_day: tierLimits.tokens_per_day
        },
        remaining: {
            requests: Math.max(0, tierLimits.requests_per_day - requestsToday),
            tokens: Math.max(0, tierLimits.tokens_per_day - tokensToday)
        }
    }, 200, getCorsHeaders(request));
  }
  
  async function handleGetUsageHistory(request, env) {
    const user = await authenticateRequest(request, env);
    if (!user) {
        return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
    }
  
    const url = new URL(request.url);
    const days = Math.min(parseInt(url.searchParams.get("days"), 10) || 7, 90);
    
    const history = [];
    const now = new Date();
  
    // Read all days in parallel — sequential gets added ~days × R2 latency
    const dateKeys = [];
    for (let i = 0; i < days; i++) {
        const date = new Date(now);
        date.setUTCDate(date.getUTCDate() - i);
        dateKeys.push(date.toISOString().split("T")[0]);
    }

    const results = await Promise.all(dateKeys.map(async (dateKey) => {
        try {
            const usageData = await env.MEMBERS_BUCKET.get(`usage/${user.id}/${dateKey}.json`);
            if (usageData) {
                return await usageData.json();
            }
        } catch (e) { /* fall through to empty entry */ }
        return { date: dateKey, requests: 0, tokens: 0 };
    }));
    history.push(...results);

    return jsonResponse({ history }, 200, getCorsHeaders(request));
  }

  async function handleTrackUsage(request, env, ctx) {
    if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405, getCorsHeaders(request));
    }
  
    const apiKey = request.headers.get("X-API-Key") ||
                   request.headers.get("Authorization")?.replace("Bearer ", "");
  
    if (!apiKey) {
        return jsonResponse({ error: "No API key provided" }, 401, getCorsHeaders(request));
    }
  
    const keyHash = await hashApiKey(apiKey);
    const keyDataStr = await getAuthKv(env, `api_key:${keyHash}`);
  
    if (!keyDataStr) {
        return jsonResponse({ error: "Invalid API key" }, 401, getCorsHeaders(request));
    }
  
    const { user_id, key_id } = JSON.parse(keyDataStr);
    const user = await getStoredUser(env, user_id);
  
    if (!user) {
        return jsonResponse({ error: "User not found" }, 404, getCorsHeaders(request));
    }
  
    const body = await request.json().catch(() => ({}));
    const { requests = 1, tokens = 0, provider = null, model = null, username = null } = body;

    // Guard against legacy user records missing these fields
    if (!user.usage) {
        user.usage = { requests_today: 0, tokens_today: 0, total_requests: 0, total_tokens: 0, last_reset: new Date().toISOString() };
    }
    user.api_keys = user.api_keys || [];

    // Update user usage
    user.usage.requests_today += requests;
    user.usage.tokens_today += tokens;
    user.usage.total_requests += requests;
    user.usage.total_tokens += tokens;
  
    // Update API key usage
    const keyIndex = user.api_keys.findIndex(k => k.id === key_id);
    if (keyIndex !== -1) {
        user.api_keys[keyIndex].usage.requests += requests;
        user.api_keys[keyIndex].usage.tokens += tokens;
        user.api_keys[keyIndex].last_used = new Date().toISOString();
    }
  
    await saveUser(env, user);
  
    // Store daily usage in R2 for history (async)
    const dateKey = new Date().toISOString().split("T")[0];
    ctx.waitUntil(updateDailyUsage(env, user.id, dateKey, requests, tokens, provider, model));
  
    return jsonResponse({ success: true }, 200, getCorsHeaders(request));
  }
  
  async function updateDailyUsage(env, userId, dateKey, requests, tokens, provider, model) {
    const usagePath = `usage/${userId}/${dateKey}.json`;
    const existing = await env.MEMBERS_BUCKET.get(usagePath);
    
    let usageData;
    if (existing) {
        usageData = await existing.json();
    } else {
        usageData = {
            date: dateKey,
            requests: 0,
            tokens: 0,
            providers: {},
            models: {}
        };
    }
  
    usageData.requests += requests;
    usageData.tokens += tokens;
  
    if (provider) {
        usageData.providers[provider] = (usageData.providers[provider] || 0) + requests;
    }
    if (model) {
        usageData.models[model] = (usageData.models[model] || 0) + requests;
    }
  
    await env.MEMBERS_BUCKET.put(usagePath, JSON.stringify(usageData, null, 2), {
        httpMetadata: { contentType: "application/json" }
    });
  }
  
  // ============================================
  // WebAuthn / Passkeys
  // ============================================

  function getWebAuthnConfig(env) {
    const rpId = String(env.WEBAUTHN_RP_ID || DEFAULT_WEBAUTHN_RP_ID).trim();
    const rpName = String(env.WEBAUTHN_RP_NAME || DEFAULT_WEBAUTHN_RP_NAME).trim();
    const origins = String(env.WEBAUTHN_ORIGINS || DEFAULT_WEBAUTHN_ORIGINS)
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    return { rpId, rpName, origins };
  }

  function isAllowedWebAuthnOrigin(origin, config) {
    if (!origin || !config.origins.includes(origin)) return false;
    try {
      const parsed = new URL(origin);
      if (parsed.origin !== origin) return false;
      if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && parsed.hostname === "localhost")) {
        return false;
      }
      return parsed.hostname === config.rpId || parsed.hostname.endsWith("." + config.rpId);
    } catch (e) {
      return false;
    }
  }

  function base64urlEncode(bytes) {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function base64urlDecode(value) {
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) {
      throw new Error("Invalid base64url value");
    }
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
    const binary = atob(padded);
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  }

  function normalizePasskeyCredentialId(value) {
    if (typeof value !== "string") throw new Error("Invalid credential id");
    const id = value.replace(/=+$/, "");
    if (!/^[A-Za-z0-9_-]{16,1400}$/.test(id)) throw new Error("Invalid credential id");
    return id;
  }

  function equalBytes(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    let difference = 0;
    for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
    return difference === 0;
  }

  function concatBytes(...arrays) {
    const result = new Uint8Array(arrays.reduce((total, array) => total + array.length, 0));
    let offset = 0;
    for (const array of arrays) {
      result.set(array, offset);
      offset += array.length;
    }
    return result;
  }

  async function sha256Bytes(bytes) {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  }

  function generatePasskeyToken(byteLength = 32) {
    return base64urlEncode(crypto.getRandomValues(new Uint8Array(byteLength)));
  }

  function passkeyCredentialKey(credentialId) {
    return `${PASSKEY_CREDENTIAL_PREFIX}${credentialId}`;
  }

  function passkeyChallengeKey(challengeId) {
    return `${PASSKEY_CHALLENGE_PREFIX}${challengeId}`;
  }

  async function createPasskeyChallenge(env, type, userId = null) {
    const challengeId = generatePasskeyToken(24);
    const challenge = generatePasskeyToken(32);
    await env.MEMBERS_KV.put(passkeyChallengeKey(challengeId), JSON.stringify({
      challenge,
      type,
      user_id: userId,
      created_at: new Date().toISOString()
    }), { expirationTtl: PASSKEY_CHALLENGE_TTL });
    return { challengeId, challenge, challengeBytes: base64urlDecode(challenge) };
  }

  /**
   * Challenges are single use: the KV entry is deleted before any validation
   * so a failed ceremony cannot be replayed with a corrected response.
   */
  async function consumePasskeyChallenge(env, challengeId, type, userId = null) {
    if (typeof challengeId !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(challengeId)) return null;
    const key = passkeyChallengeKey(challengeId);
    const raw = await env.MEMBERS_KV.get(key);
    await env.MEMBERS_KV.delete(key);
    invalidateAuthKv(key);
    if (!raw) return null;
    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      return null;
    }
    if (!data || data.type !== type || (userId ? data.user_id !== userId : Boolean(data.user_id))) {
      return null;
    }
    if (Date.now() - new Date(data.created_at).getTime() > PASSKEY_CHALLENGE_TTL * 1000) {
      return null;
    }
    try {
      return { challengeBytes: base64urlDecode(data.challenge) };
    } catch (e) {
      return null;
    }
  }

  function verifyPasskeyClientData(clientDataBytes, expectedChallenge, expectedType, request, config) {
    let clientData;
    try {
      clientData = JSON.parse(new TextDecoder().decode(clientDataBytes));
    } catch (e) {
      throw new Error("Invalid client data");
    }
    if (clientData.type !== expectedType) throw new Error("Unexpected WebAuthn type");
    if (clientData.crossOrigin === true) throw new Error("Cross-origin WebAuthn is not allowed");
    let challenge;
    try {
      challenge = base64urlDecode(clientData.challenge);
    } catch (e) {
      throw new Error("Invalid challenge");
    }
    if (!equalBytes(challenge, expectedChallenge)) throw new Error("Challenge mismatch");
    const requestOrigin = request.headers.get("Origin") || new URL(request.url).origin;
    if (clientData.origin !== requestOrigin || !isAllowedWebAuthnOrigin(clientData.origin, config)) {
      throw new Error("Unexpected WebAuthn origin");
    }
  }

  // Minimal definite-length CBOR decoder for attestationObject and COSE keys.
  // WebAuthn uses only definite-length maps, arrays, text and byte strings.
  function decodeCborItem(data, offset = 0) {
    if (!Number.isInteger(offset) || offset >= data.length) throw new Error("Invalid CBOR data");
    const initial = data[offset];
    const major = initial >>> 5;
    const additional = initial & 0x1f;
    let cursor = offset + 1;
    const readUnsigned = () => {
      if (additional < 24) return additional;
      const byteLength = { 24: 1, 25: 2, 26: 4, 27: 8 }[additional];
      if (!byteLength || cursor + byteLength > data.length) throw new Error("Invalid CBOR length");
      let value = 0;
      for (let i = 0; i < byteLength; i++) {
        value = value * 256 + data[cursor + i];
        if (!Number.isSafeInteger(value)) throw new Error("CBOR value too large");
      }
      cursor += byteLength;
      return value;
    };

    switch (major) {
      case 0:
        return { value: readUnsigned(), offset: cursor };
      case 1:
        return { value: -1 - readUnsigned(), offset: cursor };
      case 2: {
        const length = readUnsigned();
        if (cursor + length > data.length) throw new Error("Invalid CBOR byte string");
        return { value: data.slice(cursor, cursor + length), offset: cursor + length };
      }
      case 3: {
        const length = readUnsigned();
        if (cursor + length > data.length) throw new Error("Invalid CBOR text string");
        return { value: new TextDecoder().decode(data.slice(cursor, cursor + length)), offset: cursor + length };
      }
      case 4: {
        const count = readUnsigned();
        if (count > 256) throw new Error("CBOR array too large");
        const value = [];
        for (let i = 0; i < count; i++) {
          const item = decodeCborItem(data, cursor);
          value.push(item.value);
          cursor = item.offset;
        }
        return { value, offset: cursor };
      }
      case 5: {
        const count = readUnsigned();
        if (count > 256) throw new Error("CBOR map too large");
        const value = new Map();
        for (let i = 0; i < count; i++) {
          const key = decodeCborItem(data, cursor);
          cursor = key.offset;
          const item = decodeCborItem(data, cursor);
          cursor = item.offset;
          value.set(key.value, item.value);
        }
        return { value, offset: cursor };
      }
      case 7:
        if (additional === 20) return { value: false, offset: cursor };
        if (additional === 21) return { value: true, offset: cursor };
        if (additional === 22) return { value: null, offset: cursor };
        throw new Error("Unsupported CBOR value");
      default:
        throw new Error("Unsupported CBOR type");
    }
  }

  function decodeCborMap(bytes) {
    const decoded = decodeCborItem(bytes, 0);
    if (!(decoded.value instanceof Map) || decoded.offset !== bytes.length) {
      throw new Error("Invalid CBOR map");
    }
    return decoded.value;
  }

  function parsePasskeyAttestationObject(bytes) {
    const attestation = decodeCborMap(bytes);
    const fmt = attestation.get("fmt");
    const attStmt = attestation.get("attStmt");
    const authData = attestation.get("authData");
    // Browsers request attestation: "none" for passkeys; accepting only that
    // format avoids pretending to validate vendor attestation chains.
    if (fmt !== "none") throw new Error("Unsupported attestation format");
    if (!(attStmt instanceof Map) || attStmt.size !== 0) throw new Error("Attestation statements are not supported");
    if (!(authData instanceof Uint8Array)) throw new Error("Missing authenticator data");
    return authData;
  }

  function coseKeyToJwk(bytes) {
    const key = decodeCborMap(bytes);
    // ES256 (P-256) is the algorithm used by platform passkeys and is the
    // only one requested in pubKeyCredParams.
    if (key.get(1) !== 2 || key.get(3) !== -7 || key.get(-1) !== 1) {
      throw new Error("Unsupported public key algorithm");
    }
    const x = key.get(-2);
    const y = key.get(-3);
    if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) {
      throw new Error("Invalid EC public key");
    }
    return { kty: "EC", crv: "P-256", x: base64urlEncode(x), y: base64urlEncode(y) };
  }

  function parsePasskeyAuthenticatorData(authData, expectAttestedCredential) {
    if (!(authData instanceof Uint8Array) || authData.length < 37) {
      throw new Error("Invalid authenticator data");
    }
    const flags = authData[32];
    // UP (user presence) and UV (user verification) are required because the
    // ceremonies request userVerification: "required".
    if (!(flags & 0x01) || !(flags & 0x04)) throw new Error("User verification is required");
    const attested = Boolean(flags & 0x40);
    if (attested !== expectAttestedCredential) throw new Error("Unexpected authenticator data");
    const signCount = (
        (authData[33] << 24) | (authData[34] << 16) | (authData[35] << 8) | authData[36]
    ) >>> 0;
    const parsed = {
      rpIdHash: authData.slice(0, 32),
      flags,
      signCount,
      credentialId: null,
      publicKey: null
    };
    if (!attested) return parsed;

    if (authData.length < 55) throw new Error("Incomplete attested credential data");
    // authData: 32-byte rpIdHash + flags + 4-byte counter + 16-byte AAGUID
    // + 2-byte credential id length + credential id + COSE public key.
    const credentialLength = (authData[53] << 8) | authData[54];
    const start = 55;
    if (credentialLength < 16 || start + credentialLength >= authData.length) {
      throw new Error("Invalid credential id length");
    }
    parsed.credentialId = base64urlEncode(authData.slice(start, start + credentialLength));
    parsed.publicKey = coseKeyToJwk(authData.slice(start + credentialLength));
    return parsed;
  }

  // WebAuthn ECDSA signatures are DER-encoded; WebCrypto expects r || s.
  function derSignatureToRaw(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 8 || bytes[0] !== 0x30) {
      throw new Error("Invalid signature encoding");
    }
    let cursor = 1;
    let totalLength = bytes[cursor++];
    if (totalLength & 0x80) {
      const extraBytes = totalLength & 0x7f;
      if (extraBytes !== 1 || cursor + extraBytes > bytes.length) throw new Error("Unsupported signature length");
      totalLength = bytes[cursor++];
    }
    if (cursor + totalLength !== bytes.length) throw new Error("Invalid signature length");
    const readComponent = () => {
      if (bytes[cursor++] !== 0x02) throw new Error("Invalid signature component");
      const length = bytes[cursor++];
      if (!length || cursor + length > bytes.length) throw new Error("Invalid signature component");
      let value = bytes.slice(cursor, cursor + length);
      cursor += length;
      while (value.length > 1 && value[0] === 0) value = value.slice(1);
      if (value.length > 32) throw new Error("Invalid signature component");
      const padded = new Uint8Array(32);
      padded.set(value, 32 - value.length);
      return padded;
    };
    return concatBytes(readComponent(), readComponent());
  }

  function readPasskeyCredential(body, registration) {
    if (!body || typeof body !== "object") throw new Error("Invalid credential");
    const credential = body.credential;
    const response = credential && credential.response;
    if (!credential || credential.type !== "public-key" || !response) throw new Error("Invalid credential");
    if (registration
      ? typeof response.attestationObject !== "string"
      : (typeof response.authenticatorData !== "string" || typeof response.signature !== "string")) {
      throw new Error("Invalid credential response");
    }
    if (typeof response.clientDataJSON !== "string") throw new Error("Invalid client data");
    const id = normalizePasskeyCredentialId(credential.id);
    const rawId = base64urlDecode(String(credential.rawId || "").replace(/=+$/, ""));
    if (base64urlEncode(rawId) !== id) throw new Error("Credential id mismatch");
    return { id, response };
  }

  function publicPasskey(passkey) {
    return {
      id: passkey.id,
      name: passkey.name,
      created_at: passkey.created_at,
      last_used_at: passkey.last_used_at
    };
  }

  function passkeyError(message, status, request) {
    return jsonResponse({ error: message }, status, getCorsHeaders(request));
  }

  async function handleListPasskeys(request, env) {
    const user = await authenticateRequest(request, env);
    if (!user) return passkeyError("Unauthorized", 401, request);
    return jsonResponse({ passkeys: getSafeUser(user).passkeys || [] }, 200, getCorsHeaders(request));
  }

  async function handlePasskeyRegisterOptions(request, env) {
    if (request.method !== "POST") return passkeyError("Method not allowed", 405, request);
    const user = await authenticateRequest(request, env);
    if (!user) return passkeyError("Unauthorized", 401, request);

    const config = getWebAuthnConfig(env);
    const { challengeId, challenge } = await createPasskeyChallenge(env, "webauthn.create", user.id);
    return jsonResponse({
      challengeId,
      publicKey: {
        challenge,
        rp: { id: config.rpId, name: config.rpName },
        user: {
          id: base64urlEncode(new TextEncoder().encode(user.id)),
          name: user.email || user.username || user.id,
          displayName: user.name || user.username || user.id
        },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: {
          residentKey: "preferred",
          userVerification: "required"
        },
        attestation: "none",
        timeout: PASSKEY_TIMEOUT_MS,
        excludeCredentials: (user.passkeys || []).map((passkey) => ({
          type: "public-key",
          id: passkey.id
        }))
      }
    }, 200, getCorsHeaders(request));
  }

  async function handlePasskeyRegisterVerify(request, env) {
    if (request.method !== "POST") return passkeyError("Method not allowed", 405, request);
    const user = await authenticateRequest(request, env);
    if (!user) return passkeyError("Unauthorized", 401, request);

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return passkeyError("Invalid JSON body", 400, request);
    }

    const config = getWebAuthnConfig(env);
    let credential;
    let challenge;
    let parsed;
    try {
      credential = readPasskeyCredential(body, true);
      challenge = await consumePasskeyChallenge(env, body.challengeId, "webauthn.create", user.id);
      if (!challenge) return passkeyError("Registration challenge expired or invalid", 400, request);
      verifyPasskeyClientData(
        base64urlDecode(credential.response.clientDataJSON),
        challenge.challengeBytes,
        "webauthn.create",
        request,
        config
      );
      const authData = parsePasskeyAttestationObject(base64urlDecode(credential.response.attestationObject));
      parsed = parsePasskeyAuthenticatorData(authData, true);
      if (!equalBytes(parsed.rpIdHash, await sha256Bytes(new TextEncoder().encode(config.rpId)))) {
        throw new Error("Wrong relying party");
      }
      if (parsed.credentialId !== credential.id) throw new Error("Credential id mismatch");
    } catch (e) {
      return passkeyError("Invalid passkey registration", 400, request);
    }

    if (await env.MEMBERS_KV.get(passkeyCredentialKey(credential.id))) {
      return passkeyError("This passkey is already registered", 409, request);
    }

    const name = typeof body.name === "string" && body.name.trim()
      ? body.name.trim().slice(0, 80)
      : "Passkey";
    const passkey = {
      id: credential.id,
      name,
      publicKey: parsed.publicKey,
      rp_id: config.rpId,
      sign_count: parsed.signCount,
      created_at: new Date().toISOString(),
      last_used_at: null
    };
    user.passkeys = [...(user.passkeys || []).filter((item) => item.id !== credential.id), passkey];
    user.updated_at = new Date().toISOString();
    await saveUser(env, user);
    await env.MEMBERS_KV.put(passkeyCredentialKey(credential.id), user.id);

    return jsonResponse({ user: getSafeUser(user), passkey: publicPasskey(passkey) }, 200, getCorsHeaders(request));
  }

  async function handlePasskeyRemove(request, env) {
    if (request.method !== "POST") return passkeyError("Method not allowed", 405, request);
    const user = await authenticateRequest(request, env);
    if (!user) return passkeyError("Unauthorized", 401, request);

    let body;
    let credentialId;
    try {
      body = await request.json();
      credentialId = normalizePasskeyCredentialId(body && body.credentialId);
    } catch (e) {
      return passkeyError("Invalid credential id", 400, request);
    }

    const passkeys = user.passkeys || [];
    if (!passkeys.some((passkey) => passkey.id === credentialId)) {
      return passkeyError("Passkey not found", 404, request);
    }
    user.passkeys = passkeys.filter((passkey) => passkey.id !== credentialId);
    user.updated_at = new Date().toISOString();
    await saveUser(env, user);
    if (await env.MEMBERS_KV.get(passkeyCredentialKey(credentialId)) === user.id) {
      await env.MEMBERS_KV.delete(passkeyCredentialKey(credentialId));
    }
    return jsonResponse({ user: getSafeUser(user), message: "Passkey removed" }, 200, getCorsHeaders(request));
  }

  async function handlePasskeyAuthOptions(request, env) {
    if (request.method !== "GET" && request.method !== "POST") {
      return passkeyError("Method not allowed", 405, request);
    }
    const config = getWebAuthnConfig(env);
    const { challengeId, challenge } = await createPasskeyChallenge(env, "webauthn.get");
    // An empty allowCredentials list asks for a discoverable passkey, so the
    // browser can select one without the user typing a username.
    return jsonResponse({
      challengeId,
      publicKey: {
        challenge,
        rpId: config.rpId,
        allowCredentials: [],
        userVerification: "required",
        timeout: PASSKEY_TIMEOUT_MS
      }
    }, 200, getCorsHeaders(request));
  }

  async function handlePasskeyAuthVerify(request, env) {
    if (request.method !== "POST") return passkeyError("Method not allowed", 405, request);

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return passkeyError("Invalid JSON body", 400, request);
    }

    const config = getWebAuthnConfig(env);
    let credential;
    let challenge;
    let authData;
    let parsed;
    let clientDataBytes;
    try {
      credential = readPasskeyCredential(body, false);
      challenge = await consumePasskeyChallenge(env, body.challengeId, "webauthn.get");
      if (!challenge) return passkeyError("Login challenge expired or invalid", 400, request);
      clientDataBytes = base64urlDecode(credential.response.clientDataJSON);
      verifyPasskeyClientData(clientDataBytes, challenge.challengeBytes, "webauthn.get", request, config);
      authData = base64urlDecode(credential.response.authenticatorData);
      parsed = parsePasskeyAuthenticatorData(authData, false);
      if (!equalBytes(parsed.rpIdHash, await sha256Bytes(new TextEncoder().encode(config.rpId)))) {
        throw new Error("Wrong relying party");
      }
    } catch (e) {
      return passkeyError("Invalid passkey assertion", 400, request);
    }

    const userId = await env.MEMBERS_KV.get(passkeyCredentialKey(credential.id));
    const user = userId ? await getStoredUser(env, userId) : null;
    const passkey = user && (user.passkeys || []).find((item) => item.id === credential.id);
    if (!passkey || passkey.rp_id !== config.rpId) {
      return passkeyError("Unknown passkey", 401, request);
    }
    // A zero counter means the authenticator does not track signatures; some
    // synced passkeys always report zero. Once it advances it must keep doing
    // so, which detects a cloned private key.
    if (passkey.sign_count > 0 && parsed.signCount <= passkey.sign_count) {
      return passkeyError("Passkey signature counter did not advance", 401, request);
    }

    try {
      const key = await crypto.subtle.importKey(
        "jwk",
        passkey.publicKey,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"]
      );
      const signedData = concatBytes(authData, await sha256Bytes(clientDataBytes));
      const signature = derSignatureToRaw(base64urlDecode(credential.response.signature));
      const valid = await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        signature,
        signedData
      );
      if (!valid) throw new Error("Invalid signature");
    } catch (e) {
      return passkeyError("Passkey verification failed", 401, request);
    }

    const now = new Date().toISOString();
    passkey.sign_count = parsed.signCount;
    passkey.last_used_at = now;
    user.last_login = now;
    user.updated_at = now;
    await saveUser(env, user);

    const { sessionToken, expires } = await createSession(env, user.id);
    return jsonResponse({
      session: sessionToken,
      user: getSafeUser(user),
      expires
    }, 200, {
      "Set-Cookie": buildSessionCookie(sessionToken),
      ...getCorsHeaders(request)
    });
  }

  // ============================================
  // Session Management
  // ============================================
  
  async function createSession(env, userId) {
    const sessionToken = generateSessionToken();
    const expires = Date.now() + 7 * 24 * 60 * 60 * 1000;
    const sessionData = {
        user_id: userId,
        created_at: new Date().toISOString(),
        expires_at: new Date(expires).toISOString() // 7 days
    };
  
    await env.MEMBERS_KV.put(
        `session:${sessionToken}`,
        JSON.stringify(sessionData),
        { expirationTtl: 7 * 24 * 60 * 60 } // 7 days
    );

    // Track this session token under the user's session index so we can
    // clean up all sessions on account deletion or provider disconnect.
    const sessionsKey = `user_sessions:${userId}`;
    const existing = await env.MEMBERS_KV.get(sessionsKey);
    const sessions = existing ? JSON.parse(existing) : [];
    sessions.push(sessionToken);
    await env.MEMBERS_KV.put(
        sessionsKey,
        JSON.stringify(sessions),
        { expirationTtl: 7 * 24 * 60 * 60 } // 7 days
    );
  
    return {sessionToken, expires: Math.floor(expires/1000)}
  }
  
  async function authenticateRequest(request, env, refreshSession = false) {
    // Check for session token in Authorization header or cookie
    let sessionToken = request.headers.get("Authorization")?.replace("Bearer ", "");
    
    if (!sessionToken) {
        const cookie = request.headers.get("Cookie");
        if (cookie) {
            const match = cookie.match(/g4f_session=([^;]+)/);
            sessionToken = match ? match[1] : null;
        }
    }
  
    if (sessionToken) {
        const sessionData = await getAuthKv(env, `session:${sessionToken}`);
        if (sessionData) {
            const session = JSON.parse(sessionData);
            if (new Date(session.expires_at) > new Date()) {
                // Requests that change something start from the stored record
                const user = ["GET", "HEAD"].includes(request.method)
                    ? await getUser(env, session.user_id)
                    : await getStoredUser(env, session.user_id);
                if (user && refreshSession) {
                    // Refresh session expiry
                    await refreshSessionExpiry(env, sessionToken);
                }
                return user;
            }
        }
    }
  
    return null;
  }
  
  async function refreshSessionExpiry(env, sessionToken) {
    const sessionData = await getAuthKv(env, `session:${sessionToken}`);
    if (sessionData) {
        const session = JSON.parse(sessionData);
        const newExpiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
        // Only rewrite when the session would gain more than a day of extra
        // lifetime — avoids a KV write on every authenticated request
        if (new Date(session.expires_at).getTime() > newExpiresAt - 24 * 60 * 60 * 1000) {
            return;
        }
        session.expires_at = new Date(newExpiresAt).toISOString();
        // Temporary login keys issued with this session live as long as it.
        if (session.temp_key_hashes && session.temp_key_hashes.length) {
            session.temp_key_hashes = await extendSessionTempKeys(env, session, newExpiresAt);
        }
        invalidateAuthKv(`session:${sessionToken}`);
        await env.MEMBERS_KV.put(
            `session:${sessionToken}`,
            JSON.stringify(session),
            { expirationTtl: 7 * 24 * 60 * 60 } // 7 days
        );
    }
  }
  
  async function handleLogout(request, env) {
    let sessionToken = request.headers.get("Authorization")?.replace("Bearer ", "");
    
    if (!sessionToken) {
        const cookie = request.headers.get("Cookie");
        if (cookie) {
            const match = cookie.match(/g4f_session=([^;]+)/);
            sessionToken = match ? match[1] : null;
        }
    }
    
    if (sessionToken) {
        await env.MEMBERS_KV.delete(`session:${sessionToken}`);
    }
  
    // Clear every cookie, not only the session: the session cookie with its
    // own attributes, each cookie the request carried (HttpOnly ones are
    // invisible to page scripts), and Clear-Site-Data for browsers that
    // support it.
    const headers = new Headers({
        "Content-Type": "application/json",
        "Clear-Site-Data": '"cookies"',
        ...getCorsHeaders(request)
    });
    headers.append("Set-Cookie", buildClearSessionCookie());
    for (const value of buildClearRequestCookies(request)) {
        headers.append("Set-Cookie", value);
    }
    return new Response(JSON.stringify({ message: "Logged out successfully" }), {
        status: 200,
        headers
    });
  }

  function buildClearRequestCookies(request) {
    const names = new Set(
        (request.headers.get("Cookie") || "").split(";")
            .map((part) => part.split("=")[0].trim())
            .filter((name) => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name))
    );
    names.delete(SESSION_COOKIE_NAME);
    const expired = "=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; SameSite=None; Secure";
    const values = [];
    for (const name of names) {
        values.push(`${name}${expired}`);
        values.push(`${name}${expired}; domain=${SESSION_COOKIE_DOMAIN}`);
    }
    return values.slice(0, 100);
  }
  
  async function handleCheckSession(request, env) {
    const user = await authenticateRequest(request, env, true); // Refresh session on check
    
    if (!user) {
        return jsonResponse({ authenticated: false }, 401, getCorsHeaders(request));
    }
  
    const safeUser = getSafeUser(user);
  
    // Get session token to set refreshed cookie
    let sessionToken = request.headers.get("Authorization")?.replace("Bearer ", "");
    if (!sessionToken) {
        const cookie = request.headers.get("Cookie");
        if (cookie) {
            const match = cookie.match(/g4f_session=([^;]+)/);
            sessionToken = match ? match[1] : null;
        }
    }
  
    // Set refreshed session cookie
    const expires = Date.now() + 7 * 24 * 60 * 60 * 1000;
    const cookieHeader = sessionToken
        ? buildSessionCookie(sessionToken)
        : null;
  
    const headers = {
        "Content-Type": "application/json",
        ...getCorsHeaders(request)
    };
    if (cookieHeader) {
        headers["Set-Cookie"] = cookieHeader;
    }
  
    return new Response(JSON.stringify({ 
        authenticated: true,
        user: safeUser,
        expires: Math.floor(expires / 1000)
    }), {
        status: 200,
        headers
    });
  }
  
  // ============================================
  // Utility Functions
  // ============================================
  
  function generateState() {
    const array = new Uint8Array(32);
    crypto.getRandomValues(array);
    return Array.from(array, byte => byte.toString(16).padStart(2, "0")).join("");
  }

  function toBase64Url(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    let binary = "";
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function generateCodeVerifier() {
    const bytes = new Uint8Array(64);
    crypto.getRandomValues(bytes);
    return toBase64Url(bytes);
  }

  async function generateCodeChallenge(codeVerifier) {
    const data = new TextEncoder().encode(codeVerifier);
    const digest = await crypto.subtle.digest("SHA-256", data);
    return toBase64Url(digest);
  }
  
  function generateUserId() {
    const timestamp = Date.now().toString(36);
    const randomPart = crypto.getRandomValues(new Uint8Array(8));
    const randomStr = Array.from(randomPart, byte => byte.toString(16).padStart(2, "0")).join("");
    return `u_${timestamp}${randomStr}`;
  }
  
  function generateKeyId() {
    const array = new Uint8Array(8);
    crypto.getRandomValues(array);
    return `k_${Array.from(array, byte => byte.toString(16).padStart(2, "0")).join("")}`;
  }
  
  function generateSessionToken() {
    const array = new Uint8Array(32);
    crypto.getRandomValues(array);
    return "gfs_" + Array.from(array, byte => byte.toString(16).padStart(2, "0")).join("");
  }

  function generateUserSecret() {
    const array = new Uint8Array(32);
    crypto.getRandomValues(array);
    return Array.from(array, byte => byte.toString(16).padStart(2, "0")).join("");
  }
  
  async function generateApiKey(env, userId) {
    // Create a unique, user-specific API key
    const timestamp = Date.now();
    const randomPart = crypto.getRandomValues(new Uint8Array(24));
    const randomStr = Array.from(randomPart, byte => byte.toString(16).padStart(2, "0")).join("");
    
    // Format: g4f_<user_prefix>_<random>_<checksum>
    const userPrefix = userId.substring(0, 8);
    const keyBase = `g4f_${userPrefix}_${randomStr}`;
    
    // Add checksum
    const encoder = new TextEncoder();
    const data = encoder.encode(keyBase + (env.API_KEY_SALT || "g4f-salt"));
    const hashBuffer = await crypto.subtle.digest("SHA-256", data);
    const hashArray = new Uint8Array(hashBuffer);
    const checksum = Array.from(hashArray.slice(0, 4), byte => byte.toString(16).padStart(2, "0")).join("");
    
    return `${keyBase}_${checksum}`;
  }
  
  async function hashApiKey(apiKey) {
    const encoder = new TextEncoder();
    const data = encoder.encode(apiKey);
    const hashBuffer = await crypto.subtle.digest("SHA-256", data);
    const hashArray = new Uint8Array(hashBuffer);
    return Array.from(hashArray, byte => byte.toString(16).padStart(2, "0")).join("");
  }
  
  function jsonResponse(data, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            ...extraHeaders
        }
    });
  }

  // ============================================
  // Session Cookie Helpers
  // ============================================

  // Single source of truth for the g4f_session cookie. Every endpoint in
  // this worker sets (and clears) the exact same cookie attributes.
  const SESSION_COOKIE_NAME = "g4f_session";
  const SESSION_COOKIE_DOMAIN = "auth.g4f.space";
  const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

  function buildSessionCookie(sessionToken) {
    const cookieExpiry = new Date(Date.now() + SESSION_MAX_AGE_MS).toUTCString();
    return `${SESSION_COOKIE_NAME}=${sessionToken}; domain=${SESSION_COOKIE_DOMAIN}; Path=/; Expires=${cookieExpiry}; SameSite=None; Secure`;
  }

  function buildClearSessionCookie() {
    return `${SESSION_COOKIE_NAME}=; domain=${SESSION_COOKIE_DOMAIN}; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=None; Secure`;
  }

  function redirectWithError(error) {
    const redirectUrl = new URL(OAUTH_REDIRECT_URI);
    redirectUrl.searchParams.set("error", error);
    return Response.redirect(redirectUrl.toString(), 302);
  }
  
  function redirectWithSession(request, sessionToken, user, expires) {
    const redirectUrl = new URL(OAUTH_REDIRECT_URI);
    redirectUrl.searchParams.set("session", sessionToken);
    redirectUrl.searchParams.set("user", encodeURIComponent(JSON.stringify(getSafeUser(user))));
    redirectUrl.searchParams.set("expires", String(expires));
    // Set session cookie with 7 day expiry
    const cookie = buildSessionCookie(sessionToken);
    
    return new Response(null, {
        status: 302,
        headers: {
            "Location": redirectUrl.toString(),
            "Set-Cookie": cookie,
            ...getCorsHeaders(request)
        }
    });
  }
  
  /**
   * Redirect to external URL with session token for cloud sync
   * Used for login redirects from chat interface
   */
  function redirectWithSessionToExternal(request, sessionToken, user, externalRedirectUrl, conversation = null, expires = null) {
      const redirectUrl = new URL(externalRedirectUrl);
      if (redirectUrl.pathname === "/members/oauth/authorize/callback") {
          redirectUrl.searchParams.set("session", sessionToken);
      } else {
          const hashParams = new URLSearchParams();
          hashParams.set("session", sessionToken);
          hashParams.set("user", encodeURIComponent(JSON.stringify(getSafeUser(user))));
          if (conversation) {
            hashParams.set("conversation", conversation);
          }
          if (expires) {
            hashParams.set("expires", expires);
          }
          redirectUrl.hash = hashParams.toString();
      }
      
      // Set session cookie with 7 day expiry
      const cookie = buildSessionCookie(sessionToken);
      
      return new Response(null, {
          status: 302,
          headers: {
              "Location": redirectUrl.toString(),
              "Set-Cookie": cookie,
              ...getCorsHeaders(request)
          }
      });
  }
  
  // ============================================
  // Extended Rate Limiting Functions
  // ============================================
  
  /**
   * Get rate limits configuration for a user tier
   */
  function getRateLimitsForTier(tier) {
      const tierLimits = USER_TIER_LIMITS[tier] || USER_TIER_LIMITS.new;
      return {
          tokens: tierLimits.tokens,
          requests: tierLimits.requests,
          burstMultiplier: tierLimits.burstMultiplier || 1.5,
          windows: RATE_LIMITS.windows
      };
  }
  
  /**
   * Get rate limit usage for an authenticated user across all windows
   */
  async function getUserRateLimitUsage(env, userId) {
      if (!env.MEMBERS_KV) {
          return {
              minute: { tokens: 0, requests: 0, timestamp: Date.now() },
              hour: { tokens: 0, requests: 0, timestamp: Date.now() },
              day: { tokens: 0, requests: 0, timestamp: Date.now() }
          };
      }
  
      const now = Date.now();
      const keys = ['minute', 'hour', 'day'];
      const results = {};
  
      const promises = keys.map(async (window) => {
          // Read the same `rate_limit:` keys the api-worker writes — the old
          // `user_rate:` prefix meant this endpoint always reported zero usage
          const key = `rate_limit:${userId}:${window}`;
          const stored = await env.MEMBERS_KV.get(key);
          const data = stored ? JSON.parse(stored) : null;
  
          if (!data || (now - (data.timestamp || 0) > RATE_LIMITS.windows[window])) {
              return { window, data: { tokens: 0, requests: 0, timestamp: now } };
          }
          return { window, data: { tokens: data.tokens || 0, requests: data.requests || 0, timestamp: data.timestamp } };
      });
  
      const resolved = await Promise.all(promises);
      for (const { window, data } of resolved) {
          results[window] = data;
      }
  
      return results;
  }
  
  /**
   * Check rate limits for an authenticated user
   * @returns {Object} { allowed: boolean, reason?, window?, limit?, used?, retryAfter?, tier }
   */
  async function checkUserRateLimits(env, userId, tier) {
      const limits = getRateLimitsForTier(tier);
      const usage = await getUserRateLimitUsage(env, userId);
      const now = Date.now();
  
      const checks = [
          {
              window: 'minute',
              tokenLimit: limits.tokens.perMinute * limits.burstMultiplier,
              requestLimit: limits.requests.perMinute * limits.burstMultiplier,
              usage: usage.minute
          },
          {
              window: 'hour',
              tokenLimit: limits.tokens.perHour,
              requestLimit: limits.requests.perHour,
              usage: usage.hour
          },
          {
              window: 'day',
              tokenLimit: limits.tokens.perDay,
              requestLimit: limits.requests.perDay,
              usage: usage.day
          }
      ];
  
      for (const check of checks) {
          // Check token limit
          if (check.usage.tokens >= check.tokenLimit) {
              const retryAfter = Math.ceil((RATE_LIMITS.windows[check.window] - (now - check.usage.timestamp)) / 1000);
              return {
                  allowed: false,
                  reason: 'tokens',
                  window: check.window,
                  limit: check.tokenLimit,
                  used: check.usage.tokens,
                  retryAfter: Math.max(1, retryAfter),
                  tier
              };
          }
  
          // Check request limit
          if (check.usage.requests >= check.requestLimit) {
              const retryAfter = Math.ceil((RATE_LIMITS.windows[check.window] - (now - check.usage.timestamp)) / 1000);
              return {
                  allowed: false,
                  reason: 'requests',
                  window: check.window,
                  limit: check.requestLimit,
                  used: check.usage.requests,
                  retryAfter: Math.max(1, retryAfter),
                  tier
              };
          }
      }
  
      return { allowed: true, usage, tier };
  }
  
  /**
   * Handle GET /members/api/rate-limit - Get current rate limit status
   */
  async function handleGetRateLimit(request, env) {
      const user = await authenticateRequest(request, env);
      if (!user) {
          return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
      }
  
      const tier = user.tier || 'new';
      const limits = getRateLimitsForTier(tier);
      const usage = await getUserRateLimitUsage(env, user.id);
      const now = Date.now();
    
      const response = {
          user_id: user.id,
          tier,
          limits: {
              tokens: limits.tokens,
              requests: limits.requests
          },
          usage: {
              minute: {
                  tokens: usage.minute.tokens,
                  requests: usage.minute.requests,
                  remaining_tokens: Math.max(0, limits.tokens.perMinute * limits.burstMultiplier - usage.minute.tokens),
                  remaining_requests: Math.max(0, limits.requests.perMinute * limits.burstMultiplier - usage.minute.requests),
                  resets_in: Math.max(0, Math.ceil((RATE_LIMITS.windows.minute - (now - usage.minute.timestamp)) / 1000))
              },
              hour: {
                  tokens: usage.hour.tokens,
                  requests: usage.hour.requests,
                  remaining_tokens: Math.max(0, limits.tokens.perHour - usage.hour.tokens),
                  remaining_requests: Math.max(0, limits.requests.perHour - usage.hour.requests),
                  resets_in: Math.max(0, Math.ceil((RATE_LIMITS.windows.hour - (now - usage.hour.timestamp)) / 1000))
              },
              day: {
                  tokens: usage.day.tokens,
                  requests: usage.day.requests,
                  remaining_tokens: Math.max(0, limits.tokens.perDay - usage.day.tokens),
                  remaining_requests: Math.max(0, limits.requests.perDay - usage.day.requests),
                  resets_in: Math.max(0, Math.ceil((RATE_LIMITS.windows.day - (now - usage.day.timestamp)) / 1000))
              }
          }
      };
  
      return jsonResponse(response, 200, getCorsHeaders(request));
  }
  
  /**
   * Handle POST /members/api/rate-limit/check - Check if user can make a request
   */
  async function handleCheckRateLimit(request, env) {
      // Support both authenticated and API key validation
      let userId, tier;
  
      // Try API key first
      const apiKey = request.headers.get("X-API-Key") ||
                     request.headers.get("Authorization")?.replace("Bearer ", "");
  
      if (apiKey && apiKey.startsWith('g4f_')) {
          const keyHash = await hashApiKey(apiKey);
          const keyDataStr = await getAuthKv(env, `api_key:${keyHash}`);
          
          if (keyDataStr) {
              const keyData = JSON.parse(keyDataStr);
              userId = keyData.user_id;
              tier = keyData.tier || 'new';
          }
      }
  
      // Fall back to session authentication
      if (!userId) {
          const user = await authenticateRequest(request, env);
          if (user) {
              userId = user.id;
              tier = user.tier || 'new';
          }
      }
  
      if (!userId) {
          return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
      }
  
      const rateCheck = await checkUserRateLimits(env, userId, tier);
  
      if (!rateCheck.allowed) {
          const windowLabels = { minute: 'per minute', hour: 'per hour', day: 'per day' };
          const message = rateCheck.reason === 'tokens'
              ? `Token limit (${rateCheck.limit.toLocaleString()} ${windowLabels[rateCheck.window]}) exceeded for ${tier} tier. Used: ${rateCheck.used.toLocaleString()} tokens.`
              : `Request limit (${rateCheck.limit} ${windowLabels[rateCheck.window]}) exceeded for ${tier} tier. Made: ${rateCheck.used} requests.`;
  
          return jsonResponse({
              allowed: false,
              error: {
                  message,
                  type: 'rate_limit_exceeded',
                  tier: rateCheck.tier,
                  window: rateCheck.window,
                  limit: rateCheck.limit,
                  used: rateCheck.used,
                  retry_after: rateCheck.retryAfter
              }
          }, 429, {
            "Retry-After": rateCheck.retryAfter.toString(),
            "X-User-Tier": tier,
            ...getCorsHeaders(request)
        });
      }
  
      return jsonResponse({
          allowed: true,
          tier,
          usage: rateCheck.usage
      }, 200, getCorsHeaders(request));
  }

  /**
   * Handle GET /members/api/jwt - Generate a JWT token for the authenticated user
   * The token is used for cross-worker authentication (e.g., discord-mirror-worker)
   * 
   * Returns: { token: "<jwt>", expires: <timestamp> }
   */
  async function handleJwtRequest(request, env) {
    const user = await authenticateRequest(request, env);
    if (!user) {
        return jsonResponse({ error: "Unauthorized" }, 401, getCorsHeaders(request));
    }

    if (request.method !== "GET") {
        return jsonResponse({ error: "Method not allowed" }, 405, getCorsHeaders(request));
    }

    // JWT Expiry: 24 hours
    const expires = Math.floor(Date.now() / 1000) + (24 * 60 * 60);
    
    const header = { alg: "HS256", typ: "JWT" };
    const payload = {
        sub: user.id,
        provider: user.provider,
        username: user.username,
        tier: user.tier,
        exp: expires,
        iat: Math.floor(Date.now() / 1000)
    };

    // btoa() throws for a name like "Jürgen" or "Олена"; JSON can spell the
    // letters as \u escapes.
    const toAscii = (text) => text.replace(/[^\x00-\x7f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
    const encode = (obj) => btoa(toAscii(JSON.stringify(obj))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    
    const unsignedToken = `${encode(header)}.${encode(payload)}`;
    
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(env.JWT_SECRET),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );

    const signatureBuffer = await crypto.subtle.sign(
        "HMAC",
        key,
        encoder.encode(unsignedToken)
    );
    
    const signature = Array.from(new Uint8Array(signatureBuffer))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
    
    // Note: The discord-mirror-worker expects a standard JWT signature (base64url encoded bytes)
    // Let's use the correct base64url encoding for the signature to match standard JWT
    const signatureBase64 = toBase64Url(signatureBuffer);
    const token = `${unsignedToken}.${signatureBase64}`;

    return jsonResponse({
        token,
        expires
    }, 200, getCorsHeaders(request));
  }

  // ---------------------------------------------------------------------------
  // Secret request endpoints — cross-device workspace secret sharing
  //
  // Storage layout in R2:
  //   secret/<user_id>/secret_requests/<request_id>.json
  //
  // Lifecycle:
  //   pending  →  confirmed  →  completed (polled & cleaned up)
  //
  // Mirrors the Python API endpoints at /v1/secret/request*.
  // ---------------------------------------------------------------------------

  /**
   * Authenticate via x-user-id header (used by secret request endpoints).
   * Returns the user object or null.
   */
  async function authenticateByUserId(request, env) {
    const userId = request.headers.get("x-user-id");
    if (!userId) return null;
    const user = await getUser(env, userId);
    return user || null;
  }

  /**
   * Generate a 12-char hex request ID (matches Python uuid.uuid4().hex[:12]).
   */
  function generateSecretRequestId() {
    const array = new Uint8Array(6);
    crypto.getRandomValues(array);
    return Array.from(array, byte => byte.toString(16).padStart(2, "0")).join("");
  }

  /**
   * List all secret request files for a user, cleaning up expired ones.
   */
  async function listSecretRequestObjects(env, userId) {
    const prefix = `secret/${userId}/secret_requests/`;
    const listed = await env.MEMBERS_BUCKET.list({ prefix });
    return listed;
  }

  /**
   * Handle POST /members/api/secret/request
   * Create a pending secret-sharing request from a new device.
   */
  async function handleCreateSecretRequest(request, env) {
    const user = await authenticateByUserId(request, env);
    if (!user) {
      return jsonResponse({ error: "User ID is required (provide x-user-id header)" }, 401, getCorsHeaders(request));
    }

    let deviceName = "unknown";
    try {
      const body = await request.json();
      if (body && body.device_name) deviceName = body.device_name;
    } catch (e) {
      // body is optional
    }

    const requestId = generateSecretRequestId();
    const now = Date.now() / 1000;
    const requestData = {
      id: requestId,
      user_id: user.id,
      device_name: deviceName,
      status: "pending",
      created: now,
      expires: now + 300, // 5-minute expiry
      secret: null
    };

    const key = `secret/${user.id}/secret_requests/${requestId}.json`;
    await env.MEMBERS_BUCKET.put(
      key,
      JSON.stringify(requestData),
      { httpMetadata: { contentType: "application/json" } }
    );

    return jsonResponse({ request_id: requestId, status: "pending" }, 200, getCorsHeaders(request));
  }

  /**
   * Handle GET /members/api/secret/requests
   * List all pending secret-sharing requests for the online device.
   * Expired requests are automatically removed.
   */
  async function handleListSecretRequests(request, env) {
    const user = await authenticateByUserId(request, env);
    if (!user) {
      return jsonResponse({ error: "User ID is required (provide x-user-id header)" }, 401, getCorsHeaders(request));
    }

    try {
      const listed = await listSecretRequestObjects(env, user.id);
      const now = Date.now() / 1000;
      const requests = [];

      for (const object of listed.objects) {
        try {
          const obj = await env.MEMBERS_BUCKET.get(object.key);
          if (!obj) continue;
          const data = await obj.json();

          // Clean up expired non-completed requests
          if (data.expires < now && data.status !== "completed") {
            await env.MEMBERS_BUCKET.delete(object.key);
            continue;
          }

          // Don't expose the secret in the list
          const safe = { ...data };
          delete safe.secret;
          requests.push(safe);
        } catch (e) {
          console.error("Failed to load secret request:", object.key, e);
        }
      }

      // Sort by created time, newest first
      requests.sort((a, b) => (b.created || 0) - (a.created || 0));

      return jsonResponse({ requests }, 200, getCorsHeaders(request));
    } catch (error) {
      console.error("Failed to list secret requests:", error);
      return jsonResponse({ error: "Failed to list secret requests" }, 500, getCorsHeaders(request));
    }
  }

  /**
   * Handle POST /members/api/secret/request/confirm
   * Confirm a pending secret request by providing the workspace secret.
   * Called by the online device that already has the secret.
   */
  async function handleConfirmSecretRequest(request, env) {
    const user = await authenticateByUserId(request, env);
    if (!user) {
      return jsonResponse({ error: "User ID is required (provide x-user-id header)" }, 401, getCorsHeaders(request));
    }

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return jsonResponse({ error: "Invalid JSON body" }, 400, getCorsHeaders(request));
    }

    const requestId = body.request_id;
    const workspaceSecret = body.workspace_secret;
    if (!requestId || !workspaceSecret) {
      return jsonResponse({ error: "request_id and workspace_secret are required" }, 400, getCorsHeaders(request));
    }

    // Sanitize request ID to prevent path traversal
    const safeId = requestId.replace(/[^a-f0-9]/gi, "");
    if (!safeId) {
      return jsonResponse({ error: "Invalid request_id" }, 400, getCorsHeaders(request));
    }

    const key = `secret/${user.id}/secret_requests/${safeId}.json`;
    const object = await env.MEMBERS_BUCKET.get(key);

    if (!object) {
      return jsonResponse({ error: "Request not found" }, 404, getCorsHeaders(request));
    }

    let data;
    try {
      data = await object.json();
    } catch (e) {
      return jsonResponse({ error: "Invalid request file" }, 500, getCorsHeaders(request));
    }

    if (data.status !== "pending") {
      return jsonResponse({ error: `Request is not pending (status=${data.status})` }, 400, getCorsHeaders(request));
    }

    data.status = "confirmed";
    data.secret = workspaceSecret;
    data.confirmed_at = Date.now() / 1000;

    await env.MEMBERS_BUCKET.put(
      key,
      JSON.stringify(data),
      { httpMetadata: { contentType: "application/json" } }
    );

    return jsonResponse({ confirmed: true, request_id: safeId }, 200, getCorsHeaders(request));
  }

  /**
   * Handle GET /members/api/secret/request/:id
   * Poll a secret request to check if it has been confirmed.
   * Returns the request data including the secret if confirmed.
   * If the secret has been retrieved, the request is cleaned up.
   */
  async function handlePollSecretRequest(request, env, requestId) {
    const user = await authenticateByUserId(request, env);
    if (!user) {
      return jsonResponse({ error: "User ID is required (provide x-user-id header)" }, 401, getCorsHeaders(request));
    }

    const safeId = requestId.replace(/[^a-f0-9]/gi, "");
    if (!safeId) {
      return jsonResponse({ status: "not_found" }, 404, getCorsHeaders(request));
    }

    const key = `secret/${user.id}/secret_requests/${safeId}.json`;
    const object = await env.MEMBERS_BUCKET.get(key);

    if (!object) {
      return jsonResponse({ status: "not_found" }, 200, getCorsHeaders(request));
    }

    let data;
    try {
      data = await object.json();
    } catch (e) {
      return jsonResponse({ status: "error", error: "Invalid request file" }, 500, getCorsHeaders(request));
    }

    const now = Date.now() / 1000;

    // Clean up expired non-completed requests
    if (data.expires < now && data.status !== "completed") {
      await env.MEMBERS_BUCKET.delete(key);
      return jsonResponse({ status: "expired" }, 200, getCorsHeaders(request));
    }

    if (data.status === "confirmed") {
      // Mark as completed and clean up
      await env.MEMBERS_BUCKET.delete(key);
      return jsonResponse({
        status: "confirmed",
        secret: data.secret,
        request_id: safeId
      }, 200, getCorsHeaders(request));
    }

    return jsonResponse({
      status: data.status || "pending",
      request_id: safeId
    }, 200, getCorsHeaders(request));
  }

  /**
   * Handle DELETE /members/api/secret/request/:id
   * Cancel / delete a secret-sharing request.
   */
  async function handleDeleteSecretRequest(request, env, requestId) {
    const user = await authenticateByUserId(request, env);
    if (!user) {
      return jsonResponse({ error: "User ID is required (provide x-user-id header)" }, 401, getCorsHeaders(request));
    }

    const safeId = requestId.replace(/[^a-f0-9]/gi, "");
    if (!safeId) {
      return jsonResponse({ error: "Request not found" }, 404, getCorsHeaders(request));
    }

    const key = `secret/${user.id}/secret_requests/${safeId}.json`;
    const object = await env.MEMBERS_BUCKET.get(key);

    if (!object) {
      return jsonResponse({ error: "Request not found" }, 404, getCorsHeaders(request));
    }

    await env.MEMBERS_BUCKET.delete(key);
    return jsonResponse({ deleted: true, request_id: safeId }, 200, getCorsHeaders(request));
}

  // ============================================================
  // Secret Conversation Storage (cloud, per-user, encrypted)
  // Mirrors the Python API at /v1/secret/conversations*
  // Blob format (compatible with g4f/mcp/pa_provider.py):
  //   "G4FENC" (6 bytes) + version 0x01 (1 byte) + nonce (12 bytes)
  //   + AES-256-GCM ciphertext||tag
  //   key = SHA-256(workspace_secret)
  // The conversations/index.json listing uses the same encrypted blob
  // format (legacy plaintext indexes are still readable).
  // ============================================================

  const MAX_CONVERSATIONS = 1000;

  async function deriveSecretKey(workspaceSecret) {
    const encoder = new TextEncoder();
    const keyMaterial = await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(workspaceSecret)
    );
    return crypto.subtle.importKey("raw", keyMaterial, "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
  }

  async function encryptSecretConversation(conversation, workspaceSecret) {
    const key = await deriveSecretKey(workspaceSecret);
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const encoder = new TextEncoder();
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce },
      key,
      encoder.encode(JSON.stringify(conversation))
    );
    const magic = new TextEncoder().encode("G4FENC");
    const version = new Uint8Array([1]);
    const blob = new Uint8Array(
      magic.length + version.length + nonce.length + ciphertext.byteLength
    );
    blob.set(magic, 0);
    blob.set(version, magic.length);
    blob.set(nonce, magic.length + version.length);
    blob.set(new Uint8Array(ciphertext), magic.length + version.length + nonce.length);
    return blob;
  }

  async function decryptSecretConversation(buffer, workspaceSecret) {
    try {
      const bytes = new Uint8Array(buffer);
      const magic = new TextEncoder().encode("G4FENC");
      let ciphertext;
      let nonce;
      if (
        bytes.length > magic.length + 1 + 12 &&
        magic.every((b, i) => bytes[i] === b)
      ) {
        const version = bytes[magic.length];
        if (version !== 1) return null;
        nonce = bytes.slice(magic.length + 1, magic.length + 1 + 12);
        ciphertext = bytes.slice(magic.length + 1 + 12);
      } else {
        // Plaintext fallback (legacy blobs) — parse directly as JSON
        const decoder = new TextDecoder();
        return JSON.parse(decoder.decode(bytes));
      }
      const key = await deriveSecretKey(workspaceSecret);
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: nonce },
        key,
        ciphertext
      );
      const decoder = new TextDecoder();
      return JSON.parse(decoder.decode(plain));
    } catch (e) {
      return null;
    }
  }

  function safeConversationId(id) {
    return String(id).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 128);
  }

  function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  /**
   * Resolve the ciphertext blob to store for a conversation.
   * End-to-end clients (cloud mode) encrypt in the browser and upload the
   * finished ciphertext as a base64 `blob` field — it is stored verbatim so
   * the server never sees the plaintext. Plaintext uploads (local mode and
   * legacy clients) are encrypted server-side as before.
   */
  async function resolveConversationBlob(body, workspaceSecret) {
    if (body && typeof body.blob === "string" && body.blob.length > 0) {
      try {
        const bytes = base64ToBytes(body.blob);
        if (bytes.length > 0) return bytes;
      } catch (e) {
        // Malformed base64 — fall back to server-side encryption
      }
    }
    return encryptSecretConversation(body, workspaceSecret);
  }

  /**
   * Build an index entry from a conversation or from an upload envelope.
   * Envelopes carry `items_count` because their `items` stay encrypted
   * client-side and are never visible to the server.
   */
  function conversationIndexEntry(conversation) {
    return {
      id: conversation.id,
      title: conversation.title || "",
      updated: conversation.updated || Date.now(),
      added: conversation.added || Date.now(),
      items_count: conversation.items_count || (Array.isArray(conversation.items) ? conversation.items.length : 0),
    };
  }

  /**
   * Compute the workspace secret server-side from the user record.
   * Mirrors the client-side derivation: hex(SHA-256(`${user.id}:${user.secret}`)).
   * Returns null when the user record has no secret.
   */
  async function computeWorkspaceSecret(user) {
    if (!user || !user.id || !user.secret) return null;
    const encoder = new TextEncoder();
    const digest = await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(`${user.id}:${user.secret}`)
    );
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  }

  /**
   * Constant-time string comparison when the runtime supports it
   * (crypto.subtle.timingSafeEqual is a Workers extension), with a
   * plain fallback elsewhere. Both inputs are fixed-length hex digests.
   */
  function secureCompareStrings(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    if (crypto.subtle && typeof crypto.subtle.timingSafeEqual === "function") {
      const encoder = new TextEncoder();
      return crypto.subtle.timingSafeEqual(encoder.encode(a).buffer, encoder.encode(b).buffer);
    }
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  }

  /**
   * Validate the x-workspace-secret header against the secret computed
   * from the user record. Returns { secret } on success or { error, status }
   * on failure. Used by all secret-conversation endpoints so blobs and the
   * index are always encrypted with the current, correct key.
   */
  async function validateWorkspaceSecret(request, user) {
    const headerSecret = request.headers.get("x-workspace-secret");
    if (!headerSecret) {
      return { error: "x-workspace-secret header is required", status: 400 };
    }
    const computedSecret = await computeWorkspaceSecret(user);
    if (!computedSecret) {
      return { error: "User record has no secret to derive the workspace secret from", status: 403 };
    }
    if (!secureCompareStrings(headerSecret, computedSecret)) {
      return { error: "Workspace secret mismatch: the x-workspace-secret header does not match the secret derived from your account.", status: 403 };
    }
    return { secret: computedSecret };
  }

  function secretConversationKey(userId, conversationId) {
    return `secret/${userId}/conversations/${safeConversationId(conversationId)}.json`;
  }

  async function readSecretConversationIndex(env, userId, workspaceSecret) {
    const indexKey = `secret/${userId}/conversations/index.json`;
    const object = await env.MEMBERS_BUCKET.get(indexKey);
    if (!object) {
      return { missing: true, index: null };
    }
    const buffer = await object.arrayBuffer();
    // index is null when the blob cannot be decrypted (wrong secret)
    return { missing: false, index: await decryptSecretConversation(buffer, workspaceSecret || "") };
  }

  /**
   * Rebuild the conversation index from the stored blobs. Used when the
   * index is missing or undecryptable (old/wrong workspace secret):
   * blobs that still decrypt with the current secret are re-indexed,
   * unreadable blobs are deleted (old/wrong key data).
   */
  async function rebuildSecretConversationIndex(env, userId, workspaceSecret) {
    const prefix = `secret/${userId}/conversations/`;
    const indexKey = `${prefix}index.json`;
    const index = [];
    let cursor;
    do {
      const list = await env.MEMBERS_BUCKET.list(cursor ? { prefix, cursor } : { prefix });
      for (const object of list.objects || []) {
        if (object.key === indexKey) continue;
        const stored = await env.MEMBERS_BUCKET.get(object.key);
        if (!stored) continue;
        const buffer = await stored.arrayBuffer();
        const conversation = await decryptSecretConversation(buffer, workspaceSecret);
        if (!conversation || !conversation.id) {
          // Blob was encrypted with an old/wrong key — delete it
          await env.MEMBERS_BUCKET.delete(object.key);
          continue;
        }
        index.push({
          id: conversation.id,
          title: conversation.title || "",
          updated: conversation.updated || Date.now(),
          added: conversation.added || Date.now(),
          items_count: Array.isArray(conversation.items) ? conversation.items.length : 0,
        });
      }
      cursor = list.truncated ? list.cursor : undefined;
    } while (cursor);
    index.sort(
      (a, b) => (b.updated || b.added || 0) - (a.updated || a.added || 0)
    );
    await writeSecretConversationIndex(env, userId, index, workspaceSecret);
    return index;
  }

  async function writeSecretConversationIndex(env, userId, index, workspaceSecret) {
    const indexKey = `secret/${userId}/conversations/index.json`;
    if (workspaceSecret) {
      const blob = await encryptSecretConversation(index, workspaceSecret);
      await env.MEMBERS_BUCKET.put(indexKey, blob, {
        httpMetadata: { contentType: "application/octet-stream" },
      });
    } else {
      await env.MEMBERS_BUCKET.put(indexKey, JSON.stringify(index), {
        httpMetadata: { contentType: "application/json" },
      });
    }
  }

  async function updateSecretConversationIndex(env, userId, entry, remove = false, workspaceSecret = null) {
    const { missing, index: existing } = await readSecretConversationIndex(env, userId, workspaceSecret);
    let index;
    if (missing) {
      index = [];
    } else if (!Array.isArray(existing)) {
      // Index exists but could not be decrypted (old/wrong workspace secret).
      // Rebuild it from the stored blobs instead of failing forever.
      console.warn(`Rebuilding undecryptable conversation index for user ${userId} (wrong workspace secret)`);
      index = await rebuildSecretConversationIndex(env, userId, workspaceSecret);
    } else {
      index = existing;
    }
    index = index.filter((item) => item.id !== entry.id);
    if (!remove) {
      index.push(entry);
    }
    index.sort(
      (a, b) => (b.updated || b.added || 0) - (a.updated || a.added || 0)
    );
    await writeSecretConversationIndex(env, userId, index, workspaceSecret);
  }

  /**
   * Handle GET /v1/secret/conversations
   * List the user's stored conversations. The index is stored encrypted
   * (AES-256-GCM, same blob format as the conversations themselves) and is
   * decrypted with the x-workspace-secret header. Legacy plaintext
   * indexes are still readable.
   */
  async function handleListSecretConversations(request, env) {
    const user = await authenticateByUserId(request, env);
    if (!user) {
      return jsonResponse({ error: "User ID is required (provide x-user-id header)" }, 401, getCorsHeaders(request));
    }
    // Validate the header against the secret computed from the user record
    // (a stale client cache would break decryption).
    const validated = await validateWorkspaceSecret(request, user);
    if (validated.error) {
      return jsonResponse({ error: validated.error }, validated.status, getCorsHeaders(request));
    }
    const computedSecret = validated.secret;
    const { missing, index } = await readSecretConversationIndex(env, user.id, computedSecret);
    if (missing || !Array.isArray(index)) {
      // No index (or it could not be decrypted with the correct secret,
      // e.g. it was written with a previous user.secret). Rebuild the
      // index from the stored blobs: readable conversations are
      // re-indexed, unreadable ones (old/wrong key) are deleted.
      const rebuilt = await rebuildSecretConversationIndex(env, user.id, computedSecret);
      console.warn(`Rebuilt conversation index for user ${user.id} (missing or wrong workspace secret)`);
      return jsonResponse({ conversations: rebuilt, rebuilt_index: true }, 200, getCorsHeaders(request));
    }
    return jsonResponse({ conversations: index }, 200, getCorsHeaders(request));
  }

  /**
   * Handle POST /v1/secret/conversations
   * Save (encrypt + store) a single conversation.
   */
  async function handleSaveSecretConversation(request, env) {
    const user = await authenticateByUserId(request, env);
    if (!user) {
      return jsonResponse({ error: "User ID is required (provide x-user-id header)" }, 401, getCorsHeaders(request));
    }
    let body;
    try {
      body = await request.json();
    } catch (e) {
      return jsonResponse({ error: "Invalid JSON body" }, 400, getCorsHeaders(request));
    }
    if (!body || !body.id) {
      return jsonResponse({ error: "conversation.id is required" }, 400, getCorsHeaders(request));
    }
    const validated = await validateWorkspaceSecret(request, user);
    if (validated.error) {
      return jsonResponse({ error: validated.error }, validated.status, getCorsHeaders(request));
    }
    const workspaceSecret = validated.secret;
    const blob = await resolveConversationBlob(body, workspaceSecret);
    const key = secretConversationKey(user.id, body.id);
    await env.MEMBERS_BUCKET.put(key, blob, {
      httpMetadata: { contentType: "application/octet-stream" },
    });
    await updateSecretConversationIndex(env, user.id, conversationIndexEntry(body), false, workspaceSecret);
    return jsonResponse({ saved: true, id: body.id, encrypted: true }, 200, getCorsHeaders(request));
  }

  /**
   * Handle POST /v1/secret/conversations/sync
   * Bulk save conversations. Accepts an array or { conversations: [...] }.
   */
  async function handleSyncSecretConversations(request, env) {
    const user = await authenticateByUserId(request, env);
    if (!user) {
      return jsonResponse({ error: "User ID is required (provide x-user-id header)" }, 401, getCorsHeaders(request));
    }
    let body;
    try {
      body = await request.json();
    } catch (e) {
      return jsonResponse({ error: "Invalid JSON body" }, 400, getCorsHeaders(request));
    }
    const conversations = Array.isArray(body) ? body : body && body.conversations;
    if (!Array.isArray(conversations)) {
      return jsonResponse({ error: "Expected an array of conversations or { conversations: [...] }" }, 400, getCorsHeaders(request));
    }
    if (conversations.length > MAX_CONVERSATIONS) {
      return jsonResponse({ error: `Too many conversations (max ${MAX_CONVERSATIONS})` }, 400, getCorsHeaders(request));
    }
    const validated = await validateWorkspaceSecret(request, user);
    if (validated.error) {
      return jsonResponse({ error: validated.error }, validated.status, getCorsHeaders(request));
    }
    const workspaceSecret = validated.secret;
    let saved = 0;
    const errors = [];
    const indexEntries = [];
    for (const conversation of conversations) {
      try {
        if (!conversation || !conversation.id) {
          errors.push({ id: conversation && conversation.id, error: "missing id" });
          continue;
        }
        const blob = await resolveConversationBlob(conversation, workspaceSecret);
        const key = secretConversationKey(user.id, conversation.id);
        await env.MEMBERS_BUCKET.put(key, blob, {
          httpMetadata: { contentType: "application/octet-stream" },
        });
        indexEntries.push(conversationIndexEntry(conversation));
        saved++;
      } catch (e) {
        errors.push({ id: conversation && conversation.id, error: e.message });
      }
    }
    // Update the index once for the whole batch instead of a full
    // read-modify-write per conversation (N+1 → 2 R2 ops)
    let index_updated = false;
    if (indexEntries.length > 0) {
      try {
        await updateSecretConversationIndexBatch(env, user.id, indexEntries, workspaceSecret);
        index_updated = true;
      } catch (e) {
        console.error("Failed to update conversation index:", e);
      }
    }
    return jsonResponse({ saved, errors, index_updated }, 200, getCorsHeaders(request));
  }

  /**
   * Apply multiple index entries in a single read-modify-write cycle.
   */
  async function updateSecretConversationIndexBatch(env, userId, entries, workspaceSecret = null) {
    const { missing, index: existing } = await readSecretConversationIndex(env, userId, workspaceSecret);
    let index;
    if (missing) {
      index = [];
    } else if (!Array.isArray(existing)) {
      // Index exists but could not be decrypted (old/wrong workspace secret).
      // Rebuild it from the stored blobs instead of failing forever.
      console.warn(`Rebuilding undecryptable conversation index for user ${userId} (wrong workspace secret)`);
      index = await rebuildSecretConversationIndex(env, userId, workspaceSecret);
    } else {
      index = existing;
    }
    const entryIds = new Set(entries.map((e) => e.id));
    index = index.filter((item) => !entryIds.has(item.id));
    index.push(...entries);
    index.sort(
      (a, b) => (b.updated || b.added || 0) - (a.updated || a.added || 0)
    );
    await writeSecretConversationIndex(env, userId, index, workspaceSecret);
  }

  /**
   * Handle GET /v1/secret/conversations/:id
   * Fetch and decrypt a single conversation.
   */
  async function handleGetSecretConversation(request, env, conversationId) {
    const user = await authenticateByUserId(request, env);
    if (!user) {
      return jsonResponse({ error: "User ID is required (provide x-user-id header)" }, 401, getCorsHeaders(request));
    }
    const validated = await validateWorkspaceSecret(request, user);
    if (validated.error) {
      return jsonResponse({ error: validated.error }, validated.status, getCorsHeaders(request));
    }
    const workspaceSecret = validated.secret;
    const key = secretConversationKey(user.id, conversationId);
    const object = await env.MEMBERS_BUCKET.get(key);
    if (!object) {
      return jsonResponse({ error: "Conversation not found" }, 404, getCorsHeaders(request));
    }
    const buffer = await object.arrayBuffer();
    // End-to-end clients ask for the raw ciphertext and decrypt locally,
    // so the plaintext never reaches the server.
    if (request.headers.get("x-raw-blob") === "true") {
      return new Response(buffer, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "no-store",
          ...getCorsHeaders(request),
        },
      });
    }
    const conversation = await decryptSecretConversation(buffer, workspaceSecret);
    if (!conversation) {
      // Blob was encrypted with an old/wrong key and is unreadable —
      // delete it and drop its index entry instead of failing forever.
      await env.MEMBERS_BUCKET.delete(key);
      try {
        await updateSecretConversationIndex(env, user.id, { id: conversationId }, true, workspaceSecret);
      } catch (e) {
        // Index itself is undecryptable — rebuild it from the remaining blobs
        await rebuildSecretConversationIndex(env, user.id, workspaceSecret);
      }
      console.warn(`Deleted undecryptable conversation ${conversationId} for user ${user.id} (wrong workspace secret)`);
      return jsonResponse({ error: "Conversation deleted (encrypted with an old/wrong workspace secret)" }, 404, getCorsHeaders(request));
    }
    return jsonResponse(conversation, 200, getCorsHeaders(request));
  }

  /**
   * Handle DELETE /v1/secret/conversations/:id
   * Delete a stored conversation and update the index.
   */
  async function handleDeleteSecretConversation(request, env, conversationId) {
    const user = await authenticateByUserId(request, env);
    if (!user) {
      return jsonResponse({ error: "User ID is required (provide x-user-id header)" }, 401, getCorsHeaders(request));
    }
    const validated = await validateWorkspaceSecret(request, user);
    if (validated.error) {
      return jsonResponse({ error: validated.error }, validated.status, getCorsHeaders(request));
    }
    const workspaceSecret = validated.secret;
    const key = secretConversationKey(user.id, conversationId);
    const object = await env.MEMBERS_BUCKET.get(key);
    if (!object) {
      // return jsonResponse({ error: "Conversation not found" }, 404, getCorsHeaders(request));
    } else {
      await env.MEMBERS_BUCKET.delete(key);
    }
    try {
      await updateSecretConversationIndex(env, user.id, { id: conversationId }, true, workspaceSecret);
    } catch (e) {
      // Index itself is undecryptable (old/wrong key) — rebuild it
      await rebuildSecretConversationIndex(env, user.id, workspaceSecret);
    }
    return jsonResponse({ deleted: true, id: conversationId }, 200, getCorsHeaders(request));
  }

  // Exported for the worker smoke tests. Not used at runtime.
  export const __test = {
    calculateUserTier,
    createOrUpdateUser,
    createSession,
    createTempLoginKey,
    refreshSessionExpiry,
    ensureUserLookupIndexes,
    findUserByProviderIdentity,
    getDiscordLink,
    getUserProviderId,
    linkDiscordToUser,
    migratePollinationsGoogleLookup,
    pollinationsIdentity,
    unregisterDiscordAccount
  };
