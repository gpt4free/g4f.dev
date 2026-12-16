/**
 * Cloudflare Worker for Pollinations AI - OpenAI Compatible API
 * 
 * This worker provides an OpenAI-compatible API endpoint that proxies
 * requests to Pollinations AI services (both text.pollinations.ai and gen.pollinations.ai).
 * 
 * Environment Variables:
 * - POLLINATIONS_API_KEY: Optional API key for Pollinations AI (enables gen.pollinations.ai endpoints for premium features)
 * - RATE_LIMIT_PER_MINUTE: Optional per-IP request cap per 60s window (default 30)
 *
 * GET /v1/models shows only free models when no user API key is supplied
 * (i.e. the server-side default key applies).
 */

// ---------------------------------------------------------------------------
// Basic per-IP rate limiting (fixed window, in-memory)
// ---------------------------------------------------------------------------
// The counter lives in module scope, so on serverless/edge runtimes it is
// per-isolate (best effort) — enough to shed abusive traffic without
// external state. Stale buckets are swept lazily once per window.

const RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT_PER_MINUTE = 30;
const rateLimitBuckets = new Map();
let rateLimitLastSweep = 0;

function sweepRateLimitBuckets(now) {
  if (now - rateLimitLastSweep < RATE_LIMIT_WINDOW_MS) return;
  rateLimitLastSweep = now;
  for (const [key, bucket] of rateLimitBuckets) {
    if (bucket.resetAt <= now) rateLimitBuckets.delete(key);
  }
}

function checkRateLimit(ip, max) {
  const now = Date.now();
  sweepRateLimitBuckets(now);
  let bucket = rateLimitBuckets.get(ip);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateLimitBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  const allowed = bucket.count <= max;
  return {
    allowed,
    limit: max,
    remaining: Math.max(0, max - bucket.count),
    resetAt: bucket.resetAt,
    retryAfter: allowed ? 0 : Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))
  };
}

function getClientIp(request) {
  return (
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-real-ip") ||
    (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown"
  );
}

function rateLimitExceededResponse(result) {
  return new Response(JSON.stringify({
    error: {
      message: `Rate limit exceeded. Retry in ${result.retryAfter}s.`,
      type: "rate_limit_error",
      code: 429
    }
  }), {
    status: 429,
    headers: {
      "Content-Type": "application/json",
      "Retry-After": String(result.retryAfter),
      "X-RateLimit-Limit": String(result.limit),
      "X-RateLimit-Remaining": String(result.remaining),
      "X-RateLimit-Reset": String(Math.ceil(result.resetAt / 1000))
    }
  });
}

function getRateLimitPerMinute(env) {
  const parsed = Number(env?.RATE_LIMIT_PER_MINUTE);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_RATE_LIMIT_PER_MINUTE;
}

const POLLINATIONS_TEXT_API = "https://text.pollinations.ai/openai";
const POLLINATIONS_IMAGE_API = "https://image.pollinations.ai/prompt/{prompt}";
const POLLINATIONS_MODELS_API = "https://gen.pollinations.ai/text/models";
const POLLINATIONS_IMAGE_MODELS_API = "https://gen.pollinations.ai/image/models";
const POLLINATIONS_FREE_MODELS_API = "https://image.pollinations.ai/models";
const POLLINATIONS_ACCOUNT_BALANCE = "https://gen.pollinations.ai/account/balance"
const POLLINATIONS_ACCOUNT_KEYS = "https://gen.pollinations.ai/account/keys";

// The scheduled trigger keeps the shared account key at the minimum pollen
// budget so a leaked/overused default key cannot drain the account. The key
// id and budget can be overridden per deployment; the id below is the key the
// worker is normally deployed with.
const DEFAULT_POLLINATIONS_KEY_ID = "udAgkmDyDv1RhpHWrF2Az9insQWi0Q3X";
const DEFAULT_MIN_POLLEN_BUDGET = 0.00001;

// Statuses that mean the cron cannot update the key right now, rather than
// that the Worker or Pollinations generation APIs are unhealthy. A 409 means
// the key changed while the update was in flight; the next run retries.
const POLLINATIONS_BUDGET_SKIPPED_STATUSES = new Set([401, 403, 404, 409]);

const POLLINATIONS_GEN_TEXT_API = "https://gen.pollinations.ai/v1/chat/completions";
const POLLINATIONS_GEN_API = "https://gen.pollinations.ai";

// Cloudflare edge errors mean the request never reached Pollinations. When the
// authenticated gen endpoint hits one of these, retry through the legacy
// text.pollinations.ai endpoint so community/free traffic keeps working.
function isCloudflareEdgeStatus(status) {
  return [521, 522, 523, 524].includes(status);
}

// Pollinations sometimes reports key problems (budget exhausted, key
// disabled, ...) as a normal 200 chat completion whose assistant content is
// a message telling the user to edit the key. Detect those payloads so they
// can be surfaced as proper errors instead of handing the message to the
// caller as if a model had written it.
const POLLINATIONS_KEY_ERROR_RE =
  /(?:enter\.)?pollinations\.[a-z.]+\/edit-key\b|raise the key budget/i;
// Upper bound for buffering an ambiguous streaming prefix while deciding
// whether it is a key-error message. Regular streams are released as soon
// as their first content delta proves to be normal output.
const KEY_ERROR_STREAM_SCAN_LIMIT = 4096;

const MODEL_ALIASES = {
  "openai": "openai",
  "deepseek": "deepseek",
  "flux": "flux"
};

/**
 * Resolve model aliases
 */
function resolveModel(model) {
  return MODEL_ALIASES[model] || model;
}

/**
 * Resolve a model id or alias to the registry's canonical name. The
 * Pollinations model lists carry `aliases` per entry (e.g. "gpt-5-nano" for
 * "openai"); a request may use any of them. Matching is case-insensitive.
 * Returns the input (after static aliases) when no registry entry matches,
 * so an unknown id is still reported as such by isKnownModel.
 */
async function canonicalModel(model, kinds = ["text", "legacy-text"]) {
  if (!model || typeof model !== "string") return model;
  const resolved = resolveModel(model.trim());
  const lower = resolved.toLowerCase();
  for (const kind of kinds) {
    const registry = await getPricingRegistry(kind);
    for (const entry of registry) {
      if (!entry || typeof entry !== "object" || typeof entry.name !== "string") continue;
      if (entry.name.toLowerCase() === lower) return entry.name;
    }
    for (const entry of registry) {
      if (!entry || typeof entry !== "object" || typeof entry.name !== "string") continue;
      if (Array.isArray(entry.aliases)
        && entry.aliases.some((a) => typeof a === "string" && a.toLowerCase() === lower)) {
        return entry.name;
      }
    }
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Pricing cache
// ---------------------------------------------------------------------------
// Pollinations pricing is published in two registries:
//   - Text/Audio: https://gen.pollinations.ai/text/models
//   - Image/Video: https://gen.pollinations.ai/image/models
// Each entry exposes a `pricing` object whose keys mirror the `x-usage-*`
// headers (promptTextTokens, promptCachedTokens, promptImageTokens,
// completionTextTokens, completionImageTokens, completionVideoSeconds, ...).
// Values are in pollen per single token (or per second, for video). We cache
// the registry for 5 minutes because it is stable but does change occasionally.

const PRICING_CACHE_TTL_MS = 5 * 60 * 1000;
// `free` gets its own slot because the free-models endpoint returns an
// array of plain strings (model names), not pricing objects. Sharing the
// `text` slot would poison the text pricing cache for the TTL window and
// make every subsequent chat completion report `pollen_pricing_available:
// false` even for models that are listed in the text registry.
const pricingCache = {
  text: { fetchedAt: 0, data: [] },
  image: { fetchedAt: 0, data: [] },
  free: { fetchedAt: 0, data: [] },
  "legacy-text": { fetchedAt: 0, data: [] },
};

async function fetchPricingRegistry(url) {
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`Pricing registry fetch failed (${response.status})`);
  }
  return response.json();
}

async function getPricingRegistry(kind) {
  const slot = pricingCache[kind] || pricingCache.text;
  const now = Date.now();
  if (now - slot.fetchedAt < PRICING_CACHE_TTL_MS && slot.data.length) {
    return slot.data;
  }
  const url =
    kind === "image"
      ? POLLINATIONS_IMAGE_MODELS_API
      : kind === "free"
        ? POLLINATIONS_FREE_MODELS_API
          : POLLINATIONS_MODELS_API;
  try {
    const data = await fetchPricingRegistry(url);
    slot.data = Array.isArray(data) ? data : data.data || [];
    slot.fetchedAt = now;
  } catch (err) {
    console.log(`Pollinations ${kind} pricing registry fetch failed:`, err.message);
    // If a previous cache exists keep it; otherwise return empty.
    if (!slot.data.length) {
      slot.data = [];
    }
  }
  return slot.data;
}

function findPricingEntry(registry, modelName) {
  if (!modelName) return null;
  const lower = String(modelName).toLowerCase();
  for (const entry of registry) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.name === modelName) return entry;
    if (Array.isArray(entry.aliases) && entry.aliases.includes(modelName)) {
      return entry;
    }
  }
  // Fallback: case-insensitive name match (community models may keep case).
  for (const entry of registry) {
    if (entry && entry.name && entry.name.toLowerCase() === lower) {
      return entry;
    }
  }
  return null;
}

async function getModelPricing(modelName) {
  // Try image registry first because it covers video models too; fall back to
  // text registry. Both share the same pricing key naming convention.
  for (const kind of ["image", "text"]) {
    const registry = await getPricingRegistry(kind);
    const entry = findPricingEntry(registry, modelName);
    if (entry && entry.pricing) {
      return { pricing: entry.pricing, category: entry.category || kind };
    }
  }
  return null;
}

/**
 * Case-insensitive membership check for a model id in a registry. Handles
 * both object entries (name / id / aliases fields) and plain string arrays.
 */
function registryHasModel(registry, lower) {
  for (const entry of registry) {
    if (typeof entry === "string") {
      if (entry.toLowerCase() === lower) return true;
    } else if (entry && typeof entry === "object") {
      if (typeof entry.name === "string" && entry.name.toLowerCase() === lower) return true;
      if (typeof entry.id === "string" && entry.id.toLowerCase() === lower) return true;
      if (Array.isArray(entry.aliases) && entry.aliases.some((a) => typeof a === "string" && a.toLowerCase() === lower)) return true;
    }
  }
  return false;
}

/**
 * Validate that a model id exists in the current Pollinations model
 * registries. `kinds` selects which registries to consult ("text",
 * "legacy-text", "image", "free"). Fails open (returns true) when none of
 * the selected registries returned any data, so a registry outage never
 * blocks traffic.
 */
async function isKnownModel(modelName, kinds = ["text", "image", "free"]) {
  if (!modelName || typeof modelName !== "string") return true;
  const resolved = resolveModel(modelName);
  const lower = resolved.toLowerCase();
  let anyData = false;
  for (const kind of kinds) {
    const registry = await getPricingRegistry(kind);
    if (!registry.length) continue;
    anyData = true;
    if (registryHasModel(registry, lower)) return true;
  }
  return !anyData;
}

function modelNotFoundResponse(modelName) {
  return new Response(JSON.stringify({
    error: {
      message: `The model \`${modelName}\` does not exist or is not in the current model list.`,
      type: "invalid_request_error",
      code: "model_not_found"
    }
  }), {
    status: 404,
    headers: { "Content-Type": "application/json" }
  });
}

/**
 * True when a registry entry may be used without a caller-supplied API key:
 * not an agent model, not flagged `paid_only`, and priced at zero pollen for
 * the token type that matters for its category.
 */
function isFreeRegistryEntry(entry, kind) {
  if (!entry || typeof entry !== "object" || !entry.name) return false;
  if (entry.agent || entry.paid_only) return false;
  const pricing = entry.pricing || {};
  const cost = kind === "image"
    ? Number(pricing.completionImageTokens) || 0
    : (Number(pricing.promptTextTokens) || 0) + (Number(pricing.completionTextTokens) || 0);
  return cost <= 0;
}

/**
 * Check that a model id can be used without a caller-supplied API key.
 *
 * The legacy anonymous registry (image.pollinations.ai/models) only lists a
 * few image models, so it is a positive signal only — it is not authoritative
 * for text models. The gen registries are the source of truth: an entry is
 * free when it is not an agent model, not flagged `paid_only` and priced at
 * zero pollen.
 *
 * Fails open when no authoritative registry returned data, so a registry
 * outage never blocks traffic.
 */
async function isFreeModel(modelName) {
  const resolved = resolveModel(modelName);

  const legacy = await getPricingRegistry("free");
  if (registryHasModel(legacy, resolved.toLowerCase())) return true;

  let anyData = false;
  for (const kind of ["text", "image"]) {
    const registry = await getPricingRegistry(kind);
    if (!registry.length) continue;
    anyData = true;
    const entry = findPricingEntry(registry, resolved);
    if (entry && isFreeRegistryEntry(entry, kind)) return true;
  }
  return !anyData;
}

function freeModelOnlyResponse(modelName) {
  return new Response(JSON.stringify({
    error: {
      message: `The model \`${modelName}\` is not available without an API key. Only free models are allowed — provide your own key for paid models.`,
      type: "invalid_request_error",
      code: "model_not_found"
    }
  }), {
    status: 404,
    headers: { "Content-Type": "application/json" }
  });
}

/**
 * True when the registry entry for *modelName* is flagged as an agent
 * model (`agent: true`). Agent models are disallowed entirely: they are
 * hidden from listings and rejected on generation endpoints.
 */
async function isAgentModel(modelName, kind = "text") {
  const registry = await getPricingRegistry(kind);
  if (!registry.length) return false;
  const entry = findPricingEntry(registry, resolveModel(modelName));
  return Boolean(entry && entry.agent);
}

function agentModelResponse(modelName) {
  return new Response(JSON.stringify({
    error: {
      message: `The model \`${modelName}\` is not available. Agent models are not supported.`,
      type: "invalid_request_error",
      code: "model_not_found"
    }
  }), {
    status: 404,
    headers: { "Content-Type": "application/json" }
  });
}

/**
 * Extract per-component token counts from `x-usage-*` response headers.
 * Keys mirror Pollinations' header naming (see shared/registry/usage-headers.ts).
 */
function extractUsageFromHeaders(headers) {
  const usage = {};
  if (!headers) return usage;
  for (const [name, value] of headers.entries()) {
    const match = name.match(/^x-usage-(.+)$/i);
    if (!match) continue;
    const key = match[1].replace(/-(\w)/g, (_, c) => c.toUpperCase());
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) continue;
    usage[key] = parsed;
  }
  return usage;
}

/**
 * Read an OpenAI-style `usage` object from an SSE chunk payload and convert
 * it to the same key shape returned by `extractUsageFromHeaders`. Handles
 * Anthropic-style top-level fallbacks (`cached_input_tokens`,
 * `cache_creation_input_tokens`, `reasoning_tokens`) and the OpenAI
 * `prompt_tokens_details` / `completion_tokens_details` sub-objects.
 *
 * The OpenAI spec says `completion_tokens` (and `prompt_tokens`) is the
 * inclusive grand total and the details are subcategories that sum into it.
 * Some providers violate this – notably Grok/xAI exposes reasoning as an
 * additive counter separate from `completion_tokens` (so `total_tokens` is
 * strictly greater than `prompt_tokens + completion_tokens`). We detect
 * that convention from `total_tokens` and only subtract detail counters
 * from their parent when the parent is inclusive. Otherwise the detail is
 * its own billable bucket.
 */
function convertOpenAIUsageToHeadersShape(openaiUsage) {
  const usage = {};
  if (!openaiUsage || typeof openaiUsage !== "object") return usage;

  const promptDetails = openaiUsage.prompt_tokens_details || {};
  const completionDetails = openaiUsage.completion_tokens_details || {};

  const promptText =
    typeof openaiUsage.prompt_tokens === "number" ? openaiUsage.prompt_tokens : 0;
  const completionText =
    typeof openaiUsage.completion_tokens === "number"
      ? openaiUsage.completion_tokens
      : 0;
  const totalText =
    typeof openaiUsage.total_tokens === "number"
      ? openaiUsage.total_tokens
      : promptText + completionText;

  let promptCached =
    numberOrZero(promptDetails.cached_tokens) ||
    numberOrZero(openaiUsage.cache_read_input_tokens) ||
    numberOrZero(openaiUsage.cached_input_tokens);
  let promptCacheWrite =
    numberOrZero(promptDetails.cache_write_tokens) ||
    numberOrZero(openaiUsage.cache_creation_input_tokens);
  const promptAudio = numberOrZero(promptDetails.audio_tokens);
  const promptImage = numberOrZero(promptDetails.image_tokens);
  const promptVideo = numberOrZero(promptDetails.video_tokens);

  const completionAudio = numberOrZero(completionDetails.audio_tokens);
  const completionImage = numberOrZero(completionDetails.image_tokens);
  let completionReasoning =
    numberOrZero(completionDetails.reasoning_tokens) ||
    numberOrZero(openaiUsage.reasoning_tokens);

  const promptDetailTotal = promptCached + promptCacheWrite + promptAudio + promptImage + promptVideo;
  const completionDetailTotal = completionAudio + completionImage + completionReasoning;
  const extra = totalText - (promptText + completionText);

  // Convention detection mirrors `detectUsageConvention` in
  // shared/registry/usage-headers.ts so cost lines up with Pollinations'
  // own billing.
  let promptDetailsAreAdditive = false;
  let completionDetailsAreAdditive = false;
  if (extra <= 0) {
    // Standard OpenAI inclusive accounting: details are subcategories of
    // their parent total. Cap each detail against its parent so we never
    // emit negative text tokens.
    promptDetailsAreAdditive = false;
    completionDetailsAreAdditive = false;
  } else if (extra === promptDetailTotal + completionDetailTotal) {
    promptDetailsAreAdditive = promptDetailTotal > 0;
    completionDetailsAreAdditive = completionDetailTotal > 0;
  } else if (
    completionReasoning > 0 &&
    extra === completionReasoning
  ) {
    // Grok-style additive reasoning.
    completionDetailsAreAdditive = true;
  } else if (extra === promptDetailTotal) {
    promptDetailsAreAdditive = true;
  } else if (extra === completionDetailTotal) {
    completionDetailsAreAdditive = true;
  }

  if (!promptDetailsAreAdditive) {
    promptCached = Math.min(promptCached, promptText);
    promptCacheWrite = Math.min(
      promptCacheWrite,
      Math.max(0, promptText - promptCached),
    );
  }
  if (!completionDetailsAreAdditive) {
    completionReasoning = Math.min(completionReasoning, completionText);
  }

  // promptTextTokens is the billable text component. Under additive
  // accounting the parent total is already the visible-text count so we
  // skip the subtraction and just use `prompt_tokens` directly.
  const promptTextNet = promptDetailsAreAdditive
    ? promptText
    : Math.max(
        0,
        promptText -
          promptCached -
          promptCacheWrite -
          promptAudio -
          promptImage -
          promptVideo,
      );
  const completionTextNet = completionDetailsAreAdditive
    ? completionText
    : Math.max(0, completionText - completionReasoning - completionAudio - completionImage);

  if (promptTextNet > 0) usage.promptTextTokens = promptTextNet;
  if (promptCached > 0) usage.promptCachedTokens = promptCached;
  if (promptCacheWrite > 0) usage.promptCacheWriteTokens = promptCacheWrite;
  if (promptAudio > 0) usage.promptAudioTokens = promptAudio;
  if (promptImage > 0) usage.promptImageTokens = promptImage;
  if (promptVideo > 0) usage.promptVideoTokens = promptVideo;
  if (completionTextNet > 0) usage.completionTextTokens = completionTextNet;
  if (completionReasoning > 0) usage.completionReasoningTokens = completionReasoning;
  if (completionAudio > 0) usage.completionAudioTokens = completionAudio;
  if (completionImage > 0) usage.completionImageTokens = completionImage;

  return usage;
}

function numberOrZero(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Merge two usage objects summing their per-bucket counters. Missing keys are
 * treated as zero. Used to combine header-derived usage with usage captured
 * from the SSE body so we never lose information when both sources are
 * populated.
 */
function mergeUsage(a, b) {
  const merged = {};
  for (const obj of [a || {}, b || {}]) {
    for (const [key, value] of Object.entries(obj)) {
      if (!Number.isFinite(value)) continue;
      merged[key] = (merged[key] || 0) + value;
    }
  }
  return merged;
}

/**
 * Calculate the pollen cost for a model + usage bundle using the registry
 * pricing. Cached/flat-rate pricing is handled by `flatRate` and the special
 * prompt-cached discount. Returns `null` when no pricing is available so the
 * caller can decide whether to skip the header.
 */
function calculatePollenCost(pricing, usage) {
  if (!pricing || !usage) return null;
  // Flat-rate endpoints (e.g. diffusion images, some community models) charge
  // exactly the listed `completionImageTokens` per generated output regardless
  // of token counts.
  if (pricing.flatRate) {
    if (pricing.completionImageTokens && usage.completionImageTokens) {
      return pricing.completionImageTokens * usage.completionImageTokens;
    }
    if (pricing.completionVideoSeconds && usage.completionVideoSeconds) {
      return pricing.completionVideoSeconds * usage.completionVideoSeconds;
    }
    if (pricing.completionTextTokens && usage.completionTextTokens) {
      return pricing.completionTextTokens * usage.completionTextTokens;
    }
  }

  let cost = 0;
  let matchedAny = false;

  // Prompt tokens: cached tokens are discounted by their own rate when present,
  // otherwise they fall back to the standard promptTextTokens rate. Image,
  // audio, cache-write and video prompt variants are summed up explicitly so a
  // multimodal request is billed correctly.
  const promptText = usage.promptTextTokens || 0;
  const promptCached = usage.promptCachedTokens || 0;
  const promptCacheWrite = usage.promptCacheWriteTokens || 0;
  const promptImage = usage.promptImageTokens || 0;
  const promptAudio = usage.promptAudioTokens || 0;
  const promptVideo = usage.promptVideoTokens || 0;

  const billablePromptText = Math.max(0, promptText - promptCached);
  if (billablePromptText && pricing.promptTextTokens) {
    cost += billablePromptText * Number(pricing.promptTextTokens);
    matchedAny = true;
  }
  if (promptCached && pricing.promptCachedTokens) {
    cost += promptCached * Number(pricing.promptCachedTokens);
    matchedAny = true;
  } else if (promptCached && pricing.promptTextTokens) {
    // No explicit cache rate: charge cached tokens at the regular prompt rate
    // as a safe upper bound. Pollinations typically exposes promptCachedTokens
    // so this branch is a fallback for community/legacy entries.
    cost += promptCached * Number(pricing.promptTextTokens);
    matchedAny = true;
  }
  if (promptCacheWrite && pricing.promptCacheWriteTokens) {
    cost += promptCacheWrite * Number(pricing.promptCacheWriteTokens);
    matchedAny = true;
  }
  if (promptImage && pricing.promptImageTokens) {
    cost += promptImage * Number(pricing.promptImageTokens);
    matchedAny = true;
  }
  if (promptAudio && pricing.promptAudioTokens) {
    cost += promptAudio * Number(pricing.promptAudioTokens);
    matchedAny = true;
  }
  if (promptVideo && pricing.promptVideoTokens) {
    cost += promptVideo * Number(pricing.promptVideoTokens);
    matchedAny = true;
  }

  // Completion tokens: split across text/reasoning/audio/image variants.
  const completionText = usage.completionTextTokens || 0;
  const completionReasoning = usage.completionReasoningTokens || 0;
  const completionAudio = usage.completionAudioTokens || 0;
  const completionImage = usage.completionImageTokens || 0;
  const completionVideoSeconds = usage.completionVideoSeconds || 0;
  const completionAudioSeconds = usage.completionAudioSeconds || 0;

  if (completionText && pricing.completionTextTokens) {
    cost += completionText * Number(pricing.completionTextTokens);
    matchedAny = true;
  }
  if (completionReasoning && pricing.completionReasoningTokens) {
    cost += completionReasoning * Number(pricing.completionReasoningTokens);
    matchedAny = true;
  } else if (completionReasoning && pricing.completionTextTokens) {
    cost += completionReasoning * Number(pricing.completionTextTokens);
    matchedAny = true;
  }
  if (completionAudio && pricing.completionAudioTokens) {
    cost += completionAudio * Number(pricing.completionAudioTokens);
    matchedAny = true;
  }
  if (completionImage && pricing.completionImageTokens) {
    cost += completionImage * Number(pricing.completionImageTokens);
    matchedAny = true;
  }
  if (completionVideoSeconds && pricing.completionVideoSeconds) {
    cost += completionVideoSeconds * Number(pricing.completionVideoSeconds);
    matchedAny = true;
  }
  if (completionAudioSeconds && pricing.completionAudioSeconds) {
    cost += completionAudioSeconds * Number(pricing.completionAudioSeconds);
    matchedAny = true;
  }

  return matchedAny ? cost : null;
}

// Keep price headers free of trailing zero-noise such as 0.000000100 or
// 0.000000000. Clients parse these as numbers, so trimming the string is
// purely cosmetic but keeps logs and UI labels readable.
function formatPollenCost(cost) {
  if (!Number.isFinite(cost) || cost <= 0) return "0";
  return String(Number(cost.toFixed(9)));
}

/**
 * Attach pollen cost headers to an outgoing Response by reading the upstream
 * `x-usage-*` headers (or, for streaming responses without those headers,
 * scanning the SSE body for the final `usage` chunk) and consulting the
 * pricing registry. The returned Response always has the original body
 * preserved; for streaming responses the body stream is fully consumed so
 * the cost headers can be attached before forwarding – callers that need
 * true streaming should rely on the upstream `x-usage-*` headers instead.
 */
async function attachPollenCost(response, modelName) {
  if (!response || !response.headers) return response;

  // SSE responses get the cost inlined into the `usage` chunk so streaming
  // clients can read it from the OpenAI-compatible payload without scraping
  // HTTP headers. Non-streaming responses keep the original header-based
  // attachment because there is no streaming chunk to embed into.
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("text/event-stream")) {
    return await injectPollenCostIntoStream(response, modelName);
  }
  return await attachPollenCostToHeaders(response, modelName);
}

/**
 * Attach pollen cost as `x-pollen-*` HTTP response headers. Used for
 * non-streaming (JSON) responses where there is no SSE chunk to inject into.
 */
async function attachPollenCostToHeaders(response, modelName) {
  const usage = extractUsageFromHeaders(response.headers);
  if (!Object.keys(usage).length) return response;

  const resolvedModel = modelName || response.headers.get("x-model-used") || "";

  const pricingEntry = await getModelPricing(resolvedModel);
  if (!pricingEntry || !pricingEntry.pricing) {
    // Still surface the raw usage so clients know the request was metered.
    const newHeaders = new Headers(response.headers);
    newHeaders.set("x-pollen-currency", "pollen");
    newHeaders.set("x-pollen-pricing-available", "false");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: newHeaders,
    });
  }
  const cost = calculatePollenCost(pricingEntry.pricing, usage);
  const newHeaders = new Headers(response.headers);
  newHeaders.set("x-pollen-currency", pricingEntry.pricing.currency || "pollen");
  newHeaders.set("x-pollen-model", resolvedModel);
  newHeaders.set("x-pollen-pricing-available", "true");
  if (cost !== null && Number.isFinite(cost)) {
    newHeaders.set("x-pollen-cost", formatPollenCost(cost));
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}

/**
 * Inject the pollen cost into the OpenAI-compatible SSE payload. The cost is
 * added as `usage.pollen_cost` (plus `usage.pollen_pricing_available` and
 * `usage.pollen_currency`) on the last chunk that already carries a `usage`
 * object. When the upstream never sends a usage chunk we append a new one
 * just before `data: [DONE]` so streaming clients always get the cost in
 * the same place they would read other usage stats.
 *
 * Note: streaming responses buffer the full body so we can compute the cost
 * and rewrite the payload. Pollinations already sends `x-usage-*` headers
 * for streamed responses so callers that prefer the header path can read
 * those instead of waiting for the body – the headers and the injected
 * `pollen_cost` always agree.
 */
async function injectPollenCostIntoStream(response, modelName) {
  if (!response || !response.body) return response;

  const headerUsage = extractUsageFromHeaders(response.headers);
  const resolvedModel = modelName || response.headers.get("x-model-used") || "";

  // Resolve pricing metadata up front so we can inject the cost into usage
  // chunks as they pass through, even when the upstream didn't send
  // `x-usage-*` headers.
  const pricingEntry = await getModelPricing(resolvedModel);
  const pricingAvailable = !!(pricingEntry && pricingEntry.pricing);
  const currency =
    pricingEntry && pricingEntry.pricing
      ? pricingEntry.pricing.currency || "pollen"
      : "pollen";

  // If the upstream already published the canonical usage via headers we
  // know the cost immediately and can stream the body through unmodified,
  // mutating each usage chunk in place as it goes by.
  const immediateUsage = Object.keys(headerUsage).length > 0 ? headerUsage : null;
  let immediateCostFields = null;
  if (immediateUsage) {
    const immediateCost = pricingAvailable
      ? calculatePollenCost(pricingEntry.pricing, immediateUsage)
      : null;
    immediateCostFields = {
      pollen_cost:
        immediateCost !== null && Number.isFinite(immediateCost)
          ? Number(immediateCost.toFixed(9))
          : null,
      pollen_pricing_available: pricingAvailable,
      pollen_currency: currency,
    };
  }

  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const newlineCode = "\n".charCodeAt(0);

  if (immediateCostFields) {
    // Fast path: header usage already gives us the cost, so we can stream
    // chunks straight through and rewrite usage chunks inline.
    let pending = "";
    const reader = response.body.getReader();
    const fields = immediateCostFields;
    const out = new ReadableStream({
      async pull(controller) {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              if (pending.length) {
                controller.enqueue(encoder.encode(pending));
                pending = "";
              }
              controller.close();
              return;
            }
            const text = pending + decoder.decode(value, { stream: true });
            let lastSplit = -1;
            for (let i = 0; i < text.length; i++) {
              if (text.charCodeAt(i) === newlineCode) lastSplit = i;
            }
            if (lastSplit === -1) {
              pending = text;
              continue;
            }
            const outText = text.slice(0, lastSplit + 1);
            pending = text.slice(lastSplit + 1);
            controller.enqueue(encoder.encode(rewriteLines(outText, fields)));
          }
        } catch (err) {
          console.log("injectPollenCostIntoStream: read failed:", err.message);
          controller.error(err);
        }
      },
      cancel(reason) {
        try { reader.cancel(reason); } catch {}
      },
    });
    return wrapStreamResponse(response, out, immediateCostFields, resolvedModel, pricingAvailable);
  }

  // Header-less streaming path: we don't know the cost until the upstream
  // emits a usage chunk. We pipe non-usage chunks straight through as they
  // arrive while buffering usage chunks. Once the first usage chunk
  // surfaces we compute the cost, flush the buffered usage chunks with the
  // cost injected, and continue forwarding the rest of the stream in real
  // time.
  const reader = response.body.getReader();
  const state = {
    pending: "",
    capturedUsage: {},
    costFields: null,
  };
  const usageBuffer = [];

  const out = new ReadableStream({
    async pull(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            // Flush remaining usage buffer and any trailing partial line.
            const tail = state.pending;
            state.pending = "";
            for (const raw of usageBuffer) {
              controller.enqueue(encoder.encode(raw));
            }
            usageBuffer.length = 0;
            if (tail) controller.enqueue(encoder.encode(tail));
            controller.close();
            return;
          }
          const text = state.pending + decoder.decode(value, { stream: true });
          let lastSplit = -1;
          for (let i = 0; i < text.length; i++) {
            if (text.charCodeAt(i) === newlineCode) lastSplit = i;
          }
          if (lastSplit === -1) {
            state.pending = text;
            continue;
          }
          const outText = text.slice(0, lastSplit + 1);
          state.pending = text.slice(lastSplit + 1);

          // Walk the lines: forward non-usage lines immediately, buffer
          // usage lines so we can rewrite them once the cost is known.
          const parts = outText.split("\n");
          let passThrough = "";
          for (let i = 0; i < parts.length; i++) {
            const part = parts[i];
            const isLast = i === parts.length - 1;
            const lineText = part + (isLast ? "" : "\n");
            const lineInfo = parseSSELine(part);
            if (lineInfo && lineInfo.usage) {
              if (state.costFields) {
                const rewritten = rewriteLine(part, state.costFields);
                if (rewritten !== null) {
                  controller.enqueue(encoder.encode(rewritten + "\n"));
                } else {
                  controller.enqueue(encoder.encode(lineText));
                }
              } else {
                usageBuffer.push(lineText);
                state.capturedUsage = mergeUsage(
                  state.capturedUsage,
                  lineInfo.usage,
                );
                if (!state.costFields && Object.keys(state.capturedUsage).length) {
                  const cost = pricingAvailable
                    ? calculatePollenCost(pricingEntry.pricing, state.capturedUsage)
                    : null;
                  state.costFields = {
                    pollen_cost:
                      cost !== null && Number.isFinite(cost)
                        ? Number(cost.toFixed(9))
                        : null,
                    pollen_pricing_available: pricingAvailable,
                    pollen_currency: currency,
                  };
                  // Now that we know the cost, flush every buffered usage
                  // chunk in order with the cost injected.
                  for (const bufferedRaw of usageBuffer) {
                    const bufferedInfo = parseSSELine(bufferedRaw.replace(/\n$/, ""));
                    if (bufferedInfo && bufferedInfo.usage) {
                      const rewritten = rewriteLine(
                        bufferedRaw.replace(/\n$/, ""),
                        state.costFields,
                      );
                      controller.enqueue(
                        encoder.encode((rewritten !== null ? rewritten : bufferedRaw.replace(/\n$/, "")) + "\n"),
                      );
                    } else {
                      controller.enqueue(encoder.encode(bufferedRaw));
                    }
                  }
                  usageBuffer.length = 0;
                }
              }
            } else if (lineText.length > 0) {
              passThrough += lineText;
            }
          }
          if (passThrough.length) controller.enqueue(encoder.encode(passThrough));
        }
      } catch (err) {
        console.log("injectPollenCostIntoStream: read failed:", err.message);
        controller.error(err);
      }
    },
    cancel(reason) {
      try { reader.cancel(reason); } catch {}
    },
  });

  return wrapStreamResponse(response, out, null, resolvedModel, pricingAvailable);
}

/**
 * Rewrite every `data: ...` line that already carries a `usage` object in a
 * chunk of SSE text. The cost fields are merged into the existing usage so
 * upstream token counts are preserved.
 */
function rewriteLines(text, costFields) {
  const parts = text.split("\n");
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const isLast = i === parts.length - 1;
    if (!isLast) {
      const rewritten = rewriteLine(part, costFields);
      out += (rewritten !== null ? rewritten : part) + "\n";
    } else {
      // Trailing partial line – keep it untouched; the next chunk will
      // combine with it.
      out += part;
    }
  }
  return out;
}

/**
 * Rewrite a single SSE line so that any `usage` object it carries gains the
 * pollen cost fields. Returns the new line text, or `null` if the line
 * doesn't carry a usage object or could not be parsed.
 */
function rewriteLine(line, costFields) {
  if (!line.startsWith("data:")) return null;
  const payload = line.slice(5).trim();
  if (!payload || payload === "[DONE]") return null;
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  if (!parsed.usage || typeof parsed.usage !== "object") return null;
  parsed.usage = { ...parsed.usage, ...costFields };
  return "data: " + JSON.stringify(parsed);
}

/**
 * Parse a single SSE line and return its `{ parsed, usage }` shape if it
 * carries a JSON payload with a `usage` object. Returns `null` for non-data
 * lines, [DONE] sentinels, and unparseable payloads.
 */
function parseSSELine(line) {
  if (!line.startsWith("data:")) return null;
  const payload = line.slice(5).trim();
  if (!payload || payload === "[DONE]") return null;
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  if (!parsed.usage || typeof parsed.usage !== "object") return null;
  return { parsed, usage: convertOpenAIUsageToHeadersShape(parsed.usage) };
}

/**
 * Build the final Response wrapping the transformed stream, with pollen cost
 * headers attached when we have them.
 */
function wrapStreamResponse(originalResponse, body, costFields, resolvedModel, pricingAvailable) {
  const newHeaders = new Headers(originalResponse.headers);
  if (costFields) {
    newHeaders.set("x-pollen-currency", costFields.pollen_currency);
    newHeaders.set(
      "x-pollen-pricing-available",
      costFields.pollen_pricing_available ? "true" : "false",
    );
    if (resolvedModel) newHeaders.set("x-pollen-model", resolvedModel);
    if (costFields.pollen_cost !== null && Number.isFinite(costFields.pollen_cost)) {
      newHeaders.set("x-pollen-cost", formatPollenCost(costFields.pollen_cost));
    }
  } else if (pricingAvailable !== undefined) {
    newHeaders.set(
      "x-pollen-pricing-available",
      pricingAvailable ? "true" : "false",
    );
  }
  return new Response(body, {
    status: originalResponse.status,
    statusText: originalResponse.statusText,
    headers: newHeaders,
  });
}

/**
 * Handle GET /v1/models - List available models
 */
async function handleListModels(request, env, mode) {
  const models = [];

  // "auto" first: best free model, resolved at chat time
  models.push({
    id: "auto",
    object: "model",
    created: 0,
    owned_by: "pollinations"
  });

  
  // Extract API key if provided
  const authHeader = request.headers.get("Authorization");
  let providerKey;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const tokens = authHeader.substring(7).split(/\s+/);
    providerKey = tokens.find(t => t && !t.startsWith('g4f_'));
  }

  // Without a user-supplied key the server-side default key applies —
  // only free models are exposed in the listing.
  const freeOnly = !providerKey;
  if (freeOnly && mode !== "free") {
    mode = "free";
  }

  if (providerKey && ["free", "community"].includes(mode)) {
    const balance = await fetch(POLLINATIONS_ACCOUNT_BALANCE, {
      headers: {"Authorization": `Bearer ${providerKey}`}
    }).then(r=>r.json()).then(r=>r.balance).catch(e=>0);
    if (balance <= 1) {
      mode = "free";
    } else if (mode == "free") {
      mode = null;
    }
  }

  try {
    // Fetch text models
    const textResponse = await fetch(POLLINATIONS_MODELS_API);
    if (textResponse.ok) {
      const textData = await textResponse.json();
      const textModels = textData.data || textData || [];
      for (const model of textModels) {
        // Agent models are removed from all listings.
        if (model.agent) {
          continue;
        }
        if (["free", "community"].includes(mode) && model.paid_only) {
          continue;
        }
        const pollen_cost = (model.pricing.promptTextTokens || model.pricing.completionTextTokens || 0) * 1e6;
        if (mode == "free" && pollen_cost > 0) {
          continue;
        }
        if (mode == "community" && pollen_cost >= 0.25) {
          continue;
        }
        models.push({
          id: model.name,
          object: "model",
          created: 0,
          owned_by: "pollinations",
          pollen_cost: pollen_cost,
          ...model
        });
      }
    }

    // Fetch free models
    const freeResponse = await getPricingRegistry("free");
    if (freeResponse.length > 0) {
      for (const model of freeResponse) {
        models.push({
          id: model,
          object: "model",
          created: 0,
          owned_by: "pollinations",
          free: true,
          image: true,
          title: model.toUpperCase()
        });
      }
    }

    // Fetch image models
    const imageResponse = await fetch(POLLINATIONS_IMAGE_MODELS_API);
    if (imageResponse.ok) {
      const imageData = await imageResponse.json();
      for (const model of imageData) {
        // Agent models are removed from all listings.
        if (model.agent) {
          continue;
        }
        if (["free", "community"].includes(mode) && model.paid_only) {
          continue;
        }
        let pollen_cost = model.pricing?.completionImageTokens;
        if ("promptTextTokens" in model.pricing) {
          pollen_cost = pollen_cost * 1000;
        } else {
          pollen_cost = pollen_cost;
        }
        if (mode == "free" && pollen_cost > 0) {
          continue;
        }
        if (mode == "community" && pollen_cost > 0.02) {
          continue;
        }
        const isVideo = model.output_modalities && model.output_modalities.includes('video');
        models.push({
          id: model.name,
          object: "model",
          created: 0,
          owned_by: "pollinations",
          pollen_cost: pollen_cost,
          image: !isVideo,
          video: isVideo,
          ...model
        });
      }
    }
  } catch (e) {
    console.log("Pollinations models fetch failed:", e.message);
  }

  //models.sort((a, b) => b.added_date - a.added_date);

  // Anonymous responses are identical for every visitor (free-only listing),
  // so they are safe to cache at the CDN edge. Responses computed for a
  // specific key (balance check, paid models) must never be shared. Note
  // that Vercel bypasses its CDN cache for any request carrying an
  // Authorization header regardless, so keyed clients always get fresh data.
  const cacheControl = providerKey
    ? "private, no-store"
    : "public, max-age=0, s-maxage=300, stale-while-revalidate=600";

  return new Response(JSON.stringify({
    object: "list",
    data: models
  }), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": cacheControl
    }
  });
}

/**
 * Handle GET /image/models - List available image models
 */
async function handlePath(dir, path, request, env) {

  const response = await fetch(`https://gen.pollinations.ai/${dir}/${path}`, request)
  // Pass the upstream response through with CDN cache headers attached so
  // repeated GETs (e.g. /account/balance) can be served from the edge cache
  // instead of re-running the function. Only successful responses are
  // cached; errors stay uncacheable.
  const headers = new Headers(response.headers);
  if (response.ok) {
    headers.set("Cache-Control", "public, max-age=0, s-maxage=60, stale-while-revalidate=300");
  } else {
    headers.set("Cache-Control", "no-store");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

/**
 * Handle GET /quota - account balance proxy. When the caller supplies no
 * API key of their own, the worker's default key is used so anonymous
 * clients can still read the shared account's remaining balance instead
 * of getting a 401 from upstream.
 */
async function handleQuota(request, env) {
  const authHeader = request.headers.get("Authorization");
  let providerKey;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const tokens = authHeader.substring(7).split(/\s+/);
    providerKey = tokens.find(t => t && !t.startsWith("g4f_"));
  }
  const key = providerKey || env.POLLINATIONS_API_KEY;
  if (key) {
    return await fetch(POLLINATIONS_ACCOUNT_BALANCE, {
      headers: { "Authorization": `Bearer ${key}` }
    });
  }
  return await fetch(POLLINATIONS_ACCOUNT_BALANCE, request);
}

/**
 * Generic authenticated proxy for the remaining `/v1/*` generation endpoints
 * on gen.pollinations.ai that don't need custom handling:
 *   - POST /v1/embeddings
 *   - POST /v1/audio/speech
 *   - POST /v1/audio/transcriptions
 *   - GET  /v1/models/status
 * The Authorization header is forwarded as-is so callers can use their own
 * Pollinations key (`sk_`/`pk_`); when absent the worker's default key is
 * used. WebSocket upgrade requests (`/v1/realtime`) are also passed through
 * untouched so realtime sessions work end-to-end.
 */
async function handleGenProxy(request, env, pathname = null) {
  const url = new URL(request.url);
  const upstreamPath = pathname || url.pathname;
  const upstreamUrl = POLLINATIONS_GEN_API + upstreamPath + url.search;

  const headers = new Headers(request.headers);
  headers.delete("host");
  if (!headers.has("Authorization") && env.POLLINATIONS_API_KEY) {
    headers.set("Authorization", `Bearer ${env.POLLINATIONS_API_KEY}`);
  } else if (headers.get("Authorization") && headers.get("Authorization").startsWith("Bearer g4f_") && env.POLLINATIONS_API_KEY) {
    headers.set("Authorization", `Bearer ${env.POLLINATIONS_API_KEY}`);
  }

  if (request.headers.get("Upgrade") === "websocket") {
    return fetch(upstreamUrl, request);
  }

  const response = await fetch(upstreamUrl, {
    method: request.method,
    headers: headers,
    body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
  });
  return new Response(response.body, response);
}

/**
 * Return up to *limit* best available free text model names (zero pollen
 * cost, non-agent, non-paid), sorted by upstream health success rate.
 */
async function getBestFreeTextModels(limit = 4) {
  const registry = await getPricingRegistry("text");
  const candidates = [];
  for (const entry of registry) {
    if (entry.category === "decision") continue;
    if (entry.aliases && Array.isArray(entry.aliases)) {
      if (entry.aliases.includes("qwen-safety")) {
        continue;
      }
    }
    if (!isFreeRegistryEntry(entry, "text")) continue;
    const health = entry.health || {};
    candidates.push({ name: entry.name, score: Number(health.success_rate) || 0 });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, limit).map((c) => c.name);
}

/**
 * Auto/default model candidates: best free models when a key is available
 * (gen endpoint), otherwise the anonymous legacy endpoint models
 * ("openai-fast", then omit the model so upstream picks its default).
 */
async function getAutoModelCandidates(apiKey, limit = 4) {
  if (apiKey) {
    const models = await getBestFreeTextModels(limit);
    if (models.length) return models;
  }
  return ["openai-fast", ""];
}

/**
 * True when a text payload is one of Pollinations' "edit your key" notices.
 * These are delivered with HTTP 200 and an assistant message pointing at
 * `enter.pollinations.ai/edit-key` (for example when the key budget is
 * exhausted), so they must not be treated as a model answer.
 */
function isPollinationsKeyErrorText(text) {
  return typeof text === "string" && POLLINATIONS_KEY_ERROR_RE.test(text);
}

/**
 * Collect assistant content from a non-streaming chat completion payload.
 */
function getChatCompletionContent(data) {
  if (!data || !Array.isArray(data.choices)) return "";
  return data.choices
    .map((choice) => choice && choice.message && choice.message.content)
    .filter((content) => typeof content === "string")
    .join("\n");
}

/**
 * Return the key-error message contained in a chat completion payload, or
 * `null` when the payload looks like a normal model response.
 */
function findPollinationsKeyError(data) {
  if (!data || typeof data !== "object") return null;
  const content = getChatCompletionContent(data);
  if (isPollinationsKeyErrorText(content)) return content;
  if (data.error) {
    const message =
      typeof data.error === "string" ? data.error : data.error.message;
    if (isPollinationsKeyErrorText(message)) return message;
  }
  return null;
}

function pollinationsKeyErrorResponse(message) {
  return new Response(JSON.stringify({
    error: {
      message: message || "The Pollinations API key cannot be used for this request. Please update the key and try again.",
      type: "insufficient_quota",
      code: "insufficient_quota"
    }
  }), {
    status: 402,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    }
  });
}

/**
 * True when *text* still might become a key-error notice. Used while
 * streaming so an error message split over multiple SSE chunks is buffered
 * until the marker appears, while ordinary output is released immediately.
 */
function couldBePollinationsKeyErrorPrefix(text) {
  if (typeof text !== "string") return false;
  if (isPollinationsKeyErrorText(text)) return true;
  const value = text.trimStart().toLowerCase();
  const prefixes = [
    "the api key",
    "api key",
    "invalid api key",
    "this api key",
    "your api key",
    "pollinations",
    "key"
  ];
  return prefixes.some(
    (prefix) => prefix.startsWith(value) || value.startsWith(prefix)
  );
}

/**
 * Inspect an SSE chat completion stream for a key-error notice before the
 * response is handed to the client. Only the first assistant content is
 * examined (plus any suspicious prefix split across chunks); normal streams
 * are replayed through the returned Response without losing data.
 *
 * Returns `{ keyError }` when the upstream sent an edit-key notice, or
 * `{ response }` with a replayable stream otherwise.
 */
async function guardStreamAgainstKeyErrors(response) {
  if (!response || !response.body) return { response };

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let scanned = "";

  const replay = () => {
    const body = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
      },
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (err) {
          controller.error(err);
        }
      },
      cancel(reason) {
        try { reader.cancel(reason); } catch {}
      }
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    });
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return { response: replay() };

      chunks.push(value);
      scanned += decoder.decode(value, { stream: true });

      let content = "";
      let sawContent = false;
      let sawFinish = false;
      for (const line of scanned.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === "[DONE]") {
          sawFinish = true;
          continue;
        }
        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== "object") continue;
        if (parsed.error) {
          const message =
            typeof parsed.error === "string" ? parsed.error : parsed.error.message;
          if (isPollinationsKeyErrorText(message)) return { keyError: message };
        }
        const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
        for (const choice of choices) {
          if (choice && choice.finish_reason) sawFinish = true;
          const deltaContent = choice && choice.delta && choice.delta.content;
          if (typeof deltaContent === "string" && deltaContent.length) {
            content += deltaContent;
            sawContent = true;
          }
          const messageContent = choice && choice.message && choice.message.content;
          if (typeof messageContent === "string" && messageContent.length) {
            content += messageContent;
            sawContent = true;
          }
        }
      }

      if (isPollinationsKeyErrorText(content)) {
        try { await reader.cancel(); } catch {}
        return { keyError: content };
      }

      if (sawFinish) return { response: replay() };
      if (
        sawContent &&
        (!couldBePollinationsKeyErrorPrefix(content) ||
          content.length >= KEY_ERROR_STREAM_SCAN_LIMIT)
      ) {
        return { response: replay() };
      }
      if (scanned.length >= KEY_ERROR_STREAM_SCAN_LIMIT) {
        return { response: replay() };
      }
    }
  } catch (err) {
    console.log("guardStreamAgainstKeyErrors: read failed:", err.message);
    // Replay whatever was read so a transient read error does not hide the
    // upstream stream from the client.
    return { response: replay() };
  }
}

/**
 * A chat response is usable when it contains non-empty assistant content
 * and is not a bare "User Safety: safe" moderation stub. Blocked prompts
 * on the legacy endpoint return an empty object `{}` — also treated as
 * a failure so the next model can be tried.
 */
function isValidChatResponse(data) {
  if (!data || typeof data !== "object" || data.error) return false;
  const choices = data.choices;
  if (!Array.isArray(choices) || choices.length === 0) return false;
  const message = choices[0] && choices[0].message;
  const content = message && message.content;
  if (typeof content !== "string" || !content.trim()) return false;
  if (/^user\s*safety\s*:\s*safe\s*$/i.test(content.trim())) return false;
  return true;
}

/**
 * Handle POST /v1/chat/completions - Chat completion
 *
 * Auto/default model: a missing, "auto" or "default" model selects the
 * best available free model (highest health success rate). Failed attempts
 * (upstream error, empty content or "User Safety: safe" stub) are retried
 * with up to 3 other models before the last response is returned.
 */
async function handleChatCompletion(request, env, ctx, mode = null) {
  const body = await request.json();

  // Extract API key if provided
  const authHeader = request.headers.get("Authorization");
  let apiKey = env.POLLINATIONS_API_KEY;
  let providerKey;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const tokens = authHeader.substring(7).split(/\s+/);
    providerKey = tokens.find(t => t && !t.startsWith('g4f_'));
    if (providerKey) {
      apiKey = providerKey;
    }
  }

  const requestedModel = typeof body.model === "string" ? body.model.trim() : "";
  const isAuto = !requestedModel || ["auto", "default"].includes(requestedModel.toLowerCase());
  // Accept any alias from the model list; check and send the canonical name.
  const rawModel = isAuto ? requestedModel : await canonicalModel(requestedModel, ["text", "legacy-text"]);

  if (!isAuto) {
    // Reject model ids that are not in the current Pollinations model list
    // (text + legacy text + free registries; fails open on registry outages).
    if (!(await isKnownModel(rawModel, ["text", "legacy-text", "free"]))) {
      return modelNotFoundResponse(rawModel);
    }


    // Agent models are disallowed entirely (even with a user key).
    if (await isAgentModel(rawModel, "text")) {
      return agentModelResponse(rawModel);
    }


    // With the server-side default key, only free models are allowed.
    if (!providerKey && !(await isFreeModel(rawModel))) {
      return freeModelOnlyResponse(rawModel);
    }
  }

  const useGen = !!apiKey;
  const textApiUrl = useGen ? POLLINATIONS_GEN_TEXT_API : POLLINATIONS_TEXT_API;

  // Candidate models: the requested model (or best free models in auto
  // mode) plus up to 3 fallbacks for retries.
  const MAX_MODELS = 4;
  let candidates;
  if (isAuto) {
    candidates = await getAutoModelCandidates(apiKey, MAX_MODELS);
  } else {
    const resolved = resolveModel(rawModel);
    const fallbacks = (await getAutoModelCandidates(apiKey, MAX_MODELS))
      .filter((m) => m && m !== resolved);
    candidates = [resolved, ...fallbacks].slice(0, MAX_MODELS);
  }

  const headers = {
    "Content-Type": "application/json"
  };
  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }

  const streaming = body.stream === true;
  let lastResponse = null;

  for (const candidate of candidates) {
    const requestBody = { ...body };
    if (candidate) {
      requestBody.model = candidate;
    } else {
      delete requestBody.model;
    }

    let response;
    try {
      response = await fetch(textApiUrl, {
        method: "POST",
        headers: headers,
        body: JSON.stringify(requestBody)
      });
    } catch (e) {
      if (textApiUrl === POLLINATIONS_GEN_TEXT_API) {
        try {
          response = await fetch(POLLINATIONS_TEXT_API, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(requestBody)
          });
        } catch (retryError) {
          lastResponse = null;
          continue;
        }
      } else {
        lastResponse = null;
        continue;
      }
    }

    // gen.pollinations.ai can time out at the Cloudflare edge (521/522/523/
    // 524). Retry the same request against the legacy text endpoint instead of
    // returning the edge error for every candidate.
    if (!response.ok && textApiUrl === POLLINATIONS_GEN_TEXT_API && isCloudflareEdgeStatus(response.status)) {
      try {
        response = await fetch(POLLINATIONS_TEXT_API, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(requestBody)
        });
      } catch (e) {
        lastResponse = response;
        continue;
      }
    }

    if (!response.ok) {
      // Auth/credit errors won't improve with another model — return as-is.
      if ([401, 402, 403].includes(response.status)) {
        return new Response(response.body, {
          status: response.status,
          headers: { "Content-Type": "application/json" }
        });
      }
      lastResponse = response;
      continue;
    }

    // Pollinations attaches `x-usage-*` headers to the final response. For
    // streaming responses (`stream: true`) the headers are sent on the SSE
    // "trailer" – we need to copy them into a new Response before the body
    // stream is consumed by the client. Key errors also arrive as HTTP 200
    // SSE, so inspect the first content delta before releasing the stream.
    const contentType = response.headers.get("content-type") || "";
    if (streaming || contentType.includes("text/event-stream")) {
      const guarded = await guardStreamAgainstKeyErrors(response);
      if (guarded.keyError) {
        return pollinationsKeyErrorResponse(guarded.keyError);
      }
      if (!providerKey) {
        return guarded.response;
      }
      return await attachPollenCost(guarded.response, candidate);
    }

    let data;
    try {
      data = await response.json();
    } catch (e) {
      lastResponse = response;
      continue;
    }

    // A key problem (e.g. exhausted budget) is reported as a normal 200
    // completion by upstream. It will not improve with another model, so
    // surface it as an error immediately instead of retrying or returning
    // the notice as assistant content.
    const keyError = findPollinationsKeyError(data);
    if (keyError) {
      return pollinationsKeyErrorResponse(keyError);
    }

    if (isValidChatResponse(data)) {
      // Re-create the response so the cost headers can be attached while
      // preserving the upstream `x-usage-*` headers.
      const okResponse = new Response(JSON.stringify(data), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers
      });
      return await attachPollenCost(okResponse, candidate);
    }
    lastResponse = new Response(JSON.stringify(data), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    });
  }

  if (lastResponse) {
    if (isCloudflareEdgeStatus(lastResponse.status)) {
      return new Response(JSON.stringify({
        error: {
          message: `Pollinations upstream did not respond (Cloudflare ${lastResponse.status}). The legacy text.pollinations.ai fallback also failed; please retry.`,
          type: "upstream_unreachable",
          upstream_status: lastResponse.status,
          retry_after: 10
        }
      }), {
        status: 504,
        headers: { "Content-Type": "application/json", "Retry-After": "10" }
      });
    }
    return lastResponse;
  }
  return new Response(JSON.stringify({
    error: { message: "All model attempts failed", type: "api_error", code: 502 }
  }), { status: 502, headers: { "Content-Type": "application/json" } });
}

/**
 * Handle POST /v1/images/generations - Image generation
 *
 * Uses the OpenAI-compatible `/v1/images/generations` endpoint on
 * gen.pollinations.ai when an API key is present (returns b64_json / url),
 * otherwise falls back to the legacy `image.pollinations.ai/prompt/{prompt}`
 * GET endpoint for unauthenticated URL-based generation.
 */
async function handleImageGeneration(request, env, ctx) {
  const body = await request.json();
  const prompt = body.prompt;
  delete body.prompt;
  const size = body.size;
  delete body.size;
  const response_format = body.response_format || "url";
  delete body.response_format;

  // Accept any alias from the model list; check and send the canonical name.
  if (typeof body.model === "string" && body.model.trim()) {
    body.model = await canonicalModel(body.model, ["image"]);
  }

  // Reject model ids that are not in the current Pollinations model list
  // (image + free registries; fails open on registry outages).
  if (body.model && !(await isKnownModel(body.model, ["image", "free"]))) {
    return modelNotFoundResponse(body.model);
  }

  // Agent models are disallowed entirely (even with a user key).
  if (body.model && (await isAgentModel(body.model, "image"))) {
    return agentModelResponse(body.model);
  }

  // Extract API key if provided
  const authHeader = request.headers.get("Authorization");
  let apiKey = env.POLLINATIONS_API_KEY;
  let providerKey;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const tokens = authHeader.substring(7).split(/\s+/);
    providerKey = tokens.find(t => t && !t.startsWith('g4f_'));
    if (providerKey) {
      apiKey = providerKey;
    }
  }

  // With the server-side default key, only free models are allowed.
  if (!providerKey && body.model && !(await isFreeModel(body.model))) {
    return freeModelOnlyResponse(body.model);
  }

  if (!prompt) {
    return new Response(JSON.stringify({
      error: {
        message: "Prompt is required",
        type: "invalid_request_error",
        code: 400
      }
    }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }

  const freeResponse = await getPricingRegistry("free");

  // Authenticated path: use the OpenAI-compatible endpoint on gen.pollinations.ai
  if (apiKey && body.model && !freeResponse.includes(body.model)) {
    const requestBody = {
      ...body,
      prompt: prompt,
      response_format: response_format,
    };
    if (size) requestBody.size = size;

    const headers = {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    };

    const response = await fetch(POLLINATIONS_GEN_API + "/v1/images/generations", {
      method: "POST",
      headers: headers,
      body: JSON.stringify(requestBody)
    });

    if (!response.ok) {
      return new Response(response.body, {
        status: response.status,
        headers: { "Content-Type": "application/json" }
      });
    }

    // Capture upstream usage headers before consuming the body so we can
    // compute and surface the pollen cost on the synthesized JSON response.
    const upstreamUsage = extractUsageFromHeaders(response.headers);
    const pricingEntry = await getModelPricing(body.model);

    const newResponse = new Response(response.body, response);
    newResponse.headers.set("Content-Type", "application/json");

    // Attach pollen cost metadata when we have upstream usage data.
    if (Object.keys(upstreamUsage).length) {
      if (pricingEntry && pricingEntry.pricing) {
        const cost = calculatePollenCost(pricingEntry.pricing, upstreamUsage);
        newResponse.headers.set("x-pollen-currency", pricingEntry.pricing.currency || "pollen");
        newResponse.headers.set("x-pollen-model", body.model || "");
        newResponse.headers.set("x-pollen-pricing-available", "true");
        if (cost !== null && Number.isFinite(cost)) {
          newResponse.headers.set("x-pollen-cost", formatPollenCost(cost));
        }
      } else {
        newResponse.headers.set("x-pollen-currency", "pollen");
        newResponse.headers.set("x-pollen-pricing-available", "false");
      }
    }
    return newResponse;
  }

  // Unauthenticated fallback: legacy image.pollinations.ai GET endpoint
  const imageApiUrl = POLLINATIONS_IMAGE_API;
  let imageUrl = imageApiUrl.replace('{prompt}', encodeURIComponent(prompt));
  const params = new URLSearchParams();
  if (size) {
    const [width, height] = size.split('x').map(Number);
    params.append('width', width);
    params.append('height', height);
  }
  params.append('nologo', 'true');
  params.append('seed', '10352102');
  for (const [key, value] of Object.entries(body)) {
    params.append(key, String(value));
  }

  imageUrl += '?' + params.toString();

  try {
    const response = await fetch(imageUrl);
    if (!response.ok || response.headers.get("x-error-type")) {
      throw new Error(`Image generation failed: ${response.headers.get("x-error-type") || response.status}`);
    }

    const imageBlob = await response.blob();
    const base64 = await blobToBase64(imageBlob);
    const contentType = response.headers.get('Content-Type');
    const newResponse = new Response(JSON.stringify({
      created: Math.floor(Date.now() / 1000),
      data: [{
        url: `data:${contentType};base64,${base64.split(',')[1]}`
      }]
    }), response);
    newResponse.headers.set("Content-Type", "application/json");
    return newResponse;
  } catch (error) {
    return new Response(JSON.stringify({
      error: {
        message: error.message,
        type: "api_error",
        code: 500
      }
    }), {
      status: 500,
      headers: { "Content-Type": "application/json" }
    });
  }
}

/**
 * Handle CORS preflight requests
 */
function handleOptions() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization"
    }
  });
}

/**
 * Add CORS headers to response
 */
function addCorsHeaders(response) {
  const newHeaders = new Headers(response.headers);
  newHeaders.set("Access-Control-Allow-Origin", "*");
  newHeaders.delete("Access-Control-Allow-Credentials");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders
  });
}

/**
 * Strip the /api/pollinations mount prefix used when this worker is served
 * from g4f.space instead of its dedicated pollinations.g4f.space subdomain.
 */
function stripMountPrefix(pathname) {
  const prefix = "/api/pollinations";
  if (pathname === prefix) return "/";
  if (pathname.startsWith(prefix + "/")) return pathname.slice(prefix.length);
  return pathname;
}

function getMinPollenBudget(env) {
  const parsed = Number(env?.POLLINATIONS_MIN_POLLEN_BUDGET);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : DEFAULT_MIN_POLLEN_BUDGET;
}

/**
 * Credential used by the budget cron.
 *
 * Pollinations API keys only have the account permissions granted to them,
 * and a key cannot edit itself. The cron therefore prefers a separate
 * `POLLINATIONS_ACCOUNT_KEY` secret with the `account:keys` permission. The
 * older `POLLINATIONS_API_KEY` name is kept as a compatibility fallback, and
 * `POLLINATIONS_SESSION_TOKEN` only works while the short-lived dashboard
 * session is valid.
 */
function getPollinationsBudgetToken(env) {
  return env?.POLLINATIONS_ACCOUNT_KEY ||
    env?.POLLINATIONS_API_KEY ||
    env?.POLLINATIONS_SESSION_TOKEN ||
    "";
}

/**
 * Set the shared Pollinations key's pollen budget to its minimum value.
 *
 * Pollinations key management uses the account API:
 *   PATCH https://gen.pollinations.ai/account/keys/<key-id>
 *   Authorization: Bearer <secret key with account:keys>
 *   {"pollenBudget": 0.00001}
 *
 * The credential must belong to a different key than `POLLINATIONS_KEY_ID`.
 * Missing, expired, or under-scoped credentials are reported as a skipped
 * update instead of failing the whole scheduled invocation.
 */
async function updatePollinationsKeyBudget(env) {
  const keyId = env?.POLLINATIONS_KEY_ID || DEFAULT_POLLINATIONS_KEY_ID;
  const token = getPollinationsBudgetToken(env);
  const pollenBudget = getMinPollenBudget(env);

  if (!token) {
    console.warn("Cron: no POLLINATIONS_ACCOUNT_KEY, POLLINATIONS_API_KEY, or POLLINATIONS_SESSION_TOKEN set; skipping key budget update");
    return { skipped: true, reason: "missing_credentials", keyId };
  }

  const response = await fetch(`${POLLINATIONS_ACCOUNT_KEYS}/${encodeURIComponent(keyId)}`, {
    method: "PATCH",
    headers: {
      accept: "*/*",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      origin: "https://enter.pollinations.ai",
      referer: "https://enter.pollinations.ai/",
      "user-agent": "g4f.space-pollinations-worker-cron"
    },
    body: JSON.stringify({ pollenBudget })
  });

  const body = await response.text();
  if (!response.ok) {
    const error = new Error(`Pollinations key budget update failed (${response.status}): ${body.slice(0, 300)}`);
    error.status = response.status;
    error.keyId = keyId;
    throw error;
  }

  console.log(`Cron: set Pollinations key ${keyId} pollenBudget to ${pollenBudget}`);
  return { ok: true, keyId, pollenBudget };
}

/**
 * Main request handler
 */
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let path = stripMountPrefix(url.pathname);
    let mode = null;
    // /free and /community are Pollinations model tiers. Strip the prefix and
    // keep the tier as a mode so /community/chat/completions works the same as
    // /community/models. The bare roots map to health; without this they proxied
    // back into the same host and caused a Worker self-request loop / HTTP 522.
    if (path === "/free" || path === "/free/" || path === "/community" || path === "/community/") {
      mode = path.startsWith("/community") ? "community" : "free";
      path = "/";
    } else if (path === "/free/health" || path === "/community/health") {
      mode = path.startsWith("/community") ? "community" : "free";
      path = "/health";
    } else if (path.startsWith("/free/") || path.startsWith("/community/")) {
      mode = path.startsWith("/community/") ? "community" : "free";
      path = path.replace(/^\/(?:free|community)/, "");
    }

    // Handle CORS preflight
    if (request.method === "OPTIONS") {
      return handleOptions();
    }

    // Basic per-IP rate limiting
    const rateResult = checkRateLimit(getClientIp(request), getRateLimitPerMinute(env));
    if (!rateResult.allowed) {
      return addCorsHeaders(rateLimitExceededResponse(rateResult));
    }

    let response;

    try {
      // Route requests
      if (path.includes("/image/") && request.method === "GET") {
        response = await handlePath("image", path.split("/image/", 2)[1], request, env);
      } else if (path.includes("/text/") && request.method === "GET") {
        response = await handlePath("text", path.split("/text/", 2)[1], request, env);
      } else if (path == "/api/usage" && request.method === "GET") {
        response = await handlePath("api", "usage", request, env);
      } else if (path.startsWith("/account/") && request.method === "GET") {
        response = await handlePath("account", path.substring("/account/".length), request, env);
      } else if (path.endsWith("/models") && request.method === "GET") {
        response = await handleListModels(request, env, mode || path.substring(1).split("/")[0]);
      } else if (path.endsWith("/quota") && request.method === "GET") {
        response = await handleQuota(request, env);
      } else if (path.endsWith("/chat/completions") && request.method === "POST") {
        response = await handleChatCompletion(request, env, ctx, mode);
      } else if (path.endsWith("/images/generations") && request.method === "POST") {
        response = await handleImageGeneration(request, env, ctx);
      } else if (path.startsWith("/v1/")) {
        response = await handleGenProxy(request, env, path);
      } else if (path === "/" || path === "/health") {
        response = new Response(JSON.stringify({
          status: "ok",
          service: "Pollinations AI OpenAI-Compatible API (text.pollinations.ai & gen.pollinations.ai)",
          endpoints: [
            "/v1/chat/completions",
            "/v1/images/generations",
            "/v1/embeddings",
            "/v1/audio/speech",
            "/v1/audio/transcriptions",
            "/v1/models",
            "/v1/models/status",
            "/v1/realtime",
            "/models",
            "/image/models",
            "/image/{prompt}",
            "/text/{prompt}"
          ]
        }), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=0, s-maxage=300, stale-while-revalidate=600"
          }
        });
      } else {
        response = new Response(JSON.stringify({
          error: {
            message: "Not found",
            type: "invalid_request_error",
            code: 404
          }
        }), {
          status: 404,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
        });
      }
    } catch (error) {
      response = new Response(JSON.stringify({
        error: {
          message: error.message,
          type: "internal_error",
          code: 500
        }
      }), {
        status: 500,
        headers: { "Content-Type": "application/json" }
      });
    }

    const corsResponse = addCorsHeaders(response);
    const headers = new Headers(corsResponse.headers);
    headers.set("X-RateLimit-Limit", String(rateResult.limit));
    headers.set("X-RateLimit-Remaining", String(rateResult.remaining));
    headers.set("X-RateLimit-Reset", String(Math.ceil(rateResult.resetAt / 1000)));
    return new Response(corsResponse.body, {
      status: corsResponse.status,
      statusText: corsResponse.statusText,
      headers
    });
  },

  async scheduled(event, env, ctx) {
    const task = updatePollinationsKeyBudget(env).catch((error) => {
      const status = error?.status;
      if (POLLINATIONS_BUDGET_SKIPPED_STATUSES.has(status)) {
        const reason = status === 409
          ? "the key changed while the update was in flight; the next run retries"
          : status === 404
            ? "the target key was not found; check POLLINATIONS_KEY_ID"
            : "the credential is expired or lacks account:keys; use a different secret key with that permission";
        console.warn(
          `Cron: skipping Pollinations key budget update for ${error.keyId || "unknown key"} (${status}): ${reason}.`,
          error.message
        );
        return {
          ok: false,
          skipped: true,
          reason: status === 409 ? "key_changed" : "credentials_or_key_state",
          status,
          keyId: error.keyId,
          error: error.message
        };
      }
      console.error("Cron: Pollinations key budget update failed:", error);
      return { ok: false, error: error.message };
    });
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task);
      return;
    }
    await task;
  }
};

/**
 * Convert blob to base64 data URL
 */
async function blobToBase64(blob) {
  const arrayBuffer = await blob.arrayBuffer();
  const uint8Array = new Uint8Array(arrayBuffer);
  const binaryString = uint8Array.reduce((data, byte) => data + String.fromCharCode(byte), '');
  const base64 = btoa(binaryString);
  return `data:${blob.type};base64,${base64}`;
}