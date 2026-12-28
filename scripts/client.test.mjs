// The API client against a small server: runs outside the browser as well.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";

import { Client } from "../dist/js/client.js";

let server;
let baseUrl;
let requests = [];
let answer = () => {};

before(async () => {
    server = createServer(async (request, response) => {
        let body = "";
        for await (const chunk of request) body += chunk;
        requests.push({ url: request.url, headers: request.headers, body, time: Date.now(), response });
        answer(request, response, requests.length);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
});
after(() => { server.closeAllConnections(); server.close(); });

function client(options = {}) {
    requests = [];
    return new Client({ baseUrl, logCallback: () => {}, ...options });
}

function send(type, ...parts) {
    answer = (request, response) => {
        if (type) response.setHeader("Content-Type", type);
        response.end(parts.join(""));
    };
}

async function streamed(options, params = {}) {
    const chunks = [];
    const stream = await client(options).chat.completions.create({
        model: "m", messages: [{ role: "user", content: "Hi" }], stream: true, ...params,
    });
    for await (const chunk of stream) chunks.push(chunk);
    return chunks;
}

const text = (chunks) => chunks.map((chunk) => chunk.choices?.[0]?.delta?.content || "").join("");
const event = (content) => JSON.stringify({ choices: [{ delta: { content } }] });

test("a request works without a browser window", async () => {
    assert.equal(typeof globalThis.window, "undefined");
    send("application/json", JSON.stringify({ choices: [{ message: { content: "Hello" } }] }));
    const result = await client().chat.completions.create({ model: "m", messages: [] });
    assert.equal(result.choices[0].message.content, "Hello");
    assert.equal(requests[0].url, "/v1/chat/completions");
});

test("event streams: no space after the colon, CRLF, comments and split letters", async () => {
    send("text/event-stream", `data:${event("one ")}\n\n: ping\n\ndata: ${event("two ")}\r\n\r\ndata: [DONE]\r\n\r\n`);
    assert.equal(text(await streamed()), "one two ");

    const bytes = Buffer.from(`data: ${event("їжак 🦔")}\n\n`);
    answer = async (request, response) => {
        response.setHeader("Content-Type", "text/event-stream");
        for (const byte of bytes) {
            response.write(Buffer.from([byte]));
        }
        response.end();
    };
    assert.equal(text(await streamed()), "їжак 🦔");
});

test("answers that are no event stream", async () => {
    const lines = ["one ", "two"].map((content) => JSON.stringify({ model: "models/m", message: { content } }));
    // Ollama sends one JSON document per line, as application/x-ndjson.
    for (const type of ["application/x-ndjson", "application/json; charset=utf-8", ""]) {
        send(type, lines.join("\n"), "\n");
        const chunks = await streamed();
        assert.equal(text(chunks), "one two", type);
        assert.equal(chunks[0].model, "m", type);
    }
    // A provider that ignores "stream", with a formatted document.
    send("application/json", JSON.stringify({ choices: [{ message: { content: "whole" } }] }, null, 2));
    assert.equal(text(await streamed()), "whole");
});

test("leaving the loop stops the download", async () => {
    let closed;
    const closing = new Promise((resolve) => { closed = resolve; });
    answer = (request, response) => {
        response.setHeader("Content-Type", "text/event-stream");
        const timer = setInterval(() => response.write(`data: ${event("more ")}\n\n`), 5);
        response.on("close", () => { clearInterval(timer); closed(true); });
    };
    const stream = await client().chat.completions.create({ model: "m", messages: [], stream: true });
    for await (const chunk of stream) {
        assert.ok(chunk);
        break;
    }
    const timeout = new Promise((resolve) => setTimeout(resolve, 1500, false));
    assert.equal(await Promise.race([closing, timeout]), true);
});

test("the caller's parameters stay as they are", async () => {
    send("application/json", JSON.stringify({ choices: [{ message: { content: "" } }] }));
    const params = { model: "short", messages: [], stream: false };
    const instance = client({ modelAliases: { short: "vendor/long" }, extraBody: { extra: 1 } });
    await instance.chat.completions.create(params);
    assert.deepEqual(params, { model: "short", messages: [], stream: false });
    assert.equal(JSON.parse(requests[0].body).model, "vendor/long");

    send("application/json", JSON.stringify({ data: [{ url: "x" }] }));
    const image = { model: "short", prompt: "cat" };
    await instance.images.generate(image);
    assert.deepEqual(image, { model: "short", prompt: "cat" });
});

test("waiting for a rate limit can be cancelled", async () => {
    answer = (request, response) => {
        response.writeHead(429, { "Retry-After": "20", "Content-Type": "application/json" });
        response.end('{"error": {"message": "slow down"}}');
    };
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const start = Date.now();
    await assert.rejects(
        client().chat.completions.create({ model: "m", messages: [], signal: controller.signal }),
        { name: "AbortError" },
    );
    assert.ok(Date.now() - start < 3000);
    assert.equal(requests.length, 1);
});

test("image requests: one retry, and only when it can help", async () => {
    // A date is a valid Retry-After. It was read as NaN, which retried
    // without a pause and without an end.
    answer = (request, response, count) => {
        const wait = new Date(Date.now() + 1000).toUTCString();
        response.writeHead(count > 5 ? 200 : 429, { "Retry-After": wait });
        response.end("busy");
    };
    const pictures = client({ imageEndpoint: `${baseUrl}/{prompt}` });
    await assert.rejects(pictures.images.generate({ prompt: "cat" }), /429/);
    assert.equal(requests.length, 2);

    answer = (request, response) => {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end('{"error": {"message": "bad size"}}');
    };
    const start = Date.now();
    await assert.rejects(client({ sleep: 2000 }).images.generate({ prompt: "cat" }), /bad size/);
    assert.equal(requests.length, 1);
    assert.ok(Date.now() - start < 1500);
});

test("model lists: no g4f_/gfs_ keys, models are not filtered", async () => {
    const payload = JSON.stringify({ data: [
        { id: "kept" },
        { id: "off", disabled: true },
        { id: "ollama-custom", is_ollama: true },
    ] });
    for (const key of ["g4f_secret", "gfs_secret"]) {
        send("application/json", payload);
        const models = await client({ apiKey: key }).models.list();
        assert.deepEqual(models.map((m) => m.id), ["kept", "off", "ollama-custom"], key);
        assert.equal(requests[0].headers.authorization, undefined, key);
    }
    // A real provider key is still sent, and a key passed only via headers too.
    send("application/json", payload);
    await client({ apiKey: "sk-provider" }).models.list();
    assert.equal(requests[0].headers.authorization, "Bearer sk-provider");
    send("application/json", payload);
    await client({ extraHeaders: { Authorization: "Bearer g4f_secret" } }).models.list();
    assert.equal(requests[0].headers.authorization, undefined);
    // Chat requests keep the key: only model lists drop g4f_/gfs_ keys.
    send("application/json", JSON.stringify({ choices: [{ message: { content: "Hello" } }] }));
    await client({ apiKey: "g4f_secret" }).chat.completions.create({ model: "m", messages: [] });
    assert.equal(requests[0].headers.authorization, "Bearer g4f_secret");
});

test("edited images can arrive as JSON", async () => {
    send("application/json", JSON.stringify({ data: [{ b64_json: "AAAA" }] }));
    const result = await client().images.edit({ prompt: "cat" });
    assert.equal(result.data[0].b64_json, "AAAA");
});
