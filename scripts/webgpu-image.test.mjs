// WebGPU image generation (Diffusers.js) + g4f.space platform page.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const client = read("dist/js/client.js");
const picker = read("dist/js/addons/addon-picker.js");
const providersModels = read("dist/js/addons/addon-providers-models.js");
const platform = read("platform/index.html");

test("Diffusers provider: pinned CDN, allowlisted models, fallback", async () => {
    assert.match(client, /@huggingface\/diffusers@0\.0\.1-preview\.1/);
    assert.match(client, /prism-ml\/bonsai-image-ternary-4B-mlx-2bit/);
    assert.match(client, /WebGPU is not available in this browser/);
    assert.match(client, /checkAvailability/);
    const { Diffusers } = await import("../dist/js/client.js");
    const diffusers = new Diffusers();
    const models = await diffusers.models.list();
    assert.equal(models[0].id, "bonsai-image");
    assert.ok(models.every((m) => m.type === "image"));
    // No WebGPU in Node: clear fallback, no download attempted.
    await assert.rejects(diffusers.images.generate({ prompt: "cat" }), /WebGPU is not available/);
    // Arbitrary/gated repos are rejected (allowlist, no token).
    await assert.rejects(diffusers.images.generate({ prompt: "cat", model: "evil/repo" }), /Unknown Diffusers model/);
});

test("provider + model select wiring, websocket preserved", () => {
    const providers = JSON.parse(read("dist/js/providers.json"));
    assert.equal(providers.providers.diffusers.provider, "Diffusers");
    assert.equal(providers.defaultModels.diffusers, "bonsai-image");
    assert.match(picker, /'diffusers': \[/);
    assert.match(picker, /id: 'bonsai-image'.*type: 'image', default: true/);
    assert.match(providersModels, /framework\.backendSocket/);
    assert.match(providersModels, /framework\.backendFetch/);
});

test("platform page: likes, MCP apps manifest, secure preview", () => {
    assert.match(platform, /Content-Security-Policy/);
    assert.match(platform, /sandbox="allow-scripts"/);
    assert.match(platform, /localStorage/);
    const manifest = JSON.parse(read("platform/apps.json"));
    assert.ok(manifest.apps.some((a) => a.id === "g4f-webgpu-image"));
    assert.ok(manifest.apps.some((a) => a.mcp));
    assert.match(read("index.html"), /href="\/platform\/"/);
});
