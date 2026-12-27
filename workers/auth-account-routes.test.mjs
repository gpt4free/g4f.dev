// The account routes of the members worker, called like the site calls them.
import assert from "node:assert/strict";
import { test } from "node:test";

import authWorker, { __test } from "./auth-worker.js";

class MemoryKV {
  constructor() {
    this.values = new Map();
  }
  async get(key, options = {}) {
    if (!this.values.has(key)) return null;
    const value = this.values.get(key);
    return options.type === "json" ? JSON.parse(value) : value;
  }
  async put(key, value) {
    this.values.set(key, String(value));
  }
  async delete(key) {
    this.values.delete(key);
  }
  async list() {
    return { keys: [...this.values.keys()].map((name) => ({ name })), list_complete: true };
  }
}

class MemoryBucket {
  constructor() {
    this.values = new Map();
  }
  async put(key, value) {
    this.values.set(key, String(value));
  }
  async get(key) {
    if (!this.values.has(key)) return null;
    const value = this.values.get(key);
    return { json: async () => JSON.parse(value), text: async () => value };
  }
  async delete(key) {
    this.values.delete(key);
  }
  async list() {
    return { objects: [...this.values.keys()].map((key) => ({ key })), truncated: false };
  }
}

async function login() {
  const env = { MEMBERS_KV: new MemoryKV(), MEMBERS_BUCKET: new MemoryBucket() };
  const user = await __test.createOrUpdateUser(env, {
    provider: "github", provider_id: String(Math.random()), username: "anna", name: "Anna"
  });
  const session = await __test.createSession(env, user.id);
  const token = session.sessionToken;
  const call = async (path, options = {}) => {
    const response = await authWorker.fetch(
      new Request(`https://g4f.space/members/api/${path}`, {
        ...options,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
      }),
      env,
      { waitUntil() {}, passThroughOnException() {} }
    );
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  return { env, user, call };
}

test("changing the name answers with the changed account", async () => {
  const { call } = await login();
  const { status, body } = await call("user/update", {
    method: "POST", body: JSON.stringify({ name: "Anna B." })
  });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.user.name, "Anna B.");
  assert.equal(body.user.api_keys, undefined);
  assert.equal((await call("user")).body.user.name, "Anna B.");
});

test("rate limits show the counters of the API worker", async () => {
  const { env, user, call } = await login();
  const unused = await call("rate-limit");
  assert.equal(unused.status, 200, JSON.stringify(unused.body));
  assert.equal(unused.body.usage.day.tokens, 0);

  const now = Date.now();
  await env.MEMBERS_KV.put(
    `rate_limit:${user.id}:day`, JSON.stringify({ tokens: 120, requests: 3, timestamp: now })
  );
  await env.MEMBERS_KV.put(
    `rate_limit:${user.id}:hour`, JSON.stringify({ tokens: 99, requests: 9, timestamp: now - 7200000 })
  );
  const { body } = await call("rate-limit");
  assert.equal(body.usage.day.tokens, 120);
  assert.equal(body.usage.day.requests, 3);
  assert.equal(body.usage.hour.tokens, 0);

  assert.equal((await call("rate-limit/check", { method: "POST" })).body.allowed, true);
  await env.MEMBERS_KV.put(
    `rate_limit:${user.id}:day`, JSON.stringify({ tokens: 1e12, requests: 3, timestamp: now })
  );
  const refused = await call("rate-limit/check", { method: "POST" });
  assert.equal(refused.status, 429);
  assert.equal(refused.body.error.window, "day");
  assert.ok(Number(refused.headers.get("Retry-After")) > 0);
});
