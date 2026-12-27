import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const DIR = join(import.meta.dirname, "..", "dist/js/translations");
const catalogs = new Map(readdirSync(DIR)
    .filter((file) => file.endsWith(".json") && file !== "index.json")
    .map((file) => [file,
        JSON.parse(readFileSync(join(DIR, file), "utf8"))]));
const placeholders = (text) =>
    [...String(text).matchAll(/\{\d+\}/g)].map((m) => m[0]).sort();

test("translations keep the {n} placeholders of their source string", () => {
    // Callers substitute into the translated string, e.g.
    // translate("{0} total tokens").replace("{0}", count): a dropped
    // placeholder loses the value, an invented one shows literally.
    const bad = [];
    for (const [file, catalog] of catalogs) {
        for (const [source, translated] of Object.entries(catalog)) {
            if (String(translated).includes("<translation>") ||
                    placeholders(source).join() !==
                        placeholders(translated).join()) {
                bad.push(`${file}: ${JSON.stringify(source)} -> ` +
                    JSON.stringify(translated));
            }
        }
    }
    assert.deepEqual(bad, []);
});

test("translation catalogs only use known source strings", () => {
    const largest = [...catalogs.values()]
        .sort((a, b) => Object.keys(b).length - Object.keys(a).length)[0];
    const known = new Set(Object.keys(largest));
    for (const [file, catalog] of catalogs) {
        assert.deepEqual(
            Object.keys(catalog).filter((key) => !known.has(key)), [], file);
    }
});
