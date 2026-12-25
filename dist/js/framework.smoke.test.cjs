const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const FRAMEWORK_SOURCE = fs.readFileSync(
    path.join(__dirname, "framework.js"),
    "utf8",
);
const MARKDOWN_SOURCE = fs.readFileSync(path.join(__dirname, "../../chat/markdown.js"), "utf8");
const SANITIZER_SOURCE = fs.readFileSync(path.join(__dirname, "sanitize-html.js"), "utf8");

// Load framework.js in a tiny browser-like VM. The script is a classic browser
// script, so `window` must also be the global object.
function loadFramework({languages = ["en-US"], country = null, store = {}} = {}) {
    const storage = new Map(Object.entries({
        backendUrl: "http://127.0.0.1:9",
        lastConnectToBackend: String(Date.now()),
        ...store,
    }));
    const noop = () => {};
    const document = {
        readyState: "complete",
        body: {classList: {contains: () => true}},
        documentElement: {
            getAttribute: (name) => name === "data-g4f-country" ? country : null,
        },
        head: {appendChild: noop},
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: noop,
        createElement: () => ({
            style: {},
            classList: {contains: () => false},
            setAttribute: noop,
            appendChild: noop,
            addEventListener: noop,
        }),
        getElementById: () => null,
    };
    const context = {
        console,
        document,
        navigator: {languages, language: languages[0]},
        localStorage: {
            getItem: (key) => storage.has(key) ? storage.get(key) : null,
            setItem: (key, value) => storage.set(key, String(value)),
            removeItem: (key) => storage.delete(key),
            key: (index) => [...storage.keys()][index] ?? null,
            get length() { return storage.size; },
        },
        location: {origin: "https://example.test", pathname: "/", protocol: "https:"},
        fetch: async () => ({ok: false, status: 404}),
        AbortSignal,
        setTimeout,
        clearTimeout,
        Intl,
        Node: {TEXT_NODE: 3, ELEMENT_NODE: 1},
    };
    context.window = context;
    context.globalThis = context;
    context.self = context;
    context.top = context;
    context.addEventListener = noop;
    vm.createContext(context);
    vm.runInContext(FRAMEWORK_SOURCE, context, {filename: "framework.js"});
    return context;
}

test("linked HTML thumbnails resolve through the backend after sanitization", () => {
    const context = loadFramework();
    vm.runInContext(MARKDOWN_SOURCE, context);
    vm.runInContext(SANITIZER_SOURCE, context);
    context.framework.backendUrl = "https://backend.example";
    const html = context.framework.markdown(
        '<a href="/media/image.jpg?url=x" data-src="/media/image.jpg?url=x" data-width="1024" data-height="768"><img src="/thumbnail/image.jpg?url=x" alt="Example"></a>'
    );
    assert.match(html, /href="https:\/\/backend\.example\/media\/image\.jpg\?url=x"/);
    assert.match(html, /data-src="https:\/\/backend\.example\/media\/image\.jpg\?url=x"/);
    assert.match(html, /src="https:\/\/backend\.example\/thumbnail\/image\.jpg\?url=x"/);
    assert.match(html, /data-width="1024"/);
    assert.match(html, /alt="Example"/);
});

test("sanitization preserves highlighted code blocks and their copy buttons", () => {
    const context = loadFramework();
    vm.runInContext(MARKDOWN_SOURCE, context);
    vm.runInContext(SANITIZER_SOURCE, context);
    const html = context.framework.markdown("```js\nconst answer = 42;\n```");
    assert.match(html, /<button type="button" class="g4f-copy-code">Copy<\/button>/);
    assert.match(html, /<span class="g4f-tok-k">const<\/span>/);
    assert.match(html, /<span class="g4f-tok-n">42<\/span>/);
});

test("detectLanguage prefers a non-English browser language", async () => {
    const context = loadFramework({languages: ["fr-CA", "en"], country: "ES"});
    assert.deepEqual(
        JSON.parse(JSON.stringify(await context.framework.detectLanguage())),
        {language: "fr", source: "browser"},
    );
});

test("detectLanguage falls back to the IP country for English browsers", async () => {
    const context = loadFramework({languages: ["en-US"], country: "ES"});
    assert.deepEqual(
        JSON.parse(JSON.stringify(await context.framework.detectLanguage())),
        {language: "es", source: "country", country: "ES"},
    );
});

test("detectLanguage ignores unsupported or unknown countries", async () => {
    const context = loadFramework({languages: ["en-US"], country: "ZZ"});
    assert.equal(await context.framework.detectLanguage(), null);
});

test("stored packages are not applied to the browser language without a selection", () => {
    const context = loadFramework({
        languages: ["es-ES"],
        store: {
            globalTranslations: JSON.stringify({
                es: {language: "es", translations: {Hello: "Hola"}},
            }),
        },
    });
    assert.deepEqual(JSON.parse(JSON.stringify(context.framework.translations)), {});
    assert.equal(context.framework.getSelectedLanguage(), null);
});

test("clearTranslations also clears the persisted selection", () => {
    const context = loadFramework({
        store: {
            selectedTranslationLanguage: "de",
            globalTranslations: JSON.stringify({
                de: {language: "de", translations: {Hello: "Hallo"}},
            }),
        },
    });
    assert.equal(context.framework.getSelectedLanguage(), "de");
    assert.equal(context.framework.clearTranslations("de"), true);
    assert.equal(context.framework.getSelectedLanguage(), null);
    assert.deepEqual(JSON.parse(JSON.stringify(context.framework.translations)), {});
});

test("unloading a selected language works without a stored package", () => {
    const context = loadFramework({
        store: {selectedTranslationLanguage: "de"},
    });
    // No community entry in localStorage: the selection must still be
    // removable, otherwise the language can never be unloaded.
    assert.equal(context.framework.clearTranslations("de"), false);
    assert.equal(context.framework.getSelectedLanguage(), null);
});

test("translateAll keeps the full community package for late dynamic text", async () => {
    const context = loadFramework({store: {selectedTranslationLanguage: "de"}});
    context.fetch = async () => ({
        ok: true,
        json: async () => ({
            language: "de",
            count: 2,
            translations: {
                "Static line": "Statische Zeile",
                "Late Discord text": "Später Discord-Text",
            },
        }),
    });
    context.framework.translate("Static line", false);
    await context.framework.translateAll();
    // Text rendered after translateAll() (Discord banner, dashboard status)
    // must still resolve against the complete package.
    assert.equal(context.framework.translate("Late Discord text", false), "Später Discord-Text");
});

function fakeElement(text, {marked = false, attrs = {}, children = []} = {}) {
    const element = {
        nodeType: 1,
        tagName: "DIV",
        classList: {contains: () => false},
        childNodes: [{nodeType: 3, textContent: text}],
        attrs: {...attrs},
        children,
        matches: (selector) => selector === '[data-translate="true"]'
            && element.attrs["data-translate"] === "true",
        querySelectorAll: (selector) => selector === "*"
            ? children
            : children.filter((child) => child.matches && child.matches(selector)),
        getAttribute(name) { return this.attrs[name] ?? null; },
        setAttribute(name, value) { this.attrs[name] = value; },
    };
    if (marked) element.attrs["data-translate"] = "true";
    return element;
}

test("translateMarked translates cloned UI but not unmarked content", () => {
    const context = loadFramework({languages: ["de-DE"]});
    context.framework.translations = {
        "How can I help you today?": "Wie kann ich dir heute helfen?",
        "Send message": "Nachricht senden",
        "Unrelated model output": "Sollte unübersetzt bleiben",
    };
    const title = fakeElement("How can I help you today?");
    const button = fakeElement("Send message", {attrs: {"aria-label": "Send message"}});
    const message = fakeElement("Unrelated model output");
    const root = fakeElement("", {marked: true, children: [title, button]});

    assert.equal(context.framework.translateMarked(root), 1);
    assert.equal(title.childNodes[0].textContent, "Wie kann ich dir heute helfen?");
    assert.equal(button.attrs["aria-label"], "Nachricht senden");
    assert.equal(message.childNodes[0].textContent, "Unrelated model output");
});

test("listing conversations is read-only even for untitled or older chats", async () => {
    const context = loadFramework();
    const old = Date.now() - 2 * 24 * 60 * 60 * 1000;
    const rows = [
        {id: "greeting", title: "Trip", added: old, items: [{role: "user", content: "Hi"}, {role: "assistant", content: "Plan"}]},
        {id: "attachment", title: "", added: old, items: [{role: "user", content: [{type: "file"}]}]},
        {id: "import", title: "Notes", items: [{role: "assistant", content: "Saved"}]},
        {id: "new", title: "Draft", added: Date.now(), items: []},
        {id: "blank", title: "", added: Date.now(), items: []},
        {id: "stale", title: "Old draft", added: old, items: []},
    ];
    const modes = [];
    const deleted = [];
    context.withStore = async (mode) => {
        modes.push(mode);
        return {store: {
            delete: (id) => deleted.push(id),
            openCursor() {
                const request = {};
                let index = 0;
                const next = () => {
                    const result = index < rows.length ? {value: rows[index++], continue: next} : null;
                    request.onsuccess({target: {result}});
                };
                queueMicrotask(next);
                return request;
            },
        }};
    };
    const listed = await context.list_conversations();
    assert.deepEqual(modes, ["readonly"]);
    assert.deepEqual(deleted, []);
    assert.deepEqual(Array.from(listed), rows.slice(0, 4));
});
