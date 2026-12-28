// Disabled providers stay visible (greyed/badged) in the chat provider
// lists but remain clickable/selectable.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const selectMenu = read("dist/js/addons/addon-select-menu.js");
const picker = read("dist/js/addons/addon-picker.js");
const providersModels = read("dist/js/addons/addon-providers-models.js");
const init = read("dist/js/addons/addon-init.js");

test("provider dropdown shows disabled providers greyed with a badge", () => {
    assert.match(selectMenu, /row\.classList\.add\('disabled'\)/);
    assert.match(selectMenu, /badge\.textContent = t\('disabled'\)/);
    // Group-disabled (live/custom optgroups) counts as disabled too.
    assert.match(selectMenu, /opt\.parentElement\?\.tagName === 'OPTGROUP' && opt\.parentElement\.disabled/);
});

test("disabled providers remain clickable, disabled models do not", () => {
    assert.match(selectMenu, /const clickable = kind === 'provider'/);
    assert.match(selectMenu, /row\.classList\.contains\('disabled'\) && !row\.classList\.contains\('clickable'\)/);
    assert.match(selectMenu, /\(opt\.disabled \|\| groupDisabled\) && kind !== 'provider'/);
    // Keyboard navigation includes clickable disabled provider rows.
    assert.match(selectMenu, /row:not\(\.disabled\), \.\$\{CLS\}-row\.clickable/);
});

test("picker badges disabled providers and loads their models on click", () => {
    assert.match(picker, /⛔ disabled/);
    assert.match(picker, /if \(p\.isDisabled && p\.models\.length === 0\) \{\s+await loadModelsForProvider\(p\)/);
});

test("a saved disabled provider is restored, not replaced by auto", () => {
    // Upstream selectSavedProvider matches saved (incl. disabled) options
    // without a !opt.disabled filter; keep it that way.
    assert.match(providersModels, /usable\.find\(\(opt\) => opt\.value === savedProvider\)/);
    assert.doesNotMatch(providersModels, /opt\.value === savedProvider && !opt\.disabled/);
    // WebSocket backend integration must stay.
    assert.match(providersModels, /framework\.backendSocket/);
    assert.match(providersModels, /framework\.backendFetch/);
});

test("disabled custom providers are hidden from the provider selection menu", () => {
    // Enabled state defaults to hidden/offline/Ollama servers being disabled.
    assert.match(init, /isEnabled = !server\.is_hidden && !server\.is_ollama && !server\.is_offline/);
    // The option is only added while enabled, and removed when disabled.
    assert.match(init, /const syncCustomOption = \(server, isEnabled\) => \{[\s\S]*?if \(!isEnabled\) \{[\s\S]*?existingOption\.remove\(\)/);
    assert.match(init, /if \(!existingOption\) \{\s+customOptgroup\.appendChild\(createCustomOption\(server\)\)/);
    // The settings toggle keeps working: enabling re-adds the option.
    assert.match(init, /syncCustomOption\(server, event\.target\.checked\)/);
    // Models are not filtered here.
    assert.doesNotMatch(init, /models\.filter/);
});

test("custom select menu runs on touch (tap toggles, hover handlers gated)", () => {
    // No touch bail-out in init(): native select cannot pick disabled.
    assert.doesNotMatch(selectMenu, /isTouchDevice/);
    assert.doesNotMatch(selectMenu, /maxTouchPoints/);
    // Tap on trigger toggles; outside tap closes.
    assert.match(selectMenu, /btn\.addEventListener\('click'.*isOpen \? close\(\) : open/);
    assert.match(selectMenu, /document\.addEventListener\('pointerdown', onDown, true\)/);
    // Hover-only paths (panel leave-close, tooltip/highlight, auto-open)
    // ignore touch pointers so a tap inside the panel cannot close it.
    assert.match(selectMenu, /panel\.addEventListener\('pointerleave', e => \{\s+if \(e\.pointerType !== 'mouse' && e\.pointerType !== 'pen'\) return;/);
    assert.match(selectMenu, /list\.addEventListener\('pointerover', e => \{\s+if \(e\.pointerType !== 'mouse' && e\.pointerType !== 'pen'\) return;/);
    assert.match(selectMenu, /!window\.matchMedia\('\(pointer:coarse\)'\)\.matches && btn\.matches\(':hover'\)/);
    // Opening on touch must not focus search (would pop the keyboard).
    assert.match(selectMenu, /if \(!window\.matchMedia\('\(pointer:coarse\)'\)\.matches\) \{\s+const active = document\.activeElement;/);
    // Coarse-pointer tap targets.
    assert.match(selectMenu, /@media \(pointer:coarse\)/);
});
