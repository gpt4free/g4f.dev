// Behaviour of the opt-in chat addons, with small stand-ins for the page.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ADDONS = join(import.meta.dirname, "..", "dist/js/addons");
const read = (name) => readFileSync(join(ADDONS, name), "utf8");

// Run an addon as plain code and get some of its inner functions.
function inner(name, names, globals, extra = "") {
    const source = read(name).replace(/^export default [\s\S]*?;\s*$/m, "").replace(/^export /gm, "");
    return new Function(...Object.keys(globals), `${source}\n${extra}\nreturn {${names.join(",")}};`)(...Object.values(globals));
}

test("live chat: a sentence is sent once", async () => {
    const { newSpeech } = await import("../dist/js/addons/addon-live-chat.js");
    const result = (transcript, isFinal) => Object.assign([{ transcript }], { isFinal });
    const results = [result("Hello.", true), result(" How are you?", true), result("I am", false)];
    // The browser sends the whole list with every event.
    assert.deepEqual(newSpeech({ resultIndex: 0, results: results.slice(0, 1) }), { final: ["Hello."], interim: "" });
    assert.deepEqual(newSpeech({ resultIndex: 1, results }), { final: ["How are you?"], interim: "I am" });
    assert.deepEqual(newSpeech({ resultIndex: 2, results }), { final: [], interim: "I am" });
});

test("live chat: speech during a round is answered, speech after stop is not", async () => {
    const node = () => ({ append() {}, set textContent(text) {} });
    const page = { getElementById: () => null, createElement: node, createTextNode: node };
    let speak;
    const requests = [];
    const window = {
        framework: {
            backendFetch: async (url, options) => {
                requests.push(JSON.parse(options.body).messages.at(-1).content);
                speak?.(requests.length);
                // No line end after the last event.
                return new Response(`data: ${JSON.stringify({ type: "content", content: `r${requests.length}` })}`);
            },
        },
    };
    const live = inner("addon-live-chat.js", ["state", "handleSpeechText", "stopAll"],
        { window, document: page, navigator: {}, localStorage: { getItem: () => null, setItem() {} } });
    live.state.bots = [{ name: "Ada", model: "auto", enabled: true }];
    live.state.speakReplies = false;
    const idle = async () => { do await new Promise((r) => setTimeout(r, 5)); while (live.state.running); };

    speak = (n) => { if (n === 1) live.handleSpeechText("Wait, one more thing"); };
    live.handleSpeechText("Hi");
    await idle();
    await idle();
    assert.deepEqual(requests, ["You: Hi", "You: Wait, one more thing"]);
    assert.equal(live.state.transcript.at(-1).content, "r2");

    speak = (n) => { if (n === 3) { live.handleSpeechText("Stop"); live.stopAll(); } };
    live.handleSpeechText("Go on");
    await idle();
    await idle();
    assert.equal(requests.length, 3);
});

test("context meter: its own updates do not start the next one", () => {
    const timers = [];
    let refreshed = 0;
    const own = {};
    const meter = inner("addon-context-meter.js", ["els", "onMutations", "setOpen"], {
        window: {}, document: {}, localStorage: {}, clearTimeout() {},
        setTimeout: (callback) => timers.push(callback),
        count: () => { refreshed += 1; },
    }, "refresh = count; function setOpen(value) { open = value; }");
    meter.els.panel = { contains: (node) => node === own };
    const page = [{ target: {} }];
    meter.onMutations(page);
    assert.equal(timers.length, 0); // Closed: nothing to update.
    meter.setOpen(true);
    meter.onMutations([{ target: own }]);
    assert.equal(timers.length, 0);
    // An answer that keeps streaming in must not put the update off.
    for (let i = 0; i < 5; i++) meter.onMutations(page);
    assert.equal(timers.length, 1);
    timers.pop()();
    assert.equal(refreshed, 1);
    meter.onMutations(page);
    assert.equal(timers.length, 1);
});

test("developer platform: commands with file names", async () => {
    const { parseVoiceCommand } = await import("../dist/js/addons/addon-dev-platform.js");
    const call = (text) => { const { tool, args } = parseVoiceCommand(text); return `${tool} ${args.path ?? ""}`.trim(); };
    for (const [text, expected] of [
        ["create file app.js", "create_file app.js"],
        ["new file show.html", "create_file show.html"],
        ["new file README.md", "create_file README.md"],
        ["new file Makefile", "create_file Makefile"],
        ["new file", "create_file untitled.txt"],
        ["open README.md", "open_file README.md"],
        ["show style.css", "open_file style.css"],
        ["Lösche app.js", "delete_file app.js"],
        ["please delete app.js", "delete_file app.js"],
        ["reset", "clear_project"],
        ["list files", "list_files"],
        // For the model, and not: delete the file, start again, ...
        ["remove the header from index.html", "generate_code"],
        ["add a reset button", "generate_code"],
        ["add a password reset form to index.html", "generate_code"],
        ["make a clear download button", "generate_code"],
        ["create a file upload form", "generate_code"],
        ["build an app for runners", "create_landing_page"],
    ]) assert.equal(call(text), expected, text);
});

test("developer platform: a reset asks first", () => {
    const answers = [false, true];
    const questions = [];
    const dev = inner("addon-dev-platform.js", ["state", "runCommand"], {
        window: {}, document: {}, navigator: {}, localStorage: { getItem: () => null, setItem() {} },
        confirm: (text) => { questions.push(text); return answers.shift(); },
    });
    dev.state.project.files = { "mine.html": "x" };
    dev.runCommand("reset");
    assert.deepEqual(Object.keys(dev.state.project.files), ["mine.html"]);
    dev.runCommand("reset");
    assert.ok(dev.state.project.files["README.md"]);
    assert.equal(questions.length, 2);
});

test("developer platform: preview and file names of the model", async () => {
    const { previewHtml, parseCodeBlocks } = await import("../dist/js/addons/addon-dev-platform.js");
    const files = {
        "index.html": '<link rel="stylesheet" href="./a (1).css"><script defer src="c++.js"></script><script type="module" src="/m.js"></script>',
        "a (1).css": "b{color:red}", "c++.js": "let a = '</script>$&'", "m.js": "1",
    };
    const html = previewHtml({ files, active: "index.html" });
    assert.match(html, /<style>b\{color:red\}<\/style>/);
    assert.ok(html.includes(`<script defer src="data:text/javascript;charset=utf-8,${encodeURIComponent(files["c++.js"])}"></script>`));
    assert.ok(html.includes('<script type="module" src="data:text/javascript;charset=utf-8,1"></script>'));

    const block = (info) => parseCodeBlocks("```" + info + "\nx\n```")[0].path;
    assert.deepEqual(['html title="app.html"', "js file: src/app.js", "css style.css"].map(block),
        ["app.html", "src/app.js", "style.css"]);
});

test("uploads: only files show the drop area", () => {
    const listeners = {};
    const classes = () => { const set = new Set(); return { set, add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c) }; };
    const zone = { classList: classes() };
    const container = { appendChild() {}, style: {} };
    const document = {
        querySelector: (s) => (s === ".container" ? container : null), querySelectorAll: () => [],
        createElement: (tag) => (tag === "div" ? zone : {}), head: { appendChild() {} },
        addEventListener: (type, listener) => { listeners[type] = listener; },
    };
    const window = { matchMedia: () => ({ matches: false }) };
    inner("addon-mobile-experience.js", [], { window, document, ChatAddons: { register() {} } });
    const fire = (type, types) => {
        const event = { dataTransfer: { types }, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} };
        listeners[type](event);
        return event.prevented;
    };
    for (const type of ["dragenter", "dragover", "drop"]) assert.equal(fire(type, ["text/plain"]), false, type);
    assert.equal(zone.classList.contains("active"), false);
    assert.equal(fire("dragenter", ["Files"]), true);
    assert.equal(zone.classList.contains("active"), true);
    assert.equal(fire("dragleave", ["Files"]), true);
    assert.equal(zone.classList.contains("active"), false);
});
