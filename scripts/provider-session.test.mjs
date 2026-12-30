// A signed-in user's own provider key must not hide the account on g4f.space,
// and the session must never go to another host.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const source = readFileSync(join(import.meta.dirname, "../dist/js/providers.js"), "utf8");
const body = source.slice(source.indexOf("function withSession"), source.indexOf("async function createClient"));
const load = (session) => new Function("localStorage", `${body}; return withSession;`)({ getItem: () => session });

test("the session joins the own key on g4f.space only", () => {
    const withSession = load("gfs_s");
    const key = (baseUrl, apiKey = "own") => withSession({ baseUrl, apiKey }).apiKey;
    assert.equal(key("https://g4f.space/api/groq"), "own gfs_s");
    assert.equal(key("https://groq.g4f.space"), "own gfs_s");
    for (const other of ["https://api.groq.com/v1", "https://evil.example/g4f.space/", "https://g4f.space.evil.example/", "https://evilg4f.space/", undefined]) {
        assert.equal(key(other), "own", String(other));
    }
    assert.equal(key("https://g4f.space/v1", "g4f_key"), "g4f_key");
    assert.equal(key("https://g4f.space/v1", "gfs_s"), "gfs_s");
    assert.equal(load(null)({ baseUrl: "https://g4f.space/v1", apiKey: "own" }).apiKey, "own");
});
