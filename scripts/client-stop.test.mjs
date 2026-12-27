// The Stop button with a provider that the browser calls itself: no error, no
// other provider, and nothing that keeps running.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Bonsai, Client } from "../dist/js/client.js";

const source = readFileSync(new URL("../dist/js/addons/addon-ask-gpt.js", import.meta.url), "utf8");
const from = source.indexOf("    if (activeClient) {\n        const providerSelectOption");
const code = source.slice(from, source.indexOf("    try {\n        const apiKey", from));
const AsyncFunction = (async () => {}).constructor;
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

async function ask(activeClient, { modelType = "chat", stop }) {
    const controller = new AbortController();
    const calls = { chunks: [], errors: 0, finished: 0, retried: 0, tools: 0 };
    const scope = {
        activeClient, modelType, signal: controller.signal, message_id: "m", messages: [{ role: "user", content: "hi" }],
        message: "hi", action: "next", provider: "default", model: null, route: null, regenerate: false, conversation: {},
        window: { innerHeight: 1, innerWidth: 2, tryNextProvider: async () => { calls.retried++; return true; } },
        providerSelect: { options: [], selectedIndex: 0 }, selectedOption: null, get_selected_model: () => "auto",
        get_message_text: String, appStorage: { getItem: () => null }, framework: { translate: String, markdown: String }, mcpClient: { getSelectedToolsForAPI: () => [] },
        getExtraBody: () => ({}), image_storage: {}, searchButton: null, content_map: { inner: {} },
        controller_storage: { m: controller }, tool_calls_storage: {}, message_storage: { m: "" }, reasoning_storage: {},
        error_storage: {}, finish_storage: {}, handleToolCalls: async () => { calls.tools++; },
        add_message_chunk: async (chunk) => {
            if (chunk.type === "content") calls.chunks.push(chunk.content);
            if (chunk.type === "tool_calls") scope.tool_calls_storage.m = { 0: {} };
        },
        add_error: () => { calls.errors++; }, safe_remove_cancel_button() {}, sanitize: String, add_sources() {},
        finish_message: async () => { calls.finished++; },
    };
    const done = new AsyncFunction(...Object.keys(scope), code)(...Object.values(scope));
    await stop(controller, calls);
    await done;
    return calls;
}

test("stopping an answer keeps its text and asks no other provider", async () => {
    const client = { chat: { completions: { create: async function* ({ signal }) {
        yield { choices: [{ delta: { content: "one", tool_calls: [{}] } }] };
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    } } } };
    const calls = await ask(client, { stop: async (controller) => { await tick(); controller.abort(); } });
    assert.deepEqual(calls, { chunks: ["one"], errors: 0, finished: 1, retried: 0, tools: 0 });
});

test("a client that ignores the signal is left at once", async () => {
    // Like a model that is still being downloaded.
    const never = { chat: { completions: { create: () => new Promise(() => {}) } }, images: { generate: () => new Promise(() => {}) } };
    for (const modelType of ["chat", "image"]) {
        const calls = await ask(never, { modelType, stop: async (controller) => { await tick(); controller.abort(); } });
        assert.deepEqual(calls, { chunks: [], errors: 0, finished: 1, retried: 0, tools: 0 }, modelType);
    }
    let left = false;
    const endless = { chat: { completions: { create: async function* () {
        try {
            for (;;) { await tick(1); yield { choices: [{ delta: { content: "x" } }] }; }
        } finally { left = true; }
    } } } };
    const calls = await ask(endless, { stop: async (controller) => { await tick(20); controller.abort(); } });
    assert.equal(calls.retried, 0);
    assert.ok(left, "the generator is closed");
});

test("a real error still tries the next provider", async () => {
    const client = { baseUrl: "x", chat: { completions: { create: async () => { throw new Error("Status 500"); } } } };
    const calls = await ask(client, { stop: async () => {} });
    assert.deepEqual(calls, { chunks: [], errors: 1, finished: 1, retried: 1, tools: 0 });
});

test("image requests are cancelled, and the signal is not sent", async () => {
    const requests = [];
    const client = new Client({
        baseUrl: "http://x/v1", logCallback() {},
        fetchFn: (url, options) => new Promise((_, reject) => {
            requests.push(options);
            options.signal.addEventListener("abort", () => reject(options.signal.reason));
        }),
    });
    const controller = new AbortController();
    const result = client.images.generate({ prompt: "cat", signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    await assert.rejects(result, { name: "AbortError" });
    assert.deepEqual(JSON.parse(requests[0].body), { prompt: "cat" });
    assert.equal(requests.length, 1);
});

function bonsai() {
    const caches = [];
    let interrupted = 0;
    const client = new Bonsai({ logCallback() {} });
    client._device = "webgpu";
    client._transformers = {
        TextStreamer: class { constructor(_, options) { Object.assign(this, options); } },
        DynamicCache: class { dispose() { this.disposed = true; } },
        InterruptableStoppingCriteria: class {
            interrupt() { interrupted++; this.stop = true; }
            reset() { this.stop = false; }
        },
        pipeline: async () => Object.assign(async (messages, { streamer, past_key_values, stopping_criteria }) => {
            caches.push(past_key_values);
            for (let i = 0; i < 3 || messages.at(-1).content === "long"; i++) {
                if (stopping_criteria.stop) return;
                streamer.token_callback_function();
                streamer.callback_function(`w${i} `);
                await tick(1);
            }
        }, { tokenizer: () => ({}), model: { generate: async () => {} } }),
    };
    const ask = async (messages, limit = Infinity) => {
        let text = "";
        let count = 0;
        for await (const chunk of await client.chat.completions.create({ messages, stream: true })) {
            text += chunk.choices[0].delta.content;
            if (++count >= limit) break;
        }
        return text;
    };
    return { ask, caches, interrupted: () => interrupted };
}
const user = (content) => ({ role: "user", content });
const assistant = (content) => ({ role: "assistant", content });

test("the local model stops generating when it is left", { timeout: 5000 }, async () => {
    const { ask, interrupted } = bonsai();
    await ask([user("long")], 2);
    assert.equal(interrupted(), 1);
    assert.equal(await ask([user("next")]), "w0 w1 w2 ", "and answers again");
});

test("the local model does not mix the caches of two chats", async () => {
    const { ask, caches } = bonsai();
    const answer = await ask([user("first")]);
    await ask([user("first"), assistant(answer), user("more")]);
    assert.equal(caches[1], caches[0], "the next turn of a chat keeps the cache");
    await ask([user("another chat, which is longer than the first one")]);
    assert.notEqual(caches[2], caches[1]);
    assert.ok(caches[1].disposed);
    await ask([user("edited"), assistant("w0 w1 w2 "), user("more")]);
    assert.notEqual(caches[3], caches[2]);
});
