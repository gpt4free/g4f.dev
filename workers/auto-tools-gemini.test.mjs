// Auto-model requests that carry tools try the Gemini auto server first;
// requests without tools keep the shuffled auto pool.
//
// Run with: node workers/auto-tools-gemini.test.mjs

import assert from "node:assert/strict";

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input.url;
  if (url === "https://g4f.dev/dist/js/providers.json") {
    return new Response(JSON.stringify({
      providers: {},
      serverDefaultModels: {},
      autoProviders: { srv_a: "nvidia", srv_g: "gemini", srv_b: "ollama", srv_c: "openrouter" },
    }), { headers: { "Content-Type": "application/json" } });
  }
  return new Response("{}", { status: 404 });
};
globalThis.caches = { default: { async match() { return undefined; }, async put() {} } };

const worker = await import("./api-worker.js");
const order = worker._autoProviderOrderForTest;
// Any request loads providers.json.
await worker.default.fetch(new Request("https://g4f.space/v1/models"), {}, { waitUntil() {} }).catch(() => {});

for (let i = 0; i < 20; i++) {
  const withTools = order({ tools: [{ type: "function", function: { name: "f" } }] });
  assert.equal(withTools[0], "srv_g", "tools go to gemini first");
  assert.deepEqual([...withTools].sort(), ["srv_a", "srv_b", "srv_c", "srv_g"], "the rest stay as fallback");
}
assert.deepEqual([...order({ tools: [] })].sort(), ["srv_a", "srv_b", "srv_c", "srv_g"]);
assert.equal(order({}).length, 4);
globalThis.fetch = realFetch;
console.log("PASS: tool requests prefer the gemini auto server");
