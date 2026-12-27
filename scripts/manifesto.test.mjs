import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

const ROOT = join(import.meta.dirname, "..");
const read = (file) => readFileSync(join(ROOT, file), "utf8");

test("manifesto page: OG locale/alt, list semantics, aria-current", () => {
    const html = read("manifesto.html");
    assert.match(html, /<meta property="og:locale" content="en_US">/);
    assert.match(html, /<meta property="og:image:alt" content="[^"]+">/);
    assert.match(html, /<meta name="twitter:image:alt" content="[^"]+">/);
    // list-style: none (inline .principles, site.css footer) drops list
    // semantics in Safari/VoiceOver unless the roles are explicit.
    assert.match(html, /<ol class="principles" role="list">/);
    assert.equal(html.match(/<li role="listitem">/g).length, 5);
    assert.equal(html.match(/<ul role="list">/g).length, 3);
    // Manifesto is not in the main nav, so the footer link carries the
    // current-page marker site.js would otherwise set in the nav.
    assert.match(html,
        /<a href="\/manifesto\.html" aria-current="page">Manifesto<\/a>/);
});

test("manifesto URL is consistently the canonical .html form", () => {
    const stub = read("manifest.html");
    assert.match(stub, /<meta name="robots" content="noindex" \/>/);
    assert.match(stub,
        /<link rel="canonical" href="https:\/\/g4f\.dev\/manifesto\.html" \/>/);
    assert.match(stub, /url=\/manifesto\.html/);
    assert.doesNotMatch(read("members.html"), /href="\/manifesto"/);
    for (const file of [".well-known/oauth-authorization-server.json",
            ".well-known/openid-configuration.json"]) {
        assert.doesNotMatch(read(file), /g4f\.dev\/manifesto"/, file);
    }
});

test("German manifesto headings match the approved text", () => {
    const de = JSON.parse(read("dist/js/translations/de.json"));
    assert.equal(de["Our vision for open AI and democratic access to " +
        "technology."],
        "Unsere Vision für offene KI und demokratischen Zugang zu " +
        "Technologie.");
    assert.equal(de["Open access"], "Offener Zugang");
    assert.equal(de["Collaboration over isolation"],
        "Zusammenarbeit statt Isolation");
    assert.equal(de["Against privatization"], "Gegen Privatisierung");
    assert.equal(de["For the community"], "Für die Community");
    assert.equal(de["Unleashing creativity"], "Kreativität freisetzen");
});

test("runtime translation sets html lang and translates head metadata", () => {
    const de = JSON.parse(read("dist/js/translations/de.json"));
    const ogLocale = { content: "en_US" };
    const metas = [
        "Why GPT4Free exists: open access to AI, collaboration over " +
            "isolation, and a community-owned future for the technology.",
        "Manifesto · GPT4Free",
        "GPT4Free — the open gateway to frontier AI",
    ].map((content) => ({ content }));
    // lastConnectToBackend: skip framework.js's backend probe on load.
    const store = {
        selectedTranslationLanguage: "de",
        lastConnectToBackend: String(Date.now()),
    };
    const documentStub = {
        documentElement: { lang: "en", dataset: {} },
        title: "Manifesto · GPT4Free",
        querySelector: (selector) => selector === "title" ? {} :
            selector.includes("og:locale") ? ogLocale : null,
        querySelectorAll: (selector) =>
            selector.includes("description") ? metas : [],
        createElement: () => ({
            style: {}, classList: { add() {}, contains: () => false },
            appendChild() {}, setAttribute() {},
        }),
        addEventListener() {},
        body: { classList: { contains: () => false } },
        getElementById: () => null,
    };
    const context = {
        document: documentStub,
        navigator: { language: "de-DE", languages: ["de-DE"] },
        localStorage: {
            getItem: (key) => store[key] ?? null,
            setItem: (key, value) => { store[key] = value; },
            removeItem: (key) => { delete store[key]; },
            length: 0, key: () => null,
        },
        location: {
            origin: "https://g4f.dev", pathname: "/manifesto.html",
            href: "https://g4f.dev/manifesto.html",
        },
        console: { ...console, log() {}, warn() {}, error() {} },
        setTimeout, clearTimeout, setInterval, clearInterval,
        fetch: async () => { throw new Error("offline"); },
        URL, Node: { TEXT_NODE: 3 }, AbortSignal,
        matchMedia: () => ({ matches: false }),
        addEventListener() {}, removeEventListener() {},
    };
    context.window = context;
    context.self = context;
    context.parent = context;
    context.globalThis = context;
    vm.runInNewContext(read("dist/js/framework.js"), context);
    context.framework.translations = { ...de };
    context.framework.translateHead();
    assert.equal(documentStub.documentElement.lang, "de");
    assert.equal(documentStub.title, "Manifest · GPT4Free");
    assert.equal(ogLocale.content, "de_DE");
    assert.match(metas[0].content, /^Warum GPT4Free existiert:/);
    assert.equal(metas[1].content, "Manifest · GPT4Free");
    assert.equal(metas[2].content,
        "GPT4Free — das offene Tor zu Frontier-KI");
    // Idempotent: a second pass re-translates from the English originals.
    context.framework.translateHead();
    assert.equal(documentStub.title, "Manifest · GPT4Free");
});
