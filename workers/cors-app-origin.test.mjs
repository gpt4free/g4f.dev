// The Android app (origin https://g4f.local) and the sandbox apps
// (*.g4f.local) bake cakes with credentialed requests: their origin must be
// echoed with Allow-Credentials. Other origins get "*" and never
// Allow-Credentials, which browsers reject in combination.
//
// Run with: node workers/cors-app-origin.test.mjs

import assert from "node:assert/strict";

import router from "./g4f-space-router.js";

globalThis.caches = { default: { async match() { return undefined; }, async put() {} } };
const ctx = { waitUntil() {} };

async function preflight(url, origin) {
  const response = await router.fetch(new Request(url, {
    method: "OPTIONS",
    headers: { Origin: origin, "Access-Control-Request-Method": "GET" },
  }), {}, ctx);
  return {
    origin: response.headers.get("Access-Control-Allow-Origin"),
    credentials: response.headers.get("Access-Control-Allow-Credentials"),
  };
}

for (const url of ["https://cake.g4f.space/status", "https://g4f.space/cake/issue?n=20",
                   "https://g4f.space/challenge/translations?lang=de", "https://g4f.space/v1/models"]) {
  for (const origin of ["https://g4f.local", "https://app.g4f.local", "http://127.0.0.1:1337", "https://g4f.dev"]) {
    const cors = await preflight(url, origin);
    assert.equal(cors.origin, origin, `${url} echoes ${origin}`);
    assert.equal(cors.credentials, "true", `${url} allows credentials for ${origin}`);
  }
  for (const origin of ["https://evil.example", "http://g4f.dev", "http://example.g4f.local.evil.com"]) {
    const cors = await preflight(url, origin);
    assert.equal(cors.origin, "*", `${url} answers ${origin} with a wildcard`);
    assert.equal(cors.credentials, null, `${url} never pairs * with credentials (${origin})`);
  }
}
console.log("PASS: app origins get credentialed CORS; others a wildcard without credentials");
