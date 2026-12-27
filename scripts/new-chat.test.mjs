// A new chat, a private chat and stored chats must not get mixed up.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..", "dist/js");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const part = (source, pattern) => {
    const found = source.match(pattern)?.[0];
    assert.ok(found, String(pattern));
    return found;
};
const framework = read("framework.js");
const code = [
    part(framework, /async function get_conversation[\s\S]*?\n\}/),
    part(framework, /async function save_conversation[\s\S]*?\n\}/),
    part(read("addons/addon-init.js"), /const new_conversation = async [\s\S]*?\n\};/),
    part(read("addons/addon-conversations.js"), /const set_conversation = async [\s\S]*?\n\};/),
    part(read("addons/addon-conversations.js"), /async function add_conversation[\s\S]*?\n\}/),
].join("\n");

function chat(stored = {}) {
    const loaded = [];
    const window = { location: { hash: "", pathname: "/chat/" }, conversation_id: null };
    // A database with one entry per id, as IndexedDB.
    const withStore = async () => ({
        done: true,
        store: {
            put: (conversation) => { stored[conversation.id] = conversation; },
            get(id) {
                const request = { result: stored[id] };
                setTimeout(() => request.onsuccess(), stored[id]?.delay || 0);
                return request;
            },
        },
    });
    let ids = 0;
    const names = {
        window, withStore, document: { querySelector: () => ({}) },
        framework: { translate: (text) => text }, chatPrompt: null, title_ids_storage: {},
        generateUUID: () => `id-${++ids}`, update_conversation: (conversation) => conversation,
        load_conversation: async (conversation) => { loaded.push(conversation?.id); },
    };
    for (const name of ["clear_conversation", "add_url_to_history", "load_conversations", "hide_sidebar",
        "render_startup_questions", "play_last_message", "add_error"]) names[name] = () => {};
    const functions = new Function(...Object.keys(names),
        `${code}\nreturn { get_conversation, save_conversation, new_conversation, set_conversation, add_conversation };`,
    )(...Object.values(names));
    return { ...functions, window, stored, loaded };
}

test("a new chat does not go on with the last one", async () => {
    const app = chat({ old: { id: "old", items: ["message"] } });
    await app.set_conversation("old");
    await app.new_conversation();
    assert.notEqual(app.window.conversation_id, "old");
    await app.add_conversation(app.window.conversation_id);
    assert.deepEqual(Object.keys(app.stored), ["old", app.window.conversation_id]);
    // The id comes with the first message.
    const start = chat();
    await start.new_conversation();
    assert.equal(start.window.conversation_id, null);
    await start.add_conversation(null);
    assert.deepEqual(Object.keys(start.stored), [start.window.conversation_id]);
});

test("a private chat works and is not stored", async () => {
    const app = chat({ old: { id: "old", items: [] } });
    await app.set_conversation("old");
    await app.new_conversation(true);
    assert.equal(app.window.conversation_id, null);
    await app.add_conversation(null);
    const conversation = await app.get_conversation(null);
    conversation.items.push("secret");
    await app.save_conversation(conversation);
    assert.deepEqual((await app.get_conversation(null)).items, ["secret"]);
    assert.deepEqual(Object.keys(app.stored), ["old"]);
    // Another chat can be changed while the private one is open.
    await app.save_conversation({ ...await app.get_conversation("old"), star: true });
    assert.equal(app.stored.old.star, true);
    assert.deepEqual((await app.get_conversation(null)).items, ["secret"]);
});

test("the chat that was clicked last is shown", async () => {
    const app = chat({ slow: { id: "slow", delay: 20 }, fast: { id: "fast" } });
    await Promise.all([app.set_conversation("slow"), app.set_conversation("fast")]);
    assert.deepEqual(app.loaded, ["fast"]);
    await app.set_conversation("deleted"); // No error.
});
