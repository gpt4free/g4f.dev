import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");

const providersUI = read("dist/js/addons/addon-providers-ui.js");
const providerModels = read("dist/js/addons/addon-providers-models.js");
const picker = read("dist/js/addons/addon-picker.js");

test("disabled provider settings keep options manually selectable", () => {
    assert.match(providersUI, /el\.dataset\.providerDisabled = String\(disabled\);[\s\S]*?el\.removeAttribute\("disabled"\)/);
    assert.match(providersUI, /optgroup\.dataset\.providersDisabled = String\(!event\.target\.checked\)/);
    assert.doesNotMatch(providersUI, /optgroup\.disabled = !event\.target\.checked/);
});

test("saved disabled providers are restored as manual selections", () => {
    assert.match(providerModels, /const usable = Array\.from\(providerSelect\.options\)\.filter\(\(opt\) => opt\.dataset\.pending !== "true"\)/);
});

test("choosing a disabled provider loads its models without adding them to Auto", () => {
    assert.match(picker, /if \(p\.isDisabled\) await loadModelsForProvider\(p\)/);
    assert.match(picker, /if \(!prov \|\| \(prov\.isHidden \|\| prov\.isDisabled\) && !state\.showHidden\) continue/);
});
