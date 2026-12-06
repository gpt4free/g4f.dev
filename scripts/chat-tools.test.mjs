// Guards for the chat tools menu (web search + coding mode) and the
// multi-step tool-call continuation.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");

const chat = read("chat/index.html");
const screenReaderChat = read("chat/sr.html");
const v2 = read("dist/js/v2.js");
const toolsAddon = read("dist/js/addons/addon-chat-tools.js");
const messagesAddon = read("dist/js/addons/addon-messages.js");
const askGpt = read("dist/js/addons/addon-ask-gpt.js");
const initAddon = read("dist/js/addons/addon-init.js");
const style = read("dist/css/style.css");
const modernStyle = read("dist/css/chat-modern.css");

test("chat exposes a tools menu with web search and coding mode", () => {
    assert.match(chat, /id="chat-tools-button"/);
    assert.match(chat, /aria-controls="chat-tools-menu"/);
    assert.match(chat, /id="chat-tools-menu"/);
    assert.match(chat, /id="search"[^>]+class="chat-tools-item"/);
    assert.match(chat, /id="coding-mode"[^>]+class="chat-tools-item"/);
    assert.match(chat, /id="chat-tools-manage"/);
    // The screen-reader page keeps the same coding toggle next to search.
    assert.match(screenReaderChat, /id="coding-mode"/);
});

test("chat exposes a reasoning effort control in tools and settings", () => {
    assert.match(chat, /id="chat-tools-reasoning-effort"/);
    assert.match(chat, /id="reasoningEffort"/);
    assert.match(screenReaderChat, /id="reasoningEffort"/);
    assert.match(toolsAddon, /REASONING_STORAGE_KEY\s*=\s*"reasoningEffort"/);
    assert.match(toolsAddon, /window\.getReasoningEffort/);
    assert.match(toolsAddon, /chat-tools-reasoning-effort/);
});

test("reasoning effort is sent with chat and tool requests", () => {
    assert.match(askGpt, /reasoning_effort:\s*reasoningEffort/);
    assert.match(initAddon, /toolRequest\.reasoning_effort\s*=\s*reasoningEffort/);
});

test("the MCP tools entry opens Advanced settings", () => {
    assert.match(toolsAddon, /chat-tools-manage/);
    assert.match(toolsAddon, /data-tab="advanced"/);
    assert.match(toolsAddon, /window\.open_settings\?\.\(\)/);
    assert.match(toolsAddon, /refreshMcpSummary/);
});

test("the chat tools addon is loaded by v2", () => {
    assert.match(v2, /"chat-tools"/);
});

test("chat tools persist both toggles and update ARIA state", () => {
    assert.match(toolsAddon, /SEARCH_STORAGE_KEY\s*=\s*"webSearch"/);
    assert.match(toolsAddon, /CODING_STORAGE_KEY\s*=\s*"codingMode"/);
    assert.match(toolsAddon, /aria-checked/);
    assert.match(toolsAddon, /aria-expanded/);
    assert.match(toolsAddon, /chat-tools-change/);
    assert.match(toolsAddon, /body\.classList\.toggle\("coding-mode"/);
});

test("coding mode injects a focused engineering system prompt", () => {
    assert.match(messagesAddon, /CODING_MODE_PROMPT/);
    assert.match(messagesAddon, /senior software engineer/);
    assert.match(messagesAddon, /codingMode/);
    // The custom system prompt still comes last so it can override rules.
    const codingIndex = messagesAddon.indexOf('content": CODING_MODE_PROMPT');
    const customIndex = messagesAddon.lastIndexOf('content": chatPrompt.value');
    assert.ok(codingIndex > -1 && customIndex > codingIndex);
});

test("chat requests ask providers to use the selected tools", () => {
    const occurrences = askGpt.match(/tool_choice:\s*"auto"/g) || [];
    assert.ok(occurrences.length >= 2, "both browser and backend requests pass tool_choice");
    assert.match(askGpt, /web_search:\s*true/);
});

test("tool continuations keep tools available and use base_url", () => {
    assert.match(initAddon, /const toolRequest = selectedTools\.length/);
    assert.match(initAddon, /\.\.\.toolRequest/);
    assert.match(initAddon, /base_url: apiBase/);
});

test("tool continuations can request and run another tool", () => {
    assert.match(initAddon, /choice\?\.delta\?\.tool_calls/);
    assert.match(initAddon, /handleToolCalls\(nextCalls, updatedMessages/);
    assert.match(initAddon, /depth \+ 1/);
});

test("chat tools menu has base and modern styles", () => {
    assert.match(style, /\.chat-tools-menu\s*\{/);
    assert.match(style, /\.chat-tools-item\s*\{/);
    assert.match(style, /\.chat-tools-row\s*\{/);
    assert.match(style, /\.chat-tools-select\s*\{/);
    assert.match(modernStyle, /\.chat-tools-menu\s*\{/);
    assert.match(modernStyle, /body\.coding-mode \.input-area/);
});
