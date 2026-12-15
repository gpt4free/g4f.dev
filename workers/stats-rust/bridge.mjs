// Workerd supplies a precompiled module. Instantiate once per isolate,
// only if a sufficiently large uncached list reaches us.
export function createRanker(module) {
  let wasm, counts;
  let disabled = false;
  return function rankAttempts(rows) {
    if (disabled || rows.length < 256) return null;
    try {
      if (!wasm) {
        wasm = new WebAssembly.Instance(module).exports;
        counts = new Uint32Array(wasm.memory.buffer, wasm.counts_ptr(), wasm.capacity());
      }
      if (rows.length > counts.length) return null;
      for (let i = 0; i < rows.length; i++) {
        const attempts = rows[i].requests + rows[i].errors;
        counts[i] = attempts;
        // Do not silently truncate fractional, negative or overflowing input.
        if (counts[i] !== attempts) return null;
      }
      const ptr = wasm.rank_ptr(rows.length);
      // Consume synchronously before ranking the next list on this isolate.
      return ptr ? new Uint32Array(wasm.memory.buffer, ptr, rows.length) : null;
    } catch {
      // An optional optimization must never turn a stats request into a 500.
      disabled = true;
      console.warn("Stats ranker unavailable; using native sort on this isolate.");
      return null;
    }
  };
}
