// The custom servers list says when the caller is not logged in.
//
// Run with: node workers/servers-auth.test.mjs

import assert from "node:assert/strict";

import router from "./g4f-space-router.js";

globalThis.caches = {
  default: {
    async match() { return undefined; },
    async put() {}
  }
};
const ctx = { waitUntil() {} };

const response = await router.fetch(new Request("https://g4f.space/custom/api/servers", {
  headers: { Origin: "https://g4f.dev" }
}), {}, ctx);
assert.equal(response.status, 401, "anonymous callers get a 401, not an empty list");
assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://g4f.dev");
const body = await response.json();
assert.match(body.error.message, /Not logged in/);
assert.equal(body.servers, undefined);
console.log("PASS: /custom/api/servers explains a missing login");
