// Mobile layout guards for /chat/ + /chat/rust.html and the public
// live-chat panel: composer overlap, iOS focus zoom, safe areas,
// dynamic viewport units, and stacking under drawer/sheets/consent.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");

test("index viewport matches rust: safe areas + keyboard resize", () => {
    for (const page of ["chat/index.html", "chat/rust.html"]) {
        assert.match(read(page),
            /name="viewport" content="width=device-width, initial-scale=1\.0, viewport-fit=cover, interactive-widget=resizes-content"/,
            page);
    }
});

test("live-chat toggle clears both composers and stays under drawer/sheets", () => {
    const js = read("chat/live-chat.js");
    // No more cover-everything stacking (drawer 30, sheets 50, consent 80).
    assert.doesNotMatch(js, /2147482900/);
    assert.match(js, /#g4f-livechat-toggle\{position:fixed;z-index:24;/);
    assert.match(js, /#g4f-livechat-panel\{position:fixed;z-index:45;/);
    // Above the ~186px index footer / ~140px rust composer on phones,
    // right of the permanent 320px rust drawer on desktop.
    assert.match(js, /bottom:calc\(196px \+ env\(safe-area-inset-bottom,0px\)\)/);
    assert.match(js, /@media \(min-width:900px\)\{#g4f-livechat-toggle\{left:336px\}/);
    // Panel respects safe areas and never exceeds the dynamic viewport.
    assert.match(js, /max-height:calc\(100dvh - 24px - env\(safe-area-inset-bottom,0px\)\)/);
    assert.match(js, /left:calc\(12px \+ env\(safe-area-inset-left,0px\)\)/);
});

test("live-chat fields do not trigger iOS focus zoom; targets are 44px", () => {
    const js = read("chat/live-chat.js");
    assert.match(js,
        /@media \(hover:none\) and \(pointer:coarse\)\{\.lc-form input,\.lc-nickrow input\{font-size:16px\}\}/);
    assert.match(js, /\.lc-head button\{[^}]*min-width:44px;min-height:44px/);
    assert.match(js, /\.lc-form input\{[^}]*min-height:44px/);
    assert.match(js, /\.lc-nickrow button\{min-height:44px/);
});

test("rust fields do not trigger iOS focus zoom (body font is 15.5px)", () => {
    const css = read("chat/styles.css");
    assert.match(css,
        /@media \(hover: none\) and \(pointer: coarse\) \{\n  input, textarea, select \{ font-size: 16px; \}/);
});

test("rust sheets and overlays size to the dynamic viewport", () => {
    const css = read("chat/styles.css");
    for (const rule of [/max-height: 86vh; max-height: 86dvh;/,
                        /max-height: 60vh; max-height: 60dvh;/,
                        /max-height: 90vh; max-height: 90dvh;/,
                        /height: min\(640px, 90vh\); height: min\(640px, 90dvh\);/]) {
        assert.match(css, rule);
    }
});

test("rust topbar and composer fit 320px phones", () => {
    const css = read("chat/styles.css");
    assert.match(css, /\.model-chip \{ min-width: 0; \}/);
    assert.match(css, /@media \(max-width: 560px\) \{[\s\S]*?\.convo-title \{ display: none; \}/s);
    // 6 toolbar buttons + send fit one row at 320px (inner width 296px).
    assert.match(css, /@media \(max-width: 380px\) \{[\s\S]*?\.icon-btn\.attach \{ width: 34px; height: 34px; \}/s);
});

test("changed assets are cache-busted and the service worker recaches", () => {
    for (const loader of ["dist/js/addons/addon-public-chat.js", "chat/rust-features.js"]) {
        assert.match(read(loader), /\/chat\/live-chat\.js\?v=2026\.12\.27-addon/, loader);
    }
    assert.match(read("chat/rust.html"), /\.\/styles\.css\?v=2026\.12\.27\.1"/);
    assert.match(read("chat/sw.js"), /const VERSION = 'v14';/);
});
