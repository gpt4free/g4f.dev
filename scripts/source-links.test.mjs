import assert from "node:assert/strict";
import test from "node:test";

globalThis.ChatAddons = { register() {} };
const { default: messages } = await import(
    "../dist/js/addons/addon-messages.js");
const html = messages.source_links_html;

test("source titles and URLs are escaped, not injected as HTML", () => {
    assert.equal(
        html({ sources: [{
            link: 'https://example.test/"><img src=x onerror=alert(1)>',
            title: '"><script>alert(1)</script>',
        }] }),
        '<p>[0] <a target="_blank" rel="noopener noreferrer" ' +
        'href="https://example.test/&quot;&gt;&lt;img src=x onerror=alert(1)&gt;">' +
        "&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;</a></p>");
});

test("non-http(s) source URLs are neutralised", () => {
    for (const url of ["javascript:alert(1)", "  JaVaScRiPt:alert(1)",
                       "data:text/html,<script>alert(1)</script>"]) {
        assert.match(html({ citations: [url] }), /href="#"/, url);
    }
    assert.match(html({ citations: ["https://www.example.test/a"] }),
        /href="https:\/\/www\.example\.test\/a">example\.test\/a</);
});

test("grounding chunks tolerate a missing web entry", () => {
    assert.equal(html({ groundingChunks: [{}] }),
        '<p>[0] <a target="_blank" rel="noopener noreferrer" href="#"></a></p>');
    assert.equal(html({}), "");
});
