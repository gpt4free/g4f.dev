import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

const ROOT = join(import.meta.dirname, "..");
const window = {};
vm.runInNewContext(readFileSync(join(ROOT, "chat/markdown.js"), "utf8"), { window });

test("renders linked images with relative URLs", () => {
    assert.equal(
        window.G4FMarkdown.render("[![alt](small.png)](a.png)"),
        '<p><a href="a.png" target="_blank" rel="noopener noreferrer"><img alt="alt" src="small.png" loading="lazy"></a></p>'
    );
});

test("keeps unsafe URL schemes blocked", () => {
    assert.equal(window.G4FMarkdown.render("[![alt](javascript:alert)](javascript:alert)"),
        '<p><a href="#" target="_blank" rel="noopener noreferrer"><img alt="alt" src="#" loading="lazy"></a></p>');
});
