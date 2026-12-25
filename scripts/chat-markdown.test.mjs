import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

const ROOT = join(import.meta.dirname, "..");
const window = {};
vm.runInNewContext(readFileSync(join(ROOT, "chat/markdown.js"), "utf8"), { window });

test("renders linked images with relative URLs", () => {
    assert.equal(
        window.G4FMarkdown.render("[![alt](small.png)](a.png)"),
        '<p><a href="a.png" target="_blank" rel="noopener noreferrer"><img alt="alt" src="small.png" loading="lazy"></a></p>'
    );
});

test("keeps unsafe URL schemes blocked", () => {
    assert.equal(window.G4FMarkdown.render("[![alt](javascript:alert)](javascript:alert)"),
        '<p><a href="#" target="_blank" rel="noopener noreferrer"><img alt="alt" src="#" loading="lazy"></a></p>');
});

test("code block copy works for nested button clicks and reports clipboard errors", async () => {
    let onClick;
    let copied;
    let reset;
    const label = { textContent: "Copy" };
    const code = { textContent: "const x = 1;\n  x++;" };
    const button = {
        lastChild: label,
        closest: () => ({ querySelector: () => code }),
    };
    const context = {
        document: { addEventListener: (type, handler) => { if (type === "click") onClick = handler; } },
        navigator: { clipboard: { writeText: async (value) => { copied = value; } } },
        console: { error() {} },
        setTimeout: (callback) => { reset = callback; },
    };
    vm.runInNewContext(readFileSync(join(ROOT, "chat/code-blocks.js"), "utf8"), context);
    const event = { target: { closest: () => button } };
    await onClick(event);
    assert.equal(copied, code.textContent);
    assert.equal(label.textContent, "Copied");
    reset();
    assert.equal(label.textContent, "Copy");
    context.navigator.clipboard.writeText = async () => { throw new Error("denied"); };
    await onClick(event);
    assert.equal(label.textContent, "Copy failed");
});

test("renders linked thumbnail HTML with media metadata", () => {
    const input = '<a href="/media/example.jpg?url=https%3A//example.test/a%3Fx%3D1%26y%3D2" data-src="/media/example.jpg?url=a&amp;b=c" data-width="1024" data-height="768" data-source=""><img src="/thumbnail/example.jpg?url=a&amp;b=c" alt="Calendar &amp; time" width="" height=""></a>';
    assert.equal(window.G4FMarkdown.render(input),
        '<p><a href="/media/example.jpg?url=https%3A//example.test/a%3Fx%3D1%26y%3D2" target="_blank" rel="noopener noreferrer" data-src="/media/example.jpg?url=a&amp;b=c" data-width="1024" data-height="768"><img src="/thumbnail/example.jpg?url=a&amp;b=c" alt="Calendar &amp; time" loading="lazy"></a></p>');
});

test("linked image HTML strips event handlers and blocks encoded unsafe URLs", () => {
    const input = '<a href="&#x6a;avascript:alert" data-src="//evil.test/image" onclick="alert(1)" data-width="1 onmouseover=alert(1)"><img src="jav&#97;script:alert" alt="&quot; onerror=&quot;alert(1)" onerror="alert(1)"></a>';
    assert.equal(window.G4FMarkdown.render(input),
        '<p><a href="#" target="_blank" rel="noopener noreferrer" data-src="#"><img src="#" alt="&quot; onerror=&quot;alert(1)" loading="lazy"></a></p>');
});

test("does not render linked HTML inside code or unrelated HTML", () => {
    const input = '<a href="/media/a"><img src="/thumbnail/a" alt="x"></a>';
    assert.equal(window.G4FMarkdown.render("`" + input + "`"),
        '<p><code>&lt;a href=&quot;/media/a&quot;&gt;&lt;img src=&quot;/thumbnail/a&quot; alt=&quot;x&quot;&gt;&lt;/a&gt;</code></p>');
    assert.equal(window.G4FMarkdown.render('<a href="/media/a"><script>alert(1)</script></a>'),
        '<p>&lt;a href=&quot;/media/a&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;/a&gt;</p>');
});

test("Rust chat leaves linked images clickable and keeps the unlinked image lightbox", () => {
    const makeImage = (linked) => ({
        src: "https://example.test/thumbnail.jpg",
        closest: () => linked ? {} : null,
        addEventListener(type, handler) { this[type] = handler; },
    });
    const linked = makeImage(true);
    const unlinked = makeImage(false);
    const node = {
        dataset: {},
        textContent: "",
        querySelectorAll: (selector) => selector === "img" ? [linked, unlinked] : [],
    };
    const lightboxImage = {};
    const lightbox = { hidden: true, querySelector: () => lightboxImage };
    const document = {
        addEventListener() {},
        querySelector: (selector) => selector === "#media-lightbox" ? lightbox : null,
        querySelectorAll: (selector) => selector === "#messages .g4f-md" ? [node] : [],
    };
    const rustWindow = { addEventListener() {} };
    const source = readFileSync(join(ROOT, "chat/rust-features.js"), "utf8")
        .replace("  ready(() => {", "  window.testEnhanceMessages = enhanceMessages;\n  ready(() => {");
    vm.runInNewContext(source, {
        window: rustWindow, document, localStorage: { getItem: () => null },
    });
    rustWindow.G4FRust = { settings: {} };
    rustWindow.testEnhanceMessages();
    assert.equal(linked.click, undefined);
    unlinked.click();
    assert.equal(lightbox.hidden, false);
    assert.equal(lightboxImage.src, unlinked.src);
});
