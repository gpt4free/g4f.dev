import assert from "node:assert/strict";

import worker from "./pollinations.js";

// A model may be requested by any alias from the Pollinations model list;
// the worker checks and forwards the canonical name.
const textModels = [
  { name: "openai", aliases: ["gpt-5-nano", "openai-fast"], pricing: { promptTextTokens: 0, completionTextTokens: 0 } },
  { name: "claude", aliases: ["claude-sonnet"], paid_only: true, pricing: { promptTextTokens: 1e-6, completionTextTokens: 5e-6 } },
];
const imageModels = [
  { name: "flux", aliases: ["flux-schnell"], pricing: { completionImageTokens: 0 } },
];
const sent = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
  if (url === "https://gen.pollinations.ai/text/models") return json(textModels);
  if (url === "https://gen.pollinations.ai/image/models") return json(imageModels);
  if (url === "https://image.pollinations.ai/models") return json(["flux"]);
  if (url.includes("/chat/completions")) {
    const body = JSON.parse(init.body);
    sent.push(body.model);
    return json({ id: "x", object: "chat.completion", model: body.model,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  }
  return json({ error: "unexpected " + url }, 500);
};

const env = { POLLINATIONS_API_KEY: "sk_server" };
const ctx = { waitUntil() {} };
async function chat(model) {
  const request = new Request("https://pollinations.g4f.space/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.7" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
  });
  return worker.fetch(request, env, ctx);
}

try {
  let response = await chat("gpt-5-nano");
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(sent.at(-1), "openai", "alias is sent upstream as the canonical name");

  response = await chat("OpenAI-Fast");
  assert.equal(response.status, 200);
  assert.equal(sent.at(-1), "openai", "alias match is case-insensitive");

  // A paid model's alias is still paid: no server-key bypass via aliases.
  response = await chat("claude-sonnet");
  assert.equal(response.status, 404);
  assert.match(await response.text(), /claude/);

  response = await chat("no-such-model");
  assert.equal(response.status, 404);
  console.log("pollinations aliases: ok");
} finally {
  globalThis.fetch = realFetch;
}
