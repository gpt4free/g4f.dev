/**
 * OI VSCode Server 2 Proxy Worker
 * 
 * Cloudflare Worker for proxying requests to OI VSCode Server 2.
 * Generates random userid header for each request.
 */

const TARGET_URL = "https://oi-vscode-server-2.onrender.com/v1";

// CORS methods/headers shared by every response. The origin itself is
// resolved per request by getCorsHeaders() below.
const CORS_HEADERS = {
    "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Expose-Headers": "Content-Type, X-Provider"
};

// Origins allowed to make credentialed cross-origin requests: g4f.dev and
// its subdomains, *.g4f.space sandbox/provider workers, and the Android
// app's g4f.local origin (plus loopback for local development). Same
// echo-allowlist pattern as workers/api-worker.js.
function isAllowedCorsOrigin(origin) {
    if (!origin) return false;
    try {
        const parsed = new URL(origin);
        const host = parsed.hostname.toLowerCase();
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

// Resolve CORS headers per request: an allowlisted Origin is echoed with
// Allow-Credentials; any other origin gets a wildcard WITHOUT credentials
// (browsers reject "*" paired with Allow-Credentials outright).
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

/**
 * Generate a random user ID (21 alphanumeric characters)
 */
function generateUserId() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let result = '';
    const randomValues = new Uint8Array(21);
    crypto.getRandomValues(randomValues);
    for (let i = 0; i < 21; i++) {
        result += chars[randomValues[i] % chars.length];
    }
    return result;
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const pathname = url.pathname;

        // Handle CORS preflight
        if (request.method === "OPTIONS") {
            return new Response(null, { headers: getCorsHeaders(request) });
        }

        try {
            // Route: /v1/chat/completions
            if (pathname === "/v1/chat/completions" || pathname === "/chat/completions") {
                return await handleChatCompletions(request);
            }

            // Route: /v1/models
            if (pathname === "/v1/models" || pathname === "/models") {
                return await handleModels(request);
            }

            // Health check
            if (pathname === "/" || pathname === "/health") {
                return jsonResponse({ 
                    status: "ok", 
                    provider: "OIVSCodeSer2",
                    target: TARGET_URL 
                }, 200, request);
            }

            // Generic proxy for other /v1/* endpoints
            if (pathname.startsWith("/v1/")) {
                return await proxyRequest(request, pathname);
            }

            return jsonResponse({ error: "Not found" }, 404, request);
        } catch (error) {
            console.error("Worker error:", error);
            return jsonResponse({ error: error.message || "Internal server error" }, 500, request);
        }
    }
};

async function handleChatCompletions(request) {
    return proxyRequest(request, "/v1/chat/completions");
}

async function handleModels(request) {
    return proxyRequest(request, "/v1/models");
}

async function proxyRequest(request, subPath) {
    const userid = generateUserId();
    const isStream = request.headers.get("Accept")?.includes("text/event-stream");

    // Build headers
    const proxyHeaders = {
        "Content-Type": "application/json",
        "Accept": isStream ? "text/event-stream" : "application/json",
        "userid": userid
    };

    // Forward Authorization header if present
    const authHeader = request.headers.get("Authorization");
    if (authHeader) {
        proxyHeaders["Authorization"] = authHeader;
    }

    const targetUrl = `${TARGET_URL}${subPath.startsWith('/v1') ? subPath.substring(3) : subPath}`;

    const fetchOptions = {
        method: request.method,
        headers: proxyHeaders
    };

    if (request.method === "POST") {
        fetchOptions.body = await request.text();
    }

    const response = await fetch(targetUrl, fetchOptions);

    // Create new response with CORS headers
    const newResponse = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers
    });

    const corsHeaders = getCorsHeaders(request);
    for (const [key, value] of Object.entries(corsHeaders)) {
        newResponse.headers.set(key, value);
    }
    if (!corsHeaders["Access-Control-Allow-Credentials"]) {
        newResponse.headers.delete("Access-Control-Allow-Credentials");
    }
    newResponse.headers.set("X-Provider", "OIVSCodeSer2");
    newResponse.headers.set("X-User-Id", userid);

    return newResponse;
}

function jsonResponse(data, status = 200, request) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            "Content-Type": "application/json",
            ...getCorsHeaders(request)
        }
    });
}
