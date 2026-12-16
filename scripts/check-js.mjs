// Syntax-checks every JavaScript file in this repository (build check).
// Usage: node scripts/check-js.mjs  — exits non-zero if any file is invalid.
//
// Files are parsed in-process with node:vm instead of spawning
// `node --check` per file: 134 Node startups dominated the deploy path
// (~12s locally, far more on a loaded runner) for what is only a parse.
// The parse goal matches `node --check` exactly: .mjs is always a module,
// .js follows the nearest package.json "type". If the in-process parse
// rejects a file, `node --check` is run for that file alone — it prints
// the familiar code-frame diagnostic and its verdict is authoritative, so
// pass/fail cannot diverge from the old implementation.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import vm from "node:vm";

// vm.SourceTextModule (module-goal parsing) needs this flag; re-exec once
// with it rather than making every caller remember it. The env guard plus
// the per-file fallback below keep this safe on a Node without vm modules.
if (typeof vm.SourceTextModule !== "function" && !process.env.CHECK_JS_REEXEC) {
  const result = spawnSync(
    process.execPath,
    ["--experimental-vm-modules", "--no-warnings", process.argv[1], ...process.argv.slice(2)],
    { stdio: "inherit", env: { ...process.env, CHECK_JS_REEXEC: "1" } }
  );
  if (!result.error) process.exit(result.status ?? 1);
  // Re-exec failed: fall through to the per-file `node --check` path.
}

const ROOT = join(import.meta.dirname, "..");
const SKIP = new Set(["node_modules", ".git"]);
const EXTENSIONS = [".js", ".mjs"];

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name)) yield* walk(join(dir, entry.name));
    } else if (EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
      yield join(dir, entry.name);
    }
  }
}

// "type" of the nearest package.json at or above `dir`, like Node's own
// module-goal resolution for .js files. Cached per directory.
const packageTypeCache = new Map();
function packageType(dir) {
  if (packageTypeCache.has(dir)) return packageTypeCache.get(dir);
  let type = null;
  const pkgPath = join(dir, "package.json");
  if (existsSync(pkgPath)) {
    type = JSON.parse(readFileSync(pkgPath, "utf8")).type || "commonjs";
  } else if (dirname(dir) !== dir) {
    type = packageType(dirname(dir));
  }
  packageTypeCache.set(dir, type);
  return type;
}

function parseInProcess(file) {
  const code = readFileSync(file, "utf8");
  const isModule = file.endsWith(".mjs") || packageType(dirname(file)) === "module";
  if (isModule) {
    // Parse only; the module is never linked or evaluated.
    new vm.SourceTextModule(code, { identifier: file });
  } else {
    // CommonJS goal: Node wraps the source in a function, which is what
    // makes a top-level `return` legal. Mirror that wrapper (same line, so
    // line numbers stay exact) and neutralise a hashbang, which is only
    // valid at the very start of a script.
    const body = code.startsWith("#!") ? code.replace(/^#![^\n]*/, "") : code;
    new vm.Script(
      `(function (exports, require, module, __filename, __dirname) { ${body}\n});`,
      { filename: file }
    );
  }
}

const files = [...walk(ROOT)].sort();
let failed = false;
for (const file of files) {
  try {
    if (typeof vm.SourceTextModule !== "function") throw new Error("vm modules unavailable");
    parseInProcess(file);
  } catch {
    // Slow path, failures only: `node --check` gives the code-frame
    // diagnostic and the authoritative verdict.
    const result = spawnSync(process.execPath, ["--check", file], { stdio: "pipe" });
    if (result.status !== 0) {
      failed = true;
      console.error(`\n✘ ${file}`);
      process.stderr.write(result.stderr);
    }
  }
}

if (failed) {
  console.error(`\nJS syntax check failed (${files.length} files scanned).`);
  process.exit(1);
}
console.log(`JS syntax check passed: ${files.length} files OK.`);
