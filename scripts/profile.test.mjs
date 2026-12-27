// Profile/themes/stats addon: opt-in/hidden, local-only, safe import.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const profile = read("dist/js/addons/addon-profile.js");
const v2 = read("dist/js/v2.js");

test("profile addon is hidden until enabled in the addon manager", () => {
    assert.match(profile, /builtin:profile/);
    assert.match(profile, /defaultEnabled: false/);
    assert.match(v2, /"profile"/);
    assert.match(profile, /sidebar\.register\(\{\s*\n?\s*id: 'profile-btn'/);
    assert.match(profile, /function unload\(\)/);
    // Local only: no network, no innerHTML injection surface.
    assert.doesNotMatch(profile, /fetch\(|innerHTML|backendFetch/);
    assert.match(profile, /textContent/);
});

test("sanitizeProfile clamps and drops unknown values", async () => {
    const { sanitizeProfile, initials } = await import("../dist/js/addons/addon-profile.js");
    const p = sanitizeProfile({
        name: "x".repeat(80), bio: "y".repeat(300), avatar: "💣",
        accent: "red; } body{display:none", density: "wide",
        fontScale: 9, reduceMotion: "yes",
        events: [{ t: 1, k: "visit" }, { t: "no", k: "visit" }, null, { t: 2, k: "z".repeat(50) }],
    });
    assert.equal(p.name.length, 40);
    assert.equal(p.bio.length, 160);
    assert.equal(p.avatar, "");
    assert.match(p.accent, /^#[0-9a-f]{6}$/);
    assert.equal(p.density, "comfortable");
    assert.equal(p.fontScale, 1.3);
    assert.equal(p.reduceMotion, false);
    assert.equal(p.events.length, 2);
    assert.equal(p.events[1].k.length, 24);
    assert.equal(initials("Kevin Lohaus"), "KL");
    assert.equal(initials(""), "?");
});

test("stats: visit days, streak, counts", async () => {
    const { computeStats } = await import("../dist/js/addons/addon-profile.js");
    const now = new Date(2026, 11, 27, 12).getTime();
    const day = 86400000;
    const events = [
        { t: now, k: "visit" }, { t: now - day, k: "visit" },
        { t: now - 2 * day, k: "visit" }, { t: now - 4 * day, k: "visit" },
        { t: now, k: "theme" }, { t: now, k: "theme" },
    ];
    const s = computeStats(events, now);
    assert.equal(s.visitDays, 4);
    assert.equal(s.streak, 3);
    assert.equal(s.counts.theme, 2);
    // No visit today yet: streak still counts through yesterday.
    assert.equal(computeStats(events.slice(1), now).streak, 2);
    assert.equal(computeStats([], now).streak, 0);
});

test("export/import round-trip, foreign JSON rejected", async () => {
    const { exportJson, parseImport, sanitizeProfile } =
        await import("../dist/js/addons/addon-profile.js");
    const original = sanitizeProfile({ name: "Kevin", avatar: "🦊", accent: "#8b3dff", density: "compact" });
    const restored = parseImport(exportJson(original));
    assert.equal(restored.name, "Kevin");
    assert.equal(restored.avatar, "🦊");
    assert.equal(restored.accent, "#8b3dff");
    assert.equal(restored.density, "compact");
    assert.throws(() => parseImport('{"app":"other","profile":{}}'), /Not a g4f profile/);
    assert.throws(() => parseImport("not json"));
    // Themes go through the existing theme manager, not a parallel engine.
    assert.match(profile, /window\.ThemeManager\.setPreset/);
    assert.match(profile, /navigator\.storage\?\.estimate/);
});
