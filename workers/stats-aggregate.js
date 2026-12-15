// Only the opt-in Worker installs a ranker. Default: native stable sort.
let rankAttempts;
export function setStatsRanker(ranker) {
  rankAttempts = ranker;
}

function successRate(requests, errors) {
  const attempts = requests + errors;
  return attempts > 0 ? Math.round((requests / attempts) * 1e4) / 1e4 : 0;
}

function add(map, key, requests, errors, tokens) {
  const row = map.get(key);
  if (row) {
    row.requests += requests;
    row.errors += errors;
    row.tokens += tokens;
  } else {
    map.set(key, { key, requests, errors, tokens });
  }
}

function byAttempts(a, b) {
  return (b.requests + b.errors) - (a.requests + a.errors);
}

function toList(map, servers) {
  const rows = Array.from(map.values());
  const order = rankAttempts?.(rows);
  if (!order) rows.sort(byAttempts);
  const result = [];
  for (let i = 0; i < rows.length; i++) {
    const { key, requests, errors, tokens } = rows[order ? order[i] : i];
    if (!(requests > 0)) continue;
    const success_rate = successRate(requests, errors);
    // Predictable object shapes; only materialize visible rows.
    result.push(servers
      ? { server: key, requests, errors, error_count: errors, tokens, success_rate }
      : { model: key, requests, errors, error_count: errors, tokens, success_rate });
  }
  return result;
}

export function aggregateStats(usageRows, errorRows, since, hours, partial) {
  const servers = new Map();
  const models = new Map();
  let requests = 0, tokens = 0, errors = 0;
  for (const row of usageRows) {
    const count = Number(row.requests) || 0;
    const used = Number(row.tokens) || 0;
    add(servers, row.server || "unknown", count, 0, used);
    add(models, row.model || "unknown", count, 0, used);
    requests += count;
    tokens += used;
  }
  for (const row of errorRows) {
    const count = Number(row.errors) || 0;
    add(servers, row.server || "unknown", 0, count, 0);
    add(models, row.model || "unknown", 0, count, 0);
    errors += count;
  }
  return {
    since,
    hours,
    totals: { requests, errors, error_count: errors, tokens, success_rate: successRate(requests, errors) },
    servers: toList(servers, true),
    models: toList(models, false),
    partial
  };
}
