// First-use cost, independent V8 processes. Excludes Node startup and disk
// reads. Workerd supplies a precompiled module, so compilation is separate.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createRanker } from "./bridge.mjs";

if (process.argv[2] === "--once") {
  const bytes = readFileSync(new URL("./rank.wasm", import.meta.url));
  const rows = Array.from({ length: 512 }, (_, i) => ({ requests: i * 23 % 509, errors: i % 13 }));
  const start = performance.now();
  const module = new WebAssembly.Module(bytes);
  const afterCompile = performance.now();
  const rank = createRanker(module);
  const order = rank(rows);
  const end = performance.now();
  const total = i => rows[i].requests + rows[i].errors;
  assert.deepEqual(Array.from(order), rows.map((_, i) => i).sort((a, b) => total(b) - total(a)));
  console.log(JSON.stringify({compileMs: afterCompile - start, instantiateAndFirstRankMs: end - afterCompile}));
} else {
  const samples = Array.from({length: 21}, () =>
    JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url), "--once"], {encoding: "utf8"})));
  const median = k => samples.map(x => x[k]).sort((a, b) => a - b)[10];
  console.log(JSON.stringify({
    node: process.version, rows: 512, samples,
    medianCompileMs: median("compileMs"),
    medianInstantiateAndFirstRankMs: median("instantiateAndFirstRankMs")
  }, null, 2));
}
