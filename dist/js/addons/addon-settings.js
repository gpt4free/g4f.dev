/* ================================================================== *
 * Addon: Settings UI
 *
 * Settings panel UI, storage, search, and configuration management.
 * ================================================================== */

(function () {
    'use strict';

    ChatAddons.register({
        id: 'builtin:settings',
        name: 'Settings UI',
        version: '1.0.0',
        description: 'Settings panel UI, storage, search, and configuration management.',
        author: 'g4f',
        builtin: true,
        permissions: ['storage:local', 'dom:write', 'dom:query'],

        load() {
            return (async () => {})
        }
    });
})();

const register_settings_storage = async () => {
    const optionElements = document.querySelectorAll(optionElementsSelector);
    optionElements.forEach((element) => {
        const storageKey = element.dataset.storageKey || element.id;
        if (element.type == "textarea") {
            element.addEventListener('input', async (event) => {
                appStorage.setItem(storageKey, element.value);
            });
        } else {
            element.addEventListener('change', async (event) => {
                switch (element.type) {
                    case "checkbox":
                        appStorage.setItem(storageKey, element.checked);
                        if (storageKey === "countTokens") {
                            window.countTokensEnabled = element.checked;
                            count_input();
                        }
                        break;
                    case "select-one":
                        appStorage.setItem(storageKey, element.value);
                        break;
                    case "url":
                    case "text":
                    case "number":
                        appStorage.setItem(storageKey, element.value);
                        break;
                    default:
                        console.warn("Unresolved element type");
                }
            });
        }
        if (element.id.endsWith("-api_key")) {
            element.addEventListener('focus', async (event) => {
                if (element.dataset.value) {
                    element.value = element.dataset.value
                }
            });
            element.addEventListener('blur', async (event) => {
                element.dataset.value = element.value;
                if (element.value) {
                    element.placeholder = element.value && element.value.length >= 22 ? (element.value.substring(0, 12)+"*".repeat(12)+element.value.substring(element.value.length-12)) : "*".repeat(element.value.length);
                } else if (element.placeholder != "api_key") {
                    element.placeholder = "";
                }
                element.value = ""
            });
        }
        // Handle Custom-api_base changes to update custom provider dropdown
        if (element.id === "Custom-api_base") {
            element.addEventListener('input', async (event) => {
                updateCustomProviderOption(element.value);
            });
            element.addEventListener('change', async (event) => {
                updateCustomProviderOption(element.value);
            });
        }
        // Handle log_routing toggle to enable/disable routing
        if (element.id === "log_routing") {
            element.addEventListener('change', (event) => {
                framework.logUrl = element.checked ? `${framework.backendUrl}/api` : '';
                localStorage.setItem('log_routing', element.checked);
            });
        }
        // Handle hideOneProviderModels changes to refresh model list
        if (element.id === "hideOneProviderModels") {
            element.addEventListener('change', async (event) => {
                // Refresh the current provider's models with the new filter applied
                await refreshModels(providerSelect?.value);
            });
        }
    });
}

function updateCustomProviderOption(apiBaseValue) {
    const customOptgroup = document.getElementById("custom-providers-optgroup");
    if (!customOptgroup) return;

    const existingOption = customOptgroup.querySelector('option[value="Custom"]');

    if (apiBaseValue && apiBaseValue.trim()) {
        if (!existingOption) {
            const customOption = document.createElement("option");
            customOption.value = "Custom";
            customOption.dataset.live = "true";
            customOption.dataset.custom = "true";
            customOption.text = "Custom provider";
            customOptgroup.appendChild(customOption);
        }
    } else {
        if (existingOption) {
            existingOption.remove();
        }
    }
}

window.load_settings = async (provider_options) => {
    await register_settings_storage();
    await load_settings_storage();

    Object.entries(provider_options).forEach(
        ([provider_name, option]) => load_provider_option(option.querySelector("input"), provider_name)
    );
}

const load_settings_storage = async () => {
    const optionElements = document.querySelectorAll(optionElementsSelector);
    optionElements.forEach((element) => {
        const storageKey = element.dataset.storageKey || element.id;
        let value = appStorage.getItem(storageKey);
        if (value == null && element.dataset.value) {
            value = element.dataset.value;
        }
        if (value) {
            switch (element.type) {
                case "checkbox":
                    element.checked = value === "true";
                    break;
                case "select-one":
                    element.value = value;
                    break;
                case "url":
                case "text":
                case "number":
                case "textarea":
                    if (element.id.endsWith("-api_key")) {
                        element.placeholder = value && value.length >= 22 ? (value.substring(0, 12)+"*".repeat(12)+value.substring(value.length-12)) : "*".repeat(value ? value.length : 0);
                        element.dataset.value = value;
                    } else {
                        element.value = value == null ? element.dataset.value : value;
                    }
                    break;
                default:
                    console.warn("`Unresolved element type:", element.type);
            }
        }
    });
}

const say_hello = async () => {
    const tokens = framework.translate(`Hello! How can I assist you today?`).split(" ").map((token) => token + " ");

    let to_modify = document.querySelector(`.welcome-message`);
    if (!to_modify) {
        const message_container = document.createElement("div");
        message_container.innerHTML = `
            <div class="message">
                <div class="assistant">
                    ${gpt_image}
                    <i class="fa-regular fa-phone-arrow-down-left"></i>
                </div>
                <div class="content">
                    <p class=" welcome-message"></p>
                </div>
            </div>
        `;
        chatBody.appendChild(message_container.firstElementChild);
    } else {
        to_modify.textContent = "";
    }

    to_modify = document.querySelector(`.welcome-message`);
    for (const token of tokens) {
        await new Promise(resolve => setTimeout(resolve, (Math.random() * (100 - 200) + 100)))
        to_modify.textContent += token;
    }
}

// Estimate a token count without downloading a tokenizer bundle. The exact
// tokenizers are large (o200k_base is ~780 KiB compressed) and were the
// biggest first-interaction cost, so the chat page estimates instead:
// roughly 4 characters per token for Latin script, while CJK characters and
// other wide glyphs map closer to one token each.
function estimate_tokens(text) {
    if (!text || Array.isArray(text)) {
        return 0;
    }
    const value = String(text);
    const wide = value.match(/[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/g)?.length || 0;
    const rest = value.length - wide;
    return Math.max(0, wide + Math.ceil(rest / 4));
}

function count_tokens(model, text, prompt_tokens = 0) {
    if (!text) {
        return 0;
    }
    if (model) {
        if (window.llamaTokenizer)
        if (model.startsWith("llama") || model.startsWith("codellama")) {
            return llamaTokenizer.encode(text).length;
        }
        if (window.mistralTokenizer)
        if (model.startsWith("mistral") || model.startsWith("mixtral")) {
            return mistralTokenizer.encode(text).length;
        }
    }
    if (window.GPTTokenizer_cl100k_base && (model?.startsWith("gpt-3") || model == "gpt-4")) {
        model = model?.startsWith("gpt-3") ? "gpt-3.5-turbo" : "gpt-4"
        return GPTTokenizer_cl100k_base?.encode(text, model).length;
    } else if (window.GPTTokenizer_o200k_base) {
        return GPTTokenizer_o200k_base?.encode(text, model).length;
    }
    // No tokenizer loaded: prefer real usage data, otherwise estimate.
    return prompt_tokens || estimate_tokens(text);
}

function count_words(text) {
    return text.match(/[\p{L}\p{N}_][\p{L}\p{M}\p{N}_]*(?:['’][\p{L}\p{M}\p{N}_]+)*/gu)?.length || 0;
}

function count_chars(text) {
    return text.match(/[^\s\p{P}]/gu)?.length || 0;
}

function calculateBase64Size(base64String) {
    // Remove any whitespace that might be in the base64 string
    const cleanBase64 = base64String.replace(/\s/g, '');
    // Each base64 character represents 6 bits, and padding is accounted for
    const padding = (cleanBase64.match(/=/g) || []).length;
    const sizeInBytes = Math.floor((cleanBase64.length * 3) / 4) - padding;
    return sizeInBytes;
}

function get_media_size(text) {
    if (Array.isArray(text) || !text) {
        return null;
    }

    // Check for base64-encoded image in markdown format: [![alt](data:image/...))](...)
    const imageMarkdownMatch = text.match(/!\[.*?\]\(data:image\/[^;]+;base64,([A-Za-z0-9+/=]+)\)/);
    if (imageMarkdownMatch && imageMarkdownMatch[1]) {
        return calculateBase64Size(imageMarkdownMatch[1]);
    }

    // Check for base64-encoded media in video/audio tags: <video controls src="data:..."></video>
    const mediaTagMatch = text.match(/<(?:video|audio)[^>]*src="data:[^;]+;base64,([A-Za-z0-9+/=]+)"/);
    if (mediaTagMatch && mediaTagMatch[1]) {
        return calculateBase64Size(mediaTagMatch[1]);
    }

    return null;
}

function formatPriceValue(value) {
    if (value === null || value === undefined || value === "") {
        return "";
    }
    let text = String(value).trim();
    // Provider price strings occasionally carry a multiplier-style suffix
    // such as "x0000001"/"x0000000". It is metadata, not part of the price.
    text = text.replace(/[x×]\s*0{5,}\d+\b/gi, "").trim();
    const n = Number(text);
    if (!Number.isFinite(n) || n <= 0) {
        return "";
    }
    // Prices at or below 1e-6 would only add zero-noise to the token count
    // (for example 0.0000001 or 0.0000000).
    if (n < 0.000001) {
        return "";
    }
    let formatted = n < 0.001 ? n.toFixed(7) : n.toFixed(3);
    return formatted.replace(/0+$/, "").replace(/\.$/, "");
}

function count_words_and_tokens(text, model, completion_tokens, prompt_tokens, estimated_cost=null) {
    if (Array.isArray(text) || !text) {
        return "";
    }

    let addEstimatedCost = "";
    if (estimated_cost !== null) {
        const price = formatPriceValue(estimated_cost);
        if (price) {
            addEstimatedCost = `, ${price}$`;
        }
    }
    
    // Check if the message contains media (image/video)
    const mediaSize = get_media_size(text);
    if (mediaSize !== null) {
        // Show size instead of word/token count for media responses
        return `(${formatFileSize(mediaSize)}${addEstimatedCost})`;
    }
    
    text = filter_message(text);
    return `(${count_words(text)} ${framework.translate('words')}, ${count_chars(text)} ${framework.translate('chars')}, ${completion_tokens ? completion_tokens : count_tokens(model, text, prompt_tokens)} ${framework.translate('tokens')}${addEstimatedCost})`;
}

let countFocus = userInput;

const count_input = async () => {
    const countTokensEnabled = appStorage.getItem("countTokens") != "false" && count_words_and_tokens instanceof Function;
    if (countTokensEnabled && countFocus.value) {
        if (window.matchMedia("(pointer:coarse)").matches) {
            inputCount.innerText = `(${count_tokens(get_selected_model(), countFocus.value)} ${framework.translate("tokens", false)})`;
        } else {
            inputCount.innerText = count_words_and_tokens(countFocus.value, get_selected_model());
        }
    } else {
        inputCount.innerText = "";
    }
};
addonsLoaded.then(() => {
        window.countTokensEnabled = appStorage.getItem("countTokens") !== "false";
        for (const field of [userInput, chatPrompt]) {
            if (!field) continue;
            const updateCount = () => {
                countFocus = field;
                count_input();
            };
            field.addEventListener("focus", updateCount);
            field.addEventListener("input", updateCount);
        }
        window.addEventListener("hashchange", async (event) => {
            if (window.iframe_container) window.iframe_container.classList.add("hidden");
            if (window.iframe) window.iframe.src = "";
            const locationHash = window.location.hash.substring(1);
            
            if (locationHash == "login") {
                if (window.G4FOAuth) {
                    window.G4FOAuth.authorize(window.location.origin + window.location.pathname, {
                        conversation: window.conversation_id || null,
                    });
                } else {
                    const loginUrl = '/members.html?redirect=' + encodeURIComponent(location.href.split('#')[0]) + '&conversation=' + encodeURIComponent(window.conversation_id);
                    // Inside an iframe: open login in a popup instead of
                    // navigating the frame away from the chat.
                    if (!(window.G4FOAuth && window.G4FOAuth.openAuthPopup && window.G4FOAuth.openAuthPopup(loginUrl))) {
                        window.location.href = loginUrl;
                    }
                }
                return;
            }
            if (locationHash == "menu" || locationHash == "settings") {
                if (locationHash == "settings") {
                    open_settings();
                }
                return;
            }
            hide_sidebar(true);
            if (locationHash === "private" && window.privateChat) return;
            if (!locationHash || locationHash === "new" || locationHash === "private") {
                await new_conversation(locationHash === "private");
            } else {
                // Back/Forward already moved the history pointer.
                await set_conversation(conversationIdFromHash(locationHash), false);
            }
        });
});

function open_settings() {
    if (settings.classList.contains("hidden")) {
        chat.classList.add("hidden");
        sidebar.classList.remove("shown");
        settings.classList.remove("hidden");
        add_url_to_history("#settings");
    } else {
        settings.classList.add("hidden");
        chat.classList.remove("hidden");
        const target = window.conversation_id ? `#${encodeURIComponent(window.conversation_id)}` : window.location.search;
        add_url_to_history(window.privateChat ? "#private" : target);
    }
    logStorage?.classList.add("hidden");
}

export default {
    register_settings_storage,
    load_settings_storage,
    updateCustomProviderOption,
    say_hello,
    count_tokens,
    estimate_tokens,
    count_words,
    count_chars,
    count_words_and_tokens,
    count_input,
    open_settings,
};