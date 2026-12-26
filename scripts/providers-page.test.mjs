import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
test("providers page matches g4f.space/providers, old docs removed",()=>{
 const html=fs.readFileSync("providers/index.html","utf8");
 // Real page (pass.g4f.space/providers): title, header, card structure.
 assert.match(html,/AI Providers - GPT4Free \| Browse 100\+ Free AI Models/);
 assert.match(html,/Available Providers/);
 assert.match(html,/Browse the list of AI providers supported by G4F/);
 assert.match(html,/providers-list/); assert.match(html,/provider-card/);
 assert.match(html,/provider-name notranslate/); assert.match(html,/provider-url notranslate/);
 assert.match(html,/No specific models/); assert.match(html,/Status/); assert.match(html,/Working/);
 assert.match(html,/Details/); assert.match(html,/Website/);
 // Live backend data, AnyProvider excluded, no search/filter UI on the real page.
 assert.match(html,/g4f\.space\/backend-api\/v2/);
 assert.match(html,/AnyProvider/);
 assert.doesNotMatch(html,/type="search"|<select/);
 assert.doesNotMatch(html,/innerHTML/);
 assert.equal(fs.existsSync("docs/providers"),false);
 const v=JSON.parse(fs.readFileSync("vercel.json","utf8"));
 assert.ok(v.redirects.some(r=>r.source==="/docs/providers/:path*"&&r.destination==="/providers/"));
 assert.ok(v.rewrites.some(r=>r.source==="/providers/:name"&&r.destination==="/providers/?provider=:name"));
 assert.match(fs.readFileSync("index.html","utf8"),/\/providers\//);
 // No stale links to the removed docs/providers pages (check:links).
 for(const f of fs.readdirSync("docs",{recursive:true})){
   if(!String(f).endsWith(".html")) continue;
   assert.doesNotMatch(fs.readFileSync("docs/"+f,"utf8"),/href="\/docs\/providers\/|href="providers\/[a-z]/,String(f));
 }
 assert.match(fs.readFileSync("docs/ready_to_use.html","utf8"),/\/providers\/\?provider=Pollinations/);
});
