// CORS regression tests for the API worker, the g4f.space router and
// the standalone provider workers.
//
// Run with: node workers/cors.test.mjs

import assert from "node:assert/strict";

import worker from "./api-worker.js";
import router from "./g4f-space-router.js";
import cohereWorker from "./cohere-worker.js";
import nvidiaWorker from "./nvidia-worker.js";
import oiVscodeWorker from "./oi-vscode-worker.js";
import promptWorker from "./prompt-worker.js";
import puterWorker from "./puter-worker.js";
import qwenWorker from "./qwen-worker.js";
import geminiWorker from "./gemini.js";
import openrouterWorker from "./openrouter.js";
import cfAiWorker from "./cf-ai-worker.js";

globalThis.caches = {
  default: {
    async match() { return undefined; },
    async put() {}
  }
};

globalThis.fetch = async () =>
  new Response(JSON.stringify({
    ok: true,
    providers: {},
    autoProviders: {},
    serverDefaultModels: {},
    hiddenServers: {},
    checkUrls: {}
  }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });

const ctx = { waitUntil() {} };

async function call(handler, url, init = {}, env = {}) {
  return handler.fetch(new Request(url, init), env, ctx);
}

// 1. Credentialed requests from the g4f.dev front end get their origin echoed.
// A wildcard plus Allow-Credentials would be rejected by every browser.
let response = await call(worker, "https://g4f.space/api/audio/models", {
  headers: { Origin: "https://g4f.dev" }
});
assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://g4f.dev");
assert.equal(response.headers.get("Access-Control-Allow-Credentials"), "true");
assert.equal(response.headers.get("Vary"), "Origin");
console.log("PASS: API worker echoes allowed origin with credentials");

// 2. g4f.space subdomains (provider workers, sandbox apps) are first-party.
response = await call(worker, "https://g4f.space/api/audio/models", {
  headers: { Origin: "https://pollinations.g4f.space" }
});
assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://pollinations.g4f.space");
assert.equal(response.headers.get("Access-Control-Allow-Credentials"), "true");

// Untrusted origins get a non-credentialed wildcard instead of a broken
// wildcard + Allow-Credentials combination.
response = await call(worker, "https://g4f.space/api/audio/models", {
  headers: { Origin: "https://evil.example" }
});
assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
assert.equal(response.headers.get("Access-Control-Allow-Credentials"), null);
console.log("PASS: first-party origins are echoed, unknown origins get a wildcard");

// 3. Requests without an Origin still receive a permissive wildcard.
response = await call(worker, "https://g4f.space/api/audio/models");
assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
assert.equal(response.headers.get("Access-Control-Allow-Credentials"), null);
console.log("PASS: no-Origin requests get a wildcard without credentials");

// 4. Preflight requests from g4f.dev are answered with the echoed origin.
response = await call(worker, "https://g4f.space/v1/models", {
  method: "OPTIONS",
  headers: {
    Origin: "https://g4f.dev",
    "Access-Control-Request-Method": "GET",
    "Access-Control-Request-Headers": "authorization,content-type"
  }
});
assert.equal(response.status, 200);
assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://g4f.dev");
assert.equal(response.headers.get("Access-Control-Allow-Credentials"), "true");
assert.match(response.headers.get("Access-Control-Allow-Headers"), /Authorization/);
console.log("PASS: preflight from g4f.dev echoes the origin");

// 4b. x-raw-blob is used by the encrypted secret store. The router applies
// the API worker's CORS headers at its boundary, so both lists must allow it.
response = await call(worker, "https://g4f.space/v1/models", {
  method: "OPTIONS",
  headers: {
    Origin: "https://g4f.dev",
    "Access-Control-Request-Method": "GET",
    "Access-Control-Request-Headers": "x-raw-blob"
  }
});
assert.match(response.headers.get("Access-Control-Allow-Headers"), /x-raw-blob/i);

response = await call(router, "https://auth.g4f.space/v1/secret/conversations", {
  method: "OPTIONS",
  headers: {
    Origin: "https://g4f.dev",
    "Access-Control-Request-Method": "GET",
    "Access-Control-Request-Headers": "x-raw-blob,x-workspace-secret,authorization"
  }
});
assert.equal(response.status, 200);
assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://g4f.dev");
assert.match(response.headers.get("Access-Control-Allow-Headers"), /x-raw-blob/i);
assert.match(response.headers.get("Access-Control-Allow-Headers"), /x-workspace-secret/i);
console.log("PASS: secret-store preflight allows x-raw-blob through the router");

// 4b2. Browser MCP clients (Streamable HTTP) preflight POST /mcp with the MCP
// headers and must be able to read the session id the server assigns.
for (const handler of [worker, router]) {
  response = await call(handler, "https://g4f.space/mcp", {
    method: "OPTIONS",
    headers: {
      Origin: "https://g4f.dev",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type,mcp-protocol-version,mcp-session-id"
    }
  });
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://g4f.dev");
  assert.match(response.headers.get("Access-Control-Allow-Headers"), /mcp-protocol-version/i);
  assert.match(response.headers.get("Access-Control-Allow-Headers"), /mcp-session-id/i);
  assert.match(response.headers.get("Access-Control-Expose-Headers"), /mcp-session-id/i);
}
console.log("PASS: /mcp preflight allows the MCP headers (worker and router)");

// 4c. Responses that are not origin-specific still carry Vary: Origin so
// caches keep the wildcard and echoed-origin variants apart.
response = await call(worker, "https://g4f.space/api/audio/models");
assert.equal(response.headers.get("Vary"), "Origin");
console.log("PASS: wildcard responses include Vary: Origin");

// 4d. The aggregated model list is user-specific and must not be cached by
// a shared edge cache (a stale wildcard CORS response broke fetch()).
response = await call(router, "https://g4f.space/v1/models", {
  headers: { Origin: "https://g4f.dev" }
});
assert.equal(response.status, 200);
assert.match(response.headers.get("Cache-Control") || "", /no-store|private/);
console.log("PASS: /v1/models is not shared-cacheable");

// 5. Responses produced by the router itself (redirects that never reach a
// worker module) still carry CORS headers.
response = await call(router, "https://g4f.space/not-an-api-path", {
  headers: { Origin: "https://g4f.dev" }
});
assert.equal(response.status, 301);
assert.equal(response.headers.get("Location"), "https://g4f.dev/not-an-api-path");
assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://g4f.dev");
console.log("PASS: router redirects carry CORS headers");

// 6. Router 404s for forbidden API paths also carry CORS headers.
response = await call(router, "https://g4f.space/v1/secret.py", {
  headers: { Origin: "https://g4f.dev" }
});
assert.equal(response.status, 404);
assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://g4f.dev");
console.log("PASS: router 404s carry CORS headers");

// 7. API worker error responses (validation 400, bad JSON) carry CORS headers
// and expose Retry-After, so browsers can read the error and the wait.
for (const body of ["{bad json", JSON.stringify({ messages: [{ role: "system", content: "x" }] })]) {
  response = await call(worker, "https://g4f.space/v1/chat/completions", {
    method: "POST",
    headers: { Origin: "https://g4f.dev", "Content-Type": "application/json" },
    body
  });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://g4f.dev");
  assert.match(response.headers.get("Access-Control-Expose-Headers") || "", /Retry-After/);
}
console.log("PASS: API worker error responses carry CORS headers");

// 8. Standalone provider workers must not pair "*" with Allow-Credentials
// (browsers reject that combination). Table-driven over every worker that
// carried the broken static CORS_HEADERS: preflight and a plain response,
// for allowlisted, untrusted, plain-HTTP and missing origins.
const providerWorkers = [
  ["cohere", cohereWorker, "https://cohere.g4f.space/health"],
  ["nvidia", nvidiaWorker, "https://nvidia.g4f.space/health"],
  ["oi-vscode", oiVscodeWorker, "https://oi-vscode.g4f.space/health"],
  ["prompt", promptWorker, "https://prompt.g4f.space/not-a-prompt"],
  ["puter", puterWorker, "https://puter.g4f.space/health"],
  ["qwen", qwenWorker, "https://qwen.g4f.space/health"]
];
const corsOrigins = [
  // [Origin header (null = absent), expected Allow-Origin, expected credentials]
  ["https://g4f.dev", "https://g4f.dev", "true"],
  ["https://app.g4f.local", "https://app.g4f.local", "true"],
  ["http://127.0.0.1:1337", "http://127.0.0.1:1337", "true"],
  ["https://evil.example", "*", null],
  ["https://g4f.dev.evil.example", "*", null],
  ["http://g4f.dev", "*", null],
  [null, "*", null]
];
for (const [name, handler, url] of providerWorkers) {
  for (const [origin, expectedOrigin, expectedCredentials] of corsOrigins) {
    for (const method of ["OPTIONS", "GET"]) {
      const headers = origin ? { Origin: origin } : {};
      if (method === "OPTIONS") {
        headers["Access-Control-Request-Method"] = "GET";
      }
      const res = await call(handler, url, { method, headers });
      const label = `${name} ${method} Origin=${origin ?? "(none)"}`;
      assert.equal(res.headers.get("Access-Control-Allow-Origin"), expectedOrigin, label);
      assert.equal(res.headers.get("Access-Control-Allow-Credentials"), expectedCredentials, label);
      assert.equal(res.headers.get("Vary"), "Origin", label);
      assert.match(res.headers.get("Access-Control-Allow-Methods") || "", /GET/, label);
    }
  }
}
console.log("PASS: provider workers echo allowlisted origins, wildcard without credentials otherwise");

// 9. Wildcard-CORS wrappers that copy upstream headers must drop an upstream
// Access-Control-Allow-Credentials: "*" + credentials is rejected by
// browsers. Representative workers (gemini/openrouter withCors, cf-ai inline
// wrap); ollama/onyx/pollinations/swarm share the same one-line delete in
// their addCorsHeaders/withCors boundary wrapper.
{
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(
    { choices: [{ message: { role: "assistant", content: "ok" } }] },
    {
      headers: {
        "Access-Control-Allow-Origin": "https://upstream.example",
        "Access-Control-Allow-Credentials": "true"
      }
    }
  );
  try {
    const cases = [
      ["gemini", geminiWorker, "https://gemini.g4f.space/v1/chat/completions", {}],
      ["openrouter", openrouterWorker, "https://openrouter.g4f.space/v1/chat/completions", {}],
      ["cf-ai", cfAiWorker, "https://cf-ai.g4f.space/run/@cf/meta/llama-3.1-8b-instruct",
        { CLOUDFLARE_ACCOUNT_ID: "test-account" }]
    ];
    for (const [name, handler, url, env] of cases) {
      const res = await call(handler, url, {
        method: "POST",
        headers: {
          Origin: "https://evil.example",
          Authorization: "Bearer test-key",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: "some/model:free",
          messages: [{ role: "user", content: "hi" }]
        })
      }, env);
      assert.equal(res.status, 200, `${name} proxied response`);
      assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*", name);
      assert.equal(res.headers.get("Access-Control-Allow-Credentials"), null,
        `${name} must not pair * with upstream Allow-Credentials`);
    }
  } finally {
    globalThis.fetch = previousFetch;
  }
}
console.log("PASS: wildcard wrappers drop upstream Allow-Credentials");
