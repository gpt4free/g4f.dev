// client.d.ts — type declarations for client.js
//
// OpenAI-compatible browser clients for the GPT4Free providers. Every
// provider class extends Client and exposes the same surface:
// chat.completions.create(), models.list(), images.generate()/edit()
// and getQuota().
//
// Keep in sync with client.js; scripts/dts-exports.test.mjs fails on
// drift between the runtime exports and the declarations below.

import type { ModelInfo, ModelInput } from "./model.js";

/** Structural subset of Headers used by captureUserTierHeaders. */
export interface HeaderReader {
  get(name: string): string | null;
}

/** Token/cost usage block attached to completions and image results. */
export interface UsageInfo {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  /** Consumed cake credits, from the x-cake-cost response headers. */
  cake_cost?: number;
  cake_cost_cents?: number;
  /** Pollinations pollen cost, from the x-pollen-cost response header. */
  pollen_cost?: number;
  cache?: unknown;
  [key: string]: unknown;
}

/** Called with {request, type} / {response, type} / status events. */
export type LogCallback = (event: any) => void;

/** Called with model download/load progress events (local providers). */
export type ProgressCallback = (progress: any) => void;

/** Custom fetch implementation, e.g. routed through a Web Worker. */
export type FetchFn = (url: string, options?: RequestInit) => Promise<Response>;

export interface ClientOptions {
  /** Provider id, e.g. as passed to createClient in providers.js. */
  id?: string;
  /** OpenAI-compatible API base, e.g. "https://g4f.space/v1" (default). */
  baseUrl?: string;
  /** Full chat-completions URL; may contain a "{model}" placeholder. */
  apiEndpoint?: string;
  /** Full image-generation URL; may contain a "{prompt}" placeholder. */
  imageEndpoint?: string;
  /** Full model-list URL; may contain a "{model}" placeholder. */
  modelsEndpoint?: string;
  /** Quota/balance URL checked by getQuota(); null disables it. */
  quotaEndpoint?: string | null;
  defaultModel?: string;
  /** Use catalogue entries' name field as the model id in models.list(). */
  useModelName?: boolean;
  apiKey?: string;
  /** Extra fields merged into every chat-completion request body. */
  extraBody?: Record<string, unknown>;
  logCallback?: LogCallback;
  /** Minimum delay between requests in ms (rate-limit pacing). */
  sleep?: number;
  /** Extra request headers, merged over Content-Type/Authorization. */
  extraHeaders?: Record<string, string>;
  /** Friendly model name -> provider model id. */
  modelAliases?: Record<string, string>;
  /** Static model catalogue; when set, models.list() skips the network. */
  models?: Array<string | ModelInput>;
  fetchFn?: FetchFn;
  /** Fallback API base used when the primary endpoint is unreachable. */
  fallbackBaseUrl?: string | null;
  // Provider catalogue entries (providers.json) are spread into the
  // constructor by createClient, so unknown config keys are tolerated.
  [key: string]: unknown;
}

export interface ChatMessage {
  role: string;
  content?: string | Array<Record<string, unknown>> | null;
  name?: string;
  tool_calls?: unknown;
  [key: string]: unknown;
}

export interface ChatCompletionParams {
  model?: string;
  messages: ChatMessage[];
  stream?: boolean;
  signal?: AbortSignal;
  stream_options?: { include_usage?: boolean; [key: string]: unknown };
  temperature?: number;
  max_tokens?: number;
  tools?: unknown[];
  tool_choice?: unknown;
  /** Audio output options (Audio provider). */
  audio?: { voice?: string; format?: string; [key: string]: unknown };
  modalities?: string[];
  [key: string]: unknown;
}

export interface ChatCompletionChoice {
  index?: number;
  message?: { role?: string; content?: string | null; [key: string]: unknown };
  delta?: {
    role?: string;
    content?: string | null;
    reasoning?: string;
    tool_calls?: unknown;
    [key: string]: unknown;
  };
  finish_reason?: string | null;
  [key: string]: unknown;
}

export interface ChatCompletion {
  id?: string;
  model?: string;
  /** Provider/server names copied from x-provider/x-server headers. */
  provider?: string;
  server?: string;
  choices: ChatCompletionChoice[];
  usage?: UsageInfo;
  [key: string]: unknown;
}

/** One streamed chunk; local providers add tps/numTokens counters.
 *  choices is optional: a final usage-only chunk may be yielded. */
export interface ChatCompletionChunk {
  id?: string;
  model?: string;
  provider?: string;
  server?: string;
  choices?: ChatCompletionChoice[];
  usage?: UsageInfo;
  tps?: number;
  numTokens?: number;
  [key: string]: unknown;
}

export interface ImageGenerationParams {
  model?: string;
  prompt?: string;
  size?: string;
  width?: string | number;
  height?: string | number;
  nologo?: boolean;
  response_format?: string;
  [key: string]: unknown;
}

export interface ImageEditParams {
  model?: string;
  prompt?: string;
  image?: Blob | string;
  [key: string]: unknown;
}

export interface ImageGenerationResponse {
  data: Array<{ url?: string; b64_json?: string; [key: string]: unknown }>;
  usage?: UsageInfo;
  [key: string]: unknown;
}

export interface ChatCompletions {
  create(
    params: ChatCompletionParams & { stream: true }
  ): Promise<AsyncGenerator<ChatCompletionChunk, void, unknown>>;
  create(
    params: ChatCompletionParams & { stream?: false }
  ): Promise<ChatCompletion>;
  create(
    params: ChatCompletionParams
  ): Promise<ChatCompletion | AsyncGenerator<ChatCompletionChunk, void, unknown>>;
}

export interface Models {
  list(): Promise<ModelInfo[]>;
}

export interface Images {
  generate(params: ImageGenerationParams): Promise<ImageGenerationResponse>;
  edit(params: ImageEditParams): Promise<ImageGenerationResponse>;
}

export declare class Client {
  constructor(options?: ClientOptions);

  id: string | undefined;
  baseUrl: string | undefined;
  apiEndpoint: string;
  imageEndpoint: string;
  modelsEndpoint: string;
  quotaEndpoint: string | null;
  defaultModel: string | null | undefined;
  useModelName: boolean;
  apiKey: string | undefined;
  extraBody: Record<string, unknown>;
  logCallback: LogCallback;
  sleep: number;
  extraHeaders: Record<string, string>;
  modelAliases: Record<string, string>;
  /** Reverse of modelAliases: provider model id -> friendly name. */
  swapAliases: Record<string, string>;
  fetchFn: FetchFn | null;
  fallbackBaseUrl: string | null;
  /** Static catalogue from options.models (empty = fetch from provider). */
  _models: Array<string | ModelInput>;
  /** Timestamp of the last request, for sleep pacing. */
  lastRequest?: number;
  /** AbortController a caller may set to cancel models.list(). */
  modelsSignal?: AbortController;

  readonly chat: { completions: ChatCompletions };
  readonly models: Models;
  readonly images: Images;

  /** Quota/balance JSON from quotaEndpoint; undefined on HTTP errors. */
  getQuota(): Promise<unknown>;

  _fetch(url: string, options?: RequestInit): Promise<Response>;
  _route(url: string): string;
  _getFallbackBaseUrl(): string | null;
  _fallbackUrl(url: string): string | null;
  _fetchWithFallback(url: string, options?: RequestInit): Promise<Response>;
  _sleep(): Promise<void>;
  _regularCompletion(response: Response): Promise<ChatCompletion>;
  _streamCompletion(
    response: Response
  ): AsyncGenerator<ChatCompletionChunk, void, unknown>;
  _defaultImageGeneration(
    imageEndpoint: string,
    params: ImageGenerationParams,
    requestOptions: RequestInit
  ): Promise<ImageGenerationResponse>;
  _regularImageGeneration(
    imageEndpoint: string,
    params: ImageGenerationParams,
    requestOptions: RequestInit
  ): Promise<ImageGenerationResponse>;
  _regularImageEditing(
    imageEndpoint: string,
    params: ImageEditParams,
    requestOptions: RequestInit
  ): Promise<ImageGenerationResponse>;
}

/** Pollinations via the g4f.space API (default base URL). */
export declare class Pollinations extends Client {
  constructor(options?: ClientOptions);
}

/** Pollinations audio models (text + audio modalities). */
export declare class Audio extends Client {
  constructor(options?: ClientOptions);
}

/** DeepInfra OpenAI-compatible API. */
export declare class DeepInfra extends Client {
  constructor(options?: ClientOptions);
}

export interface PuterOptions extends ClientOptions {
  defaultModel?: string;
}

/** Puter.js provider; injects https://js.puter.com/v2/ on first use. */
export declare class Puter extends Client {
  constructor(options?: PuterOptions);

  defaultModel: string | null;
  /** The injected Puter SDK object, once loaded. */
  puter: any;

  signIn(
    options?: { attempt_temp_user_creation?: boolean; [key: string]: unknown }
  ): Promise<any>;
  getQuota(): Promise<unknown>;
  _injectPuter(): Promise<any>;
  _streamPuter(
    model: string | null | undefined,
    messages: ChatMessage[],
    options?: Record<string, unknown>
  ): AsyncGenerator<ChatCompletionChunk, void, unknown>;
}

/** Hugging Face router (router.huggingface.co); apiKey falls back to
 *  HUGGINGFACE_API_KEY / localStorage "HuggingFace-api_key". */
export declare class HuggingFace extends Client {
  constructor(options?: ClientOptions);
}

export interface WebGPUOptions extends ClientOptions {
  progressCallback?: ProgressCallback;
  /** Hide catalogue models that exceed the device's memory (default true). */
  filterByMemory?: boolean;
}

/** Local WebLLM/MLC models running in the browser on WebGPU. */
export declare class WebGPU extends Client {
  constructor(options?: WebGPUOptions);

  progressCallback: ProgressCallback | null;
  filterByMemory: boolean;
  _engines: Record<string, any>;
  _webllm: any;

  static isSupported(): Promise<boolean>;
  /** Largest model VRAM requirement (MB) estimated to fit, or Infinity. */
  static getAvailableMemoryMB(): number;
  /** true/false, or null when the device memory cannot be determined. */
  static fitsInMemory(model: { vram_required_MB?: number }): boolean | null;

  _loadWebLLM(): Promise<any>;
  _getEngine(modelId: string): Promise<any>;
  _streamWebGPU(
    engine: any,
    options: Record<string, unknown>
  ): AsyncGenerator<ChatCompletionChunk, void, unknown>;
}

export interface BonsaiOptions extends ClientOptions {
  progressCallback?: ProgressCallback;
  /** Extra friendly key -> Hugging Face model id entries for MODEL_IDS. */
  modelAliases?: Record<string, string>;
  /** Extra CPU (WebAssembly) models, key -> {id, label}. */
  cpuModels?: Record<string, { id: string; label?: string }>;
}

/** Local 1-bit Bonsai models via @huggingface/transformers (WebGPU,
 *  with small CPU models over WebAssembly as fallback). */
export declare class Bonsai extends Client {
  constructor(options?: BonsaiOptions);

  progressCallback: ProgressCallback | null;
  /** Friendly key -> Hugging Face model id (WebGPU models). */
  MODEL_IDS: Record<string, string>;
  /** Friendly key -> CPU model, used without a WebGPU adapter. */
  CPU_MODELS: Record<string, { id: string; label?: string }>;
  _device: "webgpu" | "wasm" | null;
  _pipeline: any;
  _currentKey: string | null;
  _pastKeyValues: any;
  _stoppingCriteria: any;
  _transformers: any;

  static hasWebGPU(): Promise<boolean>;
  static isSupported(): Promise<boolean>;

  /** Abort the current generation. */
  interrupt(): void;
  /** Drop the KV cache (new conversation). */
  reset(): void;

  _detectDevice(): Promise<"webgpu" | "wasm">;
  _resolveModel(modelKey?: string): Promise<string>;
  _loadTransformers(): Promise<any>;
  _disposeCache(): void;
  _getPipeline(modelKey: string): Promise<any>;
  _streamBonsai(
    generator: any,
    messages: ChatMessage[],
    options?: Record<string, unknown>
  ): AsyncGenerator<ChatCompletionChunk, void, unknown>;
  _providerLabel(): string;
}

export interface Bonsai2Options extends ClientOptions {
  progressCallback?: ProgressCallback;
  /** Extra friendly key -> GGUF model id entries for MODEL_IDS. */
  modelAliases?: Record<string, string>;
}

/** Bonsai 2 (Ternary-Bonsai-2-27B) locally on WebGPU via bonsai2-engine. */
export declare class Bonsai2 extends Client {
  constructor(options?: Bonsai2Options);

  progressCallback: ProgressCallback | null;
  /** Friendly key -> GGUF model id on Hugging Face. */
  MODEL_IDS: Record<string, string>;
  _engine: any;
  _currentKey: string | null;
  _engineModule: any;

  static isSupported(): Promise<boolean>;

  /** Abort is signal-driven; present for interface parity with Bonsai. */
  interrupt(): void;
  /** Present for interface parity with Bonsai; keeps the loaded engine. */
  reset(): void;

  _loadEngineModule(): Promise<any>;
  _disposeEngine(): void;
  _getEngine(modelKey: string): Promise<any>;
  _streamBonsai2(
    engine: any,
    messages: ChatMessage[],
    options?: Record<string, unknown>,
    signal?: AbortSignal
  ): AsyncGenerator<ChatCompletionChunk, void, unknown>;
}

export interface ChromeAIOptions extends ClientOptions {
  progressCallback?: ProgressCallback;
}

/** Chrome built-in AI (Gemini Nano) via the Prompt API. */
export declare class ChromeAI extends Client {
  constructor(options?: ChromeAIOptions);

  progressCallback: ProgressCallback | null;
  _session: any;

  static readonly allowedLanguages: string[];
  static readonly currentLanguage: string;
  static readonly languageOptions: {
    expectedInputs: Array<{ type: string; languages: string[] }>;
    expectedOutputs: Array<{ type: string; languages: string[] }>;
  };
  static isSupported(): Promise<boolean>;

  /** Abort the current generation. */
  interrupt(): void;
  /** Destroy the cached session (frees model resources). */
  reset(): void;

  _getSession(systemMessages?: ChatMessage[]): Promise<any>;
  _streamChromeAI(
    session: any,
    input: ChatMessage[] | string,
    model: string,
    signal?: AbortSignal
  ): AsyncGenerator<ChatCompletionChunk, void, unknown>;
}

/** LLM7 OpenAI-compatible API (api.llm7.io). */
export declare class LLM7 extends Client {
  constructor(options?: ClientOptions);
}

export interface KiloOptions extends ClientOptions {
  /** CORS proxy prefix for the Kilo API; false disables proxying. */
  corsProxy?: string | false;
}

/** Kilo Gateway (kilo.ai); anonymous access is limited to free models. */
export declare class Kilo extends Client {
  constructor(options?: KiloOptions);

  corsProxy: string | false;
  /** Unproxied Kilo API base URL. */
  _baseUrl: string;
}

/** Prefix a URL with a CORS proxy (default https://proxy.corsfix.com/?);
 *  a falsy proxy returns the URL unchanged. */
export declare function withCorsProxy(
  url: string,
  proxy?: string | false | null
): string;

export interface DiffusersOptions extends ClientOptions {
  progressCallback?: ProgressCallback;
}

/** Local text-to-image on WebGPU via Diffusers.js (allowlisted models). */
export declare class Diffusers extends Client {
  constructor(options?: DiffusersOptions);
  progressCallback: ProgressCallback | null;
  MODELS: Record<string, { repo: string; label: string; steps?: number }>;
  static hasWebGPU(): Promise<boolean>;
  reset(): Promise<void>;
}


/** Read the x-ratelimit and x-user-tier response headers and dispatch a
 *  "userTierUpdate" CustomEvent on window with the remaining quota. */
export declare function captureUserTierHeaders(
  headers: HeaderReader | null | undefined,
  usage?: UsageInfo
): void;

/** The provider classes by name. Note: the helper functions
 *  withCorsProxy/captureUserTierHeaders are named exports only and are
 *  not part of the default export. */
declare const client: {
  Client: typeof Client;
  Pollinations: typeof Pollinations;
  DeepInfra: typeof DeepInfra;
  Puter: typeof Puter;
  HuggingFace: typeof HuggingFace;
  Audio: typeof Audio;
  WebGPU: typeof WebGPU;
  Bonsai: typeof Bonsai;
  Bonsai2: typeof Bonsai2;
  Diffusers: typeof Diffusers;
  ChromeAI: typeof ChromeAI;
  LLM7: typeof LLM7;
  Kilo: typeof Kilo;
};

export default client;
