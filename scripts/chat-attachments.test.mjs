// Attaching images, links and files in the chat.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const source = readFileSync(join(import.meta.dirname, "..", "dist/js/addons/addon-init.js"), "utf8");
const part = (pattern) => {
    const found = source.match(pattern)?.[0];
    assert.ok(found, String(pattern));
    return found;
};
const code = [
    part(/async function upload_image\([\s\S]*?\n\}/),
    part(/(?:const uploading_images[^\n]*\n\n)?function renderMediaSelect\([\s\S]*?\n\}/),
    part(/async function upload_files\([\s\S]*?\n\}/),
].join("\n");

function page({ upload }) {
    const previews = new Set();
    const [requests, asked, errors] = [[], [], []];
    const paperclip = new Set();
    const names = {
        image_storage: {},
        document: {
            querySelector: () => ({ querySelectorAll: () => [...previews], appendChild: (link) => previews.add(link) }),
            createElement: () => {
                const element = { appendChild: (image) => { element.image = image; }, remove: () => previews.delete(element) };
                return element;
            },
        },
        window: { location: { protocol: "https:", origin: "https://g4f.dev" } },
        framework: { backendUrl: "https://g4f.space", translate: (text) => text },
        fetch: async (url, { body }) => {
            const files = [...body.values()].map((file) => file.name);
            requests.push({ url, files });
            return upload(url, files);
        },
        generateUUID: () => "bucket",
        paperclip: { classList: { add: (name) => paperclip.add(name), remove: (name) => paperclip.delete(name) } },
        inputCount: {},
        handle_ask: async (ask, media) => { asked.push(media); },
        connectToSSE: (url) => { asked.push(url); },
        add_error: (...args) => { errors.push(args.map(String).join(" ")); },
    };
    const functions = new Function(...Object.keys(names), `${code}\nreturn { renderMediaSelect, upload_files };`)(...Object.values(names));
    const attached = () => Object.values(names.image_storage).map((entry) => entry.url || entry);
    const add = async (key, value) => {
        names.image_storage[key] = value;
        functions.renderMediaSelect();
        await new Promise((resolve) => setTimeout(resolve, 5));
    };
    return { ...functions, add, attached, storage: names.image_storage, previews, requests, asked, errors, paperclip };
}
const image = (name) => new File(["x"], name, { type: "image/png" });
const hosted = (url, [name]) => Response.json({ url: `https://media.example/${name}` });

test("every added image stays attached and is uploaded once", async () => {
    const chat = page({ upload: hosted });
    await chat.add("blob:1", image("a.png"));
    await chat.add("blob:2", image("b.png"));
    await chat.add("https://example.org/c.png", "https://example.org/c.png");
    assert.deepEqual(chat.attached(), ["https://media.example/a.png", "https://media.example/b.png", "https://example.org/c.png"]);
    assert.equal(chat.requests.length, 2);
    assert.deepEqual(chat.errors, []);

    // A click on a preview removes that image, also after its upload.
    await [...chat.previews][0].image.onclick();
    assert.deepEqual(chat.attached(), ["https://media.example/b.png", "https://example.org/c.png"]);
    assert.equal(chat.previews.size, 2);
});

test("an image that was removed during its upload stays removed", async () => {
    let finish;
    const chat = page({ upload: (url, files) => new Promise((resolve) => { finish = () => resolve(hosted(url, files)); }) });
    await chat.add("blob:1", image("a.png"));
    await [...chat.previews][0].image.onclick();
    finish();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(chat.attached(), []);
});

test("images go to the backend when the image host fails", async () => {
    const chat = page({
        upload: (url) => url.includes("/backend-api/")
            ? Response.json({ bucket_id: "bucket", files: [], media: [{ name: "a.png" }] })
            : new Response("down", { status: 500 }),
    });
    await chat.add("blob:1", image("a.png"));
    assert.deepEqual(chat.errors, []);
    assert.deepEqual(chat.storage["blob:1"], { bucket_id: "bucket", url: "https://g4f.space/files/bucket/media/a.png", name: "a.png" });
});

test("files next to an image are uploaded too, without an empty message", async () => {
    const chat = page({
        upload: (url, files) => url.includes("/backend-api/") ? Response.json({ files, media: [] }) : hosted(url, files),
    });
    await chat.upload_files({ files: [image("a.png"), new File(["x"], "notes.txt", { type: "text/plain" })] });
    assert.deepEqual(chat.requests.map((request) => request.files), [["a.png"], ["notes.txt"]]);
    assert.equal(chat.asked.length, 2);
    assert.equal(chat.asked[0][0].image_url.url, "https://media.example/a.png");
    assert.match(chat.asked[1], /\/stream$/);
});

test("a failed upload says why and stops the animation", async () => {
    const chat = page({ upload: () => Response.json({ error: { message: "Too large" } }, { status: 413 }) });
    await chat.upload_files({ files: [new File(["x"], "notes.txt", { type: "text/plain" })] });
    assert.match(chat.errors[0], /Too large/);
    assert.equal(chat.paperclip.size, 0);
});
