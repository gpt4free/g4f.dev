/* ================================================================== *
 * Addon: Ask GPT
 *
 * Core ask_gpt implementation for sending prompts to providers and handling responses.
 * ================================================================== */

(function () {
    'use strict';

    ChatAddons.register({
        id: 'builtin:ask-gpt',
        name: 'Ask GPT',
        version: '1.0.0',
        description: 'Core ask_gpt implementation for sending prompts to providers and handling responses.',
        author: 'g4f',
        builtin: true,
        permissions: ['net:fetch', 'dom:write', 'dom:query'],

        load() {
            return (async () => {})
        }
    })
})();

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------
async function safe_remove_cancel_button() {
    for (let key in controller_storage) {
        if (!controller_storage[key].signal.aborted) {
            return;
        }
    }
    stop_generating.classList.add("stop_generating-hidden");
    if (wakeLock) {
        wakeLock.release();
        wakeLock = null;
    }
}


function get_selected_model() {
    let model = null;
    if (modelSelect.selectedIndex >= 0) {
        model = modelSelect.options[modelSelect.selectedIndex];
    }
    return model?.value ? model.value : null;
}

// The text of a message, which is a list when it has attachments.
function get_message_text(message) {
    if (!Array.isArray(message)) {
        return `${message ?? ""}`;
    }
    return message.map((part) => typeof part === "string" ? part : part?.text).filter(Boolean).join("\n");
}

// What to search for: the first line, without the label "Search:" or "Question:".
function get_search_query(message) {
    const line = get_message_text(message).split("\n").map((text) => text.trim()).find(Boolean) || "";
    return line.replace(/^(?:web search|search(?: for)?|look up|query|question)\s*:\s*(?=\S)/i, "");
}

// ------------------------------------------------------------------
// Main ask flow
// ------------------------------------------------------------------
// `route` sends this one request elsewhere without changing the selection
// (used by the auto-model fallback): {client} uses that client instead of
// window.client, {backend: true} uses the backend server's conversation API;
// {label} names the provider in the message header.
const ask_gpt = async (message_id, message_index = -1, regenerate = false, provider = null, model = null, action = null, message = null, route = null) => {
    if (!model && !provider) {
        model = get_selected_model() || appStorage.getItem('model');
        provider = providerSelect?.value || appStorage.getItem('provider');
    }
    const activeClient = route?.backend ? null : (route?.client || window.client);
    const selectedOption = modelSelect.options[modelSelect.selectedIndex];
    const modelType = selectedOption?.dataset.type || 'chat';
    const is_youtube = provider == "YouTube";
    let conversation = await get_conversation(window.conversation_id);
    if (!conversation) {
        return;
    }
    await requestWakeLock();
    let messages = prepare_messages(conversation.items, is_youtube ? -1 : message_index, action=="continue" || is_youtube);
    message_storage[message_id] = "";
    stop_generating.classList.remove("stop_generating-hidden");

    chatBody.querySelectorAll('.suggestions').forEach((suggestions_el) => suggestions_el.remove());
    if (countTokensEnabled) {
        let count_total = chatBody.querySelector('.count_total');
        count_total ? count_total.parentElement.removeChild(count_total) : null;
    }

    const message_el = document.createElement("div");
    message_el.classList.add("message");
    if (message_index != -1 || regenerate) {
        message_el.classList.add("regenerate");
    }
    message_el.innerHTML = `
        <div class="assistant">
            ${gpt_image}
            <i class="fa-solid fa-xmark"></i>
            <i class="fa-regular fa-phone-arrow-down-left"></i>
        </div>
        <div class="content">
            <div class="provider" data-provider="${provider}"></div>
            <div class="content_inner"><span class="cursor"></span></div>
            <div class="count"></div>
        </div>
    `;
    if (message_index == -1) {
        chatBody.appendChild(message_el);
    } else {
        const parent_message = chatBody.querySelector(`.message[data-index="${message_index}"]`);
        if (!parent_message) {
            return;
        }
        parent_message.after(message_el);
    }
    // For the Stop button, which also works before the request is sent.
    controller_storage[message_id] = new AbortController();
    const { signal } = controller_storage[message_id];
    // An earlier attempt of this message can have failed.
    delete error_storage[message_id];

    const content_el = message_el.querySelector('.content');
    const content_map = content_storage[message_id] = {
        container: message_el,
        content: content_el,
        inner: content_el.querySelector('.content_inner'),
        count: content_el.querySelector('.count'),
        message_index: message_index,
    }
    async function finish_message() {
        let final_message  = null;
        // Handle tool calls if any
        if (tool_calls_storage[message_id] && mcpClient) {
            const tool_calls = Object.values(tool_calls_storage[message_id]);
            delete tool_calls_storage[message_id];
            await handleToolCalls(tool_calls, messages, model, provider, message_id, finish_message);
            // Remove spinner/loading indicator after tool call is handled
            if (content_storage[message_id] && content_storage[message_id].inner) {
                let spinner = content_storage[message_id].inner.querySelector('.tool-call-spinner');
                if (spinner) spinner.remove();
            }
        }
        if (finish_storage[message_id] || message_storage[message_id] || reasoning_storage[message_id]?.status || reasoning_storage[message_id]?.text) {
            const message_provider = message_id in provider_storage ? provider_storage[message_id] : null;
            let usage = {};
            if (usage_storage[message_id]) {
                usage = usage_storage[message_id];
            }
            // Calculate usage if we don't have it jet
            if (countTokensEnabled && !usage.prompt_tokens && window.GPTTokenizer_cl100k_base) {
                const prompt_token_model = model?.startsWith("gpt-3") ? "gpt-3.5-turbo" : "gpt-4"
                let prompt_tokens = 0;
                if (content_alt_storage[message_id]) {
                    prompt_tokens = count_tokens(content_alt_storage[message_id], content_alt_storage[message_id]);
                } else {
                    const filtered = messages.filter((item)=>!Array.isArray(item.content) && item.content);
                    prompt_tokens = GPTTokenizer_cl100k_base?.encodeChat(filtered, prompt_token_model).length;
                }
                const completion_tokens = count_tokens(message_provider?.model, message_storage[message_id])
                    + (reasoning_storage[message_id] ? count_tokens(message_provider?.model, reasoning_storage[message_id].text) : 0);
                usage = {
                    ...usage,
                    prompt_tokens: prompt_tokens,
                    completion_tokens: completion_tokens,
                    total_tokens: prompt_tokens + completion_tokens
                }
            }
            // It is not regenerated, if it is the first response to a new question
            if (regenerate && message_index == -1) {
                let conversation = await get_conversation(window.conversation_id);
                regenerate = conversation.items[conversation.items.length-1]?.role != "user";
            }
            // Create final message content
            final_message = message_storage[message_id]
                                + (error_storage[message_id] ? " [error]" : "")
                                + (stop_generating.classList.contains('stop_generating-hidden')
                                    && !message_storage[message_id]?.endsWith(" [aborted]") ? " [aborted]" : "")
            if (reasoning_storage[message_id] && !reasoning_storage[message_id].status) {
                reasoning_storage[message_id].status = "";
            }
            // Save message in local storage
            message_index = await add_message(
                window.conversation_id,
                "assistant",
                final_message,
                message_provider,
                message_index,
                synthesize_storage[message_id],
                regenerate && provider != "YouTube",
                title_storage[message_id],
                finish_storage[message_id],
                usage,
                reasoning_storage[message_id],
                action=="continue"
            );
            delete reasoning_storage[message_id];
            delete synthesize_storage[message_id];
            delete title_storage[message_id];
            delete finish_storage[message_id];
            if (variant_storage[message_id]) {
                message_index = await add_message(
                    window.conversation_id,
                    "assistant",
                    variant_storage[message_id],
                    {...message_provider, modelLabel: message_provider.variantLabel, modelUrl: message_provider.variantUrl},
                    message_index,
                    null,
                    true
                );
                delete variant_storage[message_id];
            }
            // Send usage to the server
            if ((!framework.logUrl && isLive()) || !usage_storage[message_id] || !usage_storage[message_id].prompt_tokens) {
                usage = {
                    model: message_provider?.model,
                    provider: message_provider?.name,
                    label: message_provider?.label,
                    ...usage
                };
                const user = JSON.parse(appStorage.getItem("g4f_user") || "{}").username;
                if (user) {
                    usage = {user: user, ...usage};
                }
                api("usage", usage);
            }
            delete usage_storage[message_id];
        }
        // Update controller storage
        if (controller_storage[message_id]) {
            delete controller_storage[message_id];
        }
        // Reload conversation if no error
        if (message_storage[message_id] && !document.body.classList.contains("screen-reader")) {
            try {
                if(await safe_load_conversation(window.conversation_id)) {
                    // Play last message async
                    if(!await play_last_message(content_data_storage[message_id])) {
                        if (action === "next" && final_message) {
                            load_follow_up_questions(messages, final_message);
                        }
                    }
                    delete content_data_storage[message_id];
                    if (window.client) {
                        loadClientModels();
                    } else {
                        refreshModels(providerSelect?.value);
                    }
                }
            } catch (e) {
                add_error("Failed to load the conversation:", e);
            }
        }
        delete message_storage[message_id];
        let cursorDiv = message_el.querySelector(".cursor");
        if (cursorDiv) cursorDiv.parentNode.removeChild(cursorDiv);
        await safe_remove_cancel_button();
        await register_message_images();
        await register_message_buttons();
        await load_conversations();
        regenerate_button.classList.remove("regenerate-hidden");
    }
    const media = [];
    if (mediaRecorder && mediaRecorder.wavBlob) {
        const data = await toBase64(mediaRecorder.wavBlob);
        media.push({
            "type": "input_audio",
            "input_audio": {
                "data": data.split(",")[1],
                "format": "wav"
            }
        });
    }
    if (activeClient && modelType === "chat") {
        for (const file of Object.values(image_storage)) {
            media.push({
                "type": "image_url",
                "image_url": {
                    "url": await toUrl(file)
                }
            });
        }
        // Helper function to solve bucket content
        const solveBucketContent = async (item) => {
            if (item.type) {
                return item;
            }
            // Check if this is a media bucket (has url with /media/ path)
            if (item.bucket_id && item.url && item.url.includes('/media/')) {
                // Always pass media as image_url for the backend to resolve
                return {
                    type: "image_url",
                    image_url: {
                        url: item.url
                    }
                };
            }
            // Check if this is a text bucket (has bucket_id but no media url)
            if (item.bucket_id && !item.text) {
                // Fetch plain text content from backend
                try {
                    const response = await fetch(`${framework.backendUrl}/backend-api/v2/files/${item.bucket_id}`);
                    if (response.ok) {
                        const text = await response.text();
                        return {
                            type: "text",
                            text: text
                        };
                    }
                } catch (e) {
                    console.error("Failed to fetch bucket content:", e);
                }
                return null;
            }
            // Regular text content
            return {
                type: "text",
                text: item.text || ""
            };
        };
        // Process messages with async bucket resolution
        messages = await Promise.all(messages.map(async (message) => {
            if (Array.isArray(message.content)) {
                const resolvedContent = await Promise.all(message.content.map(solveBucketContent));
                return {
                    role: message.role,
                    content: resolvedContent.filter(item => item !== null)
                };
            }
            return {
                role: message.role,
                content: message.content
            };
        }));
    }
    if (messages.length > 0) {
        const last_message = messages[messages.length - 1];
        if (!message) {
            message = last_message?.content;
        }
        if (last_message.content && media.length > 0) {
            last_message.content = [
                ...(Array.isArray(last_message.content) ? last_message.content : [{type: "text", text: last_message.content}]),
                ...media
            ];
        } else {
            last_message.content = media.length > 0 ? media : last_message.content;
        }
    } else {
        messages = [{
            role: "user",
            content: media.length > 0 ? media : message || ""
        }];
    }
    const stream = create_message_stream(content_map.inner);
    requestAnimationFrame(function update() {
        if (!(message_id in message_storage)) {
            stream.stop();
            return;
        }
        if (message_storage[message_id]) {
            stream.push(message_storage[message_id]);
        }
        requestAnimationFrame(update);
    });
    if (activeClient) {
        const providerSelectOption = providerSelect.options[providerSelect.selectedIndex];
        // A routed client brings its own model; the selected one belongs to
        // the provider that failed.
        const selectedModel = route?.client
            ? (model || activeClient.defaultModel)
            : (get_selected_model() || activeClient.defaultModel);
        const modelSeed = selectedOption?.dataset.seed;
        let providerLabel = route?.label || providerSelectOption?.dataset.label || provider;
        const isAudio = selectedOption?.dataset.audio == "true";
        // Not every client can cancel its work, like the download of a model.
        const stopped = new Promise((_, reject) => {
            const stop = () => reject(signal.reason);
            signal.aborted ? stop() : signal.addEventListener("abort", stop, { once: true });
        });
        stopped.catch(() => {});
        const until_stopped = (promise) => Promise.race([stopped, promise]);
        try {
            // Conditionally call the correct client method based on model type.
            if (['image', 'image-edit', 'video'].includes(modelType)) {
                const method = ['image', 'video'].includes(modelType) ? 'generate' : 'edit';
                // Handle image generation
                const image = image_storage ? Object.values(image_storage)[0] : null;
                const isAutomaticOrientation = appStorage.getItem("automaticOrientation") != "false";
                const imageHeight = isAutomaticOrientation ? (window.innerHeight > window.innerWidth ? 832 : 480) : undefined;
                const imageWidth = isAutomaticOrientation ? (window.innerHeight > window.innerWidth ? 480 : 832) : undefined;
                const response = await until_stopped(activeClient.images[method]({
                    model: selectedModel,
                    prompt: get_message_text(message),
                    ...(modelSeed && regenerate ? { seed: Math.floor(Date.now() / 1000) } : {}),
                    ...(!modelSeed ? { response_format: 'b64_json' } : {}),
                    ...(image && image.url ? { image: image.url } : {}),
                    height: imageHeight,
                    width: imageWidth,
                    signal,
                }));
                if (!response.data) {
                    throw new Error(framework.translate("No image URL returned from the API."));
                }
                if (response.usage) {
                    add_message_chunk({type: "usage", usage: response.usage}, message_id);
                }
                response.data.forEach(img => {
                    if (img.b64_json) {
                        const mimeType = modelType === 'video' ? 'video/mp4' : 'image/png';
                        img.url = `data:${mimeType};base64,${img.b64_json}`;
                    }
                    if (modelType === 'video') {
                        message_storage[message_id] += `<video controls src="${img.url}"></video>`;
                    } else {
                        message_storage[message_id] += `[![${sanitize(get_message_text(message), ' ')}](${img.url})](${img.url.startsWith('data:') ? '' : img.url})`
                    }
                });
            } else if (isAudio) {
                // Handle audio generation
                const response = await until_stopped(activeClient.chat.completions.create({
                    model: selectedModel,
                    messages,
                    signal,
                }));
                message_storage[message_id] = response.choices[0].message.content;
                if (response.usage) {
                    add_message_chunk({type: "usage", usage: response.usage}, message_id);
                }
                if (response.choices && response.choices[0].message.audio) {
                    const audio = response.choices[0].message.audio;
                    message_storage[message_id] = `<audio controls></audio>\n\n\n${audio.transcript}`;
                    content_data_storage[message_id] = `data:audio/mpeg;base64,${audio.data}`;
                }
            } else {
                if (framework.backendUrl && searchButton.classList.contains("active") && provider != "CachedSearch") {
                    const query = get_search_query(message);
                    const searchUrl = `${framework.backendUrl}/backend-api/v2/create?provider=CachedSearch&prompt=${encodeURIComponent(query)}`;
                    // Without results the model still answers.
                    const response = query && await fetch(searchUrl, { signal }).catch(() => null);
                    if (response?.ok) {
                        const result = await response.text();
                        if (result) {
                            const new_message = `<details><summary>${framework.translate("Web search:")} ${query}</summary>\n\n\n${result}</details>`;
                            await add_message(window.conversation_id, "user", new_message);
                            await safe_load_conversation(window.conversation_id);
                            messages = messages.slice(0, -1).concat([{role: "user", content: new_message}, messages.slice(-1)[0]]);
                        }
                    }
                }

                // Get MCP tools if available
                const mcpTools = mcpClient ? mcpClient.getSelectedToolsForAPI() : undefined;

                // Handle chat completion (existing logic)
                const reasoningEffort = window.getReasoningEffort?.() || "";
                const body = {
                    model: selectedModel,
                    messages,
                    stream: true,
                    signal,
                    ...(searchButton?.classList.contains("active") ? { web_search: true } : {}),
                    ...(mcpTools && mcpTools.length > 0 ? { tools: mcpTools, tool_choice: "auto" } : {}),
                    ...(conversation.data ? { conversation: conversation.data[provider] } : {}),
                    ...getExtraBody(provider),
                    // The chat-tools choice is the current turn's explicit
                    // setting, so it overrides a saved provider-form value.
                    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {})
                };
                const response = await until_stopped(activeClient.chat.completions.create(body));

                add_message_chunk({type: "provider", provider: {name: provider, model: selectedModel, label: providerLabel}}, message_id);

                if (!body.stream) {
                    if (response.usage) {
                        add_message_chunk({type: "usage", usage: response.usage}, message_id);
                    }
                    if (response.model) {
                        let provider;
                        if (activeClient.id) {
                            provider = activeClient.id;
                        } else if (response.server && response.provider) {
                            provider = `custom:${response.server}`;
                        } else if (response.provider) {
                            provider = response.provider || provider;
                        }
                        add_message_chunk({type: "provider", provider: {name: provider, model: response.model, label: response.provider, server: response.server}}, message_id);
                    }
                    if (response.error) {
                        add_message_chunk({type: "error", ...response.error}, message_id, null, finish_message);
                        if (typeof window.tryNextProvider === 'function' && action !== "continue") {
                            const retried = await window.tryNextProvider(message_id, messages, action, message);
                            if (retried) return;
                        }
                        return;
                    }
                    if (response.conversation) {
                        const conversation = await get_conversation(window.conversation_id);
                        if (!conversation.data) {
                            conversation.data = {};
                        }
                        conversation.data[provider] = response.conversation;
                        await save_conversation(update_conversation(conversation));
                    }
                    if (response.choices) {
                        const choice = response.choices[0];
                        if (choice.reasoning || choice.reasoning_content) {
                            await add_message_chunk({type: "reasoning", token: choice.reasoning || choice.reasoning_content}, message_id);
                        }
                        if (choice.content) {
                            await add_message_chunk({type: "content", content: choice.content}, message_id);
                        }
                        if (choice.finish_reason) {
                            finish_storage[message_id] = choice.finish_reason;
                        }
                    }
                    await finish_message();
                    return;
                }

                let hasModel = false;
                let sources = null;

                for await (const chunk of response) {
                    signal.throwIfAborted();
                    if (chunk.usage) {
                        add_message_chunk({type: "usage", usage: chunk.usage}, message_id);
                    }
                    if (chunk.model && !hasModel) {
                        hasModel = true;
                        if (activeClient.id) {
                            provider = activeClient.id;
                        }
                        if (chunk.server && chunk.provider) {
                            provider = `custom:${chunk.server}`;
                            providerLabel = chunk.provider;
                        } else if (chunk.provider) {
                            provider = chunk.provider || provider;
                        }
                        add_message_chunk({type: "provider", provider: {name: provider, model: chunk.model, label: providerLabel, server: chunk.server}}, message_id);
                    }
                    if (chunk.error) {
                        add_message_chunk({type: "error", ...chunk.error}, message_id, null, finish_message);
                        if (typeof window.tryNextProvider === 'function' && action !== "continue") {
                            const retried = await window.tryNextProvider(message_id, messages, action, message);
                            if (retried) return;
                        }
                        return;
                    }
                    if (chunk.conversation) {
                        const conversation = await get_conversation(window.conversation_id);
                        if (!conversation.data) {
                            conversation.data = {};
                        }
                        conversation.data[provider] = chunk.conversation;
                        await save_conversation(update_conversation(conversation));
                    }
                    if (chunk.choices) {
                        const choice = chunk.choices[0];
                        if (choice?.groundingMetadata?.groundingChunks) {
                            sources = choice.groundingMetadata;
                        }
                        // Handle tool calls
                        if (choice?.delta?.tool_calls) {
                            await add_message_chunk({type: "tool_calls", tool_calls: choice.delta.tool_calls}, message_id);
                        }
                        if (choice?.delta?.reasoning || choice?.delta?.reasoning_content) {
                            await add_message_chunk({type: "reasoning", token: choice.delta.reasoning || choice.delta.reasoning_content}, message_id);
                        }
                        if (choice?.delta?.content) {
                            const delta = choice?.delta?.content || '';
                            await add_message_chunk({type: "content", content: delta}, message_id);
                        }
                        if (choice?.finish_reason) {
                            finish_storage[message_id] = choice.finish_reason;
                        }
                    }
                    if (chunk.citations) {
                        sources = {citations: chunk.citations};
                    }
                    if (chunk.type == "sources") {
                       sources = {sources: chunk.data};
                    } else if (chunk.type == "followups") {
                        suggestions = chunk.data;
                    }
                }
                signal.throwIfAborted();
                if (sources) {
                    add_sources(sources, message_id);
                }
                if (tool_calls_storage[message_id] && mcpClient) {
                    const toolCalls = Object.values(tool_calls_storage[message_id]);
                    delete tool_calls_storage[message_id];
                    await handleToolCalls(toolCalls, messages, selectedModel, provider, message_id, finish_message);
                }
                // Auto/default selections can occasionally return an empty
                // stream. Give the router another chance before finishing.
                const autoSelection = !selectedModel
                    || provider == "AnyProvider"
                    || !provider
                    || ["auto", "default", "none"].includes(String(selectedModel).toLowerCase());
                if (autoSelection
                    && !controller_storage[message_id]?.signal.aborted
                    && !message_storage[message_id]
                    && !reasoning_storage[message_id]
                    && !tool_calls_storage[message_id]
                    && action !== "continue"
                    && typeof window.tryNextProvider === 'function') {
                    const retried = await window.tryNextProvider(message_id, messages, action, message);
                    if (retried) return;
                }
            }
        } catch (err) {
            if (signal.aborted) {
                // Keep what arrived, but run no half-received tool calls, and
                // ask no other provider: this is not an error.
                delete tool_calls_storage[message_id];
                await finish_message();
                return;
            }
            add_error(err, true);
            safe_remove_cancel_button();
            error_storage[message_id] = framework.describeFetchError?.(err, activeClient.baseUrl) || `${err.message || err}`;
            content_map.inner.innerHTML += framework.markdown(`${framework.translate('**An error occurred:**')} ${error_storage[message_id]}`);
            await finish_message();
            // Auto-fallback to next provider/model if available.
            // The fallback chain continues until no candidates remain;
            // fallback.tried prevents retrying the same pair.
            if (typeof window.tryNextProvider === 'function'
                && action !== "continue") {
                const retried = await window.tryNextProvider(message_id, messages, action, message);
                if (retried) return;
            }
            return;
        }
        await finish_message();
        return;
    }
    try {
        const apiKey = get_api_key_by_provider(provider);
        const downloadMedia = document.getElementById("download_media")?.checked;
        let apiBase;
        if (provider == "Custom") {
            apiBase = appStorage.getItem("Custom-api_base");
        }
        const ignored = Array.from(settings.querySelectorAll("input.provider:not(:checked)")).map((el)=>el.value);
        const extraBody = getExtraBody(provider);
        const isAutomaticOrientation = appStorage.getItem("automaticOrientation") != "false";
        const aspectRatio = isAutomaticOrientation ? (window.innerHeight > window.innerWidth ? "9:16" : "16:9") : null;
        let conversationData = null;
        if (provider == "AnyProvider") {
            conversationData = conversation.data;
        } else if (provider && conversation.data && provider in conversation.data) {
            conversationData = conversation.data[provider];
        }
        // Get MCP tools if available
        const mcpTools = mcpClient ? mcpClient.getSelectedToolsForAPI() : undefined;
        const reasoningEffort = window.getReasoningEffort?.() || "";
        const result = await api("conversation", {
            id: message_id,
            conversation_id: window.conversation_id,
            conversation: conversationData,
            model: model,
            web_search: searchButton.classList.contains("active"),
            provider: provider,
            messages: messages,
            prompt: ["image", "image-edit", "video"].includes(modelType) ? get_message_text(message) : null,
            action: action,
            download_media: downloadMedia,
            ...(document.getElementById("store_request")?.checked ? { store_request: true } : {}),
            debug_mode: appStorage.getItem("debugMode") == "true",
            api_key: apiKey,
            base_url: apiBase,
            ignored: ignored,
            aspect_ratio: aspectRatio,
            ...(mcpTools && mcpTools.length > 0 ? { tools: mcpTools, tool_choice: "auto" } : {}),
            ...extraBody,
            // The chat-tools choice is the current turn's explicit setting,
            // so it overrides a saved provider-form value.
            ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {})
        }, Object.values(image_storage), message_id, finish_message);
        if (result && result.ok === false
            && [429, 500, 502, 503, 504].includes(result.status)
            && action !== "continue"
            && typeof window.tryNextProvider === 'function') {
            await window.tryNextProvider(message_id, messages, action, message);
        }
    } catch (e) {
        add_error(e, true);
        // Show the failure in the chat (a CORS block otherwise only reaches
        // the console); a stop by the user is not an error.
        if (e?.name !== 'AbortError') {
            safe_remove_cancel_button();
            error_storage[message_id] = framework.describeFetchError?.(e, framework.backendUrl) || `${e.message || e}`;
            content_map.inner.innerHTML += framework.markdown(`${framework.translate('**An error occurred:**')} ${error_storage[message_id]}`);
            await finish_message();
        }
        // Auto-fallback to next provider/model if available
        if (typeof window.tryNextProvider === 'function'
            && action !== "continue") {
            await window.tryNextProvider(message_id, messages, action, message);
        }
    }
};

export default { ask_gpt, safe_remove_cancel_button, get_selected_model };
