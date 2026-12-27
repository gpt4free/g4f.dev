// MCP servers and tool calls of the chat.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const script = { exports: {} };
new Function("module", readFileSync(join(import.meta.dirname, "../dist/js/mcp-client.js"), "utf8"))(script);
const MCPClient = script.exports;

function client(options = {}) {
    const store = new Map();
    const calls = [];
    const define = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    define("localStorage", { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: (key) => store.delete(key) });
    define("fetch", async (url, { body, signal }) => {
        const { method, params, id } = JSON.parse(body);
        if (method === "tools/call") {
            calls.push({ url: String(url), ...params });
            await new Promise((resolve, reject) => {
                setTimeout(resolve, options.toolTime || 0);
                signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
            });
            return Response.json({ id, result: { content: [{ type: "text", text: `from ${new URL(url).host}` }] } });
        }
        return Response.json({ id, result: { tools: [{ name: "search" }, { name: "now" }] } });
    });
    return { mcp: new MCPClient(options), calls };
}
const call = (name, args, id = name) => ({ id, function: { name, arguments: args } });

test("the path of a server is kept", () => {
    const { mcp } = client();
    for (const [entered, stored] of [
        ["http://localhost:3000", "http://localhost:3000/mcp"],
        ["https://mcp.example.com/", "https://mcp.example.com/mcp"],
        ["https://mcp.example.com/sse", "https://mcp.example.com/sse"],
        ["https://example.com/api/mcp?key=1", "https://example.com/api/mcp?key=1"],
        ["localhost:8080", "http://localhost:8080/mcp"],
        ["example.org", "https://example.org/mcp"],
    ]) {
        mcp.addServer({ name: entered, url: entered });
        assert.equal(mcp.servers.at(-1).url, stored);
    }
    assert.throws(() => mcp.addServer({ name: "again", url: "example.org/mcp" }), /already exists/);
});

test("a wrong tool call is answered and does not stop the others", async () => {
    const { mcp, calls } = client();
    mcp.addServer({ name: "one", url: "https://one.example" });
    await mcp.fetchAllTools();
    const results = await mcp.executeToolCalls([call("now", ""), call("search", '{"q": '), call("missing", "{}"), call("search", '{"q": "x"}')]);
    assert.deepEqual(results.map((result) => result.role), ["tool", "tool", "tool", "tool"]);
    assert.equal(results[0].content, "from one.example");
    assert.match(JSON.parse(results[1].content).error, /Invalid JSON/);
    assert.match(JSON.parse(results[2].content).error, /missing not found/);
    assert.equal(results[3].content, "from one.example");
    assert.deepEqual(calls.map((entry) => entry.arguments), [{}, { q: "x" }]);
});

test("a tool runs on the server it was selected for", async () => {
    const { mcp } = client();
    mcp.addServer({ name: "one", url: "https://one.example" });
    mcp.servers.at(-1).id = "1";
    mcp.addServer({ name: "two", url: "https://two.example" });
    mcp.servers.at(-1).id = "2";
    await mcp.fetchAllTools();
    mcp.toggleToolSelection("2:search");
    assert.equal((await mcp.executeToolCall(call("search", "{}"))).content, "from two.example");
});

test("a tool may take longer than other requests", async () => {
    const { mcp } = client({ toolTime: 60, requestTimeoutMs: 20, toolTimeoutMs: 1000 });
    mcp.addServer({ name: "one", url: "https://one.example" });
    await mcp.fetchAllTools();
    assert.equal((await mcp.executeToolCall(call("now", "{}"))).content, "from one.example");
    assert.equal(new MCPClient().toolTimeoutMs, 120000);
});
