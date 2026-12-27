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

const md = (text) => window.G4FMarkdown.render(text);

test("renders audio and video players", () => {
    assert.equal(md("<audio controls></audio>"), "<p><audio controls></audio></p>");
    assert.equal(md('<audio src="/media/a.mp3"></audio>'), '<p><audio controls src="/media/a.mp3"></audio></p>');
    assert.equal(md("listen: <audio controls src='https://x.test/a.mp3?a=1&amp;b=2'>"),
        '<p>listen: <audio controls src="https://x.test/a.mp3?a=1&amp;b=2"></audio></p>');
    assert.equal(md('<audio controls src="data:audio/mpeg;base64,SUQz"></audio>\n\n\ntext'),
        '<p><audio controls src="data:audio/mpeg;base64,SUQz"></audio></p><p>text</p>');
    assert.equal(md('<video src="/media/a.mp4" poster="/media/a.jpg" width="320" loop autoplay></video>'),
        '<p><video controls src="/media/a.mp4" loop poster="/media/a.jpg" playsinline width="320"></video></p>');
    assert.equal(md('text\n<video controls>\n  <source src="a.webm" type="video/webm">\n  <source src="a.mp4">\n  Not supported\n</video>\nmore'),
        '<p>text</p><p><video controls playsinline><source src="a.webm" type="video/webm"><source src="a.mp4"></video></p><p>more</p>');
});

test("embeds YouTube and links other pages", () => {
    const youtube = md('<iframe type="text/html" src="https://www.youtube.com/embed/abc-1?start=5"></iframe>');
    assert.match(youtube, /^<p><iframe class="g4f-embed" src="https:\/\/www\.youtube\.com\/embed\/abc-1\?start=5&amp;enablejsapi=1" [^<]*allowfullscreen><\/iframe><\/p>$/);
    assert.match(md('<iframe src="https://g4f.dev/docs/"></iframe>'), /sandbox="allow-scripts allow-forms"/);
    assert.doesNotMatch(md('<iframe src="/chat/" sandbox="allow-same-origin"></iframe>'), /allow-same-origin/);
    for (const url of ["https://evil.test/", "https://www.youtube.com.evil.test/embed/a", "https://g4f.dev.evil.test/", "https://g4f.dev@evil.test/"]) {
        assert.equal(md(`<iframe src="${url}"></iframe>`),
            `<p><a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a></p>`);
    }
});

test("media tags cannot carry scripts", () => {
    for (const text of [
        '<audio src="javascript:alert(1)"></audio>',
        '<audio src="data:text/html,x"></audio>',
        '<video><source src="java&#115;cript:alert(1)"></video>',
        '<iframe src="javascript:alert(1)"></iframe>',
        '<iframe src="data:text/html,<script>alert(1)</script>"></iframe>',
        '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
        "<iframe></iframe>",
        '<video src="a.mp4',
    ]) assert.doesNotMatch(md(text), /<(audio|video|iframe|source|script)\b/, text);
    const video = md('<video src="a.mp4" onerror="alert(1)" poster="javascript:x" width="1 onload=x" style="x"><img src=x onerror=alert(1)></video>');
    assert.equal(video, '<p><video controls src="a.mp4" playsinline></video></p>');
    assert.equal(md('<audio src="a&quot; onerror=&quot;alert(1)"></audio>').includes("<audio"), false);
    assert.equal(md('`<audio controls></audio>`'), "<p><code>&lt;audio controls&gt;&lt;/audio&gt;</code></p>");
});
