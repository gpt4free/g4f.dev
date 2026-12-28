// An OAuth callback whose saved state expired or was already used sends the
// user back with an error instead of failing with a 500.
//
// Run with: node workers/auth-oauth-state.test.mjs

import assert from "node:assert/strict";

import router from "./g4f-space-router.js";

globalThis.caches = { default: { async match() { return undefined; }, async put() {} } };
globalThis.fetch = async (input) => { throw new Error("unexpected fetch " + (input.url || input)); };

let stored = null;
const env = {
  MEMBERS_KV: {
    async get(key) { return key.startsWith("oauth_state:") ? stored : null; },
    async put() {},
    async delete() {}
  }
};
const callback = (provider) => router.fetch(
  new Request(`https://auth.g4f.space/members/auth/${provider}/callback?code=c&state=s`),
  env, { waitUntil() {} }
);

for (const provider of ["github", "discord", "huggingface", "airforce", "pollinations"]) {
  stored = null;
  let response = await callback(provider);
  assert.equal(response.status, 302, `${provider}: missing state redirects`);
  assert.match(decodeURIComponent(response.headers.get("Location").replace(/\+/g, " ")), /expired or was already used/);

  // State of another provider, in the JSON and the legacy plain format.
  for (stored of ['{"provider":"other"}', "other"]) {
    response = await callback(provider);
    assert.equal(response.status, 302);
    assert.match(decodeURIComponent(response.headers.get("Location").replace(/\+/g, " ")), /Invalid state/);
  }
}
console.log("PASS: callbacks without a valid saved state redirect with an error");
