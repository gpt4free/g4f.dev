// Loads /chat/ in the Lightpanda headless browser (via raw CDP, no npm
// dependencies — Node >= 22 has a global WebSocket client) and fails on
// JavaScript errors: uncaught exceptions and console.error calls.
//
// Usage:
//   node scripts/check-chat-js-errors.mjs [url]
//   LIGHTPANDA_BIN=./lightpanda node scripts/check-chat-js-errors.mjs http://127.0.0.1:8931/chat/
//
// The script starts `lightpanda serve` itself on a scratch port and kills
// it afterwards. Set CDP_ENDPOINT=ws://127.0.0.1:9222 to reuse a running
// Lightpanda instead. SETTLE_MS overrides the post-load settle time
// (default 8000). On failure the DOM is dumped to chat-dom-dump.html
// (override with DOM_DUMP=path, disable with DOM_DUMP=).
//
// Failed network requests are reported separately and do not fail the
// check, except same-origin script/stylesheet/document loads (a missing
// local asset is a real bug). Backend API calls fail in CI because no g4f
// server runs there; external calls (MCP, cake credits, CDNs) may fail
// for network/CORS reasons unrelated to the page code. Known-benign
// console errors are allowlisted below, each with its reason — anything
// not matching fails the check.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const URL_TO_CHECK = process.argv[2] || "http://127.0.0.1:8931/chat/";
const SETTLE_MS = Number(process.env.SETTLE_MS || 8000);
const DOM_DUMP = process.env.DOM_DUMP ?? "chat-dom-dump.html";

// Console errors that are expected without a backend / with restricted
// network, and are not page-code bugs. Keep this list short and specific.
const ALLOWLIST = [
  {
    pattern: /Error fetching tools from https?:\/\/\S+\/mcp/,
    reason: "MCP server unreachable/CORS-blocked in CI (no backend, external host)",
  },
  {
    pattern: /Failed to fetch|fetch error|NetworkError|Load failed/i,
    reason: "network fetch failure (backend/external service unavailable in CI)",
  },
  {
    // The static file server answers /backend-api/* with an HTML 404 page,
    // so the version/providers fetch fails parsing it as JSON.
    pattern: /SyntaxError: Unexpected token '<', "<!DOCTYPE /,
    reason: "backend API absent in CI (HTML 404 parsed as JSON)",
  },
];

const errors = [];        // fatal: uncaught exceptions, console.error
const allowed = [];       // allowlisted console errors
const failedRequests = []; // reported only
let lastEventAt = Date.now();

function classifyConsoleError(text) {
  const hit = ALLOWLIST.find((entry) => entry.pattern.test(text));
  if (hit) allowed.push({ text, reason: hit.reason });
  else errors.push(`console.error: ${text}`);
}

// ── Start Lightpanda (unless CDP_ENDPOINT points at a running one) ──────
let lightpanda = null;
let endpoint = process.env.CDP_ENDPOINT;
if (!endpoint) {
  const bin = process.env.LIGHTPANDA_BIN || "lightpanda";
  const port = 9222 + Math.floor(Math.random() * 500);
  endpoint = `ws://127.0.0.1:${port}/`;
  lightpanda = spawn(bin, ["serve", "--host", "127.0.0.1", "--port", String(port)], {
    env: { ...process.env, LIGHTPANDA_DISABLE_TELEMETRY: "true" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  lightpanda.stderr.on("data", () => {}); // drain; page errors come via CDP
  lightpanda.on("error", (err) => {
    console.error(`✘ could not start Lightpanda (${bin}): ${err.message}`);
    console.error("  Download it: curl -L -o lightpanda https://github.com/lightpanda-io/browser/releases/download/nightly/lightpanda-x86_64-linux && chmod a+x lightpanda");
    process.exit(2);
  });
}

async function connect(url, retries = 50) {
  for (let i = 0; ; i++) {
    try {
      const ws = new WebSocket(url);
      await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = reject;
      });
      return ws;
    } catch (err) {
      if (i >= retries) throw new Error(`cannot connect to Lightpanda CDP at ${url}: ${err.message || err}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

const ws = await connect(endpoint);
let nextId = 0;
const pending = new Map();
let loadFired = false;

ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
    return;
  }
  lastEventAt = Date.now();
  const p = msg.params || {};
  if (msg.method === "Page.loadEventFired") loadFired = true;
  else if (msg.method === "Runtime.exceptionThrown") {
    const d = p.exceptionDetails || {};
    const text = d.exception?.description || d.text || "unknown exception";
    errors.push(`uncaught exception: ${text.split("\n").slice(0, 4).join("\n    ")}`);
  } else if (msg.method === "Runtime.consoleAPICalled" && p.type === "error") {
    const text = (p.args || [])
      .map((a) => a.value ?? a.description ?? a.type)
      .join(" ");
    classifyConsoleError(text);
  } else if (msg.method === "Network.loadingFailed") {
    failedRequests.push({ url: p.requestId, error: p.errorText, type: p.type });
  } else if (msg.method === "Network.responseReceived" && p.response?.status >= 400) {
    failedRequests.push({ url: p.response.url, error: `HTTP ${p.response.status}`, type: p.type });
  }
  // Track request URLs so loadingFailed entries can be named.
  if (msg.method === "Network.requestWillBeSent") {
    requestUrls.set(p.requestId, p.request?.url);
  }
};
const requestUrls = new Map();

function send(method, params = {}, sessionId) {
  return new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}

try {
  const created = await send("Target.createTarget", { url: "about:blank" });
  const targetId = created.result?.targetId;
  if (!targetId) throw new Error(`Target.createTarget failed: ${JSON.stringify(created)}`);
  const attached = await send("Target.attachToTarget", { targetId, flatten: true });
  const sessionId = attached.result?.sessionId;
  for (const method of ["Page.enable", "Runtime.enable", "Log.enable", "Network.enable"]) {
    await send(method, {}, sessionId);
  }
  console.log(`Loading ${URL_TO_CHECK} in Lightpanda…`);
  const nav = await send("Page.navigate", { url: URL_TO_CHECK }, sessionId);
  if (nav.result?.errorText) errors.push(`navigation failed: ${nav.result.errorText}`);

  // Wait for load, then settle until the page goes quiet (cap 45s total).
  const deadline = Date.now() + 45000;
  const loadDeadline = Date.now() + 30000;
  while (!loadFired && Date.now() < loadDeadline) {
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!loadFired) errors.push("page load event did not fire within 30s");
  const settleStart = Date.now();
  while (Date.now() < deadline) {
    const quietFor = Date.now() - lastEventAt;
    if (Date.now() - settleStart >= SETTLE_MS && quietFor >= 2000) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  const title = await send("Runtime.evaluate",
    { expression: "document.title", returnByValue: true }, sessionId);
  console.log(`Page title: ${title.result?.result?.value ?? "(unknown)"}`);

  // Same-origin script/style/document failures are real bugs, not CI noise.
  const origin = new URL(URL_TO_CHECK).origin;
  for (const req of failedRequests) {
    req.url = requestUrls.get(req.url) || req.url;
    let sameOrigin = false;
    try { sameOrigin = new URL(req.url).origin === origin; } catch {}
    if (sameOrigin && ["Script", "Stylesheet", "Document"].includes(req.type)
        && !req.url.includes("/backend-api/")) {
      errors.push(`failed to load ${req.type.toLowerCase()}: ${req.url} (${req.error})`);
    }
  }

  if (errors.length && DOM_DUMP) {
    try {
      const dom = await send("Runtime.evaluate",
        { expression: "document.documentElement.outerHTML", returnByValue: true }, sessionId);
      if (dom.result?.result?.value) {
        writeFileSync(DOM_DUMP, dom.result.result.value);
        console.log(`DOM dumped to ${DOM_DUMP}`);
      }
    } catch {}
  }
} finally {
  try { ws.close(); } catch {}
  if (lightpanda) lightpanda.kill();
}

if (allowed.length) {
  console.log(`\nAllowlisted console errors (${allowed.length}):`);
  for (const a of allowed) console.log(`  - ${a.text.slice(0, 200)}\n    (${a.reason})`);
}
if (failedRequests.length) {
  console.log(`\nFailed requests (reported, not fatal unless same-origin asset):`);
  const seen = new Set();
  for (const r of failedRequests) {
    const line = `  - [${r.type}] ${r.url} (${r.error})`;
    if (!seen.has(line)) { seen.add(line); console.log(line); }
  }
}
if (errors.length) {
  console.error(`\n✘ ${errors.length} JS error(s) on ${URL_TO_CHECK}:`);
  for (const e of errors) console.error(`  - ${e}`);
  console.error("\nNote: Lightpanda is beta software with partial Web API coverage —");
  console.error("verify a failure is a page bug, not a missing browser API, before fixing the page.");
  process.exit(1);
}
console.log(`\n✔ No JS errors on ${URL_TO_CHECK}`);
