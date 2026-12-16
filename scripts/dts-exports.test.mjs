// Drift test: the .d.ts files shipped in the npm package must declare
// exactly the value exports of their .js modules — no missing exports,
// no declared-but-nonexistent ones (the old client.d.ts declared a
// Together class that client.js never exported, and missed 8 classes),
// and a default export of the same shape.
//
// The modules are parsed statically instead of imported: providers.js
// touches browser globals and calls require() at top level under Node,
// and client.js publishes window.G4FClient, so importing them here
// would need a browser shim. The parser covers the export forms these
// modules use (export { ... } [from ...], export class/function/const,
// export default <object|identifier>); anything else (export *, spread
// in a default-export object) is reported as drift so a future export
// form updates this test instead of silently passing unchecked.
// Type-only declarations (export interface/type, export type { ... })
// are not value exports and are ignored.
//
// Run with: node --test scripts/dts-exports.test.mjs

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const MODULES = ["client", "providers", "model"];

// --- small static parsers -------------------------------------------------

// Index of the "}" matching the "{" at `start`, skipping strings/comments.
function balancedEnd(source, start) {
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      i = source.indexOf("\n", i);
      if (i === -1) return source.length;
    } else if (ch === "/" && next === "*") {
      i = source.indexOf("*/", i + 2) + 1;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      for (i++; i < source.length && source[i] !== ch; i++) {
        if (source[i] === "\\") i++;
      }
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}" && --depth === 0) {
      return i;
    }
  }
  return source.length;
}

// Split on top-level separators ("," for JS objects, ";" for type literals).
function splitTopLevel(text, separator) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if ("{[(<".includes(ch)) depth++;
    else if ("}])>".includes(ch)) depth--;
    else if (ch === separator && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

// Keys of an object literal / object type literal body (without braces).
// Returns {keys, unsupported} — spread entries cannot be resolved statically.
function objectKeys(body, separator) {
  const keys = new Set();
  const unsupported = [];
  for (const entry of splitTopLevel(body, separator)) {
    if (entry.startsWith("...")) {
      unsupported.push(entry);
      continue;
    }
    const match = entry.match(/^(?:readonly\s+)?["']?([A-Za-z_$][\w$]*)["']?\s*[?:]/)
      || entry.match(/^([A-Za-z_$][\w$]*)$/);
    if (match) keys.add(match[1]);
    else unsupported.push(entry);
  }
  return { keys, unsupported };
}

// Value exports of a module source.
// Returns {named: Set<string>, defaultExport: null | {kind, keys?, name?},
//          unsupported: string[]}
function parseExports(source, { declaration }) {
  const named = new Set();
  const unsupported = [];
  let defaultExport = null;

  if (/^\s*export\s+\*/m.test(source)) {
    unsupported.push("export * (re-export) cannot be checked statically");
  }

  // export { A, B as C, type D } [from "..."]  — type entries are not values.
  for (const match of source.matchAll(/^\s*export\s+(type\s+)?\{([^}]*)\}/gm)) {
    if (match[1]) continue; // export type { ... }
    for (const entry of splitTopLevel(match[2], ",")) {
      if (/^type\s+/.test(entry)) continue;
      const alias = entry.match(/^(?:[A-Za-z_$][\w$]*|default)\s+as\s+([A-Za-z_$][\w$]*|default)$/);
      const plain = entry.match(/^([A-Za-z_$][\w$]*)$/);
      const name = alias ? alias[1] : plain && plain[1];
      if (!name) unsupported.push(`export { ${entry} }`);
      else if (name === "default") defaultExport = { kind: "identifier", name: entry };
      else named.add(name);
    }
  }

  // export [declare] [async] class|function|const|let|var Name
  // (export interface/type/enum/namespace are type-only: not matched.)
  const declRe = /^\s*export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:class|function|const|let|var)\s+([A-Za-z_$][\w$]*)/gm;
  for (const match of source.matchAll(declRe)) {
    named.add(match[1]);
  }

  // export default ...
  const defaultMatch = source.match(/^\s*export\s+default\s+/m);
  if (defaultMatch) {
    const rest = source.slice(defaultMatch.index + defaultMatch[0].length);
    if (rest.startsWith("{")) {
      const body = rest.slice(1, balancedEnd(rest, 0));
      const { keys, unsupported: bad } = objectKeys(body, ",");
      unsupported.push(...bad.map((entry) => `default export entry: ${entry}`));
      defaultExport = { kind: "object", keys };
    } else {
      const name = rest.match(/^([A-Za-z_$][\w$]*)/)?.[1];
      if (!name) {
        unsupported.push("unrecognised default export");
      } else if (declaration) {
        // Resolve `declare const name: { ... }` to its type-literal keys;
        // anything else (a class, typeof X) stays an identifier default.
        const decl = source.match(
          new RegExp(`(?:declare\\s+)?const\\s+${name}\\s*:\\s*\\{`)
        );
        if (decl) {
          const open = decl.index + decl[0].length - 1;
          const body = source.slice(open + 1, balancedEnd(source, open));
          const { keys, unsupported: bad } = objectKeys(body, ";");
          unsupported.push(...bad.map((entry) => `default export entry: ${entry}`));
          defaultExport = { kind: "object", keys };
        } else {
          defaultExport = { kind: "identifier", name };
        }
      } else {
        defaultExport = { kind: "identifier", name };
      }
    }
  }

  return { named, defaultExport, unsupported };
}

// Drift between a JS module and its declarations, as human-readable lines.
// An empty array means the .d.ts matches the runtime exports.
function findDrift(jsSource, dtsSource, label) {
  const js = parseExports(jsSource, { declaration: false });
  const dts = parseExports(dtsSource, { declaration: true });
  const drift = [
    ...js.unsupported.map((entry) => `${label}.js: unsupported ${entry}`),
    ...dts.unsupported.map((entry) => `${label}.d.ts: unsupported ${entry}`),
  ];

  for (const name of js.named) {
    if (!dts.named.has(name)) {
      drift.push(`${label}: ${name} is exported by ${label}.js but not declared in ${label}.d.ts`);
    }
  }
  for (const name of dts.named) {
    if (!js.named.has(name)) {
      drift.push(`${label}: ${name} is declared in ${label}.d.ts but not exported by ${label}.js`);
    }
  }

  if (!js.defaultExport && dts.defaultExport) {
    drift.push(`${label}: ${label}.d.ts declares a default export but ${label}.js has none`);
  } else if (js.defaultExport && !dts.defaultExport) {
    drift.push(`${label}: ${label}.js has a default export but ${label}.d.ts declares none`);
  } else if (js.defaultExport && dts.defaultExport) {
    if (js.defaultExport.kind !== dts.defaultExport.kind) {
      drift.push(
        `${label}: default export kind is ${js.defaultExport.kind} in ${label}.js ` +
        `but ${dts.defaultExport.kind} in ${label}.d.ts`
      );
    } else if (js.defaultExport.kind === "object") {
      for (const key of js.defaultExport.keys) {
        if (!dts.defaultExport.keys.has(key)) {
          drift.push(`${label}: default export key ${key} missing from ${label}.d.ts`);
        }
      }
      for (const key of dts.defaultExport.keys) {
        if (!js.defaultExport.keys.has(key)) {
          drift.push(`${label}: default export key ${key} declared in ${label}.d.ts but absent in ${label}.js`);
        }
      }
    }
  }

  return drift;
}

function assertNoDrift(jsSource, dtsSource, label) {
  const drift = findDrift(jsSource, dtsSource, label);
  assert.deepEqual(drift, [], `export drift:\n${drift.join("\n")}`);
}

// --- the shipped modules ---------------------------------------------------

for (const name of MODULES) {
  test(`dist/js/${name}.d.ts declares exactly the exports of ${name}.js`, () => {
    const js = readFileSync(join(ROOT, "dist/js", `${name}.js`), "utf8");
    const dtsPath = join(ROOT, "dist/js", `${name}.d.ts`);
    assert.ok(existsSync(dtsPath), `dist/js/${name}.d.ts is missing`);
    assertNoDrift(js, readFileSync(dtsPath, "utf8"), name);
  });
}

test("package.json ships every module and its declarations", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  for (const name of MODULES) {
    for (const ext of ["js", "d.ts"]) {
      assert.ok(
        pkg.files.includes(`dist/js/${name}.${ext}`),
        `package.json "files" is missing dist/js/${name}.${ext}`
      );
    }
  }
  // The exports map points "." and "./*" types at these files.
  assert.equal(pkg.exports["."].types, "./dist/js/client.d.ts");
  assert.equal(pkg.exports["./*"].types, "./dist/js/*.d.ts");
});

// --- negative tests: synthetic drift must be detected ----------------------

test("drift detection catches missing, phantom and default-export drift", () => {
  const js = [
    "class Client {}",
    "class Kilo extends Client {}",
    "function withCorsProxy() {}",
    "export { Client, Kilo, withCorsProxy };",
    "export default { Client, Kilo };",
  ].join("\n");

  // Matching declarations (type-only exports must not count as values).
  assertNoDrift(js, [
    "export interface ClientOptions { baseUrl?: string }",
    "export type FetchFn = typeof fetch;",
    "export declare class Client {}",
    "export declare class Kilo extends Client {}",
    "export declare function withCorsProxy(): string;",
    "declare const client: { Client: typeof Client; Kilo: typeof Kilo };",
    "export default client;",
  ].join("\n"), "synthetic");

  // Phantom declaration (the old Together bug) + missing export.
  assert.throws(
    () => assertNoDrift(js, [
      "export declare class Client {}",
      "export declare class Together extends Client {}",
      "declare const client: { Client: typeof Client; Kilo: typeof Kilo };",
      "export default client;",
    ].join("\n"), "synthetic"),
    (err) => {
      assert.match(err.message, /Together is declared .* but not exported/);
      assert.match(err.message, /Kilo is exported .* but not declared/);
      assert.match(err.message, /withCorsProxy is exported .* but not declared/);
      return true;
    }
  );

  // Default export declared as the class instead of the class map,
  // and a default-export object with a wrong key.
  const named = [
    "export declare class Client {}",
    "export declare class Kilo extends Client {}",
    "export declare function withCorsProxy(): string;",
  ].join("\n");
  assert.match(
    findDrift(js, `${named}\nexport default Client;`, "synthetic").join("\n"),
    /default export kind is object .* but identifier/
  );
  assert.match(
    findDrift(js, [
      named,
      "declare const client: { Client: typeof Client; Together: typeof Client };",
      "export default client;",
    ].join("\n"), "synthetic").join("\n"),
    /default export key Kilo missing[\s\S]*default export key Together declared/
  );

  // Default export on only one side.
  assert.match(
    findDrift("export const x = 1;", "export declare const x: number;\nexport default x;", "synthetic").join("\n"),
    /declares a default export but .* has none/
  );
  assert.match(
    findDrift("export const x = 1;\nexport default { x };", "export declare const x: number;", "synthetic").join("\n"),
    /has a default export but .* declares none/
  );
});
