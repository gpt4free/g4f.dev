import test from "node:test";
import assert from "node:assert/strict";
import { aggregateStats } from "./stats-aggregate.js";

test("stats merge numeric strings, preserve stable ties and count invisible errors", () => {
  const usage = [
    { server: "beta", model: "ні", requests: "5", tokens: "20" },
    { server: "alpha", model: "ні", requests: 6, tokens: 24 },
    { server: "beta", model: null, requests: 1, tokens: 4 },
    { server: "", model: "__proto__", requests: 1, tokens: 2 }
  ];
  const errors = [{ server: "error-only", model: "ні", errors: "5" }];
  const result = aggregateStats(usage, errors, "then", 24, true);
  assert.deepEqual(result.servers.map(r => r.server), ["beta", "alpha", "unknown"]);
  assert.deepEqual(result.models.map(r => r.model), ["ні", "unknown", "__proto__"]);
  assert.equal(result.models[0].success_rate, 0.6875);
  assert.equal(result.models[0].tokens, 44);
  assert.equal(result.servers[0].tokens, 24);
  assert.deepEqual(result.totals,
    { requests: 13, errors: 5, error_count: 5, tokens: 50, success_rate: 0.7222 });
  assert.equal(result.partial, true);
});

test("an empty stats result has the existing wire shape", () => {
  assert.deepEqual(aggregateStats([], [], "when", 1, false), {
    since: "when", hours: 1,
    totals: { requests: 0, errors: 0, error_count: 0, tokens: 0, success_rate: 0 },
    servers: [], models: [], partial: false
  });
});
