// The search query and the prompt that the chat takes from a message.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("../dist/js/addons/addon-ask-gpt.js", import.meta.url), "utf8");
const start = source.indexOf("function get_message_text(");
const end = source.indexOf("// Main ask flow");
const { get_message_text, get_search_query } = new Function(
  `${source.slice(start, end)}; return { get_message_text, get_search_query };`
)();

test("a message with attachments has a text", () => {
  const message = [
    { type: "text", text: "What is this?" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    { type: "text", text: "Be brief." }
  ];
  assert.equal(get_message_text(message), "What is this?\nBe brief.");
  assert.equal(get_search_query(message), "What is this?");
  assert.equal(get_message_text("plain"), "plain");
  assert.equal(get_message_text(null), "");
  assert.equal(get_search_query([{ type: "image_url" }]), "");
});

test("a query keeps everything after its label", () => {
  const cases = {
    "rust web frameworks": "rust web frameworks",
    "Search: rust web frameworks": "rust web frameworks",
    "Dune: Part Two reviews": "Dune: Part Two reviews",
    "QUESTION: why?": "why?",
    "\n\n  Search for: Dune: Part Two reviews  \nsecond line": "Dune: Part Two reviews",
    "https://example.com/a:b": "https://example.com/a:b",
    "is 10:30 a good time?": "is 10:30 a good time?",
    "What does this mean? std::move: explained": "What does this mean? std::move: explained",
    "Look up:": "Look up:"
  };
  for (const [message, query] of Object.entries(cases)) {
    assert.equal(get_search_query(message), query, message);
  }
});
