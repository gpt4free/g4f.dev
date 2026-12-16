// providers.d.ts — type declarations for providers.js
//
// Provider catalogue loading (providers.json) and client construction
// by provider name, on top of the classes in client.js.
//
// Keep in sync with providers.js; scripts/dts-exports.test.mjs fails on
// drift between the runtime exports and the declarations below.

import { captureUserTierHeaders } from "./client.js";
import type { Client, ClientOptions } from "./client.js";

export { captureUserTierHeaders };

/** One entry of the providers catalogue (providers.json). */
export interface ProviderConfig {
  label?: string;
  /** Server id, used for server default models and hidden servers. */
  id?: string;
  /** Client class name from client.js, e.g. "Pollinations". */
  provider?: string;
  baseUrl?: string;
  /** Fallback API base; using it enables the g4f session apiKey. */
  backupUrl?: string;
  workerUrl?: string;
  /** Quota/balance URL; overwritten from checkUrls while loading. */
  quotaEndpoint?: string | null;
  tags?: string;
  sleep?: number;
  /** Set from serverDefaultModels while loading the catalogue. */
  defaultModel?: string;
  /** Set while loading when the server is in hiddenServers. */
  is_hidden?: boolean;
  /** localStorage key holding this provider's apiKey. */
  localStorageApiKey?: string;
  /** Explicit client class (only settable from JS, not providers.json). */
  class?: new (options?: ClientOptions) => Client;
  [key: string]: unknown;
}

/** A (partial) streamed tool call, as merged by mergeToolCalls. */
export interface ToolCall {
  id?: string;
  index?: number;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
    description?: string;
    [key: string]: unknown;
  };
  /** Alternate spellings normalised into `function` by mergeToolCalls. */
  tool_call?: ToolCall["function"];
  function_call?: ToolCall["function"];
  [key: string]: unknown;
}

/** Load providers.json (fetch in the browser, file read in Node),
 *  dropping providers whose client class reports isSupported() === false,
 *  and return the provider catalogue by name. */
export declare function loadProviders(): Promise<Record<string, ProviderConfig>>;

/** Create a client for a provider name from the catalogue ("custom"
 *  and "custom:<server>" included); unknown names fall back to a plain
 *  Client against https://g4f.space/api/<provider>. The concrete class
 *  depends on the provider, so the common Client surface is declared. */
export declare function createClient(
  provider: string,
  options?: ClientOptions
): Promise<Client>;

/** Provider name -> localStorage key holding its apiKey, filled in by
 *  loadProviders() from providers.json. */
export declare const providerLocalStorage: Record<string, string>;

/** Merge streamed tool-call fragments into an accumulator keyed by
 *  tool-call index (or id), concatenating function arguments.
 *  Returns the accumulator. */
export declare function mergeToolCalls(
  accumulator: Record<string, ToolCall>,
  toolCalls: ToolCall | ToolCall[] | null | undefined
): Record<string, ToolCall>;

declare const providers: {
  loadProviders: typeof loadProviders;
  createClient: typeof createClient;
  providerLocalStorage: typeof providerLocalStorage;
  captureUserTierHeaders: typeof captureUserTierHeaders;
  mergeToolCalls: typeof mergeToolCalls;
};

export default providers;
