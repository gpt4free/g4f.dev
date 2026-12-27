// Streaming a long reply must not render the whole message again for every
// token (g4f.dev#105: the chat hung and crashed on phones), and the Markdown
// bugs found on the way must stay fixed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const { default: { createBlockScanner } } = await import("../dist/js/addons/addon-stream-render.js");

const window = {};
vm.runInNewContext(read("chat/markdown.js"), { window });
const { render } = window.G4FMarkdown;

/** The text that is finished after everything was streamed. */
const finished = (text) => text.slice(0, createBlockScanner().scan(text));

test("a block is finished once the next one has begun", () => {
    assert.equal(finished("one\n\ntwo"), "");
    assert.equal(finished("one\n\ntwo\n"), "one\n\n");
    assert.equal(finished("one\n\ntwo\n\nthree\n"), "one\n\ntwo\n\n");
});

test("lists, code, math and details are not split", () => {
    for (const block of [
        "1. a\n\n2. b\n\n   more\n",
        "```js\na\n\nb\n",
        "$$\na\n\nb\n",
        "<details>\na\n\nb\n",
        "- a\n\n  ```\n  x\n\n  y\n  ```\n\n- b\n",
    ]) assert.equal(finished("intro\n\n" + block), "intro\n\n", block);
});

test("a closed code block is finished right away", () => {
    assert.equal(finished("```js\nx\n```\n"), "```js\nx\n```\n");
    // The shorter fence inside does not close the longer one.
    assert.equal(finished("````md\n```\nx\n```\n"), "");
});

test("the scanner gives the same answer for any chunk size", () => {
    const text = "# T\n\np\n\n1. a\n\n2. b\n\n```c\nx\n\ny\n```\nend\n\n- l\n\nlast\n";
    const whole = createBlockScanner().scan(text);
    const scanner = createBlockScanner();
    let boundary = 0;
    for (let i = 1; i <= text.length; i++) {
        const next = scanner.scan(text.slice(0, i));
        assert.ok(next >= boundary, "a finished block stays finished");
        boundary = next;
    }
    assert.equal(boundary, whole);
});

test("the chat streams replies and reasoning through the stream renderer", () => {
    const askGpt = read("dist/js/addons/addon-ask-gpt.js");
    const messages = read("dist/js/addons/addon-messages.js");
    assert.match(read("dist/js/v2.js"), /"stream-render"/);
    assert.match(askGpt, /stream\.push\(message_storage\[message_id\]\)/);
    assert.doesNotMatch(askGpt, /innerHTML = renderer\(message_storage/);
    assert.match(messages, /show_reasoning\(content_map, reasoning_storage\[message_id\]\)/);
});

test("numbered lists keep counting across blank lines and other blocks", () => {
    assert.equal(render("1. a\n\n2. b"), "<ol><li>a</li><li>b</li></ol>");
    assert.match(render("1. a\n\n```\nx\n```\n\n2. b"), /<ol start="2"><li>b<\/li><\/ol>$/);
});

test("lists nest and may contain code", () => {
    assert.equal(render("1. a\n   - x\n   - y\n2. b"),
        "<ol><li>a<ul><li>x</li><li>y</li></ul></li><li>b</li></ol>");
    const html = render("- a\n\n  ```js\n  if (x) {\n    y\n  }\n  ```\n- b");
    assert.match(html, /^<ul><li>a<div class="g4f-code">/);
    assert.ok(html.endsWith("</div></li><li>b</li></ul>"));
    assert.ok(html.includes("\n  y\n"), "the code keeps its own indentation");
});

test("a longer fence can contain a shorter one", () => {
    const html = render("````md\n```js\n1\n```\n````\nafter");
    assert.equal(html.match(/class="g4f-code"/g).length, 1);
    assert.ok(html.endsWith("<p>after</p>"));
});

test("reasoning tags are rendered once, as a collapsible block", () => {
    const source = read("dist/js/framework.js").match(/const renderMarkdown = \(content\) => \{[\s\S]*?\n\};\n/)[0];
    const context = { window, framework: { translate: (s) => s, backendUrl: "" }, escapeHtml: (s) => s, add_error: assert.fail, console };
    const renderMarkdown = vm.runInNewContext(`${source}; renderMarkdown;`, context);
    assert.equal(renderMarkdown("<think>why\n\nso</think>**42**"),
        "<details><summary>Reasoning</summary><p>why</p><p>so</p></details><p><strong>42</strong></p>");
    assert.equal(renderMarkdown("<think>\nstill"), "<details open><summary>Reasoning</summary><p>still</p></details>");
});
