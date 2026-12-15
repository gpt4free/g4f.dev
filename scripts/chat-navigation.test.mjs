import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

// Load the same addon functions as v2.js, without starting the full interface.
function loadAddon(name, context) {
    const source = readFileSync(new URL(`../dist/js/addons/addon-${name}.js`, import.meta.url), "utf8");
    runInNewContext(source.replace("export default {", "window.exports = {"), context);
    return context.window.exports;
}

test("saved URL fragments round-trip exactly once", () => {
    const { conversationIdFromHash } = loadAddon("load", {
        addonsLoaded: new Promise(() => {}),
        document: {addEventListener() {}},
        window: {addEventListener() {}},
    });
    for (const id of ["ordinary", "chatgpt:42", "Моя розмова", "50%", "literal%20percent", "🤝"]) {
        assert.equal(conversationIdFromHash(encodeURIComponent(id)), id);
    }
    assert.equal(conversationIdFromHash("old%"), "old%");
});

test("a second private turn reuses the first in-memory conversation", async () => {
    const window = {privateChat: true, domReady: new Promise(() => {})};
    const { add_conversation } = loadAddon("conversations", {
        window,
        ChatAddons: {register() {}},
        load_conversations() {},
        chatPrompt: {value: "Test"},
    });
    await add_conversation(null);
    const first = window.privateConversation;
    first.items.push({role: "user", content: "First turn"});
    await add_conversation(null);
    assert.equal(window.privateConversation, first);
    assert.equal(window.privateConversation.items[0].content, "First turn");
});
