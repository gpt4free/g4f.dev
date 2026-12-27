/* ================================================================== *
 * G4F Provider OAuth
 *
 * Sign in to an AI provider and receive an API token for it, without
 * pasting keys. Shared by /chat/ (index.html) and /chat/rust.html.
 *
 * Discovery: RFC 9728 (oauth-protected-resource) -> authorization server
 * -> RFC 8414 (oauth-authorization-server) / OpenID metadata, read from
 * the provider's .well-known documents. Client identity, in order:
 *   1. Client ID Metadata Document: /chat/oauth-client.json is the
 *      client_id (Kilo, Pollinations, Hugging Face, Perplexity)
 *   2. RFC 7591 dynamic client registration
 * OpenRouter publishes no metadata and gets its own PKCE key flow.
 *
 *   G4FProviderOAuth.discover(urlOrProviderName) -> info | null
 *   G4FProviderOAuth.discoverMcp(mcpServerUrl, { resourceMetadata, scope })
 *       -> info | null  (MCP authorization: the server URL is the resource)
 *   G4FProviderOAuth.signIn(urlOrProviderName, context)  (redirects)
 *   G4FProviderOAuth.callback   Promise<result | null> for this page load
 *   G4FProviderOAuth.refresh(oauth) -> { token, oauth }
 *
 * context is round-tripped through the redirect. With
 * context.storageKey (e.g. "HuggingFace-api_key") the token is written to
 * localStorage under that key and refreshed there before it expires;
 * context.baseKey (e.g. "Custom-api_base") receives the provider's API
 * base URL.
 * ================================================================== */
(function () {
    'use strict';
    if (window.G4FProviderOAuth) return;

    const CIMD_CLIENT_ID = "https://g4f.dev/chat/oauth-client.json";
    // Must match redirect_uris in /chat/oauth-client.json.
    const CIMD_REDIRECTS = (() => {
        const paths = ["/chat/", "/chat/index.html", "/chat/rust.html"];
        const origins = ["https://g4f.dev"];
        for (const port of [8080, 8090, 1337]) origins.push("http://localhost:" + port, "http://127.0.0.1:" + port);
        return origins.flatMap((o) => paths.map((p) => o + p));
    })();

    // Per-provider hints: where the inference resource metadata lives, the
    // scopes that allow chat, and the API base URL to use with the token.
    // names: g4f provider names (case-insensitive) that map to this entry.
    const AUTH_HINTS = {
        huggingface: { names: ["huggingface", "huggingfacemedia", "huggingfaceapi"], hosts: ["huggingface.co", "router.huggingface.co"], metadata: "https://huggingface.co", scope: "openid profile inference-api", resource: null, apiBase: "https://router.huggingface.co/v1" },
        kilo: { names: ["kilo", "kilocode"], hosts: ["kilo.ai", "app.kilo.ai", "api.kilo.ai", "ai-gateway.kilo.ai"], metadata: "https://ai-gateway.kilo.ai", scope: "kilo-gateway:inference", resource: "https://ai-gateway.kilo.ai", apiBase: "https://ai-gateway.kilo.ai/api/v1" },
        pollinations: { names: ["pollinations", "pollinationsai"], hosts: ["pollinations.ai", "gen.pollinations.ai", "text.pollinations.ai", "enter.pollinations.ai"], metadata: "https://gen.pollinations.ai", scope: "generate profile", apiBase: "https://gen.pollinations.ai/v1" },
        perplexity: { names: ["perplexity", "perplexityapi"], hosts: ["api.perplexity.ai"], metadata: "https://api.perplexity.ai", scope: "perplexity_api offline_access", apiBase: "https://api.perplexity.ai" },
        openrouter: { names: ["openrouter", "openrouterfree"], hosts: ["openrouter.ai"], openrouter: true, apiBase: "https://openrouter.ai/api/v1" },
    };
    const FLOW_KEY = "g4f.provider_oauth";
    const OAUTH_PREFIX = "g4f.provider_oauth:"; // + storageKey -> refresh data

    const hintForHost = (host) => Object.entries(AUTH_HINTS).find(([, h]) => h.hosts.includes(host)) || null;
    const hintForName = (name) => {
        const n = String(name || "").toLowerCase();
        return Object.entries(AUTH_HINTS).find(([key, h]) => key === n || h.names.includes(n)) || null;
    };

    // "https://api.airforce" -> "airforce", "https://ums.together.ai" -> "together"
    function providerLabel(u) {
        const labels = new URL(u).hostname.split(".");
        const generic = ["api", "auth", "www", "app", "ums", "uts", "enter", "gen", "login", "accounts", "oauth"];
        const sld = labels.length > 1 ? labels[labels.length - 2] : labels[0];
        return generic.includes(sld) ? labels[labels.length - 1] : sld;
    }
    async function fetchJson(url) {
        try {
            const r = await fetch(url, { headers: { accept: "application/json" } });
            if (!r.ok || !/json/i.test(r.headers.get("content-type") || "")) return null;
            return await r.json();
        } catch (_) { return null; }
    }
    async function authServerMetadata(issuer) {
        const u = new URL(issuer); const p = u.pathname.replace(/\/+$/, "");
        for (const doc of ["oauth-authorization-server", "openid-configuration"]) {
            for (const url of [u.origin + "/.well-known/" + doc + p, u.origin + p + "/.well-known/" + doc]) {
                const m = await fetchJson(url);
                if (m && m.authorization_endpoint && m.token_endpoint) return m;
            }
        }
        return null;
    }
    // discoverAt() results survive reloads: one lookup can take several
    // .well-known requests. Misses expire soon, because a CORS block, an
    // outage and "no metadata" all look the same from here.
    const DISCOVERY_KEY = "g4f.oauth_discovery";
    const DISCOVERY_TTL = 24 * 3600 * 1000;
    const DISCOVERY_MISS_TTL = 10 * 60 * 1000;
    const DISCOVERY_MAX = 50;
    const discoveries = {}; // key -> promise, shared by callers on this page
    function readDiscoveries() {
        let saved = null; try { saved = JSON.parse(localStorage.getItem(DISCOVERY_KEY) || "null"); } catch (_) {}
        const now = Date.now();
        return Object.entries(saved && typeof saved === "object" ? saved : {}).filter(([, e]) => e && e.expires > now);
    }
    function discoverAt(origin, path) {
        const key = origin + path;
        if (key in discoveries) return discoveries[key];
        const hit = readDiscoveries().find(([k]) => k === key);
        if (hit) return (discoveries[key] = Promise.resolve(hit[1].found));
        return (discoveries[key] = probeAt(origin, path).then((found) => {
            // Offline says nothing about the provider: look again next time.
            if (!found && navigator.onLine === false) { delete discoveries[key]; return found; }
            const entries = readDiscoveries().filter(([k]) => k !== key).slice(1 - DISCOVERY_MAX);
            entries.push([key, { found, expires: Date.now() + (found ? DISCOVERY_TTL : DISCOVERY_MISS_TTL) }]);
            try { localStorage.setItem(DISCOVERY_KEY, JSON.stringify(Object.fromEntries(entries))); } catch (_) {}
            return found;
        }, (error) => { delete discoveries[key]; throw error; }));
    }
    async function probeAt(origin, path) {
        const prm = (path && await fetchJson(origin + "/.well-known/oauth-protected-resource" + path)) ||
                    await fetchJson(origin + "/.well-known/oauth-protected-resource");
        let meta = null;
        if (prm && Array.isArray(prm.authorization_servers) && prm.authorization_servers.length) meta = await authServerMetadata(prm.authorization_servers[0]);
        if (!meta) meta = await authServerMetadata(origin + path) || (path ? await authServerMetadata(origin) : null);
        return meta ? { prm, meta } : null;
    }

    // Returns { name, issuer, meta, prm, hint, login } or null.
    //   login: "cimd" | "dcr" | "openrouter" | null (metadata, but no usable client)
    const cache = {};
    function discover(target) {
        const raw = String(target || "").trim();
        if (!raw) return Promise.resolve(null);
        let url = null, hintName = null, hint = null;
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || /^[^\s/]+\.[a-z]{2,}(\/|$)/i.test(raw)) {
            try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : "https://" + raw); } catch (_) { return Promise.resolve(null); }
            [hintName, hint] = hintForHost(url.hostname.toLowerCase()) || [null, null];
        } else {
            [hintName, hint] = hintForName(raw) || [null, null];
            if (!hint) return Promise.resolve(null);
        }
        const key = url ? url.origin + url.pathname.replace(/\/+$/, "") : "name:" + hintName;
        if (key in cache) return cache[key];
        return (cache[key] = (async () => {
            if (hint && hint.openrouter) return { name: hintName, issuer: "https://openrouter.ai", hint, login: "openrouter" };
            const candidates = hint ? [[hint.metadata, ""]] : [];
            if (url) {
                const labels = url.hostname.split(".");
                candidates.push([url.origin, url.pathname.replace(/\/+$/, "")]);
                if (labels.length > 2 && !/^\d+$/.test(labels[labels.length - 1])) candidates.push([url.protocol + "//" + labels.slice(1).join("."), ""]);
            }
            for (const [origin, p] of candidates) {
                const found = await discoverAt(origin, p);
                if (!found) continue;
                const { prm, meta } = found;
                const name = hintName || String((prm && prm.resource_name) || providerLabel(meta.issuer || origin)).toLowerCase();
                const login = meta.client_id_metadata_document_supported ? "cimd" : meta.registration_endpoint ? "dcr" : null;
                return { name, issuer: meta.issuer || origin, meta, prm, hint, login };
            }
            return null;
        })());
    }

    // MCP authorization (spec 2025-06-18): the MCP server is the protected
    // resource. resourceMetadata/scope come from its 401 WWW-Authenticate
    // header when the browser can read it; otherwise .well-known is probed.
    const mcpCache = {};
    function discoverMcp(serverUrl, hints) {
        hints = hints || {};
        let url;
        try { url = new URL(serverUrl); } catch (_) { return Promise.resolve(null); }
        const path = url.pathname.replace(/\/+$/, "");
        const key = url.origin + path + "|" + (hints.resourceMetadata || "") + "|" + (hints.scope || "");
        if (key in mcpCache) return mcpCache[key];
        return (mcpCache[key] = (async () => {
            let prm = hints.resourceMetadata ? await fetchJson(hints.resourceMetadata) : null;
            if (!prm) prm = (path && await fetchJson(url.origin + "/.well-known/oauth-protected-resource" + path)) ||
                            await fetchJson(url.origin + "/.well-known/oauth-protected-resource");
            let meta = null;
            if (prm && Array.isArray(prm.authorization_servers) && prm.authorization_servers.length) meta = await authServerMetadata(prm.authorization_servers[0]);
            // Older MCP servers act as their own authorization server.
            if (!meta) meta = await authServerMetadata(url.origin);
            if (!meta) return null;
            const login = meta.client_id_metadata_document_supported ? "cimd" : meta.registration_endpoint ? "dcr" : null;
            return {
                name: String((prm && prm.resource_name) || providerLabel(meta.issuer || url.origin)).toLowerCase(),
                issuer: meta.issuer || url.origin, meta, prm, hint: null, login, mcp: true,
                resource: (prm && prm.resource) || url.origin + path,
                scope: hints.scope || ((prm && prm.scopes_supported) || []).join(" "),
            };
        })());
    }

    const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const randomToken = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));
    const redirectUri = () => location.origin + location.pathname;

    async function registerClient(info, redirect) {
        const storeKey = "g4f.wk_client:" + info.issuer;
        let saved = null; try { saved = JSON.parse(localStorage.getItem(storeKey) || "null"); } catch (_) {}
        if (saved && (saved.redirect_uris || []).includes(redirect)) return saved;
        const r = await fetch(info.meta.registration_endpoint, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ client_name: "G4F Chat", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
        });
        const client = await r.json().catch(() => ({}));
        if (!r.ok || !client.client_id) throw new Error(client.error_description || client.error || "Client registration failed (" + r.status + ")");
        client.redirect_uris = client.redirect_uris || [redirect];
        localStorage.setItem(storeKey, JSON.stringify(client));
        return client;
    }
    function chooseScope(info) {
        if (info.hint && info.hint.scope) return info.hint.scope;
        const prmScopes = (info.prm && info.prm.scopes_supported) || [];
        if (prmScopes.length && prmScopes.length <= 6) return prmScopes.join(" ");
        return (info.meta.scopes_supported || []).filter((s) => ["openid", "profile", "chat", "inference", "generate"].includes(s)).join(" ");
    }
    // Whether signIn() can work for this discovery result from this page.
    function canSignIn(info) {
        if (!info || !info.login) return false;
        if (info.login !== "cimd") return true;
        return CIMD_REDIRECTS.includes(redirectUri()) || !!info.meta.registration_endpoint;
    }

    async function signIn(target, context) {
        const info = typeof target === "object" && target && target.issuer ? target : await discover(target);
        if (!info || !info.login) throw new Error("This provider offers no OAuth sign-in for third-party apps");
        const redirect = redirectUri();
        const verifier = randomToken(48);
        const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
        const state = randomToken(24);
        const apiBase = (info.hint && info.hint.apiBase) || null;
        const base = { state, verifier, redirect, issuer: info.issuer, name: info.name, apiBase, context: context || null };
        if (info.login === "openrouter") {
            // No state parameter at OpenRouter: the pending flow in this
            // tab's sessionStorage (with its PKCE verifier) identifies the callback.
            sessionStorage.setItem(FLOW_KEY, JSON.stringify(Object.assign({ kind: "openrouter" }, base)));
            location.href = "https://openrouter.ai/auth?" + new URLSearchParams({ callback_url: redirect, code_challenge: challenge, code_challenge_method: "S256" });
            return;
        }
        // The hosted metadata document only lists fixed redirect URIs; other
        // origins fall back to dynamic registration when the server offers it.
        let clientId, client = null;
        if (info.meta.client_id_metadata_document_supported && CIMD_REDIRECTS.includes(redirect)) clientId = CIMD_CLIENT_ID;
        else if (info.meta.registration_endpoint) { client = await registerClient(info, redirect); clientId = client.client_id; }
        else throw new Error("Sign-in is not registered for " + redirect + " (see /chat/oauth-client.json)");
        // hint.resource: a URL to send, null to send none (HF's PRM names its MCP server)
        const resource = info.mcp ? info.resource
            : info.hint && "resource" in info.hint ? info.hint.resource : (info.prm && info.prm.resource) || null;
        const scope = info.mcp ? info.scope : chooseScope(info);
        sessionStorage.setItem(FLOW_KEY, JSON.stringify(Object.assign({
            kind: "oauth", token_endpoint: info.meta.token_endpoint, client_id: clientId,
            client_secret: client && client.client_secret, resource,
        }, base)));
        const params = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, state, code_challenge: challenge, code_challenge_method: "S256" });
        if (scope) params.set("scope", scope);
        if (resource) params.set("resource", resource);
        const ep = info.meta.authorization_endpoint;
        location.href = ep + (ep.includes("?") ? "&" : "?") + params;
    }

    async function tokenRequest(endpoint, fields) {
        const body = new URLSearchParams(Object.entries(fields).filter(([, v]) => v != null && v !== ""));
        const r = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data.access_token) throw Object.assign(new Error(data.error_description || data.error || "Token request failed (" + r.status + ")"), { status: r.status });
        return data;
    }
    function oauthRecord(flow, data) {
        if (!data || !data.refresh_token) return { issuer: flow.issuer };
        return {
            issuer: flow.issuer, token_endpoint: flow.token_endpoint, client_id: flow.client_id,
            client_secret: flow.client_secret || undefined, resource: flow.resource || undefined,
            refresh_token: data.refresh_token, expires_at: data.expires_in ? Date.now() + data.expires_in * 1000 : null,
        };
    }
    async function refresh(oauth) {
        if (!oauth || !oauth.refresh_token) throw new Error("No refresh token");
        const data = await tokenRequest(oauth.token_endpoint, { grant_type: "refresh_token", refresh_token: oauth.refresh_token, client_id: oauth.client_id, client_secret: oauth.client_secret, resource: oauth.resource });
        return {
            token: data.access_token,
            oauth: Object.assign({}, oauth, { refresh_token: data.refresh_token || oauth.refresh_token, expires_at: data.expires_in ? Date.now() + data.expires_in * 1000 : null }),
        };
    }

    // ---- tokens stored under context.storageKey: keep them fresh
    const timers = {};
    const REFRESH_RETRY = 60000;
    function readOauth(storageKey) {
        try { return JSON.parse(localStorage.getItem(OAUTH_PREFIX + storageKey) || "null"); } catch (_) { return null; }
    }
    // Every tab has a timer for the same token, and a refresh token often
    // works only once: one tab at a time.
    function oneTabAtATime(name, run) {
        return navigator.locks ? navigator.locks.request("g4f.provider_oauth:" + name, run) : run();
    }
    function showToken(storageKey, token) {
        const input = document.getElementById(storageKey);
        if (input && "value" in input) input.value = token;
    }
    function scheduleRefresh(storageKey, minWait) {
        clearTimeout(timers[storageKey]);
        const oauth = readOauth(storageKey);
        if (!oauth || !oauth.refresh_token || !oauth.expires_at) return;
        const wait = Math.max(minWait || 0, oauth.expires_at - Date.now() - 60000);
        timers[storageKey] = setTimeout(() => oneTabAtATime(storageKey, async () => {
            const current = readOauth(storageKey);
            if (!current || !current.refresh_token) return;
            if (current.refresh_token !== oauth.refresh_token || current.expires_at !== oauth.expires_at) {
                // Another tab was faster, or the user signed in again.
                showToken(storageKey, current.token_value);
                return scheduleRefresh(storageKey);
            }
            // A key typed in by hand replaces the OAuth token: stop refreshing.
            if (localStorage.getItem(storageKey) !== current.token_value) { localStorage.removeItem(OAUTH_PREFIX + storageKey); return; }
            try {
                const res = await refresh(current);
                localStorage.setItem(storageKey, res.token);
                res.oauth.token_value = res.token;
                localStorage.setItem(OAUTH_PREFIX + storageKey, JSON.stringify(res.oauth));
                showToken(storageKey, res.token);
                scheduleRefresh(storageKey);
            } catch (e) {
                console.warn("[provider-oauth] refresh failed for " + storageKey, e);
                // Only a refusal ends the sign-in. Without a network, for
                // example right after waking up, or with a server error the
                // refresh token is still good.
                if (e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) localStorage.removeItem(OAUTH_PREFIX + storageKey);
                else scheduleRefresh(storageKey, REFRESH_RETRY);
            }
        }), Math.min(wait, 2147483647));
    }
    function storeForContext(result) {
        const ctx = result.context || {};
        if (!ctx.storageKey) return;
        localStorage.setItem(ctx.storageKey, result.token);
        if (result.oauth && result.oauth.refresh_token) {
            localStorage.setItem(OAUTH_PREFIX + ctx.storageKey, JSON.stringify(Object.assign({ token_value: result.token }, result.oauth)));
            scheduleRefresh(ctx.storageKey);
        } else {
            localStorage.removeItem(OAUTH_PREFIX + ctx.storageKey);
        }
        if (ctx.baseKey && result.apiBase) localStorage.setItem(ctx.baseKey, result.apiBase);
        // Reflect the new values in visible settings inputs.
        for (const [id, value] of [[ctx.storageKey, result.token], [ctx.baseKey, result.apiBase]]) {
            const input = id && document.getElementById(id);
            if (input && "value" in input && value) {
                input.value = value;
                input.dispatchEvent(new Event("change", { bubbles: true }));
            }
        }
    }
    function resumeRefreshTimers() {
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith(OAUTH_PREFIX)) scheduleRefresh(k.slice(OAUTH_PREFIX.length));
        }
    }

    // ---- complete a redirect that belongs to one of our flows
    // The code/state are removed from the address bar synchronously, so
    // other OAuth handlers on the page (G4F members login) never see them.
    function takeCallback() {
        const query = new URLSearchParams(location.search);
        if (!query.get("code") && !query.get("error")) return null;
        let flow = null; try { flow = JSON.parse(sessionStorage.getItem(FLOW_KEY) || "null"); } catch (_) {}
        if (!flow) return null;
        const mine = flow.kind === "openrouter" ? !query.get("state") : query.get("state") === flow.state;
        if (!mine) return null;
        sessionStorage.removeItem(FLOW_KEY);
        const taken = { flow, code: query.get("code"), error: query.get("error") && (query.get("error_description") || query.get("error")), iss: query.get("iss") };
        ["code", "state", "error", "error_description", "iss"].forEach((k) => query.delete(k));
        history.replaceState(history.state, document.title, location.pathname + (query.toString() ? "?" + query : "") + location.hash);
        return taken;
    }
    async function finish(taken) {
        const { flow } = taken;
        if (taken.error) throw new Error(taken.error);
        let token, data = null;
        if (flow.kind === "openrouter") {
            const r = await fetch("https://openrouter.ai/api/v1/auth/keys", {
                method: "POST", headers: { "content-type": "application/json" },
                body: JSON.stringify({ code: taken.code, code_verifier: flow.verifier, code_challenge_method: "S256" }),
            });
            const res = await r.json().catch(() => ({}));
            if (!r.ok || !res.key) throw new Error((res.error && res.error.message) || "OpenRouter key exchange failed (" + r.status + ")");
            token = res.key;
        } else {
            // RFC 9207: reject a response from a different issuer (mix-up attack).
            if (taken.iss && taken.iss !== flow.issuer) throw new Error("Unexpected issuer " + taken.iss);
            data = await tokenRequest(flow.token_endpoint, {
                grant_type: "authorization_code", code: taken.code, redirect_uri: flow.redirect,
                client_id: flow.client_id, client_secret: flow.client_secret, code_verifier: flow.verifier, resource: flow.resource,
            });
            token = data.access_token;
        }
        const result = { token, oauth: oauthRecord(flow, data), apiBase: flow.apiBase, name: flow.name, issuer: flow.issuer, context: flow.context };
        storeForContext(result);
        return result;
    }

    const taken = takeCallback();
    const callback = taken
        ? finish(taken).then((result) => {
            window.dispatchEvent(new CustomEvent("g4f-provider-oauth", { detail: { ok: true, result } }));
            return result;
        }, (error) => {
            window.dispatchEvent(new CustomEvent("g4f-provider-oauth", { detail: { ok: false, error: String(error && error.message || error), context: taken.flow.context, name: taken.flow.name } }));
            throw error;
        })
        : Promise.resolve(null);
    callback.catch(() => {}); // reported through the event / the promise
    resumeRefreshTimers();

    window.G4FProviderOAuth = {
        discover, discoverMcp, signIn, canSignIn, refresh, callback,
        hintForName, hintForHost, CIMD_CLIENT_ID, CIMD_REDIRECTS,
    };
})();
