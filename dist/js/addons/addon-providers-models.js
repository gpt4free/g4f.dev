/* ================================================================== *
 * Addon: Providers & Models
 *
 * Provider loading, model fetching, filtering, favorites, and quota info.
 * ================================================================== */

// Display label for a model option ("models/…", "@cf/…" prefixes removed).
const modelLabel = (text) => (typeof window.cleanModelLabel === "function" ? window.cleanModelLabel(text) : String(text ?? ""));

(function () {
    'use strict';

    ChatAddons.register({
        id: 'builtin:providers-models',
        name: 'Providers & Models',
        version: '1.0.0',
        description: 'Provider loading, model fetching, filtering, favorites, and quota info.',
        author: 'g4f',
        builtin: true,
        permissions: ['net:fetch', 'storage:local', 'dom:write', 'dom:query'],

        load() {
            return (async () => {})();
        }
    })
})();

// framework.backendFetch: the backend WebSocket when it is up, else HTTP.
const backendFetch = (url, options, fallbackFetch) =>
    framework.backendFetch ? framework.backendFetch(url, options, fallbackFetch) : (fallbackFetch || fetch)(url, options);

async function api(ressource, args=null, files=null, message_id=null, finish_message=null) {
    if (window?.pywebview) {
        if (args !== null) {
            if (ressource == "conversation") {
                return pywebview.api[`get_${ressource}`](args, message_id);
            }
            if (ressource == "models") {
                ressource = "provider_models";
            }
            return pywebview.api[`get_${ressource}`](args);
        }
        return pywebview.api[`get_${ressource}`]();
    }
    let headers = {};
    let user = JSON.parse(appStorage.getItem("g4f_user") || "{}").username;
    if (user) {
        headers['x-user'] = user;
    }
    let url = `${framework.backendUrl}/backend-api/v2/${ressource}`;
    let response;
    if (ressource == "models" && args) {
        const api_key = get_api_key_by_provider(args);
        if (api_key) {
            headers['x-api-key'] = api_key;
        }
        const api_base = args == "Custom" ? document.getElementById(`${args}-api_base`).value : null;
        if (api_base) {
            headers['x-api-base'] = api_base;
        }
        const ignored = Array.from(settings.querySelectorAll("input.provider:not(:checked):not(.custom-server")).map((el)=>el.value);
        if (ignored.length > 0 && args == "AnyProvider") {
            args += '?ignored=' + encodeURIComponent(ignored.join(" "));
        }
        url = `${framework.backendUrl}/backend-api/v2/${ressource}/${args}`;
        headers['content-type'] = 'application/json';
        response = await backendFetch(url, {
            method: 'GET',
            headers: headers,
        });
    } else if (ressource == "conversation") {
        let body = JSON.stringify(args);
        // The Stop button aborts this signal: backendFetch then tells the
        // backend to cancel the request (or closes the HTTP connection).
        const signal = controller_storage[message_id]?.signal;
        // Keep what arrived, but run no half-received tool calls.
        const finish_stopped = async () => {
            delete tool_calls_storage[message_id];
            delete continue_storage[message_id];
            await finish_message();
        };
        // Over the backend WebSocket the login/secret headers went once, in
        // its hello; only plain HTTP needs them (and a fresh x-secret) per call.
        const overSocket = !!(await framework.backendSocket?.connect());
        headers = {
            accept: 'text/event-stream',
            ...(overSocket ? {} : await framework.getHeaders()),
            ...headers
        };
        if (files.length > 0) {
            const formData = new FormData();
            for (const file of files) {
                if (file instanceof File) {
                    formData.append('files', file)
                } else {
                    formData.append('media_url', file.url ? file.url : file)
                }
            }
            formData.append('json', body);
            body = formData;
        } else {
            headers['content-type'] = 'application/json';
        }
        // Run the fetch in a Web Worker so it keeps streaming
        // even when the tab is backgrounded / the user switches apps.
        try {
            response = await backendFetch(url, {
                method: 'POST',
                headers: headers,
                body: body,
                signal,
            }, fetchFn);
        } catch (e) {
            if (!signal?.aborted) throw e;
            await finish_stopped();
            return;
        }
        // On Ratelimit
        if (response.status != 200) {
            let message = null;
            try {
                const json = await response.clone().json();
                if (json.error) {
                    message = json.error.message || message;
                }
            } catch (e) {
                console.error(e);
            }
            if (!message) {
                const body = await response.text();
                const title = body.match(/<title>([^<]+?)<\/title>/)[1];
                message = body.match(/<p>([^<]+?)<\/p>/)[1];
                if (message) {
                    message = `**${title}**\n${message}`
                }
            }
            if (!message) {
                message = `**Error ${response.status}:** ${response.statusText}`;
            }
            error_storage[message_id] = message;
            await finish_message();
            return {ok: false, status: response.status, message};
        } else {
            try {
                await read_response(response, message_id, args.provider || null, finish_message, signal);
            } catch (e) {
                if (signal?.aborted) {
                    await finish_stopped();
                    return;
                }
                console.error(e);
                if (continue_storage[message_id]) {
                    delete continue_storage[message_id];
                    await api("conversation", args, files, message_id, finish_message)
                }
            }
            await finish_message();
            return;
        }
    } else if (args) {
        if (ressource == "log" ||  ressource == "usage") {
            if (ressource == "log" && !document.getElementById("reportError").checked) {
                return;
            }
        }
        headers['content-type'] = 'application/json';
        response = await backendFetch(url, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify(args),
        });
    }
    if (!response) {
        // The WebSocket's hello already carried the server version.
        if (ressource == "version" && framework.backendSocket?.version) {
            return framework.backendSocket.version;
        }
        response = await backendFetch(url, {headers: headers});
    }
    // Without a backend (static hosting/CI) /backend-api/* answers with an
    // HTML error page; parsing that as JSON throws a misleading
    // SyntaxError. Surface a clear unavailable error instead — callers
    // already handle a rejected api() as "backend absent".
    const contentType = response.headers.get("content-type") || "";
    if (!response.ok || !contentType.includes("json")) {
        throw new Error(`Backend API ${ressource} unavailable (HTTP ${response.status})`);
    }
    return await response.json();
}

async function read_response(response, message_id, provider, finish_message, signal = null) {
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    let currentEvent = null;
    let currentData = null;

    while (true) {
        const { value, done } = await reader.read();
        if (done) {
            break;
        }
        buffer += value;
        const lines = buffer.split("\n");
        // Keep the last incomplete line in the buffer
        buffer = lines.pop();

        for (const line of lines) {
            // Chunks that were already on their way when the user stopped.
            signal?.throwIfAborted();
            if (line.startsWith("event: ")) {
                currentEvent = line.substring(7).trim();
            } else if (line.startsWith("data: ")) {
                currentData = line.substring(6);
            } else if (line === "" && currentData !== null) {
                // Empty line marks end of SSE event
                try {
                    const data = JSON.parse(currentData);
                    await add_message_chunk(data, message_id, provider, finish_message);
                } catch (e) {
                    console.error("Failed to parse SSE data:", e, currentData);
                }
                currentEvent = null;
                currentData = null;
            } else if (line && !line.startsWith("event:") && !line.startsWith("data:")) {
                // Fallback for legacy JSON-only format (no SSE prefix)
                try {
                    const data = JSON.parse(line);
                    await add_message_chunk(data, message_id, provider, finish_message);
                } catch {
                    // Ignore parse errors for incomplete lines
                }
            }
        }
    }
}

function get_api_key_by_provider(provider, single=false) {
    let api_key = null;
    if (provider.startsWith("pa:")) {
        return appStorage.getItem(`pa:${provider.slice(3)}-api_key`);
    }
    if (provider) {
        const expires = appStorage.getItem("g4f_expires");
        if (isTokenExpired(expires)) {
            appStorage.removeItem("g4f_session");
            framework.backendSocket?.refresh();
            appStorage.removeItem("g4f_expires");
        }
        if (provider === "custom:srv_ml2kr1wn9b1fb453079a") {
            return appStorage.getItem("DeepInfra-api_key") || appStorage.getItem("g4f_session");
        }
        if (provider === "custom:srv_mkomfko63371049b6da6") {
            return appStorage.getItem("Airforce-api_key") || appStorage.getItem("g4f_session");
        }
        if (["custom"].includes(provider)) {
            return appStorage.getItem("Custom-api_key");
        }
        if (provider.startsWith("custom:")) {
            return appStorage.getItem("g4f_session");
        }
        if (!single && provider === "AnyProvider") {
            return {
                "Pollinations": get_api_key_by_provider("Pollinations"),
                "HuggingFace": get_api_key_by_provider("HuggingFace"),
                "Together": get_api_key_by_provider("Together"),
                "GeminiPro": get_api_key_by_provider("GeminiPro"),
                "OpenRouter": get_api_key_by_provider("OpenRouter"),
                "OpenRouterFree": get_api_key_by_provider("OpenRouterFree"),
                "Groq": get_api_key_by_provider("Groq"),
                "DeepInfra": get_api_key_by_provider("DeepInfra"),
                "Replicate": get_api_key_by_provider("Replicate"),
                "Puter": get_api_key_by_provider("Puter"),
                "Nvidia": get_api_key_by_provider("Nvidia"),
                "Ollama": get_api_key_by_provider("Ollama"),
                "Airforce": get_api_key_by_provider("Airforce"),
            }
        }
        api_key = document.querySelector(`.${provider}-api_key`)?.id || null;
        if (api_key == null) {
            api_key = document.getElementById(`${provider}-api_key`)?.id || null;
        }
        if (api_key) {
            const expires = appStorage.getItem(api_key.replace("-api_key", "-expires"));
            if (isTokenExpired(expires)) {
                appStorage.removeItem(api_key);
                appStorage.removeItem(api_key.replace("-api_key", "-expires"));
            }
            api_key = appStorage.getItem(api_key);
        }
        if (!api_key && provider.startsWith("Puter")) {
            return appStorage.getItem("puter.auth.token");
        }
        if (!api_key && ["GeminiPro", "Ollama", "Nvidia", "OpenRouterFree", "Pollinations", "Groq"].includes(provider)) {
            return appStorage.getItem("g4f_session");
        }
    }
    return api_key;
}

function setFavoriteModels(provider, defaultModel) {
    const optgroup = document.createElement('optgroup');
    optgroup.label = framework.translate("Favorite Models:");
    const favorites = JSON.parse(appStorage.getItem("favorites") || "{}");
    let selected = favorites[provider];
    if (!selected) {
        selected = {};
        if (defaultModel) {
            selected[defaultModel] = 0;
        }
    }
    Object.keys(selected).forEach((key) => {
        const option = document.createElement('option');
        option.value = key;
        option.text = modelLabel(key);
        const value_option = modelSelect.querySelector(`option[value="${key}"]`)
        if (value_option) {
            const option = value_option.cloneNode(true);
            if (typeof option.dataset.remaining === 'undefined' || option.dataset.remaining > 0) {
                option.selected = true;
            }
            optgroup.appendChild(option);
            if (optgroup.childElementCount > 5) {
                delete selected[optgroup.firstChild.value];
                optgroup.removeChild(optgroup.firstChild);
            }
        }
    });
    favorites[provider] = selected;
    appStorage.setItem("favorites", JSON.stringify(favorites));
    modelSelect.appendChild(optgroup);
}

const MAX_FAVORITE_PROVIDERS = 5;

function set_favorite_providers() {
    const optgroup = document.createElement('optgroup');
    optgroup.label = framework.translate("Favorite Providers:");
    let favorites = JSON.parse(appStorage.getItem("favorite_providers") || "null");
    if (!favorites) {
        favorites = {};
        favorites[providerSelect.value] = 0;
    }
    Object.keys(favorites).slice(-MAX_FAVORITE_PROVIDERS).forEach((key) => {
        const value_option = providerSelect.querySelector(`option[value="${key}"]`)
        if (value_option && value_option.dataset.pending !== "true") {
            const option = value_option.cloneNode(true);
            optgroup.appendChild(option);
        }
    });
    providerSelect.appendChild(optgroup);
}

function setQuotaInfo(models, quota) {
    let defaultModel = null;
    if (quota) {
        models.forEach((model) => {
            let percent;
            if (quota.buckets) {
                if (!["gemini-3-pro-preview"].includes(defaultModel)) {
                    defaultModel = null; // Use last model with enough quota as default instead of the first one
                }
                percent = (quota.buckets.filter((bucket) => bucket.modelId == model.id).pop()?.remainingFraction || 0) * 100;
                model.label = `${model.label} (${framework.translate("Remaining:")} ${percent}%)`;
            } else if (quota.models) {
                percent = (quota.models[model.id]?.quotaInfo?.remainingFraction || 0) * 100;
                model.label = `${model.label} (${framework.translate("Remaining:")} ${percent}%)`;
            } else if (quota.quota_snapshots) {
                function isPremium(model) {
                    return model.includes("claude") || model.includes("gemini") || (model != "gpt-5-mini" && model.includes("gpt-5")) || model.includes("grok");
                }
                if (isPremium(model.id)) {
                    percent = Math.max(0, quota.quota_snapshots?.premium_interactions?.percent_remaining || 0);
                    model.label = `${model.label} (${framework.translate("Remaining:")} ${percent}%)`;
                } else {
                    percent = Math.max(0, quota.quota_snapshots?.chat?.percent_remaining || 0);
                    model.label = `${model.label} (${framework.translate("Remaining:")} ${percent}%)`;
                }
            } else {
                return;
            }
            if (percent !== undefined && percent < 10) {
                model.label += ` ⚠️`;
            } else {
                model.label += ` ✅`;
            }
            model.remaining_percent = percent;
            if (!defaultModel && percent >= 10) {
                defaultModel = model.id;
                models.forEach((model) => delete model.default);
                model.default = true;
            }
        });
        if (quota && quota.hasOwnProperty("balance")) {            
            let creditsInfo = `${framework.translate("Balance:")} ${quota.balance.toFixed(2).replace(".00", "")} Pollen`;
            if (quota.balance > 0) {
                creditsInfo += " ✅";
            } else {
                creditsInfo += " ⚠️";
            }
            if (models.length > 10) {
                models.unshift({id: "credits_info", label: creditsInfo, disabled: true});
            }
        }
    }
    if (quota?.credits) {
        const percent = (quota.credits.remaining / quota.credits.total) * 100;
        let creditsInfo = `${framework.translate("Credits:")} ${quota.credits.remaining}, ${framework.translate("Remaining:")} ${percent.toFixed(2)}%`;
        if (percent >= 10) {
            creditsInfo += " ✅";
        } else {
            creditsInfo += " ⚠️";
        }
        models.unshift({id: "credits_info", label: creditsInfo, disabled: true});
        if (models.length > 10) {
            models.push({id: "credits_info", label: creditsInfo, disabled: true});
        }
    }
    if (quota?.session_usage) {
        models.push({id: "session_usage", label: `${framework.translate("Session usage:")} ${quota.session_usage.used_percent}%` + (quota.session_usage.used_percent > 90 ? " ⚠️" : " ✅"), disabled: true});
    }
    if (quota?.weekly_usage) {
        models.push({id: "weekly_usage", label: `${framework.translate("Weekly usage:")} ${quota.weekly_usage.used_percent}%` + (quota.weekly_usage.used_percent > 90 ? " ⚠️" : " ✅"), disabled: true});
    }
    if (quota?.allowanceInfo?.remaining) {
        const percent = (quota.allowanceInfo.remaining / quota.allowanceInfo.monthUsageAllowance) * 100;
        const total = (quota?.allowanceInfo?.remaining || 0) / 1e8;
        const creditsInfo = `${framework.translate("Credits:")} ${total.toFixed(2)}$, ${framework.translate("Remaining:")} ${percent.toFixed(2)}%` + (percent > 10 ? " ✅" : " ⚠️");
        models.unshift({id: "credits_info", label: creditsInfo, disabled: true});
    }
    if (quota?.total) {
        const providerInfo = quota.total > quota.offset ? `${quota.offset}/${quota.total} ${framework.translate("servers loaded ⚠️")}` : `${quota.total} ${framework.translate("servers loaded ✅")}`;
        models.unshift({id: "provider_info", label: providerInfo, disabled: true});
    }
}

// Filter models based on provider count if hideOneProviderModels is enabled
function filterModels(models, shouldFilter) {
    if (!shouldFilter || !models) return models;

    function filterArray(arr) {
        return arr.filter(model => !model.count || model.count !== 1);
    }

    return filterArray(models);
}

// Look up an option by value without relying on CSS escaping.
function findModelOption(value) {
    const options = Array.from(modelSelect?.options || []);
    const exact = options.find((opt) => opt.value === value);
    if (exact || !value) return exact;
    // ?model= links (e.g. from the models page) may differ in case or omit
    // the vendor prefix ("gpt-4o" for "openai/gpt-4o").
    const lower = String(value).toLowerCase();
    return options.find((opt) => opt.value.toLowerCase() === lower)
        || options.find((opt) => opt.value.toLowerCase().endsWith("/" + lower));
}

// Set once every provider source has been rendered, so the saved provider
// placeholder is not re-added after it was resolved or dropped.
let providersFullyLoaded = false;

// Show the saved provider/model in the dropdowns while the lists are still
// loading, so the selection isn't replaced by a generic placeholder.
function seedSavedSelection() {
    const savedProvider = appStorage.getItem("provider");
    if (!providersFullyLoaded && providerSelect && savedProvider && !providerSelect.querySelector(`option[value="${savedProvider}"]`)) {
        const option = document.createElement("option");
        option.value = savedProvider;
        option.text = savedProvider;
        option.dataset.pending = "true";
        option.selected = true;
        providerSelect.appendChild(option);
    }
    renderLoadingModelOptions();
}

// Fill the model dropdown while its list is loading: the saved model when
// there is one, otherwise the default/auto entry.
function renderLoadingModelOptions() {
    if (!modelSelect) return;
    const savedModel = appStorage.getItem("model");
    modelSelect.innerHTML = savedModel
        ? `<option value="${escapeHtml(savedModel)}" selected>${escapeHtml(modelLabel(savedModel))}</option>`
        : `<option value="" selected>${framework.translate("Model: Default")}</option>`;
}

// Drop the placeholder provider option once the real one is available.
function clearPendingProviderOption() {
    if (!providerSelect) return;
    const pendingOptions = Array.from(providerSelect.querySelectorAll('option[data-pending="true"]'));
    if (pendingOptions.length === 0) return;
    const value = pendingOptions[0].value;
    const wasSelected = providerSelect.value === value;
    const real = Array.from(providerSelect.options).find((opt) => opt.value === value && opt.dataset.pending !== "true");
    if (!real) return;
    if (wasSelected) providerSelect.value = value;
    pendingOptions.forEach((opt) => opt.remove());
}

// Drop the placeholder provider option after all provider sources loaded, so
// a provider that no longer exists doesn't linger in the dropdown.
function dropUnresolvedProviderOption() {
    providersFullyLoaded = true;
    if (!providerSelect) return false;
    const pendingOptions = Array.from(providerSelect.querySelectorAll('option[data-pending="true"]'));
    if (pendingOptions.length === 0) return false;
    const wasSelected = providerSelect.value === pendingOptions[0].value;
    pendingOptions.forEach((opt) => opt.remove());
    if (wasSelected) providerSelect.selectedIndex = 0;
    return wasSelected;
}

// Select the saved provider once every provider source has been rendered.
// Falls back to the first entry (auto) when nothing is saved.
function selectSavedProvider() {
    if (!providerSelect) return;
    const savedProvider = appStorage.getItem("provider");
    if (savedProvider) {
        // Disabled providers remain selectable, so a saved disabled
        // provider is restored instead of falling back to auto.
        const usable = Array.from(providerSelect.options).filter((opt) => opt.dataset.pending !== "true");
        const lower = savedProvider.toLowerCase();
        // ?provider= is matched case-insensitively ("openrouter" → "OpenRouter").
        const option = usable.find((opt) => opt.value === savedProvider)
            || usable.find((opt) => opt.value.toLowerCase() === lower);
        if (option) {
            providerSelect.value = option.value;
            if (option.value !== savedProvider) appStorage.setItem("provider", option.value);
            return;
        }
    }
    const selected = providerSelect.options[providerSelect.selectedIndex];
    if (selected && !selected.disabled && selected.dataset.pending !== "true") return;
    const fallback = Array.from(providerSelect.options).find((opt) => !opt.disabled && opt.dataset.pending !== "true");
    if (fallback) providerSelect.value = fallback.value;
}

// Restore the saved model once the list is rendered. Without a saved model the
// default-flagged selection is kept, falling back to the first selectable
// model (auto).
function restoreSelectedModel() {
    if (!modelSelect) return;
    const saved = appStorage.getItem("model");
    if (saved) {
        const option = findModelOption(saved);
        if (option && !option.disabled) {
            modelSelect.value = option.value;
            return;
        }
        // A model asked for in the URL (?model=) stays selected even when
        // the provider's list does not name it: most providers accept any id.
        if (window.urlRequestedModel && window.urlRequestedModel === saved) {
            const custom = document.createElement("option");
            custom.value = saved;
            custom.text = modelLabel(saved);
            custom.dataset.fromUrl = "true";
            modelSelect.appendChild(custom);
            modelSelect.value = saved;
            return;
        }
    }
    const selected = modelSelect.options[modelSelect.selectedIndex];
    if (selected && selected.value && !selected.disabled) return;
    const fallback = Array.from(modelSelect.options).find((opt) => opt.value && !opt.disabled);
    if (fallback) modelSelect.value = fallback.value;
}

function setProviderModels(models, provider, quota=null) {
    const hideOneProvider = appStorage.getItem("hideOneProviderModels") === "true";

    // Filter models if the setting is enabled
    if (hideOneProvider && models) {
        models = filterModels(models, true);
    }

    modelSelect.innerHTML = '';
    const option = providerSelect.options[providerSelect.selectedIndex];
    if (option) option.text = option.text.replaceAll(" 🟢", "") + (quota ? " 🟢" : "");
    function addOptions(group, models) {
        setQuotaInfo(models, quota);
        models.forEach((model, i) => {
            if (!model.models) {
                let option = document.createElement('option');
                option.dataset.label = model.label || model.id || model;
                // Capability tags (🎨 👓 🧰 🧠 🆓 …) from the raw provider data,
                // e.g. OpenRouter's architecture / supported_parameters.
                const converted = window.convertModel && model.id ? convertModel(model) : null;
                const tags = (converted && converted.tags || "").trim();
                const cost = converted && converted.cost_label;
                let text = modelLabel(model.label || model.id || model);
                if (cost && !text.includes(cost)) text += ` (${cost})`;
                if (tags && !text.includes(tags)) text += ` ${tags}`;
                option.value = model.id || model;
                option.text = text;
                const type = model.type || (converted && converted.type);
                if (type) {
                    option.dataset.type = type;
                }
                if (model.audio || (converted && converted.audio)) {
                    option.dataset.audio = "true";
                }
                if (model.remaining_percent !== undefined) {
                    option.dataset.remaining = model.remaining_percent;
                }
                group.appendChild(option);
                if (model.default) {
                    option.selected = true;
                }
                if (model.disabled) {
                    option.disabled = true;
                }
            } else {
                let optgroup = document.createElement('optgroup');
                optgroup.label = model.group;
                addOptions(optgroup, model.models);
                if (optgroup.childElementCount == 0) {
                    return;
                }
                modelSelect.appendChild(optgroup);
            }
        });
    }
    if (Array.isArray(models)) {
        addOptions(modelSelect, models);
        if (models.length > 2) {
            const defaultModel = models.map(m => m.models?.find(m => m.default) || m).find(m => m.default)?.id;
            setFavoriteModels(provider, defaultModel);
        }
        restoreSelectedModel();
    }
}
async function get_quota(provider) {
    if (!provider || provider == "AnyProvider" || provider.startsWith("custom:") || provider.startsWith("pa:")) {
        return;
    }
    const url = `${framework.backendUrl}/backend-api/v2/health/${provider}`;
    const api_key = get_api_key_by_provider(provider, true);
    let response;
    try {
        response = await fetch(url, { method: 'GET', headers: api_key ? {"x-api-key": api_key} : {} });
    } catch (e) {
        // Backend absent/unreachable: quota is optional UI, just warn.
        console.warn(`Quota check failed for provider ${provider}:`, e);
        return;
    }
    // Without a backend the health endpoint answers with an HTML error
    // page; parsing that as JSON throws a misleading SyntaxError.
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("json")) {
        console.warn(`Quota check unavailable for provider ${provider} (HTTP ${response.status})`);
        return;
    }
    let data;
    try {
        data = await response.json();
    } catch (e) {
        console.warn(`Quota check parse failed for provider ${provider}:`, e);
        return;
    }
    if (response.status == 401 || (data && data.error && data.error.code == 401)) {
        let input = document.querySelector(`.${provider}-api_key`);
        if (!input) {
            input = document.getElementById(`${provider}-api_key`);
        }
        console.warn("Unauthorized access for provider:", provider);
        if (input) {
            input.value = "";
            input.dataset.value = "";
            appStorage.removeItem(input.id);
            input.placeholder = framework.translate("Invalid API key");
        }
    }
    if (!response.ok) {
        console.warn(`Quota check unavailable for provider ${provider} (HTTP ${response.status})`);
        return undefined;
    }
    return data?.quota;
}
async function refreshModels(provider) {
    // PA providers expose models via the pa providers list, not the models API
    if (provider && String(provider).startsWith("pa:")) {
        const paId = provider.slice(3);
        let paEntry = window._paProviders && window._paProviders.find(p => p.id === paId);
        if (!paEntry) {
            // PA list not loaded yet (e.g. /pa/providers failed) — fall back
            // to the cached PA provider entry so models still render.
            const cachedPa = await window.cache?.get(`pa:${paId}`, true);
            if (cachedPa && Array.isArray(cachedPa.models) && cachedPa.models.length > 0) {
                console.log("PA providers not loaded, using cached entry for:", paId);
                paEntry = cachedPa;
            }
        }
        console.log("PA provider entry for provider:", provider, paEntry);
        if (paEntry && Array.isArray(paEntry.models) && paEntry.models.length > 0) {
            setProviderModels(paEntry.models, provider);
            window.cache?.set(`pa:${paId}`, paEntry);
        }
        return;
    }
    // Stale-while-revalidate: render cached models immediately (even when
    // expired), then re-fetch in the background and re-render when the
    // fresh list differs.
    await window.cache?.models?.swr(
        provider,
        async () => {
            const [new_models, quota] = await Promise.all([api('models', provider), get_quota(provider)]);
            if (!new_models) {
                throw new Error("No models available for provider: " + provider);
            }
            setQuotaInfo(new_models, quota);
            // Quota labels are UI-only — strip them before caching so stale
            // copies don't accumulate "Remaining: x%" suffixes.
            new_models.forEach((model) => {
                delete model.remaining_percent;
                if (model.label) {
                    model.label = model.label.replaceAll(" ✅", "").replaceAll(" ⚠️", "");
                }
            });
            return new_models;
        },
        (cached) => {
            // Skip rendering when the user switched to another provider in
            // the meantime — the cached copy belongs to a stale request.
            if ((providerSelect?.value || "default") !== provider) return;
            setProviderModels(cached, provider);
        }
    ).catch((e) => {
        console.warn("Models API failed for provider:", provider, e);
    });
}
async function loadClientModels() {
    renderLoadingModelOptions();
    const cacheProvider = providerSelect?.value || "default";
    // Stale-while-revalidate: render cached models immediately (even when
    // expired), then re-fetch in the background and re-render when the
    // fresh list differs.
    const renderModels = (models) => {
        // Skip rendering when the user switched to another provider in the
        // meantime — the fetch belongs to a stale request.
        if ((providerSelect?.value || "default") !== cacheProvider) return;
        setQuotaInfo(models, null);
        modelSelect.innerHTML = '';
        models.forEach(model => {
            if (window.isValidModel && !isValidModel(model)) {
                return;
            }
            const opt = document.createElement('option');
            opt.value = model.id;
            opt.text = modelLabel(model.label);
            if (model.type) {
                opt.dataset.type = model.type;
            }
            if (model.audio) {
                opt.dataset.audio = model.audio;
            }
            if (model.remaining_percent !== undefined) {
                opt.dataset.remaining = model.remaining_percent;
            }
            if (model.default) {
                opt.selected = true;
            }
            if (model.disabled) {
                opt.disabled = true;
            }
            modelSelect.appendChild(opt);
        });
        if (models.length > 2) {
            setFavoriteModels(providerSelect?.value, window.client?.defaultModel || models[0].id);
        }
        restoreSelectedModel();
    };
    await window.cache?.models?.swr(
        cacheProvider,
        async () => {
            const [models, quota] = await Promise.all([window.client.models.list(), window.client.getQuota().catch(() => undefined)]);
            setQuotaInfo(models, quota);
            // Quota labels are UI-only — strip them before caching so stale
            // copies don't accumulate "Remaining: x%" suffixes.
            models.forEach((model) => {
                delete model.remaining_percent;
                if (model.label) {
                    model.label = model.label.replaceAll(" ✅", "").replaceAll(" ⚠️", "");
                }
            });
            return models;
        },
        renderModels
    ).catch((err) => {
        console.warn('Model load failed:', err);
        // Keep cached options if available, otherwise clear the dropdown.
        if (modelSelect.querySelector('option[value=""]')) {
            modelSelect.innerHTML = "";
        }
    });
}
async function loadProviderModels(provider=null) {
    const isLoading = !!provider;
    if (!provider) {
        provider = providerSelect?.value;
    }
    if (!provider) {
        modelSelect.classList.add("hidden");
        return;
    }
    if (isLoading && providerSelect) {
        providerSelect.value = provider;
    }
    clearPendingProviderOption();
    // Keep showing the saved model while the new list is being fetched.
    seedSavedSelection();
    modelSelect.name = `model[${provider}]`;
    modelSelect.classList.remove("hidden");
    if (await initClient()) {
        return;
    }
    await refreshModels(provider);
};
addonsLoaded.then(() => {
    if (providerSelect) {
        providerSelect.addEventListener("change", async () => {
            await loadProviderModels()
            const favorites = appStorage.getItem("favorite_providers") ? JSON.parse(appStorage.getItem("favorite_providers")) : {};
            const selected = providerSelect.options[providerSelect.selectedIndex];
            console.log("Selected provider:", providerSelect.value, selected);
            if (!favorites[providerSelect.value]) {
                const option = selected.cloneNode(true);
                const optgroup = providerSelect.querySelector('optgroup:last-child');
                if (optgroup) {
                    optgroup.appendChild(option);
                }
            }
            const selected_values = favorites[providerSelect.value] ? favorites[providerSelect.value] + 1 : 1;
            delete favorites[providerSelect.value];
            favorites[providerSelect.value] = selected_values;
            // Keep only the most recently used providers.
            const keep = Object.keys(favorites).slice(-MAX_FAVORITE_PROVIDERS);
            Object.keys(favorites).forEach((key) => {
                if (!keep.includes(key)) delete favorites[key];
            });
            const favGroup = providerSelect.querySelector('optgroup:last-child');
            favGroup?.querySelectorAll('option').forEach((opt) => {
                if (!keep.includes(opt.value)) opt.remove();
            });
            appStorage.setItem("favorite_providers", JSON.stringify(favorites));
        });
    }
    modelSelect.addEventListener("change", () => {
        const favorites = appStorage.getItem("favorites") ? JSON.parse(appStorage.getItem("favorites")) : {};
        const selected = favorites[providerSelect?.value] || {};
        const selectedOption = modelSelect.options[modelSelect.selectedIndex];
        console.log("Selected model:", modelSelect.value, selectedOption);
        if (!selected[modelSelect.value]) {
            const option = selectedOption.cloneNode(true);
            const optgroup = modelSelect.querySelector('optgroup:last-child');
            if (optgroup) {
                optgroup.appendChild(option);
                if (optgroup.childElementCount > 5) {
                    delete selected[optgroup.firstChild.value];
                    optgroup.removeChild(optgroup.firstChild);
                }
            }
        }
        const selected_values = selected[modelSelect.value] ? selected[modelSelect.value] + 1 : 1;
        delete selected[modelSelect.value];
        selected[modelSelect.value] = selected_values;
        favorites[providerSelect?.value] = selected;
        appStorage.setItem("favorites", JSON.stringify(favorites));
    });
});

async function save_storage(settings=false) {
    let filename = `${settings ? 'settings' : 'chat'} ${new Date().toLocaleString()}.json`.replaceAll(":", "-");
    let data = {"options": {"g4f": ""}};
    if (!settings) {
        const conversations = await list_conversations();
        conversations.forEach((conversation) => {
            data[`conversation:${conversation.id}`] = conversation;
        });
    }
    for (let i = 0; i < appStorage.length; i++) {
        let key = appStorage.key(i);
        let item = appStorage.getItem(key);
        if (key.startsWith("conversation:")) {
            if (!settings) {
                data[key] = JSON.parse(item);
            }
        } else if (key.startsWith("bucket:")) {
            if (!settings) {
                data[key] = item;
            }
        } else if (settings && !key.endsWith("-form") && !key.endsWith("user")) {
            data["options"][key] = item;
        } 
    }
    data = JSON.stringify(data, null, 4);
    const blob = new Blob([data], {type: 'application/json'});
    const elem = window.document.createElement('a');
    elem.href = window.URL.createObjectURL(blob);
    elem.download = filename;        
    document.body.appendChild(elem);
    elem.click();        
    document.body.removeChild(elem);
}

async function get_recognition_language() {
    const lang = document.getElementById("recognition-language")?.value;
    if (lang) {
        return lang;
    }
    const language = framework.getLanguage();
    if (language == "en") {
        return "en-US";
    }
    let locale = language;
    if (!locale.includes("-")) {
        locale = appStorage.getItem(language);
        if (locale) {
            return locale;
        }
        try {
            const prompt = 'Response the full locale in JSON. Example: {"locale": "en-US"} Language: ' + language
            const response = await framework.query(prompt, true);
            locale = (await response.json()).locale || language;
            if (locale.includes("-")) {
                appStorage.setItem(language, locale);
            }
        } catch (e) {
            add_error(e, true);
        }
    }
    return locale;
}

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let stopRecognition = () => {};
if (SpeechRecognition) {
    const microLabel = document.querySelector(".micro-label");
    const mircoIcon = microLabel.querySelector("i");
    mircoIcon.classList.add("fa-microphone");
    mircoIcon.classList.remove("fa-microphone-slash");

    const recognition = new SpeechRecognition();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    let startValue;
    let buffer;
    let lastDebounceTranscript;
    recognition.onstart = function() {
        startValue = userInput.value;
        lastDebounceTranscript = "";
        userInput.readOnly = true;
        buffer = "";
    };
    recognition.onend = function() {
        if (buffer) {
            userInput.value += `${startValue ? startValue + "\n" : ""}${buffer}`;
            buffer = "";
            window.resizeUserInput?.();
            count_input();
        }
        if (microLabel.classList.contains("recognition")) {
            recognition.start();
        } else {
            userInput.readOnly = false;
            userInput.focus();
        }
    };
    recognition.onresult = function(event) {
        if (!event.results) {
            return;
        }
        let result = event.results[event.resultIndex];
        let isFinal = result.isFinal && (result[0].confidence > 0);
        let transcript = result[0].transcript;
        if (isFinal) {
            if(transcript == lastDebounceTranscript) {
                return;
            }
            lastDebounceTranscript = transcript;
        }
        if (transcript) {
            inputCount.innerText = transcript;
            if (isFinal) {
                buffer = `${buffer ? buffer + "\n" : ""}${transcript.trim()}`;
            }
        }
    };

    stopRecognition = ()=>{
        if (microLabel.classList.contains("recognition")) {
            microLabel.classList.remove("recognition");
            recognition.stop();
            count_input();
            return true;
        }
        return false;
    }

    microLabel.addEventListener("click", async (e) => {
        if (!stopRecognition()) {
            microLabel.classList.add("recognition");
            microLabel.querySelector("*").innerText = framework.translate("Recognition On");
            recognition.lang = await get_recognition_language();
            recognition.start();
        } else {
            microLabel.querySelector("*").innerText = framework.translate("Recognition Off");
        }
    });
}

export default {
    api,
    read_response,
    get_api_key_by_provider,
    setFavoriteModels,
    set_favorite_providers,
    setQuotaInfo,
    setProviderModels,
    get_quota,
    refreshModels,
    loadClientModels,
    loadProviderModels,
    seedSavedSelection,
    clearPendingProviderOption,
    dropUnresolvedProviderOption,
    selectSavedProvider,
    save_storage,
    get_recognition_language,
    stopRecognition
}