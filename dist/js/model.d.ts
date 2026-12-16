// model.d.ts — type declarations for model.js
//
// Model metadata helpers shared by the clients in client.js: labelling,
// tagging, type/cost normalisation of the heterogeneous model catalogues
// returned by the different providers.
//
// Keep in sync with model.js; scripts/dts-exports.test.mjs fails on drift
// between the runtime exports and the declarations below.

/** Pricing block as reported by a provider; amounts are strings or numbers
 *  depending on the source (see estimateModelCost in model.js). */
export interface ModelPricing {
  /** OpenRouter-style USD per input token. */
  prompt?: string | number;
  /** OpenRouter-style USD per output token. */
  completion?: string | number;
  /** USD per image (or per image token unless flat_rate is set). */
  image?: string | number;
  /** USD per second of audio. */
  audio?: string | number;
  /** Flat per-request fee in USD. */
  request?: string | number;
  request_unit?: "second" | "minute" | string;
  /** Pollinations-style USD per token. */
  promptTextTokens?: string | number;
  completionTextTokens?: string | number;
  completionImageTokens?: string | number;
  /** USD per second of generated video. */
  completionVideoSeconds?: string | number;
  completionAudioSeconds?: string | number;
  /** DeepInfra-style cents per token / image / input character. */
  cents_per_input_token?: string | number;
  cents_per_output_token?: string | number;
  cents_per_image_unit?: string | number;
  cents_per_input_chars?: string | number;
  /** HuggingFace-router-style USD per 1M tokens. */
  input?: string | number;
  output?: string | number;
  /** completionImageTokens is a flat USD-per-image price, not per token. */
  flat_rate?: boolean;
  /** Non-USD pricing currency, e.g. Pollinations "pollen". */
  currency?: string;
  [key: string]: unknown;
}

/** Result of estimateModelCost: normalised cost plus a display label. */
export interface ModelCost {
  /** Estimated USD cost per 1M tokens (per unit for image/video/audio). */
  per_million: number;
  /** Display label such as "$0.15/M" or "$0.004/img"; null when unknown. */
  label: string | null;
}

/** A model entry as returned by a provider catalogue, before normalisation. */
export interface ModelInput {
  id?: string;
  name?: string;
  model_name?: string;
  model?: string;
  label?: string;
  title?: string;
  type?: string;
  category?: string;
  default?: boolean;
  cost_label?: string;
  count?: number;
  requests?: number;
  pricing?: ModelPricing;
  flat_rate?: boolean;
  input_modalities?: string[];
  output_modalities?: string[];
  architecture?: {
    input_modalities?: string[];
    output_modalities?: string[];
    [key: string]: unknown;
  };
  task?: { name?: string; [key: string]: unknown };
  supports_chat?: boolean;
  supports_images?: boolean;
  supports_tools?: boolean;
  image?: boolean;
  video?: boolean;
  audio?: boolean;
  vision?: boolean;
  tools?: boolean;
  reasoning?: boolean;
  free?: boolean;
  paid_only?: boolean;
  tags?: string | string[];
  tiers?: string[];
  multiplier?: number;
  media_type?: string;
  providers?: Array<{
    provider?: string;
    status?: string;
    supports_tools?: boolean;
    pricing?: { input?: string | number; output?: string | number };
    [key: string]: unknown;
  }>;
  properties?: {
    function_calling?: boolean;
    reasoning?: boolean;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** A normalised model entry as produced by convertModel and returned by
 *  the clients' models.list(). convertModel always fills label and tags;
 *  they stay optional here because some providers (e.g. WebGPU) return
 *  catalogue entries without them. */
export interface ModelInfo extends ModelInput {
  id: string;
  label?: string;
  /** Emoji capability tags from getModelTags, e.g. " 🎨 👓". */
  tags?: string;
  type?: string;
  total_cost?: number;
  provider_pricing?: Array<{ provider?: string; input: number; output: number }>;
  pricing_provider?: string;
}

export interface ConvertModelOptions {
  /** Use the model's name/model_name/model field as its id. */
  useModelName?: boolean;
  /** Id of the client's default model; the matching entry is flagged. */
  defaultModel?: string | null;
}

/** Emoji shown next to a model for each capability flag. */
export declare const modelTags: {
  image: string;
  "image-edit": string;
  vision: string;
  audio: string;
  video: string;
  paid_only: string;
  free: string;
  tools: string;
  reasoning: string;
};

/** Strip provider namespaces ("models/…", "@cf/…", "cf@/") from a label. */
export declare function cleanModelLabel(label: unknown): string;

/** Display label for a model, including title, default and cost suffixes. */
export declare function getModelLabel(model: ModelInput | string): string;

/** Emoji capability tags for a model (see modelTags). */
export declare function getModelTags(model: ModelInput | string, addVision?: boolean): string;

/** Normalise a provider catalogue entry (or a bare model id) into a
 *  ModelInfo with a resolved type, capability flags, cost and label. */
export declare function convertModel(
  inputModel: string | ModelInput,
  options?: ConvertModelOptions
): ModelInfo;

/** Whether the model type is one the chat UI can select. */
export declare function isValidModel(model: { type?: string }): boolean;

/** Normalise a provider pricing block to a per-1M-token cost estimate,
 *  or null when the pricing is missing, zero or variable. */
export declare function estimateModelCost(
  pricing: ModelPricing | null | undefined,
  type?: string,
  options?: { flat_rate?: boolean }
): ModelCost | null;
