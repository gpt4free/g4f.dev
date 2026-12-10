# g4f.dev

The website for [GPT4Free](https://github.com/xtekky/gpt4free): the landing page, the web chat, the documentation, the tool pages and the Cloudflare Workers behind `g4f.space`.

The site is static and has no build step. GitHub Pages serves the repository as is; the deploy workflow only refreshes the upstream documentation and generates the locale copies.

## Layout

| Path | What it is |
| --- | --- |
| `index.html` | Landing page |
| `chat/` | Web chat (`chat/index.html`) and the screen-reader version (`chat/sr.html`) |
| `docs/` | Documentation. `docs/template.html` is the page template |
| `apps/` | Single-file demo apps |
| `home.html`, `search.html`, `stats.html`, `status.html`, ... | Tool pages |
| `dist/css/site.css` | Design system for the site pages (tokens, header, footer, components) |
| `dist/css/chat-modern.css` | Chat interface layer, loaded after `dist/css/style.css` |
| `dist/css/docs.css` | Documentation layout |
| `dist/css/app.css` | Maps the tool pages onto the shared palette and header |
| `dist/js/site.js` | Header, theme toggle, tabs and copy buttons |
| `dist/js/framework.js` | Shared runtime: translations, backend discovery, markdown |
| `dist/js/client.js` | The GPT4Free.js client (`@gpt4free/g4f.dev` on npm) |
| `dist/js/addons/` | Chat features, loaded by `dist/js/v2.js` |
| `dist/fonts/` | Self-hosted Mona Sans and JetBrains Mono (SIL OFL) |
| `workers/` | Cloudflare Workers for `g4f.space` (router, API, auth, providers, cakes) |

## Development

Serve the repository root with any static server:

```bash
python3 -m http.server 8080
```

Checks:

```bash
npm test                     # worker, script and smoke tests
npm run check:js             # syntax check of every JavaScript file
npm run check:links          # internal links and asset references
```

Documentation pages:

```bash
# Re-wrap every page in docs/template.html; with --publisher, Markdown files
# without an HTML page are rendered too (path to gpt4free/tools).
python3 scripts/render-docs.py --publisher ../gpt4free/tools
```

`python3 sitemap.py` regenerates `sitemap.xml`.

## Workers

`npx wrangler deploy` deploys the router in `workers/g4f-space-router.js` with the bindings in `wrangler.toml`. See [workers/README.md](workers/README.md).
