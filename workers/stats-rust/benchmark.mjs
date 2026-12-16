// Deterministic synthetic workload. No live traffic, providers or user data.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cpus } from "node:os";
import { performance } from "node:perf_hooks";
import { gzipSync } from "node:zlib";
import { aggregateStats, setStatsRanker } from "../stats-aggregate.js";
import { createRanker } from "./bridge.mjs";
import { BASE, fixture, mockBindings, offline, originalSource, reducerFromBaseline, route } from "./fixtures.mjs";

offline();
const moduleBytes = readFileSync(new URL("./rank.wasm", import.meta.url));
const module = new WebAssembly.Module(moduleBytes);
const wasm = createRanker(module);
const original = reducerFromBaseline();
const priorWorker = (await import("data:text/javascript;base64," +
  Buffer.from(originalSource()).toString("base64"))).default;
const { default: patchedWorker } = await import("../api-worker.js");

// Algorithm control: JS using the same stable radix method as Rust, not
// Array.sort. This is a benchmark control only, not a Worker dependency.
function makeJsRadix() {
  const counts = new Uint32Array(32768);
  const left = new Uint32Array(32768), right = new Uint32Array(32768);
  const bins = new Uint32Array(256);
  return (rows) => {
    const n = rows.length;
    if (n < 256 || n > counts.length) return null;
    let max = 0;
    for (let i = 0; i < n; i++) {
      const value = rows[i].requests + rows[i].errors;
      counts[i] = value;
      if (counts[i] !== value) return null;
      max = Math.max(max, value);
      left[i] = i;
    }
    let src = left, dst = right;
    for (let shift = 0; max > 0; shift += 8, max >>>= 8) {
      bins.fill(0);
      for (let i = 0; i < n; i++) bins[(counts[i] >>> shift) & 255]++;
      let offset = 0;
      for (let i = 255; i >= 0; i--) {
        const next = offset + bins[i];
        bins[i] = offset;
        offset = next;
      }
      for (let i = 0; i < n; i++) {
        const id = src[i];
        dst[bins[(counts[id] >>> shift) & 255]++] = id;
      }
      const t = src; src = dst; dst = t;
    }
    return src.subarray(0, n);
  };
}
const methods = [
  {name: "original", fn: original, worker: priorWorker, ranker: null},
  {name: "jsSort", fn: aggregateStats, worker: patchedWorker, ranker: null},
  {name: "jsRadix", fn: aggregateStats, worker: patchedWorker, ranker: makeJsRadix()},
  {name: "rustWasm", fn: aggregateStats, worker: patchedWorker, ranker: wasm}
];

const results = {
  runtime: process.version, v8: process.versions.v8, cpu: cpus()[0].model, baseline: BASE,
  wasmBytes: moduleBytes.length, gzipBytes: gzipSync(moduleBytes).length,
  wasmMemoryBytes: new WebAssembly.Instance(module).exports.memory.buffer.byteLength,
  note: "Warm CPU. Stats misses only. Mocked D1 rows + KV and cache writes; response and background promises consumed. No network.",
  cases: []
};
const repeats = 21;
let check = 0;
function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { medianMs: sorted[Math.floor(sorted.length / 2)], p90Ms: sorted[Math.ceil(sorted.length * 0.9) - 1], samplesMs: values };
}

const cases = process.argv.includes("--modest")
  ? [["overlap", 384, 48, 48], ["mixed", 2048, 64, 128], ["medium", 1024, 64, 256]]
  : [["small", 128, 8, 16], ["shared", 4096, 16, 512], ["wide", 4096, 32, 4096],
     ["stress", 16384, 32, 16384]];
for (const [name, n, perServer, nModels] of cases) {
  const args = fixture(n, perServer, nModels);
  const env = mockBindings(args);
  const expected = original(...args, false);
  const body = await route(priorWorker, env);
  assert.deepEqual(JSON.parse(body), expected);
  for (const method of methods) {
    setStatsRanker(method.ranker);
    assert.equal(JSON.stringify(method.fn(...args, false)), JSON.stringify(expected));
    assert.equal(await route(method.worker, env), body);
  }

  for (const target of ["aggregate", "worker"]) {
    const times = Object.fromEntries(methods.map(m => [m.name, []]));
    const loops = target === "aggregate" ? Math.max(1, Math.floor(20000 / n)) : n < 256 ? 8 : 1;
    for (let trial = 0; trial < repeats + 6; trial++) {
      // Rotate and reverse to reduce warmup, cache and run-order bias.
      const seq = methods.slice(trial % 4).concat(methods.slice(0, trial % 4));
      if (trial % 8 >= 4) seq.reverse();
      for (const method of seq) {
        setStatsRanker(method.ranker);
        const start = performance.now();
        if (target === "worker") {
          for (let i = 0; i < loops; i++) check += (await route(method.worker, env)).length;
        } else {
          for (let i = 0; i < loops; i++) {
            const o = method.fn(...args, false);
            check += o.totals.tokens + o.models[0].requests + o.servers[0].errors;
          }
        }
        if (trial >= 6) times[method.name].push((performance.now() - start) / loops);
      }
    }
    const metrics = Object.fromEntries(methods.map(m => [m.name, distribution(times[m.name])]));
    results.cases.push({name, target, n, perServer, nModels, loops, repeats, metrics});
    console.error(name, target, ...methods.map(m => m.name + "=" + metrics[m.name].medianMs.toFixed(4)));
  }
}
console.log(JSON.stringify({...results, check}, null, 2));
