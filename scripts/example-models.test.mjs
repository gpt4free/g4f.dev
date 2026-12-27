import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
// Examples must use a working model: "auto", not openai/gpt-4o-mini/gpt-4.1.
test("examples use model auto",()=>{
 const bad=/model\s*[:=]\s*(?:<span[^>]*>)?["'](?:openai|gpt-4o-mini|gpt-4\.1)["']|["']model["']\s*:\s*["'](?:openai|gpt-4o-mini|gpt-4\.1)["']|model\s*[:=]\s*(?:&quot;|&#x27;)(?:openai|gpt-4o-mini|gpt-4\.1)(?:&quot;|&#x27;)/;
 const files=["index.html","chat/example.html","adventure.html"];
 for(const f of fs.readdirSync("docs",{recursive:true}))
   if(/\.(md|html)$/.test(f)) files.push("docs/"+f);
 for(const f of files) assert.doesNotMatch(fs.readFileSync(f,"utf8"),bad,f);
 assert.match(fs.readFileSync("index.html","utf8"),/model=<span class="tok-s">"auto"<\/span>/);
 assert.match(fs.readFileSync("chat/example.html","utf8"),/model: 'auto'/);
});
