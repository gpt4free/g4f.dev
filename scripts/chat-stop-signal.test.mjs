// The Stop button aborts the message's signal: the conversation request must
// carry it (backendFetch then sends "cancel" over the backend WebSocket).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const source = read("dist/js/addons/addon-providers-models.js");
const from = source.indexOf("async function api(");
const code = source.slice(from, source.indexOf("\nfunction get_api_key_by_provider(", from));

function setup(backendFetch) {
    const calls = { chunks: [], finished: 0, tools: null };
    const context = vm.createContext({
        window: {}, appStorage: { getItem: () => null }, console: { error() {} },
        framework: { backendUrl: "http://x", backendSocket: { connect: async () => ({}) } },
        controller_storage: { m: new AbortController() },
        tool_calls_storage: { m: { 0: {} } }, continue_storage: { m: {} }, error_storage: {},
        backendFetch, fetchFn: null, TextDecoderStream,
        add_message_chunk: async (data) => { calls.chunks.push(data); },
    });
    vm.runInContext(`${code}\nthis.api = api;`, context);
    const finish = async () => { calls.finished++; calls.tools = context.tool_calls_storage.m; };
    const run = () => context.api("conversation", { provider: "P" }, [], "m", finish);
    return { calls, run, controller: context.controller_storage.m };
}

test("stopping before the answer finishes the message without an error or retry", async () => {
    let requests = 0;
    const { calls, run, controller } = setup((url, { signal }) => new Promise((resolve, reject) => {
        requests++;
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        setTimeout(() => controller.abort());
    }));
    assert.equal(await run(), undefined, "no failed result that would start a fallback provider");
    assert.equal(requests, 1);
    assert.equal(calls.finished, 1);
    assert.equal(calls.tools, undefined, "half-received tool calls are not run");
});

test("chunks that arrive after the stop are ignored", async () => {
    let requests = 0;
    let stream;
    const { calls, run, controller } = setup(async () => {
        requests++;
        return new Response(new ReadableStream({ start(c) { stream = c; } }));
    });
    const done = run();
    const chunk = () => stream.enqueue(new TextEncoder().encode('data: {"type":"content"}\n\n'));
    await new Promise((r) => setTimeout(r, 20));
    chunk();
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    chunk();
    await done;
    assert.equal(calls.chunks.length, 1);
    assert.equal(requests, 1, "the continue retry does not run after a stop");
    assert.equal(calls.finished, 1);
    assert.equal(calls.tools, undefined);
});

test("both clients send cancel over the socket when the signal aborts", () => {
    for (const path of ["dist/js/framework.js", "chat/rust-features.js"]) {
        assert.match(read(path), /signal\.addEventListener\("abort", \(\) => \{\s*if \(ws\.readyState === WebSocket\.OPEN\) ws\.send\(JSON\.stringify\(\{ type: "cancel", id \}\)\);/);
    }
});
