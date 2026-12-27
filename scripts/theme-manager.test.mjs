import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../dist/js/addons/addon-theme-manager.js", import.meta.url), "utf8").replace(/^export .*$/m, "");

// Load the addon like a page does; `storage` stays between two page loads.
function page(storage, hour = 12) {
    const classes = new Set();
    const elements = {};
    let addon;
    const localStorage = {
        getItem: (key) => storage[key] ?? null,
        setItem: (key, value) => { storage[key] = String(value); },
    };
    const context = vm.createContext({
        localStorage, console: { info() {}, warn() {}, error() {} }, setTimeout() {}, setInterval() {}, clearInterval() {},
        Date: class extends Date { getHours() { return context.hour; } }, hour,
        ChatAddons: { register: (definition) => { addon = definition; } },
        document: {
            readyState: "loading", addEventListener() {}, removeEventListener() {}, querySelector: () => null,
            getElementById: (id) => elements[id] ?? null,
            createElement: () => ({}), head: { appendChild: (element) => { elements[element.id] = element; } },
            body: { classList: {
                toggle: (name, on) => { on ? classes.add(name) : classes.delete(name); },
                contains: (name) => classes.has(name),
            } },
        },
    });
    context.window = context;
    vm.runInContext(source, context);
    addon.load();
    return {
        themes: context.ThemeManager,
        light: () => classes.has("white"),
        css: () => elements["theme-manager-custom-vars"].textContent,
    };
}

test("a chosen theme is still there after a reload", () => {
    const storage = {};
    page(storage).themes.setPreset("midnight-purple");
    assert.equal(page(storage).themes.getCurrentTheme(), "midnight-purple");
    // Older versions saved it for everyone, without a choice.
    const old = { "chat.theme-manager": JSON.stringify({ currentTheme: "midnight-purple" }) };
    assert.equal(page(old).themes.getCurrentTheme(), "gpt4free");
});

test("the dark default is dark, also after a light theme", () => {
    const storage = {};
    const { themes, light } = page(storage);
    themes.setPreset("paper");
    assert.ok(light());
    themes.setPreset("gpt4free");
    assert.ok(!light());
    assert.ok(!page(storage).light());
});

test("the day and night switch changes back at night", () => {
    const storage = { "chat.theme-manager": JSON.stringify({ version: 2, currentTheme: "gpt4free", autoDayNight: true }) };
    assert.ok(page(storage, 12).light());
    assert.ok(!page(storage, 22).light());
    assert.ok(page(storage, 8).light());
});

test("Dark Mode turned off stays off with the default theme", () => {
    assert.ok(page({ darkMode: "false" }).light());
});

test("a theme file brings values only", () => {
    const { themes, css } = page({});
    assert.ok(themes.import(JSON.stringify({ customVars: {
        accent: "#123456", background: "red;} body { display: none", "colour-1": "url(https://x.example/)", unknown: "1", "colour-2": 5,
    } })));
    assert.match(css(), /--accent: #123456;/);
    assert.doesNotMatch(css(), /display|url|unknown|colour-2: 5/);
});
