// Guards for the Lighthouse-driven chat page speed fixes.
// These checks keep the heavy optional scripts and first-paint layout stable.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");

const chat = read("chat/index.html");
const style = read("dist/css/style.css");
const addonLoad = read("dist/js/addons/addon-load.js");
const addonInit = read("dist/js/addons/addon-init.js");
const addonSettings = read("dist/js/addons/addon-settings.js");
const addonConversations = read("dist/js/addons/addon-conversations.js");
const addonV2 = read("dist/js/v2.js");
const language = read("language-selection.html");

test("chat defers optional third-party scripts until they are needed", () => {
    assert.match(chat, /window\.loadMathJax\s*=/);
    assert.doesNotMatch(chat, /<script[^>]+src="[^"]*mathjax@3[^"]*"/);
    assert.doesNotMatch(chat, /<script[^>]+src="[^"]*gpt-tokenizer[^"]*"/);
});

test("tokens are estimated instead of downloading the exact tokenizer", () => {
    // The o200k tokenizer is ~780 KiB compressed and used to load on the
    // first keypress. Counts now come from a cheap client-side estimate.
    assert.doesNotMatch(chat, /loadTokenCounter/);
    assert.match(addonSettings, /function estimate_tokens\(/);
    assert.match(addonSettings, /estimate_tokens,\s*\n\s*count_words/);
    assert.match(addonConversations, /estimate_tokens\(/);
    assert.doesNotMatch(addonConversations, /loadTokenCounter/);
});

test("the token estimate is a sane character heuristic", () => {
    const source = addonSettings.match(
        /function estimate_tokens\(text\) \{[\s\S]*?\n\}\n/
    )?.[0];
    assert.ok(source, "estimate_tokens source found");
    const estimate = new Function(`${source}; return estimate_tokens;`)();
    assert.equal(estimate(""), 0);
    assert.equal(estimate(null), 0);
    assert.equal(estimate("abcd"), 1);
    assert.equal(estimate("abcdefgh"), 2);
    assert.equal(estimate("你好"), 2);
    assert.ok(estimate("hello world") >= 2);
});

test("chat discovers and prioritizes its LCP image", () => {
    assert.match(chat, /<link[^>]+rel="preload"[^>]+as="image"[^>]+g4f\.svg/);
    assert.match(chat, /fetchpriority="high"/);
});

test("the interface font is self-hosted and preloaded, icon fonts stay blocking", () => {
    // Fonts are served from /dist/fonts; no third-party font CSS on the chat.
    assert.match(chat, /<link[^>]+rel="preload"[^>]+href="\/dist\/fonts\/mona-sans-latin\.woff2"[^>]+as="font"[^>]+crossorigin/);
    assert.doesNotMatch(chat, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
    // Font Awesome is layout-critical; deferring it caused an icon swap that
    // shifted the empty state on desktop, so the CSS stays render-blocking.
    assert.match(chat, /<link rel="stylesheet" href="\/dist\/css\/all\.min\.css" \/>/);
    assert.doesNotMatch(chat, /href="\/dist\/css\/all\.min\.css"[^>]+media="print"/);
    // Only the faces the page uses should be fetched; preloading all three
    // icon fonts pulled ~300 KiB before first paint.
    assert.doesNotMatch(chat, /rel="preload"[^>]+as="font"[^>]+fa-(solid|regular|brands)/);
});

test("optional heavy scripts are deferred until they are needed", () => {
    // Cake credits are disabled: no page bakes or solves challenges for them.
    for (const page of ["chat/index.html", "chat/rust.html", "chat/sr.html", "members.html"]) {
        assert.doesNotMatch(read(page), /cake-baker\.js|challenge-client\.js|cake-credits-text|statCredits/, page);
    }
    // The YouTube IFrame API is only needed for video messages.
    assert.match(chat, /window\.loadYouTubeAPI\s*=/);
    assert.doesNotMatch(chat, /<script[^>]+src="[^"]*youtube\.com\/iframe_api"/);
    // Message rendering libs load on first interaction, before the addons.
    assert.match(chat, /window\.loadRenderLibs\s*=/);
    assert.doesNotMatch(chat, /<script[^>]+src="[^"]*sanitize-html\.js/);
    assert.doesNotMatch(chat, /<script[^>]+src="[^"]*highlight(\.min|js-copy\.min)?\.js/);
    assert.match(addonV2, /await window\.loadRenderLibs\(\)/);
});

test("a brand-new chat does not ask the backend for its conversation id", () => {
    // new_conversation leaves the id empty until it is used. The initial
    // /backend-api/v2/chat/<id> lookup is therefore skipped for a new chat,
    // since the backend cannot know a freshly generated id and would 404.
    assert.match(addonLoad, /await new_conversation\(locationHash === "private"\);/);
    assert.match(addonLoad, /new_conversation\(locationHash === "private"\)/);
    const source = addonInit.match(
        /const new_conversation = async \(is_private = false\) => \{[\s\S]*?\n\};/
    )?.[0];
    assert.ok(source, "new_conversation source found");
    assert.doesNotMatch(source, /generateUUID/);
    // The previous chat's id must go, or the next message lands in that chat.
    assert.match(source, /window\.conversation_id = null;/);
    const conversations = readFileSync(new URL("../dist/js/addons/addon-conversations.js", import.meta.url), "utf8");
    assert.match(
        conversations,
        /if \(!conversation_id && !window\.privateChat\) \{\s*conversation_id = window\.conversation_id = generateUUID\(\);/
    );
});

test("a private chat works without a conversation id and is not stored", async () => {
    const { runInNewContext } = await import("node:vm");
    const framework = read("dist/js/framework.js");
    const source = ["get", "save"].map((name) =>
        framework.match(new RegExp(`async function ${name}_conversation\\([\\s\\S]*?\\n}\\n`))[0]).join("");
    const window = { privateChat: true, privateConversation: null };
    const { get, save } = runInNewContext(`${source}; ({ get: get_conversation, save: save_conversation })`, {
        window, withStore() { throw new Error("a private chat must not reach the database"); }, add_error(m) { throw new Error(m); }
    });
    const conversation = { id: null, items: [] };
    assert.equal(await save(conversation), true);
    assert.equal(await get(null), conversation);
    window.privateChat = false;
    assert.equal(await get(null), null);
    assert.equal(await save(conversation), false);
});

test("the initial chat markup uses SVG brand icons, not the Font Awesome brands font", () => {
    // Brand logos come from the shared SVG sprite, so none of the page's
    // lazily rendered addons need the ~116 KiB brands font either.
    assert.doesNotMatch(chat, /fa-brands/);
    assert.match(chat, /brand-icons\.svg#github/);
});

test("the full-size iframe is an overlay, not an in-flow element", () => {
    const rule = style.match(/\.hljs-iframe-container\s*\{([^}]*)\}/)?.[1] || "";
    assert.match(rule, /position:\s*fixed\s*;/);
    assert.doesNotMatch(rule, /position:\s*absolute\s*;/);
});

test("first-paint UI is not replaced by async content", () => {
    assert.match(chat, /dataset\.consentBound = "true"/);
    assert.match(addonLoad, /dataset\.consentBound === "true"/);
    assert.match(chat, /buildEmptyState\(\);/);
    assert.match(addonLoad, /chat-empty-state/);
    assert.match(language, /render\(\);/);
    assert.doesNotMatch(language, /listEl\.innerHTML = `<div class="loading"/);
});

test("the counter follows input and focus, including pasted Unicode text", async () => {
    const { runInNewContext } = await import("node:vm");
    const userInput = new EventTarget();
    const chatPrompt = new EventTarget();
    const inputCount = {};
    let coarse = false;
    let enabled = true;
    const context = {
        userInput, chatPrompt, inputCount,
        ChatAddons: {register() {}},
        window: {addEventListener() {}, matchMedia: () => ({matches: coarse})},
        appStorage: {getItem: () => String(enabled)},
        addonsLoaded: Promise.resolve(),
        framework: {translate: (key) => key},
        filter_message: (text) => text,
        get_selected_model: () => "",
    };
    runInNewContext(addonSettings.split("export default")[0], context);
    await context.addonsLoaded;

    userInput.value = "Hello world";
    userInput.dispatchEvent(new Event("input"));
    assert.equal(inputCount.innerText, "(2 words, 10 chars, 3 tokens)");
    chatPrompt.value = "Я пишу українською";
    chatPrompt.dispatchEvent(new Event("input"));
    assert.equal(inputCount.innerText, "(3 words, 16 chars, 5 tokens)");
    coarse = true;
    userInput.dispatchEvent(new Event("focus"));
    assert.equal(inputCount.innerText, "(3 tokens)");
    enabled = false;
    userInput.dispatchEvent(new Event("input"));
    assert.equal(inputCount.innerText, "");
});
