// API keys, the token for other workers, and the public list of new members.
import assert from "node:assert/strict";
import test from "node:test";
import worker from "./auth-worker.js";

class Store {
  constructor() { this.values = new Map(); }
  async get(key, options) {
    const value = this.values.get(key);
    if (value === undefined) return null;
    if (this.asObject) return { json: async () => JSON.parse(value) };
    return options?.type === "json" ? JSON.parse(value) : value;
  }
  async put(key, value) { this.values.set(key, String(value)); }
  async delete(key) { this.values.delete(key); }
  async list() { return { keys: [], objects: [] }; }
}
let accounts = 0;
async function setup(fields = {}) {
  const id = `u${++accounts}`;
  const bucket = Object.assign(new Store(), { asObject: true });
  const env = { MEMBERS_KV: new Store(), MEMBERS_BUCKET: bucket, JWT_SECRET: "test" };
  await bucket.put(`users/${id}.json`, JSON.stringify({ id, username: "anna", provider: "github", tier: "new", api_keys: [], ...fields }));
  await env.MEMBERS_KV.put(`session:gfs_${id}`, JSON.stringify({ user_id: id, expires_at: new Date(Date.now() + 1e7) }));
  const call = async (path, { body, token = `gfs_${id}` } = {}) => {
    const response = await worker.fetch(new Request(`https://auth.g4f.space${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body)
    }), env, { waitUntil() {} });
    return { status: response.status, data: await response.json() };
  };
  return { env, call, stored: () => JSON.parse(bucket.values.get(`users/${id}.json`)) };
}

test("a revoked key stops working at once", async () => {
  const { call } = await setup();
  const { data } = await call("/members/api/keys/generate", { body: { name: "cli" } });
  const validate = () => call("/members/api/keys/validate", { token: data.api_key });
  assert.equal((await validate()).status, 200);
  await call("/members/api/keys/revoke", { body: { key_id: data.key_data.id } });
  assert.equal((await validate()).status, 401);
});

test("a request with a wrong lifetime does not cost the oldest key", async () => {
  const { call, stored } = await setup();
  const keys = [];
  // The next key would replace the oldest one.
  for (let made; !made?.data.revoked_key; keys.push(made.data.api_key)) {
    made = await call("/members/api/keys/generate", { body: { expires_days: "30" } });
    assert.equal(made.status, 200);
  }
  const before = stored().api_keys;
  for (const expires_days of [-1, 0.001, "soon", 1e9]) {
    assert.equal((await call("/members/api/keys/generate", { body: { expires_days } })).status, 400, String(expires_days));
  }
  assert.deepEqual(stored().api_keys, before);
  assert.equal((await call("/members/api/keys/validate", { token: keys.at(-1) })).status, 200);
});

test("the token for other workers can hold any name", async () => {
  for (const username of ["anna", "Jürgen", "Олена 🌻"]) {
    const { call } = await setup({ username });
    const { status, data } = await call("/members/api/jwt");
    assert.equal(status, 200);
    assert.equal(JSON.parse(atob(data.token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).username, username);
  }
});

test("a short list of new members does not shorten it for everyone", async () => {
  const { env, call } = await setup();
  const users = Array.from({ length: 30 }, (_, i) => ({ id: `n${i}`, username: `n${i}` }));
  await env.MEMBERS_KV.put("recent_users_index", JSON.stringify({ users }));
  const list = async (limit) => (await call(`/members/api/recent-users?limit=${limit}`)).data.users.length;
  assert.equal(await list(1), 1);
  assert.equal(await list(20), 20);
  assert.equal(await list(100), 30);
});

test("the usage history reads a limited number of days", async () => {
  const { call } = await setup();
  assert.equal((await call("/members/api/usage/history?days=5000")).data.history.length, 90);
  assert.equal((await call("/members/api/usage/history?days=x")).data.history.length, 7);
});
