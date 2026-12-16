# Optional Rust ranking for GET /api/stats

The g4f.dev repository owns the g4f.space Worker. This change concerns only
the documented server/model success-rate statistics endpoint. It does not
change generation, the Python SDK, billing, routing, or the dashboard HTML
(which reads a different endpoint).

The normal router continues to use JavaScript. It aggregates counters with
one lookup per key, sorts before constructing the response rows, and avoids
dynamic property names. No extra build or Wasm dependency is required.

The optional entry imports a precompiled Rust module and the same router.
For a list of 256–32,768 keys it copies **only numeric attempts** into fixed
scratch space, ranks them in at most four stable radix passes, and immediately
consumes the returned index view. A view lasts only until the next call.
No awaits or callbacks can interleave the two operations. This path never
copies server/model names, credentials or source records to Wasm. Small and
oversized lists, values outside u32 and failed instantiation use native sort.
JSON, D1/KV reads, cache behaviour and partial results remain in the Worker.

**Recommendation:** keep the tuned JavaScript path as default. Large uncached
lists benefit from radix sorting but a JS implementation of the same algorithm
performs similarly; most small lists do not need it. Do not change the production
entry point without profiling representative traffic and the cost of cold starts.

## Local checks

From the repository root, Node 24, Rust 1.100.1 (or compatible) and the
wasm32-unknown-unknown standard library. No third-party Rust crates required.
The build script uses rustc directly. Tests comparing to upstream expect the
unmodified commit bc13c5dbd983e310a29c46054fe4399e716f8bc7 in local Git history,
or ORIGINAL_WORKER pointing to that exact workers/api-worker.js file. Its
SHA-256 is checked before running differential tests or the benchmark.

    node --test workers/stats-aggregate.test.mjs workers/stats-route.test.mjs
    sh workers/stats-rust/build.sh
    rustc --edition 2021 --test -O workers/stats-rust/rank.rs -o /tmp/g4f-rank-test
    /tmp/g4f-rank-test
    node workers/stats-rust/verify.mjs
    node workers/stats-rust/benchmark.mjs > benchmark.json
    node workers/stats-rust/benchmark.mjs --modest > modest.json
    node workers/stats-rust/cold.mjs > cold.json

To test the optional router locally in the actual Workers runtime, install
Miniflare in an isolated directory and provide its location. This uses an
ephemeral D1 database, KV and Cache API; outbound Worker requests are blocked.

    MF_ROOT="$(mktemp -d)"
    npm install --prefix "$MF_ROOT" --no-audit --no-fund --ignore-scripts miniflare@5.20261208.1
    MF_ROOT="$MF_ROOT" node workers/stats-rust/workerd-smoke.mjs

The optional module is built at workers/stats-rust/rank.wasm. The alternate
entry is workers/stats-rust/entry.mjs; it imports this precompiled module and
re-exports the regular router. Keep the existing wrangler.toml as-is for the
normal JavaScript path. The .wasm output is intentionally not in Git.

References:
- https://github.com/gpt4free/g4f.dev/blob/bc13c5dbd983e310a29c46054fe4399e716f8bc7/workers/README.md#success-rate-statistics
- https://developers.cloudflare.com/workers/runtime-apis/webassembly/
- https://developers.cloudflare.com/workers/wrangler/bundling/
