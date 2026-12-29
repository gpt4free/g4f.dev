# Challenge Cakes — earn cake credit with the browser LanguageModel

> **Disabled.** Cake credits are switched off (`CAKE_CREDITS_GATE=0`, the default):
> the pages no longer load the baker or the challenge client, `/cake/issue`,
> `/cake/start`, `/cake/bake` and `/cake/redeem` answer `410 cake_credits_disabled`,
> and the API needs an account instead. Balances and collected translations are
> kept. The rest of this page describes the feature as it works when enabled.

An alternative to proof-of-work hashing (`/cake/bake`): instead of burning CPU on
hash loops, the client solves small AI tasks locally with Chrome's built-in
`LanguageModel` (Gemini Nano / Prompt API). It is typically **faster** to the
first cakes, since one solved challenge credits more than one PoW bake.

```
Client                          Worker (/challenge)                    KV (CAKE_KV)
  │  GET /challenge/issue?lang=de-DE  │                                   │
  │──────────────────────────────────▶│ create payload, AES-GCM seal      │
  │  ◀── {id, ciphertext, iv, kind} ──│ store challenge:<id> (TTL 300s)   │
  │                                   │──────────────────────────────────▶│
  │  decrypt with CHALLENGE_SECRET    │                                   │
  │  session.prompt(payload.prompt)   │   (local Gemini Nano, offline)    │
  │  seal(answer)                     │                                   │
  │  POST /challenge/solve            │                                   │
  │──────────────────────────────────▶│ unseal, validate, burn challenge  │
  │  ◀──────── {token (JWT), credit_cents} ───▶│ mark solved, dedup hash  │
  │  POST /challenge/redeem {token}   │                                   │
  │──────────────────────────────────▶│ verify HS256, IP-bound, replay    │
  │                                   │   proxy → cake worker /cake/redeem│
  │  ◀──────── {credited, total_credits} ────│ cakes:credit:<ip> += cents │
```

The same infrastructure powers **community UI translations** and the
**community follow-ups pool**: solved batch challenges translate the chat UI
snippets, solved followup challenges feed a per-language pool of follow-up
questions, and both are served back to every visitor — see
[Community UI translations](#community-ui-translations) and
[Community follow-ups](#community-follow-ups).

## Endpoints

| Method | Path                  | Description |
|--------|-----------------------|-------------|
| GET    | `/challenge/issue?lang=<lang>&kind=followup\|translation\|translations\|any` | Returns an encrypted challenge. The plaintext prompt is **never** sent in cleartext. |
| POST   | `/challenge/solve`    | Body: `{id, ciphertext, iv, language}` (answer sealed with AES-GCM). Returns `{token, credit_cents}`. |
| POST   | `/challenge/redeem`   | Body: `{token}` (or `Authorization: Bearer <token>`). Proxy — verifies locally, then credits via the cake worker's `POST /cake/redeem` (`CAKE_WORKER_URL`). |
| GET    | `/challenge/translations?lang=<lang>` | Serves the community translation store for the UI (`Cache-Control: public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400`), plus progress fields: `total` (catalog size), `remaining`, `percent` translated. |
| GET    | `/challenge/translations/languages` | Lists every language in the store: `{languages: [{language, count, total, remaining, percent}], total_snippets}`, sorted by count descending (same `Cache-Control` as above). |
| GET    | `/challenge/translations/check[?lang=<lang>][&remove=1]` | Audits sources that are no longer in the snippet catalog (renamed or removed UI copy). The same stale entries are pruned automatically whenever a store is read or solved; `remove=1` remains available for an explicit admin audit. |
| DELETE | `/challenge/translations[?lang=<lang>]` | Clears the community store — one language, or all when `lang` is omitted. Admin only (`Authorization: Bearer <ADMIN_API_KEY>`). |
| GET    | `/challenge/followups?lang=<lang>&count=<n>` | Serves random follow-up questions from the community pool (same `Cache-Control` as above; 404 `{error: "no_followups"}` when empty). |
| GET    | `/challenge/status`   | Current IP's `solved_today`, `credit_cents`, limits. |
| GET    | `/challenge/health`   | Liveness probe. Returns 503 with `{ok: false, kv_ok: false}` when the challenge KV (Upstash) is unreachable. When Upstash reports a plan/quota error it also returns `quota_exceeded: true` and `retry_after_s`. |

When `CAKE_KV` is offline, `/challenge/issue`, `/challenge/solve`, and
`/challenge/redeem` are paused with `503 {error: "kv_unavailable"}` — handing
out challenges that cannot be stored or credited only wastes client work. The
client sees this 503, stops the challenge loop, and leaves the PoW cake baker
running. Translation reads keep working through the dedicated Blob store
described below, which is read before `CAKE_KV`. If neither store can be read,
the worker hydrates the missing language from the bundled seed files (see
[Restored translations](#restored-translations)). If neither store nor seed can
be read, the translation GETs return `503 {error: "translations_unavailable"}`
with `Retry-After` and `Cache-Control: no-store`, so an outage is never cached
as an empty store. Writes that would overwrite an unreadable store are rejected
too, so a quota error cannot erase existing translations.

### Upstash Fixed plan limits

Upstash returns `ERR This database has reached current Fixed plan limits.
Please upgrade manually or enable auto upgrade on Upstash Console` once the
database exceeds its plan. Every command (`GET`, `SET`, `SCAN`, `PING`) fails
until the database is upgraded, auto-upgrade is enabled in the Upstash console,
or the billing window resets. The Upstash-backed KV treats this as a quota error:
`/challenge/health` reports `quota_exceeded: true`, command retries back off for
five minutes per isolate, and the challenge lifecycle pauses. The operator must
restore the Upstash database; code cannot recover data that the provider is
refusing to serve.

### Restored translations

The community translation stores were recovered from the Upstash RDB dump and
committed as static seed files under `dist/js/translations/<lang>.json`
(plus `index.json` with the entry count per language). They are served by the
static site, so they remain available even while the database is over its
plan limit.

When `challenge:translations:<lang>` is missing from both Blob and Upstash, the
worker fetches `<seed base>/<lang>.json`, writes it to the translation store
(Blob first), and serves it. This lazy hydration restores a language on its
first request; `/challenge/translations/languages` reports seed counts before a
language has been hydrated.

To populate Blob in one step instead of on demand, export a Blob read-write
token and run:

```bash
BLOB_READ_WRITE_TOKEN=vercel_blob_rw_... BLOB_STORE_ID=store_... \
  npm run restore:translations -- --clean --verify
```

`scripts/restore-translations-blob.mjs` uploads every seed with the same TTL
envelope (`{"v": ..., "e": ...}`) and deterministic pathname the worker uses.
Use `--dry-run` to list the uploads, `--lang <code>` to restore one language,
`--clean` to delete existing translation blobs first, and `--verify` to read
each store back (with retries for Blob's eventual consistency). Private stores
are the default; pass `--access public` for a public store. Do not commit Redis
dump files; `*.rdb` is ignored.

### Caching to control cloud cost

The three public GETs above are cached on three levels:

- **Cloudflare edge cache** (Cache API, fresh 1 hour / stale 24 hours) — the
  Worker stores the built response and serves it across isolates without any
  KV read. A stale hit is returned immediately and refreshed in the background
  with `ctx.waitUntil`, so a cache stampede collapses into one KV read. Cache
  keys ignore query-parameter order.
- **Per-isolate memory cache** (1 hour TTL, invalidated in-process when the
  translation store or the follow-up pool is written) — removes the
  Upstash/Blob round-trips inside the same isolate, including the per-language
  KV fan-out of `/challenge/translations/languages`.
- **HTTP `Cache-Control`** (`max-age`, `s-maxage` and
  `stale-while-revalidate`) for browsers and any CDN in front of the Worker.

`/challenge/health`, `/challenge/issue`, `/challenge/solve`,
`/challenge/redeem`, `/challenge/status`, and admin endpoints are sent with
`Cache-Control: no-store`, since those responses are per-IP or mutations.
The KV health probe used by issue/solve/redeem is memoized for 30 seconds
(5 seconds after a failure) so a healthy backend costs no extra KV read per
challenge round.

The cake worker caches `/cake/users` for 60 seconds (edge + per-isolate) and
`/cake/status` for 5 seconds per IP. Both caches are invalidated locally on a
bake or challenge redemption, which removes most polling reads from the
shared KV namespace.

### Starter credits and bot detection

On first load the cake client requests `GET https://cake.g4f.space/start`.
The worker returns a short-lived nonce (180s TTL), the minimum human delay
(`CAKE_START_MIN_DELAY_MS`, default 1200ms), and the starter credit amount
(`CAKE_START_CREDIT_CENTS`, default 10 = `$0.10`). The client waits and posts
`{id, elapsed_ms, signals}` back to `POST /start`. A successful claim is
credited once per IP per UTC day and the result is dispatched as
`g4f:cake:accepted`, so every credits UI updates immediately.

The claim is scored from server-side properties a casual script cannot easily
fake:

- **Header count and values** — too few/many headers, missing `User-Agent`,
  `Accept`, or `Accept-Language`, automation user agents (curl, headless,
  puppeteer, scrapy, …), Worker/loopback headers, and proxy headers.
- **TLS / HTTP fingerprint** — `request.cf.tlsVersion` must be TLS 1.2/1.3,
  `tlsCipher` should be present, `httpProtocol` should be HTTP/2 or HTTP/3,
  and `verifiedBot` is rejected.
- **Cloudflare Bot Management** — when the zone has a score
  (`request.cf.botManagement.score`), low scores are rejected and borderline
  scores are penalized.
- **Origin/referer** — POST claims must come from an allowed g4f.dev /
  g4f.space origin.
- **Timing** — the server measures the delay from challenge issue to claim,
  requires the minimum delay, rejects stale challenges, and checks the
  client-reported elapsed time against its own clock.
- **Client hints** — `navigator.webdriver`, languages, hardware concurrency,
  timezone, screen, touch support, and visibility state refine the score.

If any stage detects a bot, the worker writes a `cake:start:blocked:<ip>:<day>`
marker, so that IP cannot claim starter credits again that day — even if it
retries later with better-looking headers. Once the daily credit is booked,
the worker short-circuits with `already_claimed` and no longer runs bot
detection for that IP/day; the bonus decision is already final.

The endpoint is conservative on purpose: obvious bots get `403 bot_detected`
with scoring reasons; real browsers pass. Challenge issuance is also capped at
10 nonces/IP/day. When the claim fails or the browser is offline, the client
silently continues baking.

Challenge kinds:

- **followup** — "Ask 3 first-person follow-up questions about `<random topic>`",
  answer `{"q": ["...", "...", "..."]}` (2–8 questions, 3–500 chars each).
- **translation** — translate a random English snippet, answer `{"text": "..."}`
  (5–2000 chars, must differ from the source).
- **translations** — batch mode: translate up to `TRANSLATIONS_BATCH` real UI
  snippets from the catalog, answer `{"translations": {"<source>": "<translation>"}}`.
  The sealed items are plain strings, led by the section headline as translation
  context. Snippets that already have a community translation are skipped; if
  none are left, the issue returns `{error: "all_translated"}`.

## Community UI translations

Each page ships a snippet catalog grouped by section headline
(`dist/js/snippets/<page>.json` — `chat`, `index`, `home`,
`members`, `manifesto`, `community`, `playground`, `stats`,
`language-selection`, and the generated `meta`). The worker fetches and merges
all catalogs:

```json
{
  "_meta": {"comment": "headline: [texts] — headline is the translation context"},
  "Message Input": ["Send", "Attach file", "Type a message…"],
  "Settings":      ["Appearance", "Language"]
}
```

The flow closes a loop where clients earn cakes for translating the UI they
use, and every visitor benefits:

1. `GET /challenge/issue?kind=translations&lang=de-DE` samples untranslated
   snippets from the raw catalog and seals them (headline first, as context)
   into the challenge.
2. The client's local `LanguageModel` translates the batch; the sealed answer
   is validated server-side and earns a JWT.
3. Redeeming the JWT credits the ledger. The store is fed **directly in
   `/challenge/solve`** — a valid `translations` answer is merged into the
   per-language store at solve time (no separate submit endpoint, failures
   are non-fatal).
4. `framework.translateAll()` uses only the **global translations store**
   (`framework.globalTranslations`, persisted in localStorage under
   `globalTranslations`) — populated via `framework.loadGlobalTranslations(lang)`
   from `GET /challenge/translations?lang=…`. There is no model fallback:
   snippets missing from the community store stay untranslated.
   `framework.listGlobalTranslations()` returns
   the per-language listing with translated percent;
   `framework.clearTranslations([lang][, clearLocal])` clears the client-side
   store (server-side clearing is the admin `DELETE` above).

Submissions are filtered (non-empty strings, must differ from the source,
≤100 entries, `en` excluded) and merged into the per-language store. Before
merging, and whenever a translation store is served by
`GET /challenge/translations` or listed by `/challenge/translations/languages`,
sources that are no longer in the snippet catalog are removed automatically so
the store never grows with dead snippets. The admin
`/challenge/translations/check?remove=1` endpoint remains available to audit
those removals explicitly.

## Community follow-ups

Solved **followup** challenges feed a per-language pool of follow-up
questions (`challenge:followups:<lang>`, TTL 30 days, max 100 topics —
re-solving the same topic refreshes its entry):

- `GET /challenge/followups?lang=de-DE&count=3` picks a random topic from the
  pool and returns up to `count` (1–8, default 3) shuffled questions:
  `{ok: true, language, topic, q: ["…", "…", "…"]}`.
- The chat UI uses these to pre-seed the "follow-up questions" suggestions
  shown under a response, before falling back to generating them locally.
- An empty pool returns `404 {error: "no_followups", language}`.

## Security model

- **Sealing**: AES-256-GCM, key = `SHA-256(CHALLENGE_SECRET)`, random 12-byte IV,
  base64url ciphertext. The client needs the secret to decrypt — it is shipped
  in the page (`window.G4F_CHALLENGE_SECRET`), so this is obfuscation against
  casual scrapers, not secrecy from a determined attacker. Server-side answer
  validation is the real gate.
- **JWT**: HS256 signed with `CHALLENGE_JWT_SECRET`, TTL 600s, payload
  `{sub: "challenge:<ip>", kind, language, credit_cents, challenge_id}`.
  Bound to the solver's IP; redeeming from another IP returns 403.
- **Replay protection**: challenges burn on solve (`challenge:<id>` deleted,
  answer-hash dedup with daily TTL); tokens get a `challenge:redeemed:<hash>`
  KV marker (TTL 900s > token TTL) checked before crediting.
- **Rate limits**: `CHALLENGE_PER_IP_PER_DAY` issues per IP (default 100),
  `CHALLENGE_MAX_PER_DAY` global (default 150).

## Environment variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `CAKE_KV` | — | KV namespace (shared with the cake worker). On Cloudflare: a KV binding. On the optional Vercel adapter: Upstash REST credentials. |
| `BLOB_READ_WRITE_TOKEN` | — | Optional Vercel Blob token. Community translations are stored in Blob first and read from it before `CAKE_KV`. Without Upstash, Blob becomes the primary KV. |
| `BLOB_STORE_ID` | — | Blob store id (set automatically by the Vercel integration). Required to read private stores. |
| `BLOB_ACCESS` | auto | `private` or `public`. Detected automatically from the store on the first read or write; set it to skip the probe. |
| `TRANSLATIONS_SEED_URL` | `https://g4f.dev/dist/js/translations` | Static seed directory with one `<lang>.json` per language plus `index.json`. Missing stores are hydrated from here and written to Blob. Set to `off` to disable hydration. |
| `CHALLENGE_SECRET` | — | AES sealing key material (required). |
| `CHALLENGE_JWT_SECRET` | — | HS256 signing secret (required). |
| `CAKE_CREDIT_CENTS` | `5` | Credit per solved challenge (0.05¢). |
| `CAKE_CREDITS_GATE` | `0` | Cake credits on/off, read by the cake worker (earning) and the API worker (402 gate and charging, today only on `/audio/`). |
| `CAKE_START_CREDIT_CENTS` | `10` | One starter credit per IP/day (`$0.10`). |
| `CAKE_START_MIN_DELAY_MS` | `1200` | Minimum delay between starter nonce issue and claim. |
| `CHALLENGE_PER_IP_PER_DAY` | `100` | Per-IP issue limit. |
| `CHALLENGE_MAX_PER_DAY` | `150` | Global issue limit. |
| `CHALLENGE_TTL_SEC` | `300` | Challenge validity after issue. |
| `CAKE_WORKER_URL` | `https://cake.g4f.space` | Cake worker base URL the redeem proxy forwards to. |
| `SNIPPETS_URL` | `/dist/js/snippets/chat.context.json` | Overrides all snippet catalogs with a single URL (cached 1h). By default the worker loads every per-page catalog (`chat`, `index`, `home`, `members`, `manifesto`, `community`, `playground`, `stats`, `language-selection`, `meta`) and merges them. |
| `TRANSLATIONS_BATCH` | `8` | Snippets per translations challenge. |
| `ADMIN_API_KEY` | — | Optional, for admin endpoints. |

## KV keys (all in `CAKE_KV`; translations also stored in Blob)

| Key | TTL | Purpose |
|-----|-----|---------|
| `challenge:<id>` | 300s | Sealed challenge record (kind, language, issued_at). |
| `challenge:seen:<hash>` | 24h | Answer dedup — same answer never double-credits. |
| `challenge:rate:<ip>` | 24h | Per-IP issue counter. |
| `challenge:solved:<ip>` | 24h | Per-IP solve counter (shown in `/status`). |
| `challenge:redeemed:<hash>` | 900s | Token replay marker (written by both workers — the cake worker computes the identical hash for `/cake/redeem`). |
| `challenge:translations:<lang>` | 365d | Community translation store per base language, served to the UI. |
| `challenge:followups:<lang>` | 30d | Community follow-up pool per base language (`[{topic, q, at}]`, max 100 topics), served via `/challenge/followups`. |
| `cake:start:<id>` | 180s | Starter bot-detection nonce bound to the issuing IP. |
| `cake:start:awarded:<ip>:<day>` | 2d | One starter credit per IP per UTC day. |
| `cake:start:blocked:<ip>:<day>` | 2d | Bot detected: starter credits disabled for this IP/day. |
| `cake:start:rate:<ip>:<day>` | 2d | Starter nonce issuance counter (max 10/IP/day). |
| `cakes:credit:<ip>` | — | **Shared cake ledger** — same key `cake-worker.js` writes on PoW bakes and `api-worker.js` reads for anonymous usage gating when `CAKE_CREDITS_GATE=1` (disabled by default). |

## Deployment

**Cloudflare (primary):** both services are part of the `g4f.space` router
Worker. `workers/g4f-space-router.js` imports `challenge-worker.js` and
`cake-worker.js`, so one deploy serves:

```text
https://g4f.space/challenge/*      challenge worker
https://g4f.space/cake/*           cake worker
https://challenge.g4f.space/*      challenge worker (bare paths)
https://cake.g4f.space/*           cake worker (bare paths)
```

```bash
npx wrangler deploy
```

Create the shared `CAKE_KV` namespace once and put its id in the root
`wrangler.toml` (the split `workers/wrangler-cake.toml` uses the same id):

```bash
npx wrangler kv namespace create CAKE_KV
npx wrangler secret put CHALLENGE_SECRET
npx wrangler secret put CHALLENGE_JWT_SECRET
npx wrangler secret put ADMIN_API_KEY
```

The challenge worker redeems through the cake module in the same Worker
(`env.CAKE_WORKER`) instead of a public subrequest, so a redemption is not
billed as a second request.

**Vercel (redirect only):** `vercel.json` redirects the old
`g4f.dev/challenge/*` and `g4f.dev/cake/*` URLs to `g4f.space` (308, so POST
bodies are preserved). `api/challenge.js` remains as an optional rollback /
standalone adapter for the Vercel edge runtime, but it is no longer wired into
the public routes. If you use it, set `CHALLENGE_SECRET` and
`CHALLENGE_JWT_SECRET` in the Vercel project env vars, plus the Upstash REST
vars used for `CAKE_KV`. If `BLOB_READ_WRITE_TOKEN` is also set, Blob becomes
the primary store for `challenge:translations:<lang>`: reads prefer Blob,
writes update Blob before Upstash, and Upstash keeps a secondary copy. Missing
languages are hydrated from the static seed files, so translations survive an
Upstash plan-limit outage.

## Client integration

`dist/js/challenge-client.js` exposes `window.G4FChallenge`:

```js
G4FChallenge.isSupported();          // LanguageModel available?
G4FChallenge.solveOnce();            // one full issue→solve→redeem round
G4FChallenge.start();                // polling loop (5s interval, max 50 rounds)
G4FChallenge.stop();
G4FChallenge.status();
```

- Auto-starts on chat/members pages (same detection as `cake-baker.js`);
  opt out with `<body data-challenge-client="off">`.
- On successful redeem it dispatches
  `window.dispatchEvent(new CustomEvent("g4f:cake:accepted", {detail: {...}}))`,
  which `addon-baked-credits.js` already listens for — no extra wiring needed.
- For `translations` challenges the answer is donated to the community store
  automatically in `/challenge/solve` (failures are non-fatal); `followup`
  answers feed the follow-ups pool the same way.
- Stops polling on 429 (rate limit) or when `LanguageModel` is unavailable
  (non-Chrome browsers simply fall back to PoW baking).

## Smoke test

```bash
cd g4f.dev
node dist/js/challenge-client.smoke.test.cjs
```

78 checks covering: issue (encrypted, no plaintext leak), client-side decrypt
via the real client code path, solve, token issuance, replay rejection,
redeem + ledger credit (both via the `/challenge/redeem` proxy and directly
on the cake worker's `/cake/redeem`, sharing one in-memory KV), double-redeem
rejection, tampered-token rejection, invalid-answer rejection, status
reporting — the follow-ups round (solve feeds the pool, `/challenge/followups`
serves shuffled questions, `count` respected, empty pool 404) — plus the full
translations round: batch issue from the raw catalog (headline-led string
items), solve with store feeding, serving via
`GET /challenge/translations?lang=…`, skip-already-translated on the next
batch, automatic removal of stale snippet sources, and rejection of the `en`
store.
