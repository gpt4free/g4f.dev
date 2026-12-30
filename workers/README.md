# g4f.space Cloudflare Workers

This directory contains the Cloudflare Worker sources and Wrangler
configurations that power **`g4f.space`**. The API worker and the Puter,
Pollinations, Ollama, OpenRouter, and Gemini provider workers can all live on
`g4f.space` at the same time, either as path prefixes on the main host or on
dedicated subdomains.

The default deployment is a single Worker (`api`) with
`workers/g4f-space-router.js` as its entry point. It imports the API, auth,
Puter, Pollinations, Ollama, OpenRouter, Gemini, cake, and challenge modules and
dispatches requests by host and path, so deploying from the repository root
covers everything:

```bash
npx wrangler deploy
```

The separate configs below are still used for split deployments.

## Static 404 deployment

`workers/404.json` is an isolated static-assets configuration. It sets
`assets.not_found_handling` to `404-page`, so an unknown path is answered with
the root `404.html` and a `404 Not Found` status. The `.assetsignore` file
allows only that page, keeping the static 404 deployment separate from the
root code-only API Worker and avoiding uploading the full site.

```bash
npm run deploy:404
```

| Module | Source | Split config | Same-host route | Subdomain route |
| --- | --- | --- | --- | --- |
| API / OpenAI-compatible API | `api-worker.js` | `wrangler-custom.toml` | `g4f.space/*`, `api.g4f.space/*` | — |
| Auth / members / secret store | `auth-worker.js` | `wrangler-members.toml` | `g4f.space/members/*`, `g4f.space/v1/secret/*` | `auth.g4f.space/*` |
| Puter | `puter-worker.js` | `wrangler-puter.toml` | `g4f.space/api/puter/*` | `puter.g4f.space/*` |
| Pollinations | `pollinations.js` | `wrangler-pollinations.toml` | `g4f.space/api/pollinations/*` | `pollinations.g4f.space/*` |
| Pollinations community tier | `pollinations.js` | `wrangler-pollinations.toml` | `g4f.space/api/community/*` | `community.g4f.space/*` |
| Ollama | `ollama.js` | `wrangler-ollama.toml` | `g4f.space/api/ollama/*` | `ollama.g4f.space/*` |
| OpenRouter | `openrouter.js` | `wrangler-openrouter.toml` | `g4f.space/api/openrouter/*` | `openrouter.g4f.space/*` |
| Gemini | `gemini.js` | `wrangler-gemini.toml` | `g4f.space/api/gemini/*` | `gemini.g4f.space/*` |
| Cake (proof-of-work credits) | `cake-worker.js` | `wrangler-cake.toml` | `g4f.space/cake/*` | `cake.g4f.space/*` |
| Challenge (local-model credits) | `challenge-worker.js` | — (bundled with the router) | `g4f.space/challenge/*` | `challenge.g4f.space/*` |

Every public API request goes through the API worker first. It authenticates the
caller, rejects anonymous usage (401; cake-credits gate stays disabled),
applies API keys, rate limits, and usage
tracking, and only then invokes the matching provider module. The router hands
the provider modules to the API worker through `env.PROVIDER_WORKERS`, so
provider calls stay in the same isolate (no service binding, no network hop,
and no recursion). Provider subdomain requests are rewritten to the equivalent
`/api/<provider>` path before reaching the API worker, so they get exactly the
same limits as the shared-host path.

The `g4f.space` apex remains a custom domain so Cloudflare manages its DNS.
The router forwards only `/v1`, `/api`, `/custom`, `/members`, `/backend-api`,
`/media`, `/thumbnail`, `/search`, `/files`, `/pa`, `/proxy`, `/cake`, and
`/challenge` (including their subpaths) to the API/auth/cake/challenge modules.
Other paths receive a router 404 without invoking those modules. Provider,
cake, challenge, and auth subdomains retain their dedicated routing.

Each provider module also strips its `/api/<provider>` mount prefix at the edge
of its `fetch` handler, which keeps it usable in split deployments.

## Resulting endpoints

All of these are OpenAI-compatible (`GET /models`, `POST /chat/completions`):

```text
https://g4f.space/v1                     API worker (auth/model routing)
https://g4f.space/api/puter              API worker -> Puter module
https://g4f.space/api/pollinations       API worker -> Pollinations module
https://g4f.space/api/community          API worker -> Pollinations community tier
https://g4f.space/api/ollama             API worker -> Ollama module
https://g4f.space/api/openrouter         API worker -> OpenRouter module
https://g4f.space/api/gemini            API worker -> Gemini module
https://g4f.space/cake                  Cake credit worker
https://g4f.space/challenge             Challenge credit worker
https://g4f.space/members                Auth / members worker
https://g4f.space/v1/secret              Auth / members worker

https://puter.g4f.space                  API worker -> Puter module
https://pollinations.g4f.space           API worker -> Pollinations module
https://community.g4f.space              API worker -> Pollinations community tier
https://ollama.g4f.space                 API worker -> Ollama module
https://openrouter.g4f.space             API worker -> OpenRouter module
https://gemini.g4f.space                 API worker -> Gemini module
https://cake.g4f.space                   Cake credit worker
https://challenge.g4f.space              Challenge credit worker
https://auth.g4f.space                   Auth / members worker
```

### First-party members page

Browsers that block third-party cookies cannot use the `auth.g4f.space`
session cookie from `g4f.dev/members.html`. The auth worker therefore serves
the members page at `https://auth.g4f.space/members.html` (fetched from the
static g4f.dev page with a `<base>` for assets). The g4f.dev page probes
`/members/api/cookie-check` and redirects there when cookies are blocked.

### Passkeys (WebAuthn)

Members can register platform passkeys or security keys from
`https://auth.g4f.space/members.html`. The auth worker runs the WebAuthn
ceremony on the auth host and binds credentials to the configured RP ID, so the
members page on `g4f.dev` redirects passkey actions there first.

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `POST /members/api/user/passkeys/register/options` | session | Create a registration challenge |
| `POST /members/api/user/passkeys/register/verify` | session | Store the credential public key and credential id |
| `GET /members/api/user/passkeys` | session | List this account's passkeys |
| `POST /members/api/user/passkeys/remove` | session | Remove one passkey |
| `GET /members/api/auth/passkey/options` | none | Start a discoverable-credential login |
| `POST /members/api/auth/passkey/verify` | none | Verify the assertion and create a session |

The worker stores only the public key and metadata. Credential ids are indexed
in `MEMBERS_KV` under `passkey_credential:<id>`; registration and login
challenges are single-use and expire after five minutes. Set these variables
when the auth worker is deployed to a different host:

```bash
npx wrangler secret put WEBAUTHN_RP_ID      # default: g4f.space
npx wrangler secret put WEBAUTHN_RP_NAME    # default: GPT4Free
npx wrangler secret put WEBAUTHN_ORIGINS    # default: https://auth.g4f.space,https://g4f.space
```

The RP ID must be a registrable suffix of every allowed origin. For local
development use `WEBAUTHN_RP_ID=localhost` and an `http://localhost` origin.

### Public feeds

The auth worker exposes two unauthenticated, per-IP-gated feeds used by the
g4f Discord live feed:

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `GET /members/api/recent-users` | none | Most recently created members (username, provider, tier, avatar) |
| `GET /members/api/recent-upgrades` | none | Newest-first member tier upgrades (old tier → new tier, trigger) |

`recent-upgrades` is backed by the `recent_tier_upgrades_index` KV entry. The
worker appends to it when the scheduled tier update promotes an account, when
Discord verification unlocks the Free tier, and when an approved Pro request
is applied. `recent-tier-upgrades` and `tier-upgrades` are accepted aliases.

```bash
curl https://g4f.space/api/ollama/models
curl https://g4f.space/api/puter/models
curl https://g4f.space/api/pollinations/models
curl https://g4f.space/api/community/models
curl https://g4f.space/api/openrouter/models
curl https://g4f.space/api/gemini/models

curl https://g4f.space/api/ollama/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"gpt-oss:120b","messages":[{"role":"user","content":"Hello"}]}'
```

OpenRouter requests without a caller-provided key use the configured
`OPENROUTER_API_KEY` and are restricted to models whose complete pricing
metadata is zero. Auto requests rank those models by required input/output
capabilities, supported parameters, context length, and observed success
health, then retry the next compatible model after an invalid response.

Gemini requests use Google's OpenAI-compatible endpoint. The worker filters
the advertised catalog to Gemini chat models and adds
`extra_content.google.thought_signature` to replayed assistant function calls
when the client did not preserve the signature. The Gemini API accepts a
caller-provided `Authorization: Bearer ...`, `X-Api-Key`, or `X-Goog-Api-Key`;
when none is present, the worker uses `GEMINI_API_KEY` or `GOOGLE_API_KEY`.

Poe (`https://api.poe.com/v1`) model listings are restricted to free models:
entries with `pricing: null` or with every defined pricing field equal to zero.
Airforce (`https://api.airforce/v1`) listings keep only `tier: "free"` models.
A saved `base_url` ending in `/v1/models` is normalized to `/v1` for both so
the worker does not request `/v1/models/models`.

### Request validation

All chat-completion routes (`/v1/chat/completions`, `/chat/completions`,
`/api/<provider>/.../chat/completions`, `/custom/<id>/chat/completions`) are
validated before authentication, caching or any upstream call. `messages` must
be an array of objects with `role` and `content`; malformed shapes such as
`{"0":"role","1":"content"}` are rejected with an OpenAI-style
`invalid_request_error` (HTTP 400) naming the offending field instead of
returning an opaque `Upstream 400: Bad Request`. `model`, `stream`,
`temperature`, `top_p`, `max_tokens`, `n` and `tools` are type-checked too.

Request bodies are capped at 10 MiB by default. Set the `MAX_BODY_SIZE` worker
variable (bytes) to change the limit; bodies over the limit receive HTTP 413.
The limit is checked via `Content-Length` and the actual body size. The
`/proxy/*` route keeps its own separate 10 MiB JSON limit.

### CORS proxy

The API worker also exposes a CORS proxy for browser clients that need to call
providers which do not send CORS headers:

```text
https://g4f.space/proxy/<https://target-host/path?query=1>
https://g4f.space/proxy?url=<https://target-host/path?query=1>
```

The worker fetches the target server-side and returns the response with
`Access-Control-Allow-Origin: *`. GET, HEAD, POST, PUT, PATCH and DELETE are
supported. JSON request bodies are limited to 10 MiB; cookies, hop-by-hop
headers, and g4f secrets are stripped. Loopback, private, link-local, metadata
and same-worker targets are rejected to prevent SSRF and proxy loops. Signed-in
callers are subject to their normal tier rate limits and receive the usual
`X-Ratelimit-*` headers. The Kilo client in `dist/js/client.js` uses
`/proxy/<url>` as its backend fallback.

The JS client in `dist/js/` uses these paths through
`dist/js/providers.json`. `https://g4f.space/v1` remains the default endpoint.

### Success-rate statistics

`GET /api/stats` (signed-in callers) aggregates `USAGE_DB.usage_logs` and
`ERRORS_DB.error_logs` into per-server and per-model request counts, error
counts, and success rates:

```bash
curl https://g4f.space/api/stats?hours=24 \
  -H "Authorization: Bearer gfs_<session>"
```

```json
{
  "since": "2026-10-31T00:00:00.000Z",
  "hours": 24,
  "totals": { "requests": 100, "errors": 10, "error_count": 10, "success_rate": 0.9091 },
  "servers": [
    { "server": "custom:srv_abc", "requests": 100, "errors": 10, "error_count": 10, "success_rate": 0.9091 }
  ],
  "models": [
    { "model": "gpt-4o", "requests": 100, "errors": 10, "error_count": 10, "success_rate": 0.9091 }
  ],
  "kv": [
    { "key_type": "session", "lookups": 80, "kv_reads": 20, "kv_writes": 0, "kv_deletes": 0, "cache_hits": 60, "missing": 2 }
  ],
  "partial": false
}
```

The `kv` list reports this API worker isolate's `MEMBERS_KV` operations grouped
by the first colon-delimited segment of each key. Reads, writes, and deletes
count attempted operations, including failures; `missing` counts reads that
return null. `lookups` includes KV reads and authentication-cache hits.
Counters reset when the isolate restarts, are not aggregated across isolates,
and are subject to the response cache. They do not include other workers or
other KV namespaces. Only the key type is included; session tokens, API-key
hashes, and user identifiers are never exposed.

`hours` defaults to 24 and is capped at 336 (14 days, matching usage-log
retention); `since` accepts an explicit ISO timestamp. The response is cached
at the edge for 60 seconds and the aggregation runs as a `GROUP BY` in D1, so
polling it does not stream raw log rows through the Worker.

Errors are attributed to a server and model through the `context` JSON column
(`{"server":"custom:<id>","model":"..."}`). Rows written before this tagging
was added fall back to their pathname or `unknown`.

## First-time setup

1. **Install Wrangler** (the deploy script falls back to `npx`):

   ```bash
   npm install -g wrangler
   wrangler login
   # or export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=...
   ```

2. **Create the shared resources** referenced by the root `wrangler.toml`:

   ```bash
   wrangler kv namespace create MEMBERS_KV
   wrangler kv namespace create CAKE_KV
   wrangler r2 bucket create g4f-members
   wrangler d1 create errors_db
   wrangler d1 create usage_db
   ```

   Put the returned IDs into `wrangler.toml`. `CAKE_KV` backs both the cake
   and challenge services; the same namespace id is used by
   `workers/wrangler-cake.toml` in split deployments.

   Then set the challenge secrets (the cake worker shares
   `CHALLENGE_JWT_SECRET` so challenge credit JWTs redeem through
   `/cake/redeem`):

   ```bash
   npx wrangler secret put CHALLENGE_SECRET
   npx wrangler secret put CHALLENGE_JWT_SECRET
   npx wrangler secret put ADMIN_API_KEY
   ```

3. **Custom domains / DNS**: the root `wrangler.toml` attaches `g4f.space`,
   `www`, `api`, `auth`, `puter`, `pollinations`, `ollama`, `cake`, and
   `challenge` as **custom domains**, matching the existing g4f.space
   deployment. Wrangler creates the proxied DNS records and certificates for
   those hostnames.

   If a hostname already has a conflicting proxied DNS record, either remove
   that record or use a path route with `zone_name = "g4f.space"` instead.
   Routes only take effect when the hostname resolves through Cloudflare in the
   same zone.

4. **Set the secrets** for the workers that need them:

   ```bash
   wrangler secret put OLLAMA_API_KEY        --config wrangler-ollama.toml
   wrangler secret put POLLINATIONS_API_KEY  --config wrangler-pollinations.toml
   wrangler secret put GEMINI_API_KEY         --config wrangler-gemini.toml

   # API worker only — set the ones you actually use:
   wrangler secret put API_KEY_SALT          --config wrangler-custom.toml
   wrangler secret put PASS_API_KEY           --config wrangler-custom.toml
   wrangler secret put AUDIO_API_KEY          --config wrangler-custom.toml
   wrangler secret put YDC_API_KEY            --config wrangler-custom.toml
   ```

   Puter does **not** use a secret: callers send their own Puter token as
   `Authorization: Bearer <token>` (or `x-api-key`).

5. **Deploy from the repository root**:

   ```bash
   npx wrangler deploy
   ```

   The root `wrangler.toml` points at `workers/g4f-space-router.js`, which
   imports the API, auth/members, Puter, Pollinations, Ollama, OpenRouter,
   Gemini, cake, and challenge modules and dispatches by host and path. One
   command deploys all roles, and the configuration has no `[assets]` section,
   so Wrangler no longer tries to upload the site (which caused
   `Asset too large`).

   Preview the bundle without uploading:

   ```bash
   npx wrangler deploy --dry-run
   ```

   To deploy providers as separate Workers instead, use the split configs and
   the helper script (see [Split deployment](#split-deployment)). Do not run
   both variants against the same route patterns at the same time.

## Split deployment

The root `wrangler.toml` deploys one Worker that serves all roles. If you need
independent Workers (different limits, logs, or rollout cadence), deploy the
configs in this directory instead:

```bash
./workers/deploy-g4f-space.sh --list
./workers/deploy-g4f-space.sh --dry-run
./workers/deploy-g4f-space.sh puter
./workers/deploy-g4f-space.sh pollinations
./workers/deploy-g4f-space.sh ollama
./workers/deploy-g4f-space.sh openrouter
./workers/deploy-g4f-space.sh gemini
./workers/deploy-g4f-space.sh api
# auth/members has its own config:
wrangler deploy --config workers/wrangler-members.toml
```

In split mode the provider routes (`g4f.space/api/puter/*`,
`puter.g4f.space/*`, and so on) must be attached to their own Workers. The
root router must not own those routes at the same time. Remove the old routes
from whichever Worker currently owns them before switching modes.

## Configuration reference

Signed-in callers also get `kv`: KV gets (`kv_reads`), puts (`kv_writes`) and
deletes per key type. Admins also get `users`: user -> path -> request count.
Both cover the API worker only, are kept in memory and count since the
answering isolate started.

### API worker — `wrangler-custom.toml`

| Binding | Type | Purpose |
| --- | --- | --- |
| `MEMBERS_KV` | KV | Sessions, API keys, public server index |
| `CAKE_KV` | KV (shared) | Baked cake credits (anonymous usage disabled; credits grant nothing) |
| `MEMBERS_BUCKET` | R2 | User profiles and conversation data |
| `USAGE_DB` | D1 | `usage_logs` (14-day retention) |
| `ERRORS_DB` | D1 | `error_logs` (30-day retention) |
| `PUTER_WORKER_URL` | var | Base URL used when `/v1` routes to Puter |
| `POLLINATIONS_WORKER_URL` | var | Base URL used for Pollinations model checks |
| `OPENROUTER_WORKER_URL` | var | Base URL used for OpenRouter model checks |
| `GEMINI_WORKER_URL` | var | Base URL used for Gemini model checks |

The scheduled trigger runs every 15 minutes to refresh the public server
index; hourly runs also prune the D1 tables.

### Anonymous access

The API worker answers `401 authentication_required` to requests without a valid
g4f session or `g4f_` API key. Open to everyone are only `/audio/{text}` and the
read-only paths in `PUBLIC_READ_PATHS` (`api-worker.js`): model/provider listings,
status, stored media, shared conversations. Shared keys such as `g4f-local-free`
and a caller's own upstream key are no account. The pass server's own calls to
`g4f.space` (`backup_url`) need a `g4f_` key too.

### Cake and challenge workers

Both modules are bundled into the root router or can be deployed separately
(`workers/wrangler-cake.toml` for cake). They share one KV namespace.

| Binding | Type | Purpose |
| --- | --- | --- |
| `CAKE_KV` | KV | Issue batches, baked cakes, credits, translations, follow-ups |
| `CHALLENGE_SECRET` | secret | AES-GCM key material for sealing challenges |
| `CHALLENGE_JWT_SECRET` | secret | HS256 signing secret shared with the cake worker for `/cake/redeem` |
| `ADMIN_API_KEY` | secret (optional) | Admin endpoints: `Authorization: Bearer` (preferred) or `?admin_api_key=` |
| `CAKE_DIFFICULTY` | var | Leading zero bits required for a proof-of-work cake |
| `CAKE_CREDIT_CENTS` | var | Credit per accepted cake/challenge |
| `CAKE_CREDITS_GATE` | var | Cake credits: disabled unless `1`/`true`/`on`/`yes`. Off (default), nothing can be earned (`410`) and nothing is charged |
| `CAKE_PER_IP_PER_DAY` | var | Daily bake limit per IP |
| `CAKE_START_CREDIT_CENTS` | var | One starter credit per IP/day after the browser check |
| `CAKE_START_MIN_DELAY_MS` | var | Minimum delay between starter nonce issue and claim |
| `CHALLENGE_PER_IP_PER_DAY` | var | Daily solve limit per IP |
| `CHALLENGE_MAX_PER_DAY` | var | Daily issue limit per IP |
| `CHALLENGE_TTL_SEC` | var | Challenge validity after issue |
| `TRANSLATIONS_BATCH` | var | Snippets per translation challenge |

`/cake/users` is cached for 60 seconds at the edge and per isolate;
`/cake/status` is cached for 5 seconds per IP. The public challenge GETs
(`/challenge/translations`, `/challenge/translations/languages`,
`/challenge/followups`) are stored in the Cloudflare Cache API for an hour
with a 24-hour stale-while-revalidate window, so repeated reads do not touch
KV. Challenge redemption calls the cake module directly inside the router
(`env.CAKE_WORKER`) instead of a public subrequest.

The dedicated hosts accept bare paths (`https://cake.g4f.space/status`,
`https://challenge.g4f.space/translations`); the router also keeps the
`/cake/*` and `/challenge/*` paths on `g4f.space` for compatibility.

Admin endpoints (`GET /cake/credit/:ip`, `DELETE /challenge/translations`,
`GET /challenge/translations/check`, `GET /api/errors`, `GET /api/stats`) accept
`ADMIN_API_KEY` as `Authorization: Bearer <key>` — preferred — or as
`?admin_api_key=<key>` for tools that cannot set headers. URL parameters
land in logs and browser history, so prefer the header; the parameter is
honored on those admin endpoints only and stripped before any upstream
forwarding, so it never bypasses the API auth/credit gate elsewhere.

`GET /cake/start` + `POST /cake/start` provide the one-time daily starter
credit. The worker scores header count/values, TLS and HTTP metadata,
Cloudflare Bot Management (when available), origin/referer, timing, and
client hints before crediting an IP once per UTC day. See
[docs/challenge-cakes.md](../docs/challenge-cakes.md#starter-credits-and-bot-detection).

### Pollinations worker — `wrangler-pollinations.toml`

| Variable | Default | Purpose |
| --- | --- | --- |
| `POLLINATIONS_ACCOUNT_KEY` | unset | Secret `sk_` key with the `account:keys` permission used by the budget cron. Must not be the key being updated |
| `POLLINATIONS_API_KEY` | unset | Optional key for the premium `gen.pollinations.ai` endpoints; used by the budget cron as a compatibility fallback |
| `POLLINATIONS_SESSION_TOKEN` | unset | Optional enter.pollinations.ai session token used for the budget cron when no key is set |
| `POLLINATIONS_KEY_ID` | `udAgkmDyDv1RhpHWrF2Az9insQWi0Q3X` | Account key whose pollen budget the scheduled trigger updates |
| `POLLINATIONS_MIN_POLLEN_BUDGET` | `0.00001` | Minimum pollen budget written by the scheduled trigger |
| `RATE_LIMIT_PER_MINUTE` | `30` | Per-IP request cap per 60 seconds (`0` disables) |

The scheduled trigger runs every 15 minutes and sends
`PATCH https://gen.pollinations.ai/account/keys/<POLLINATIONS_KEY_ID>` with
`{"pollenBudget": <POLLINATIONS_MIN_POLLEN_BUDGET>}`. Pollinations requires the
caller to have the `account:keys` permission, and a key cannot update itself,
so use a separate admin key:

```bash
npx wrangler secret put POLLINATIONS_ACCOUNT_KEY --config wrangler-pollinations.toml
```

`POLLINATIONS_API_KEY` is still accepted as a fallback, but it must also belong
to a different key with `account:keys`. A browser session token
(`POLLINATIONS_SESSION_TOKEN`) is short-lived and mainly useful for a manual
run. When the credential is missing, expired, under-scoped, or the target key
changed in flight, the cron logs a warning and skips that run instead of
reporting a failure.

When deployed through the root `wrangler.toml`, the router's scheduled handler
runs the same update alongside the API worker's cleanup tasks.

### Ollama worker — `wrangler-ollama.toml`

| Variable | Default | Purpose |
| --- | --- | --- |
| `OLLAMA_API_KEY` | unset | Anonymous fallback key for `ollama.com` |

Callers may always override the fallback key with
`Authorization: Bearer <their-key>`.

## Troubleshooting

### `✘ [ERROR] Asset too large`

Running `npx wrangler deploy` from the repository root without a root config
made Wrangler auto-detect a static site and set `assets.directory = "."`. The
upload then failed on `.git` (the pack file is >100 MiB) and
`assets/core*/package/dist/**/ffmpeg-core.wasm` (>25 MiB each), which exceed
Cloudflare's 25 MiB per-file limit.

The root `wrangler.toml` now provides `main`, so Wrangler deploys the router
Worker instead of the static site. The repository also ships `.assetsignore`
files (root and `workers/`) as a safety net. Keep using:

```bash
npx wrangler deploy
```

Do not run `wrangler deploy --assets .` from the repository root.

### `error code: 522` / `522` from a provider

522 means Cloudflare could not complete the connection to the origin. In this
setup it usually means a provider URL pointed back into the same Worker, so
the request looped and timed out. The current code prevents that:

- the router passes provider modules to the API worker via
  `env.PROVIDER_WORKERS`
- the API worker calls those modules in-process
- a second pass through the router returns `508 {"type":"routing_loop"}`
- provider `521`/`522`/`523`/`524` responses become a JSON
  `502`/`504` with `type: "upstream_unreachable"`, `provider`, and
  `retry_after` instead of the HTML Cloudflare page
- the JS client maps these statuses to a readable message and includes
  `521`-`524` in its fallback retry list

If 522 still appears, the deployed Worker is older than the source. Redeploy
and confirm:

```bash
npx wrangler deploy
curl -i https://pollinations.g4f.space/
```

`/` must return the health JSON, not an HTML 522 page.

`gen.pollinations.ai` edge timeouts also fall back to the legacy
`text.pollinations.ai` endpoint, so community/free chat keeps working when the
authenticated gen endpoint is unreachable.

### `A route with this pattern already exists`

A route can point at only one Worker. Remove the old route from the previous
Worker (`wrangler routes list`, or the Cloudflare dashboard) before deploying:
the provider routes must belong to `puter`, `pollinations`, and `ollama`, and
the catch-all `g4f.space/*` route to `api`.

## Local development

```bash
cd workers
wrangler dev --config wrangler-puter.toml
wrangler dev --config wrangler-pollinations.toml
wrangler dev --config wrangler-ollama.toml
```

The API worker needs at least `MEMBERS_KV` for auth. For a binding-free smoke
test of the provider workers, run `wrangler dev --config <config> --local`.
