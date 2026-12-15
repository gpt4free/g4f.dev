import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { aggregateStats, setStatsRanker } from "../stats-aggregate.js";
import { createRanker } from "./bridge.mjs";
import { fixture, mockBindings, offline, reducerFromBaseline, route } from "./fixtures.mjs";

offline();
const reference = reducerFromBaseline();
const module = new WebAssembly.Module(readFileSync(new URL("./rank.wasm", import.meta.url)));
assert.deepEqual(WebAssembly.Module.imports(module), []);
const raw = new WebAssembly.Instance(module).exports;
const initialMemory = raw.memory.buffer.byteLength;
assert.equal(raw.capacity(), 32768);
assert.equal(raw.rank_ptr(raw.capacity() + 1), 0);
assert.equal(raw.rank_ptr(-1), 0);
assert.equal(raw.memory.buffer.byteLength, initialMemory);
const ranker = createRanker(module);
const direct = weights => ranker(weights.map(requests => ({requests, errors: 0})));
assert.equal(direct(Array(255).fill(1)), null);
for (const x of [0.125, -1, NaN, 2 ** 32, Infinity]) {
  assert.equal(direct(Array(255).fill(1).concat(x)), null);
}
assert.equal(direct(Array(32769).fill(1)), null);
// A failed optional instance must still produce the exact JSON response.
const savedWarn = console.warn;
let rankerErrors = 0;
try {
  console.warn = () => { rankerErrors++; };
  setStatsRanker(createRanker(null));
  const args = fixture(512, 1);
  assert.deepEqual(aggregateStats(...args), reference(...args, false));
  assert.equal(rankerErrors, 1);
} finally {
  console.warn = savedWarn;
}
let seed = 257;
const random = () => seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
for (const n of [256, 257, 2048, 32768, 256, 1024]) {
  for (const mask of [0, 1, 7, 0xff, 0xffff, 0xffffff, 0xffffffff]) {
    const values = Array.from({length: n}, () => (random() & mask) >>> 0);
    const expected = values.map((_, i) => i).sort((a, b) => values[b] - values[a]);
    assert.deepEqual(Array.from(direct(values)), expected);
  }
}
console.log("PASS: Wasm ABI, no imports, bounds, stable ties and all four radix widths");
let fast = 0, fallback = 0, checked = 0;
function verify(args) {
  const expected = reference(...args, false);
  setStatsRanker(null);
  assert.deepEqual(aggregateStats(...args), expected);
  setStatsRanker(rows => {
    const result = ranker(rows);
    if (result) fast++; else fallback++;
    return result;
  });
  const actual = aggregateStats(...args);
  assert.deepEqual(actual, expected);
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
  checked++;
}
for (const n of [0, 1, 255, 256, 257, 1000, 32768, 32769]) verify(fixture(n));
for (let t = 0; t < 100; t++) {
  const n = 256 + random() % 2304;
  const args = fixture(n, 1, n, random() % 300, random());
  for (const row of args[0]) row.requests = 1 + (random() >>> (t % 4 * 8));
  verify(args);
}
for (let t = 0; t < 300; t++) {
  const n = 1 + random() % 1350;
  const args = fixture(n, 1 + random() % 60, 1 + random() % (n + 500), random() % 200, random());
  const [usage, errors] = args;
  args[4] = (t % 3 === 1);
  for (let i = 0; i < n; i += 39) {
    const row = usage[i];
    row.model = [null, "α", "unknown", "__proto__", "тест", "", "中文", "🌐"][random() % 8];
    row.requests = [0, "14", null, -1, 2 ** 24, 1, 99, 256][random() % 8];
    row.tokens = "8";
  }
  if (t % 4 === 3) usage.at(-1).requests = 2 ** 33;
  if (t % 4 === 2) usage.at(-1).requests = 3.25;
  errors.push({ server: "unseen", model: "unknown", errors: "26" });
  verify(args);
}
assert.ok(fast > 0 && fallback > 0);
console.log("PASS: " + checked + " exact comparisons with upstream + JS fallback (" + fast + " Wasm rankings, " + fallback + " fallbacks)");
const { default: worker } = await import("../api-worker.js");
await Promise.all([128, 256, 2048, 1024, 32, 4096, 513, 2000].map(async n => {
  const args = fixture(n);
  const result = await route(worker, mockBindings(args));
  assert.deepEqual(JSON.parse(result), reference(...args, false));
}));
console.log("PASS: eight concurrent cache-miss Worker responses with mock DB and KV");
