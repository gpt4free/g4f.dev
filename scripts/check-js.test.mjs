// check-js.mjs parses in-process with node:vm; these tests pin its
// pass/fail behaviour to `node --check` semantics: module goal for .mjs
// and "type": "module" .js files, CommonJS goal (top-level return) under
// "type": "commonjs", hashbangs, and a deliberately broken file.
//
// Run with: node --test scripts/check-js.test.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Build a throwaway repo tree with a copy of the script under scripts/,
// exactly where it expects to live (it walks its parent directory).
function makeTree(files) {
  const root = mkdtempSync(join(tmpdir(), "check-js-test-"));
  mkdirSync(join(root, "scripts"));
  copyFileSync(join(import.meta.dirname, "check-js.mjs"), join(root, "scripts", "check-js.mjs"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

function runCheck(root) {
  const result = spawnSync(process.execPath, [join(root, "scripts", "check-js.mjs")], {
    encoding: "utf8"
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

test("valid ESM, hashbang and CommonJS files pass", () => {
  const root = makeTree({
    "package.json": JSON.stringify({ type: "module" }),
    // Module goal via package.json: export + top-level await + import.meta.
    "esm.js": "export const x = await Promise.resolve(import.meta.url);\n",
    "tool.mjs": "#!/usr/bin/env node\nimport { readFileSync } from 'node:fs';\nconsole.log(readFileSync);\n",
    // CommonJS goal via nested package.json: top-level return is legal.
    "legacy/package.json": JSON.stringify({ type: "commonjs" }),
    "legacy/cjs.js": "const fs = require('node:fs');\nif (!fs) return;\nmodule.exports = {};\n"
  });
  try {
    const { status, output } = runCheck(root);
    assert.equal(status, 0, output);
    // esm.js, tool.mjs, legacy/cjs.js and the copied check-js.mjs itself.
    assert.match(output, /JS syntax check passed: 4 files OK\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a deliberately broken file fails with a diagnostic", () => {
  const root = makeTree({
    "package.json": JSON.stringify({ type: "module" }),
    "good.js": "export const x = 1;\n",
    "broken.mjs": "const x = ;\n"
  });
  try {
    const { status, output } = runCheck(root);
    assert.equal(status, 1, output);
    assert.match(output, /broken\.mjs/);
    assert.match(output, /SyntaxError/);
    assert.match(output, /JS syntax check failed \(3 files scanned\)\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ESM syntax under a CommonJS package fails, duplicate exports fail", () => {
  const root = makeTree({
    "package.json": JSON.stringify({ type: "module" }),
    "legacy/package.json": JSON.stringify({ type: "commonjs" }),
    "legacy/bad.js": "export const x = 1;\n",
    "dup.mjs": "export const x = 1;\nexport const x = 2;\n"
  });
  try {
    const { status, output } = runCheck(root);
    assert.equal(status, 1, output);
    assert.match(output, /legacy[/\\]bad\.js/);
    assert.match(output, /dup\.mjs/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
