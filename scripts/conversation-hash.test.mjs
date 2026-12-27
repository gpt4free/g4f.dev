// Opening /chat/#<id>: the linked conversation must not wait for the sidebar
// scan, the provider/model requests or an idle page.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function openHash(stored, remote, whileFetching) {
    const events = [];
    const window = {
        location: { hash: "#chat%3A1", search: "" }, innerWidth: 320, addEventListener() {},
    };
    const context = {
        window, console, URLSearchParams, setTimeout,
        document: { addEventListener() {}, body: { classList: { toggle() {} } } },
        addonsLoaded: new Promise(() => {}),
        appStorage: { getItem: () => null, setItem() {} },
        framework: { backendUrl: "" }, chatPrompt: null,
        count_input() {},
        get_conversation: async (id) => { events.push(`get ${id}`); return stored; },
        load_conversation: async (conversation) => { events.push(`render ${conversation.title}`); },
        play_last_message: async () => {},
        // Never settles: a slow scan must not hold anything up.
        load_conversations: () => { events.push("sidebar"); return remote ? Promise.resolve() : new Promise(() => {}); },
        save_conversation: async () => { events.push("save"); },
        fetch: async (url) => {
            events.push(`fetch ${url}`);
            whileFetching?.(window);
            return { ok: !!remote, json: async () => remote };
        },
    };
    runInNewContext(read("dist/js/addons/addon-load.js").split("export default")[0] + "\nthis.on_load = on_load;", context);
    await context.on_load();
    await tick();
    return events;
}

test("a stored conversation renders before the sidebar and without the backend", async () => {
    assert.deepEqual(await openHash({ id: "chat:1", title: "local" }),
        ["get chat:1", "render local", "sidebar"]);
});

test("a shared conversation shows the stored copy, then the backend version", async () => {
    assert.deepEqual(await openHash(
        { id: "chat:1", title: "old", share: true }, { id: "chat:1", title: "new", share: true }),
        ["get chat:1", "render old", "sidebar", "fetch /backend-api/v2/chat/chat%3A1", "save", "sidebar", "render new"]);
});

test("a late backend answer does not replace a chat opened meanwhile", async () => {
    const events = await openHash(undefined, { id: "chat:1", title: "late" },
        (window) => { window.conversation_id = "other"; });
    assert.ok(!events.includes("save") && !events.includes("render late"));
});

test("a URL hash starts the addons at DOMContentLoaded instead of idle", () => {
    for (const hash of ["", "#chat"]) {
        const onDocument = [], onWindow = [];
        const window = { location: { hash }, addEventListener: (type) => onWindow.push(type), removeEventListener() {} };
        const document = { readyState: "interactive", addEventListener: (type) => onDocument.push(type) };
        runInNewContext(read("dist/js/v2.js").replace(/\bimport\(/g, "fetchModule("),
            { window, document, console, setTimeout, clearTimeout });
        assert.deepEqual(onDocument, hash ? ["DOMContentLoaded"] : []);
        assert.ok(onWindow.includes("load"));
    }
});

test("changes of a shared conversation do not appear in a chat opened meanwhile", async () => {
    const events = [], started = [];
    let poll, answer;
    const window = { location: { hash: "", search: "" }, innerWidth: 320, addEventListener() {}, conversation_id: "a" };
    const context = {
        window, console: { debug() {} }, URLSearchParams, setTimeout,
        setInterval: (run) => { poll = run; },
        document: { addEventListener() {} },
        addonsLoaded: { then: (run) => { started.push(run); } },
        framework: { backendUrl: "" },
        get_conversation: async (id) => ({ id, share: true, updated: 1 }),
        save_conversation: async ({ id }) => { events.push(`save ${id}`); },
        load_conversations: async () => {},
        load_conversation: async ({ id }) => { events.push(`render ${id}`); },
        fetch: () => new Promise((resolve, reject) => { answer = { resolve, reject }; }),
    };
    runInNewContext(read("dist/js/addons/addon-load.js").split("export default")[0], context);
    started.filter((run) => String(run).includes("setInterval")).forEach((run) => run());

    const round = async (finish) => { const done = poll()?.catch?.(() => {}); await tick(); finish(); await done; };
    const changed = (id) => ({ status: 200, json: async () => ({ id, updated: 2 }) });
    await round(() => { window.conversation_id = "b"; answer.resolve(changed("a")); });
    assert.deepEqual(events, []);
    // A lost connection does not end the updates.
    await round(() => answer.reject(new TypeError("Failed to fetch")));
    await round(() => answer.resolve(changed("b")));
    assert.deepEqual(events, ["save b", "render b"]);
});
