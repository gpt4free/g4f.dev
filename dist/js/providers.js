import client from "./client.js";
import { captureUserTierHeaders } from "./client.js";

let fs;
if (typeof window === "undefined") {
    fs = require("fs");
}

let providers = {};
let defaultModels = {};
let providerLocalStorage = {};
let serverDefaultModels = {};
let hiddenServers = [];
let providerClassMap = Object.fromEntries(
    Object.entries(client).map(([key, value]) => [key.toLowerCase(), value])
);

function mapProviderDefaults(providers, checkUrls = {}) {
    for (const [name, provider] of Object.entries(providers)) {
        if (provider.id && hiddenServers.includes(provider.id)) {
            provider.is_hidden = true;
        }
        if (provider.id && serverDefaultModels[provider.id]) {
            provider.defaultModel = serverDefaultModels[provider.id];
        }
        if (checkUrls[name]) {
            provider.quotaEndpoint = checkUrls[name];
        }
    }
    return providers;
}

async function isProviderSupported(name, config) {
    if (!config || !config.provider) return true;
    const key = String(config.provider).toLowerCase();
    const cls = providerClassMap[key];
    if (!cls || typeof cls.isSupported !== "function") return true;
    return await cls.isSupported();
}

async function filterSupportedProviders(providers) {
    const supported = {};
    for (const [name, config] of Object.entries(providers || {})) {
        if (await isProviderSupported(name, config)) {
            supported[name] = config;
        }
    }
    return supported;
}

async function loadProviders() {
    let data;
    if (typeof window !== "undefined" && window.fetch) {
        // Web: fetch providers.json
        let origin = "https://g4f.dev";
        if (["localhost", "127.0.0.1", "[::1]", "::1", "gpt4free.github.io", "0.0.0.0"].includes(window.location.hostname)) {
            origin = "";
        }
        return fetch(origin + "/dist/js/providers.json")
            .then(res => {
                if (!res.ok) {
                    throw new Error(`Failed to load providers.json: HTTP ${res.status}`);
                }
                return res.json();
            })
            .then(async json => {
                providers = await filterSupportedProviders(json.providers || {});
                defaultModels = json.defaultModels || {};
                serverDefaultModels = json.serverDefaultModels || {};
                providerLocalStorage = json.providerLocalStorage || {};
                hiddenServers = json.hiddenServers || [];
                return mapProviderDefaults(providers, json.checkUrls);
            });
    } else {
        // Node: read providers.json
        data = JSON.parse(fs.readFileSync("./providers.json", "utf-8"));
        providers = await filterSupportedProviders(data.providers || {});
        defaultModels = data.defaultModels || {};
        serverDefaultModels = data.serverDefaultModels || {};
        providerLocalStorage = data.providerLocalStorage || {};
        hiddenServers = data.hiddenServers || [];
        return mapProviderDefaults(providers);
    }
}

// g4f.space needs an account. A provider key of the user's own does not name
// one, so send the g4f session next to it ("Bearer <key> <session>").
function withSession(options) {
    const session = typeof localStorage !== "undefined" ? localStorage.getItem("g4f_session") : null;
    if (!session || !options.apiKey || !/^https:\/\/([a-z0-9-]+\.)*g4f\.space(\/|$)/i.test(options.baseUrl || "")) {
        return options;
    }
    if (/(^|\s)(g4f_|gfs_)/.test(options.apiKey)) return options;
    return { ...options, apiKey: `${options.apiKey} ${session}` };
}

async function createClient(provider, options = {}) {
    options.id = provider;

    if (provider === "custom") {
        if (!options.baseUrl) {
            if (typeof localStorage !== "undefined" && localStorage.getItem("Custom-api_base")) {
                options.baseUrl = localStorage.getItem("Custom-api_base");
            }
            if (typeof localStorage !== "undefined" && localStorage.getItem("Custom-api_key")) {
                options.apiKey = localStorage.getItem("Custom-api_key");
            }
            if (!options.baseUrl) {
                throw new Error("Custom provider requires a baseUrl to be set in options or in localStorage under 'Custom-api_base'.");
            }
        }
        return new client.Client(options);
    }

    if (!providers || !Object.keys(providers).length) {
        providers = await loadProviders();
    }

    let serverId = null;
    if (provider.startsWith("custom:")) {
        serverId = provider.substring(7);
        options.baseUrl = `https://g4f.space/custom/${serverId}`;
        provider = "custom";
    } else if (providers[provider]) {
        serverId = providers[provider].id;
    }

    if (serverId && serverDefaultModels[serverId] && !options.defaultModel) {
        options.defaultModel = serverDefaultModels[serverId];
    }

    if (!providers[provider]) {
        // Provider was filtered out (e.g. local provider without browser
        // support) — still instantiate its client class so callers get a
        // proper error instead of a bogus remote URL.
        const fallbackClass = providerClassMap[provider];
        if (fallbackClass) {
            return new fallbackClass(options);
        }
        if (provider.startsWith("https://") || provider.startsWith("http://")) {
            options.baseUrl = provider;
        } else {
            options.baseUrl = options.baseUrl || `https://g4f.space/api/${provider}`;
        }
        options.apiKey = options.apiKey || (typeof window !== "undefined" ? window?.localStorage.getItem("g4f_session") : undefined);
        options.sleep = options.sleep || 10000; // 10 seconds delay to avoid rate limiting
        return new client.Client(withSession(options));
    }
    const { class: ClientClass = (providerClassMap[provider] || client.Client), backupUrl, localStorageApiKey, tags, ...config } = providers[provider];

    if (typeof localStorage !== "undefined") {
        if (providerLocalStorage[provider] && !options.apiKey) {
            options.apiKey = localStorage.getItem(providerLocalStorage[provider]);
        }
        if (!options.apiKey && (backupUrl || provider === "default")) {
            options.apiKey = localStorage.getItem("g4f_session");
        }
    }
    
    if (backupUrl && !options.baseUrl) {
        options.baseUrl = backupUrl;
        options.sleep = 10000; // 10 seconds delay to avoid rate limiting
    }

    if (defaultModels[provider] && !options.defaultModel) {
        options.defaultModel = defaultModels[provider];
    }
    
    // Instantiate the client
    return new ClientClass(withSession({ ...config, ...options }));
}

function normalizeToolCall(toolCall) {
    if (!toolCall) return null;
    const normalized = { ...toolCall };
    if (!normalized.function && normalized.tool_call) normalized.function = normalized.tool_call;
    if (!normalized.function && normalized.function_call) normalized.function = normalized.function_call;
    return normalized;
}

function mergeToolCalls(accumulator, toolCalls) {
    if (!toolCalls) return accumulator;
    const calls = Array.isArray(toolCalls) ? toolCalls : [toolCalls];
    for (const call of calls) {
        const normalized = normalizeToolCall(call);
        if (!normalized) continue;
        const key = "index" in normalized ? normalized.index : (normalized.id || "null");
        if (!accumulator[key]) {
            accumulator[key] = normalized;
            continue;
        }
        const existing = accumulator[key];
        const existingFn = existing.function || {};
        const incomingFn = normalized.function || {};
        existing.function = existingFn;
        if (incomingFn.name) existing.function.name = incomingFn.name;
        if (incomingFn.arguments) {
            existing.function.arguments = (existingFn.arguments || '') + incomingFn.arguments;
        }
        if (incomingFn.description) existing.function.description = incomingFn.description;
    }
    return accumulator;
}

export { loadProviders, createClient, providerLocalStorage, captureUserTierHeaders, mergeToolCalls };
export default { loadProviders, createClient, providerLocalStorage, captureUserTierHeaders, mergeToolCalls };