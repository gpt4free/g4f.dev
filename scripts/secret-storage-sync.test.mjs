// Secret storage sync: uploads are split into batches, and Cloudflare's rate
// limit (seen by fetch() as a CORS TypeError) is retried once.
//
// Run with: node --test scripts/secret-storage-sync.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("../dist/js/addons/addon-init.js", import.meta.url), "utf8");
const start = source.indexOf("const SECRET_CLOUD_GAP_MS");
const end = source.indexOf("async function syncSecretStorageDiff");
assert.ok(start > 0 && end > start);
const API = "https://auth.g4f.space";

function load(fetchFn) {
    const delays = [];
    const api = new Function("window", "SECRET_API", "navigator", "setTimeout", "console", "encryptConversationForUpload",
        `${source.slice(start, end)}; return { fetchSecretStorage, uploadConversationsToSecret };`
    )({ fetchFn }, API, { onLine: true }, (fn, ms) => { delays.push(ms); queueMicrotask(fn); },
        { warn() {} }, async (c, secret) => ({ id: c.id, blob: `${secret}:${c.text}` }));
    return { ...api, delays };
}
const target = { baseUrl: API, headers: {}, cloud: true, secret: "s" };

test("a large history is uploaded encrypted, in batches, without losing any", async () => {
    const bodies = [];
    const { uploadConversationsToSecret } = load(async (url, options) => {
        assert.equal(url, `${API}/v1/secret/conversations/sync`);
        bodies.push(options.body);
        return Response.json({ saved: 1 });
    });
    const conversations = Array.from({ length: 12 }, (_, i) => ({ id: `c${i}`, text: "x".repeat(1_000_000) }));
    await uploadConversationsToSecret(target, conversations);
    assert.equal(bodies.length, 3);
    assert.ok(bodies.every((body) => body.length < 5_100_000));
    const sent = bodies.flatMap((body) => JSON.parse(body).conversations);
    assert.deepEqual(sent.map((c) => c.id), conversations.map((c) => c.id));
    assert.ok(sent.every((c) => c.blob.startsWith("s:")));
});

test("a rate-limited request is retried once after 10 seconds", async () => {
    let calls = 0;
    const { fetchSecretStorage, delays } = load(async () => {
        if (++calls === 1) throw new TypeError("Failed to fetch");
        return Response.json({});
    });
    assert.equal((await fetchSecretStorage(`${API}/v1/secret/conversations`, {})).status, 200);
    assert.equal(calls, 2);
    assert.ok(delays.includes(10000));
});

test("a persistent failure and a server error are both reported", async () => {
    let calls = 0;
    const down = load(async () => { calls++; throw new TypeError("Failed to fetch"); });
    await assert.rejects(down.fetchSecretStorage(`${API}/x`, {}), TypeError);
    assert.equal(calls, 2);
    const denied = load(async () => Response.json({ error: "Workspace secret mismatch" }, { status: 403 }));
    await assert.rejects(denied.uploadConversationsToSecret(target, [{ id: "a", text: "" }]), /secret mismatch/);
});

test("the local server is neither delayed nor retried", async () => {
    let calls = 0;
    const { fetchSecretStorage, delays } = load(async () => { calls++; throw new TypeError("down"); });
    await assert.rejects(fetchSecretStorage("http://localhost:8080/v1/secret/conversations", {}), TypeError);
    assert.equal(calls, 1);
    assert.deepEqual(delays, []);
});
