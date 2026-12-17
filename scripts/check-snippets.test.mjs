// Snippet catalog coverage: the real tree must pass check-snippets.mjs
// (every page string in a catalog, catalogs registered in the worker),
// and a fixture tree with an uncatalogued string must fail it, so a
// passing run proves the check can actually catch missing snippets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dirname, "check-snippets.mjs");

const runCheck = (root) => {
    try {
        const stdout = execFileSync(process.execPath, [SCRIPT], {
            encoding: "utf8",
            env: root
                ? { ...process.env, G4F_SNIPPETS_ROOT: root }
                : process.env,
        });
        return { status: 0, output: stdout };
    } catch (error) {
        return {
            status: error.status,
            output: `${error.stdout || ""}${error.stderr || ""}`,
        };
    }
};

test("snippet catalogs cover every page string", () => {
    const { status, output } = runCheck(null);
    assert.equal(status, 0, output);
    assert.match(output, /Snippet check passed/);
});

test("uncatalogued page string fails the check (negative test)", () => {
    const root = mkdtempSync(join(tmpdir(), "g4f-snippets-"));
    mkdirSync(join(root, "dist/js/snippets"), { recursive: true });
    mkdirSync(join(root, "dist/js/translations"), { recursive: true });
    mkdirSync(join(root, "workers"), { recursive: true });
    mkdirSync(join(root, "chat"), { recursive: true });
    writeFileSync(
        join(root, "dist/js/snippets/index.json"),
        JSON.stringify({ Page: ["Known string"] }));
    writeFileSync(
        join(root, "workers/challenge-worker.js"),
        'const SNIPPET_PAGES = ["index"];\n');
    writeFileSync(
        join(root, "index.html"),
        "<html><body><p>Known string</p>" +
        "<p>Uncatalogued fixture string</p></body></html>");
    writeFileSync(join(root, "chat/index.html"), "<html><body></body></html>");
    writeFileSync(join(root, "chat/rust.html"), "<html><body></body></html>");

    const { status, output } = runCheck(root);
    assert.notEqual(status, 0, output);
    assert.match(output, /Uncatalogued fixture string/);
});
