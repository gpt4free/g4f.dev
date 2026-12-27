// Developer platform addon: opt-in/hidden, voice -> tool calls,
// generated files visualised, sandboxed preview, websocket kept.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const dev = read("dist/js/addons/addon-dev-platform.js");
const v2 = read("dist/js/v2.js");
const framework = read("dist/js/framework.js");

test("dev platform is hidden until enabled in the addon manager", () => {
    assert.match(dev, /builtin:dev-platform/);
    assert.match(dev, /defaultEnabled: false/);
    assert.match(v2, /"dev-platform"/);
    assert.match(dev, /sidebar\.register\(\{\s*\n?\s*id: 'dev-platform-btn'/);
    assert.match(dev, /function unload\(\)/);
});

test("voice commands become tool calls (DE + EN)", async () => {
    const { parseVoiceCommand } = await import("../dist/js/addons/addon-dev-platform.js");
    assert.deepEqual(parseVoiceCommand("Baue eine Landingpage für ein Café"),
        { tool: "create_landing_page", args: { topic: "ein Café", prompt: "Baue eine Landingpage für ein Café" } });
    assert.equal(parseVoiceCommand("build a landing page for a gym").tool, "create_landing_page");
    assert.equal(parseVoiceCommand("build a landing page for a gym").args.topic, "a gym");
    assert.deepEqual(parseVoiceCommand("öffne style.css"),
        { tool: "open_file", args: { path: "style.css" } });
    assert.equal(parseVoiceCommand("new file notes.md").args.path, "notes.md");
    assert.equal(parseVoiceCommand("delete app.js").tool, "delete_file");
    assert.equal(parseVoiceCommand("preview").tool, "run_preview");
    assert.equal(parseVoiceCommand("Vorschau anzeigen").tool, "run_preview");
    assert.equal(parseVoiceCommand("download").tool, "download_project");
    assert.equal(parseVoiceCommand("hilfe").tool, "help");
    // Unknown coding requests go to the backend model, not nowhere.
    assert.deepEqual(parseVoiceCommand("add a dark mode toggle"),
        { tool: "generate_code", args: { prompt: "add a dark mode toggle" } });
    // Path traversal in a spoken file name is neutralised.
    assert.equal(parseVoiceCommand("open ../../etc/passwd.html").args.path, "etc/passwd.html");
});

test("generated code blocks become project files", async () => {
    const { parseCodeBlocks, mergeGeneratedFiles, starterProject, applyToolCall } =
        await import("../dist/js/addons/addon-dev-platform.js");
    const reply = [
        "```html index.html", "<h1>Hi</h1>", "```",
        "### style.css", "```css", "h1{color:red}", "```",
        "```js", "console.log(1)", "```",
        "```html index.html", "<h1>again</h1>", "```",
    ].join("\n");
    const files = parseCodeBlocks(reply);
    assert.deepEqual(files.map((f) => f.path),
        ["index.html", "style.css", "file-3.js", "index-4.html"]);
    assert.equal(files[0].content, "<h1>Hi</h1>");

    const project = mergeGeneratedFiles(starterProject("Café"), files);
    assert.equal(project.active, "index.html");
    assert.equal(project.files["style.css"], "h1{color:red}");

    const created = applyToolCall(project, { tool: "create_file", args: { path: "notes.md" } });
    assert.equal(created.project.active, "notes.md");
    assert.equal(project.files["notes.md"], undefined); // pure, input untouched
    const listed = applyToolCall(created.project, { tool: "list_files", args: {} });
    assert.match(listed.log, /index\.html/);
    const deleted = applyToolCall(created.project,
        { tool: "delete_file", args: { path: "notes.md" } });
    assert.equal(deleted.project.files["notes.md"], undefined);
});

test("dashboard visualises code/files, preview sandboxed, backend auto", () => {
    // File tree + editor + preview + log, not just text output.
    assert.match(dev, /dp-files/);
    assert.match(dev, /dp-editor/);
    assert.match(dev, /createElement\('textarea'\)|el\('textarea'\)/);
    assert.match(dev, /sandbox', 'allow-scripts'/);
    assert.match(dev, /preview\.srcdoc = previewHtml\(\)/);
    // No innerHTML anywhere: model/user text goes through textContent.
    assert.doesNotMatch(dev, /\.innerHTML\s*=/);
    // Generation via backend model "auto" over websocket when up.
    assert.match(dev, /model: 'auto'/);
    assert.match(dev, /framework\.backendFetch/);
    assert.match(dev, /framework\?\.backendSocket\?\.connect/);
    assert.match(dev, /backend-api\/v2\/conversation/);
    assert.match(framework, /new WebSocket\(socketUrl\(base\)\)/);
    // Voice input with typed fallback.
    assert.match(dev, /SpeechRecognition \|\| window\.webkitSpeechRecognition/);
    assert.match(dev, /type the command instead/);
});
