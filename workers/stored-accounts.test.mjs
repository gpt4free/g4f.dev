// The members worker and every isolate of the API worker keep copies of an
// account. A change must start from the stored record, not from such a copy.
import assert from "node:assert/strict";
import test from "node:test";

class Store {
  constructor() { this.values = new Map(); }
  async get(key) {
    const value = this.values.get(key);
    if (value === undefined) return null;
    return this.asObject ? { json: async () => JSON.parse(value) } : value;
  }
  async put(key, value) { this.values.set(key, String(value)); }
  async delete(key) { this.values.delete(key); }
  async list() { return { keys: [], objects: [] }; }
}

globalThis.caches = { default: { async match() {}, async put() {} } };
// Usage counters are written a few seconds after a request.
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = (run, delay, ...rest) => realTimeout(run, delay >= 10000 ? delay : Math.min(delay, 10), ...rest);
const upstream = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url).includes("providers.json")) return Response.json({ providers: {} });
  if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "m" }] });
  upstream.push({ url: String(url), body: init.body && JSON.parse(init.body) });
  return Response.json({
    choices: [{ message: { role: "assistant", content: `answer ${upstream.length}` } }],
    usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 }
  });
};

let copies = 0;
// One more running copy of a worker, with its own memory.
const isolate = async (name) => (await import(`./${name}.js?isolate=${++copies}`)).default;

async function account() {
  const bucket = Object.assign(new Store(), { asObject: true });
  const env = { MEMBERS_KV: new Store(), MEMBERS_BUCKET: bucket };
  const user = {
    id: "u1", username: "anna", provider: "github", tier: "pro", api_keys: [],
    custom_servers: [{ id: "srv_first", label: "first", base_url: "https://first.example/v1", api_keys: "k", allowed_models: ["m"] }]
  };
  await bucket.put("users/u1.json", JSON.stringify(user));
  await env.MEMBERS_KV.put("session:gfs_1", JSON.stringify({ user_id: "u1", expires_at: new Date(Date.now() + 1e7) }));
  const pending = [];
  const call = async (worker, path, body) => {
    const response = await worker.fetch(new Request(`https://g4f.space${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer gfs_1", "Content-Type": "application/json" },
      body: body && JSON.stringify(body)
    }), env, { waitUntil: (promise) => pending.push(promise) });
    const text = await response.text();
    while (pending.length) await pending.shift();
    assert.equal(response.status, 200, text);
    return JSON.parse(text);
  };
  const stored = () => JSON.parse(bucket.values.get("users/u1.json") || "null");
  let asked = 0;
  const chat = (worker) => call(worker, "/custom/srv_first/chat/completions", {
    model: "m", messages: [{ role: "user", content: `question ${++asked}` }]
  });
  return { env, call, chat, stored };
}
const labels = (user) => user.custom_servers.map((server) => server.label);

test("counting usage keeps keys and servers that were added elsewhere", async () => {
  const { call, chat, stored } = await account();
  const [busy, other, members] = [await isolate("api-worker"), await isolate("api-worker"), await isolate("auth-worker")];
  await chat(busy);
  assert.equal(stored().custom_servers[0].usage.requests, 1);

  const { api_key: apiKey } = await call(members, "/members/api/keys/generate", { name: "cli" });
  assert.ok(apiKey);
  await call(other, "/custom/api/servers/create", { label: "second", base_url: "https://second.example/v1" });
  await chat(busy);

  assert.equal(stored().custom_servers[0].usage.requests, 2);
  assert.deepEqual(labels(stored()), ["first", "second"]);
  assert.deepEqual(stored().api_keys.map((key) => key.name), ["cli"]);

  // A deleted server stays deleted.
  const second = stored().custom_servers[1].id;
  await call(other, "/custom/api/servers/delete", { server_id: second });
  await chat(busy);
  assert.deepEqual(labels(stored()), ["first"]);
});

test("servers added on two isolates are both kept", async () => {
  const { call, stored } = await account();
  const [one, two] = [await isolate("api-worker"), await isolate("api-worker")];
  await call(one, "/custom/api/servers");
  await call(two, "/custom/api/servers");
  for (const [worker, label] of [[one, "a"], [two, "b"], [one, "c"]]) {
    await call(worker, "/custom/api/servers/create", { label, base_url: `https://${label}.example/v1` });
  }
  assert.deepEqual(labels(stored()), ["first", "a", "b", "c"]);
  await call(two, "/custom/api/servers/update", { server_id: "srv_first", label: "renamed" });
  assert.deepEqual(labels(stored()), ["renamed", "a", "b", "c"]);
});

test("changing the account keeps servers and keys that were added elsewhere", async () => {
  const { call, stored } = await account();
  const [api, one, two] = [await isolate("api-worker"), await isolate("auth-worker"), await isolate("auth-worker")];
  await call(one, "/members/api/user");
  await call(two, "/members/api/user");
  await call(api, "/custom/api/servers/create", { label: "second", base_url: "https://second.example/v1" });
  await call(one, "/members/api/keys/generate", { name: "cli" });
  await call(two, "/members/api/user/update", { name: "Anna B." });

  assert.equal(stored().name, "Anna B.");
  assert.deepEqual(labels(stored()), ["first", "second"]);
  assert.deepEqual(stored().api_keys.map((key) => key.name), ["cli"]);

  await call(one, "/members/api/keys/revoke", { key_id: stored().api_keys[0].id });
  await call(two, "/members/api/user/update", { name: "Anna C." });
  assert.deepEqual(stored().api_keys, []);
});

test("counting usage does not bring a deleted account back", async () => {
  const { env, chat, stored } = await account();
  const busy = await isolate("api-worker");
  await chat(busy);
  await env.MEMBERS_BUCKET.delete("users/u1.json");
  await chat(busy);
  assert.equal(stored(), null);
});

test("an answer is only reused for the same prompt and options", async () => {
  const { call } = await account();
  const cache = new Map();
  globalThis.caches.default = {
    async match(request) { return cache.get(request.url)?.clone(); },
    async put(request, response) { cache.set(request.url, response); }
  };
  try {
    const worker = await isolate("api-worker");
    const ask = async (body) => (await call(worker, "/custom/srv_first/chat/completions", {
      model: "m", messages: [{ role: "user", content: "Reply with exactly: pong" }], ...body
    })).choices[0].message.content;
    const say = (content) => ({ messages: [{ role: "user", content }] });
    const pong = await ask();
    assert.equal(await ask(), pong);
    assert.equal(await ask({ messages: [{ role: "system", content: "Be brief" }, ...say("Reply with exactly: pong").messages] }), pong);
    assert.notEqual(await ask(say("Reply with exactly: banana")), pong);

    const text = await ask(say("List three colors"));
    assert.equal(await ask({ ...say("List three colors"), user: "someone" }), text);
    assert.notEqual(await ask({ ...say("List three colors"), response_format: { type: "json_object" } }), text);
    assert.notEqual(await ask({ ...say("List three colors"), tools: [{ type: "function", function: { name: "f" } }] }), text);
  } finally {
    globalThis.caches.default = { async match() {}, async put() {} };
  }
});

test("a private server found by its model name counts its own usage", async () => {
  const { call, env, stored } = await account();
  const worker = await isolate("api-worker");
  await call(worker, "/v1/chat/completions", { model: "m", messages: [{ role: "user", content: "by model" }] });
  assert.equal(stored().custom_servers[0].usage?.requests, 1);
  assert.ok([...env.MEMBERS_BUCKET.values.keys()].some((key) => key.startsWith("custom_servers/u1/srv_first/usage/")));
  await call(worker, "/v1/chat/completions", { model: "first:m", messages: [{ role: "user", content: "by label" }] });
  assert.equal(stored().custom_servers[0].usage.requests, 2);
});
