// Temporary login keys (OAuth access tokens) live as long as their session.
//
// Run with: node workers/temp-login-key.test.mjs

import assert from "node:assert/strict";

import { __test } from "./auth-worker.js";

class MemoryKV {
  constructor() { this.values = new Map(); }
  async get(key) { return this.values.has(key) ? this.values.get(key) : null; }
  async put(key, value) { this.values.set(key, String(value)); }
  async delete(key) { this.values.delete(key); }
  async list() { return { keys: [...this.values.keys()].map((name) => ({ name })), list_complete: true }; }
}

class MemoryBucket {
  constructor() { this.values = new Map(); }
  async put(key, value) { this.values.set(key, typeof value === "string" ? value : String(value)); }
  async get(key) {
    if (!this.values.has(key)) return null;
    const value = this.values.get(key);
    return { json: async () => JSON.parse(value), text: async () => value };
  }
  async delete(key) { this.values.delete(key); }
  async list() { return { objects: [], truncated: false }; }
}

const DAY = 24 * 60 * 60 * 1000;
const env = { MEMBERS_KV: new MemoryKV(), MEMBERS_BUCKET: new MemoryBucket() };
const user = await __test.createOrUpdateUser(env, {
  provider: "github", provider_id: "gh-1", username: "tester", name: "Tester",
});

const session = await __test.createSession(env, user.id);
const { apiKey, expires } = await __test.createTempLoginKey(env, user, session);
assert.ok(apiKey.startsWith("g4f_"));
assert.equal(expires, session.expires, "the key expires with its session");

const sessionKey = `session:${session.sessionToken}`;
const stored = JSON.parse(await env.MEMBERS_KV.get(sessionKey));
assert.equal(stored.temp_key_hashes.length, 1, "the session remembers its key");
const keyHash = stored.temp_key_hashes[0];
console.log("PASS: a temporary key is created with its session's expiry");

// Two days later the session is extended (sliding expiry): the key follows.
stored.expires_at = new Date(Date.now() + 2 * DAY).toISOString();
await env.MEMBERS_KV.put(sessionKey, JSON.stringify(stored));
const keyInfo = JSON.parse(await env.MEMBERS_KV.get(`api_key:${keyHash}`));
keyInfo.expires_at = new Date(Date.now() + 2 * DAY).toISOString();
await env.MEMBERS_KV.put(`api_key:${keyHash}`, JSON.stringify(keyInfo));

await __test.refreshSessionExpiry(env, session.sessionToken);
const refreshedSession = JSON.parse(await env.MEMBERS_KV.get(sessionKey));
const refreshedKey = JSON.parse(await env.MEMBERS_KV.get(`api_key:${keyHash}`));
assert.ok(new Date(refreshedSession.expires_at) - Date.now() > 6 * DAY, "the session was extended");
assert.equal(refreshedKey.expires_at, refreshedSession.expires_at, "the key was extended with it");
assert.equal(refreshedKey.expires, Math.floor(new Date(refreshedSession.expires_at).getTime() / 1000));
const record = JSON.parse(env.MEMBERS_BUCKET.values.get(`users/${user.id}.json`));
const userKey = record.api_keys.find((key) => key.key_hash === keyHash);
assert.equal(userKey.expires_at, refreshedSession.expires_at, "the account page shows the new expiry");
console.log("PASS: extending a session extends its temporary keys");

// A revoked key is dropped from the session instead of being recreated.
await env.MEMBERS_KV.delete(`api_key:${keyHash}`);
refreshedSession.expires_at = new Date(Date.now() + DAY).toISOString();
await env.MEMBERS_KV.put(sessionKey, JSON.stringify(refreshedSession));
await __test.refreshSessionExpiry(env, session.sessionToken);
assert.equal(await env.MEMBERS_KV.get(`api_key:${keyHash}`), null, "a revoked key stays revoked");
assert.deepEqual(JSON.parse(await env.MEMBERS_KV.get(sessionKey)).temp_key_hashes, []);
console.log("PASS: revoked temporary keys stay revoked");

// Without a session (client_credentials) the key keeps the fixed 7 days.
const { expires: standalone } = await __test.createTempLoginKey(env, user);
assert.ok(Math.abs(standalone * 1000 - (Date.now() + 7 * DAY)) < 60 * 1000);
console.log("PASS: keys without a session keep their fixed lifetime");
