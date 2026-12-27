// Magic Input addon: what is converted, and what must stay as typed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
    decodeBase64, findLinks, htmlToMarkdown, magicText, prettyJson, TRANSFORMS,
} from "../dist/js/addons/addon-magic-input.js";

const read = (path) => readFileSync(join(import.meta.dirname, "..", path), "utf8");
const run = (text, options) => magicText(text, options).text;
const b64 = (text) => Buffer.from(text).toString("base64");
const FENCE = "```";

test("ordinary messages stay exactly as typed", () => {
    for (const text of [
        "Hello, how are you?\n\nI have two questions:\n- one\n- two (see above)\n",
        "What does %20 mean? And &amp;?",
        "Is 5 < 6 and a > b? Use the <b> tag.",
        "Read [1] and [2], then src/components/ButtonGroupContainer or InternationalizationHelper, Installments",
        "My hash: 5d41402abc4b2a76b9719d911017c592, id 550e8400-e29b-41d4-a716-446655440000",
        "Das ist „TÜ“ und ein cliché…” für Ö– naïve Ünlü 日本語 👩‍💻 РУССКИЙ",
        "1. First\n2. Second\n\n# Title\n\n> quote\n\n| a | b |\n| - | - |",
        "Save 20% now, 100%25",
        "The file is C:\\new\\notes\\url.txt",
        "https://example.com/?utm_source=x",
        "for example:\nthis is only text: nothing else",
    ]) {
        const { text: out, applied } = magicText(text);
        assert.equal(out, text);
        assert.deepEqual([...applied], []);
    }
});

test("fences and inline code are never changed", () => {
    const encoded = b64("Hello World, this is it");
    for (const text of [
        `${FENCE}\n{"a":1}\n<p>x</p>\n${encoded}\n${FENCE}`,
        `~~~html\n<p>x</p>\n~~~`,
        `Unclosed\n${FENCE}json\n{"a":1}`,
        `What is \`${encoded}\` and \`a%20b%20c\`?`,
    ]) assert.equal(run(text), text);
});

test("JSON is formatted without losing digits", () => {
    assert.equal(run('Explain:\n{"id":12345678901234567890,"v":1.0,"t":"\\u00fc","e":[],"o":{}}\nThanks'),
        `Explain:\n${FENCE}json\n{\n  "id": 12345678901234567890,\n  "v": 1.0,\n  "t": "ü",\n  "e": [],\n  "o": {}\n}\n${FENCE}\nThanks`);
    assert.match(run('Data: {"a":[1,2]}'), /^Data:\n```json\n\{\n {2}"a"/);
    assert.equal(run('{"a":1}\n{"a":2}'), `${FENCE}jsonl\n{"a":1}\n{"a":2}\n${FENCE}`);
    assert.throws(() => prettyJson("{a:1}"));
});

test("Base64, also nested and wrapped", () => {
    assert.equal(run(`Decode ${b64("Hello World, äöü!")} please`), "Decode Hello World, äöü! please");
    assert.equal(run("aGVsbG8gd29ybGQ="), "hello world");
    for (const text of ["hello", "Grüße", "hello wor", "Hello World!", "user:pass"]) {
        assert.equal(run(`x ${b64(text)}, y`), `x ${text}, y`);
    }
    assert.match(run(b64('{"user":"Ada","ok":true}')), /^```json\n\{\n {2}"user": "Ada"/);
    const long = "The quick brown fox jumps over the lazy dog. ".repeat(5).trim();
    assert.equal(run(b64(long).replace(/(.{76})/g, "$1\n")), long);
    assert.equal(run(`data:text/plain;base64,${b64("hi")}`), "hi");
    assert.equal(decodeBase64(Buffer.from([0, 1, 2, 250, 251, 7, 8, 9, 200, 13, 14, 15]).toString("base64")), null);
});

test("JWT: decoded, signature removed", () => {
    const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const out = run(`Why is it invalid? Bearer ${part({ alg: "HS256" })}.${part({ sub: "42" })}.c2lnbmF0dXJl`);
    assert.match(out, /"alg": "HS256"/);
    assert.match(out, /"sub": "42"/);
    assert.doesNotMatch(out, /c2lnbmF0dXJl|eyJ/);
});

test("URL encoding, entities and escapes", () => {
    assert.equal(run("name=J%C3%BCrgen%20M"), "name=Jürgen M");
    assert.equal(run("https://a.b/c%20d%20e and more"), "https://a.b/c%20d%20e and more");
    assert.equal(run("Tom &amp; Jerry &copy; 2026 &#8364;"), "Tom & Jerry © 2026 €");
    assert.equal(run("&lt;h1&gt;Hi&lt;/h1&gt;"), "# Hi");
    assert.equal(run("Gr\\u00fc\\u00dfe"), "Grüße");
    assert.equal(run("a\\nb\\nc"), "a\nb\nc");
});

test("encoding errors", () => {
    assert.equal(run("GrÃ¼ÃŸe aus KÃ¶ln â€“ itâ€™s ðŸ˜€"), "Grüße aus Köln – it’s 😀");
    assert.equal(run("ÐŸÑ€Ð¸Ð²ÐµÑ‚"), "Привет");
    assert.equal(run("a\u200bb\u00a0c\r\nd \u001b[31mred\u001b[0m"), "ab c\nd red");
});

test("HTML becomes Markdown", () => {
    assert.equal(htmlToMarkdown(`<!doctype html><html><head><title>x</title><style>p{}</style></head><body>
        <h1>Title</h1><script>if (a<b) alert("</p>")</script>
        <p>Some <b>bold</b> &amp; <a href="https://a.b/c">link</a><a href="javascript:x()"> bad</a>.</p>
        <ul><li>one<li>two<ol><li>deep</li></ol></li></ul>
        <table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2|3</td></tr></table>
        <pre><code class="language-js">if (a &lt; b) {
    x();
}</code></pre></body></html>`),
    `# Title\n\nSome **bold** & [link](https://a.b/c) bad.\n\n- one\n- two\n  1. deep\n\n| A | B |\n| --- | --- |\n| 1 | 2\\|3 |\n\n${FENCE}js\nif (a < b) {\n    x();\n}\n${FENCE}`);
    assert.equal(run("Summarize:\n<div><p>One</p><p>Two</p></div>\nThanks"), "Summarize:\nOne\n\nTwo\nThanks");
});

test("code gets a fence and a language, the question around it does not", () => {
    assert.equal(run("Fix this:\ndef add(a, b):\n    # sum\n    return a + b\n\nprint(add(1, 2))\nWhy does it fail?"),
        `Fix this:\n${FENCE}python\ndef add(a, b):\n    # sum\n    return a + b\n\nprint(add(1, 2))\n${FENCE}\nWhy does it fail?`);
    assert.match(run("const a = 1;\nif (a) {\n  go(a);\n}"), /^```javascript\n[\s\S]*\n```$/);
    assert.match(run("curl https://a.b -H 'x: y'"), /^```bash\n/);
    assert.match(run("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b"), /^```diff\n[\s\S]*\+b\n```$/);
    assert.match(run('Traceback (most recent call last):\n  File "a.py", line 1, in <module>\n    x\nNameError: name x'), /^```text\n[\s\S]*NameError: name x\n```$/);
    // HTML in code is code.
    assert.match(run('const a = "<p>x</p>";\nconst b = `<b>${a}</b>`;'), /^```javascript\nconst a = "<p>x<\/p>";/);
});

test("spreadsheet cells and tracking parameters", () => {
    assert.equal(run("Name\tAge\nAda\t36"), "| Name | Age |\n| --- | --- |\n| Ada | 36 |");
    assert.equal(run("See https://a.b/c?utm_source=x&id=1&fbclid=2 now"), "See https://a.b/c?id=1 now");
});

test("links come from the user's own text only", () => {
    assert.deepEqual(findLinks("(https://a.b/c_(d)), https://a.b/x.png https://c.d."), ["https://a.b/c_(d)", "https://c.d"]);
    assert.deepEqual(magicText("Compare https://a.b/1 and `https://no.pe`\n```\nhttps://no.pe\n```").links, ["https://a.b/1"]);
    assert.deepEqual(magicText('<p>x <a href="https://no.pe">y</a></p>').links, []);
});

test("every transform can be switched off", () => {
    const samples = {
        encoding: "KÃ¶ln", json: '{"a":1}', html: "<p>x</p>", code: "a = 1;\nb = 2;", entities: "&lt; &gt;",
        escapes: "\\u00fc", base64: b64("Hello World, hello"), url: "a%20b%20c", table: "a\tb\nc\td",
        tracking: "x https://a.b/?utm_id=1",
        jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiJ9.x",
    };
    assert.deepEqual([...Object.keys(samples), "links"].sort(), Object.keys(TRANSFORMS).sort());
    for (const [id, text] of Object.entries(samples)) {
        assert.ok(magicText(text).applied.has(id), id);
        assert.ok(!magicText(text, { [id]: false }).applied.has(id), id);
    }
});

test("large and hostile input stays fast", () => {
    const start = performance.now();
    for (const text of ["<a ".repeat(20000), "{".repeat(50000), "`".repeat(50000), "`a ".repeat(20000), "a".repeat(100000), "%41".repeat(20000), "<b>".repeat(5000), "A1b".repeat(30000), "\\u0041".repeat(20000), "a.b(".repeat(20000)]) magicText(text);
    assert.ok(performance.now() - start < 5000, `${performance.now() - start} ms`);
});

test("addon: off by default; loads pages while enabled; asks once per send", async () => {
    assert.match(read("dist/js/v2.js"), /"magic-input"/);
    const store = new Map();
    globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
    globalThis.window = { framework: { backendUrl: "" } };
    globalThis.document = { getElementById: () => null };
    const { ChatAddons } = (await import("../dist/js/addons/addon-core.js?case=magic-input")).default;
    window.ChatAddons = ChatAddons;
    await import("../dist/js/addons/addon-magic-input.js?case=addon");
    await ChatAddons.boot();
    await ChatAddons.enableAll();
    assert.equal(ChatAddons.isEnabled("builtin:magic-input"), false);
    assert.equal(window.transformUserInput, undefined);

    await ChatAddons.enable("builtin:magic-input");
    const realFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
        const target = JSON.parse(init.body).params.arguments.url;
        calls.push(target);
        const result = target.endsWith("/ok") ? { markdown_content: "# Page\n```\nx\n```" } : { error: "nope" };
        return { ok: true, json: async () => ({ result }) };
    };
    try {
        const out = await window.transformUserInput("Compare https://a.b/ok and https://a.b/bad");
        assert.deepEqual(calls, ["https://a.b/ok", "https://a.b/bad"]);
        assert.match(out, /^Compare https:\/\/a\.b\/ok and https:\/\/a\.b\/bad\n\nContent of https:\/\/a\.b\/ok .*\n````markdown\n# Page\n```\nx\n```\n````$/);
    } finally {
        globalThis.fetch = realFetch;
    }
    await ChatAddons.disable("builtin:magic-input");
    assert.equal(window.transformUserInput, undefined);
});
