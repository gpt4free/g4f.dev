/* ================================================================== *
 * Addon: Conversation Management
 *
 * Handles conversation creation, deletion, loading, and management.
 * ================================================================== */

(function () {
    'use strict';

    ChatAddons.register({
        id: 'builtin:conversations',
        name: 'Conversation Management',
        version: '1.0.0',
        description: 'Handles conversation creation, deletion, loading, and management.',
        author: 'g4f',
        builtin: true,
        permissions: ['storage:local', 'dom:write', 'dom:query'],

        load() {
            return (async () => {})
        }
    })
})();

async function scroll_to_bottom() {
    if (document.body.classList.contains("screen-reader")) {
        return; // Skip enhancements for screen readers
    }
    window.scrollTo(0, 0);
    chatBody.scrollTop = chatBody.scrollHeight;
}

const clear_conversations = async () => {
    const box_conversations = document.querySelector(`#box_conversations, .top`);
    const elements = box_conversations.childNodes;
    let index = elements.length;

    if (index > 0) {
        while (index--) {
            const element = elements[index];
            if (
                element.nodeType === Node.ELEMENT_NODE &&
                element.tagName.toLowerCase() !== `button`
            ) {
                box_conversations.removeChild(element);
            }
        }
    }
};

const clear_conversation = async () => {
    let messages = chatBody.getElementsByTagName(`div`);

    while (messages.length > 0) {
        chatBody.removeChild(messages[0]);
    }
};

var illegalRe = /[\/\?<>\\:\*\|":]/g;
var controlRe = /[\x00-\x1f\x80-\x9f]/g;
var reservedRe = /^\.+$/;
var windowsReservedRe = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

function sanitize(input, replacement) {
    var sanitized = input
    .replace(illegalRe, replacement)
    .replace(controlRe, replacement)
    .replace(reservedRe, replacement)
    .replace(windowsReservedRe, replacement);
    return sanitized.replaceAll(/\/|#|\s{2,}/g, replacement).trim();
}
function sanitizeSelector(input) {
    return input.replace(/([ #;?%&,.+*~\':"!^$[\]()=>|\/@])/g, '-');
}

async function set_conversation_title(conversation_id, title) {
    const conversation = await get_conversation(conversation_id)
    if (!conversation) {
        return;
    }
    conversation.new_title = title;
    if (!conversation.title) {
        conversation.title = title;
    }
    delete conversation.share;
    const new_id = sanitize(title, " ").replaceAll(" ", "_");
    const new_conv = await get_conversation(new_id);
    if (new_id && !new_conv) {
        await delete_conversation(conversation_id);
        title_ids_storage[conversation_id] = new_id;
        conversation.backup = conversation.backup || conversation.id;
        conversation.id = new_id;
        if (window.conversation_id == conversation_id) {
            window.conversation_id = new_id;
        }
        add_url_to_history(`#${encodeURIComponent(new_id)}`);
    }
    await save_conversation(conversation);
}

const edit_conversation_title = async () => {
    const chatHeader = document.querySelector(".chat-top-panel .convo-title");
    if (!chatHeader || chatHeader.querySelector("input")) {
        return;
    }
    const conversation_id = window.conversation_id;
    if (!conversation_id) {
        return;
    }
    let conversation = await get_conversation(conversation_id);
    if (!conversation) {
        await add_conversation(conversation_id);
        conversation = await get_conversation(conversation_id);
    }
    if (!conversation) {
        return;
    }
    const original_title = conversation.new_title || conversation.title || "";
    const original_html = chatHeader.innerHTML;
    const input_el = document.createElement("input");
    input_el.type = "text";
    input_el.value = original_title;
    input_el.className = "convo-title-input";
    input_el.setAttribute("aria-label", framework.translate("Conversation title"));
    chatHeader.innerText = "";
    chatHeader.appendChild(input_el);
    input_el.focus();
    input_el.select();

    let finished = false;
    const finish = async (save) => {
        if (finished) {
            return;
        }
        finished = true;
        const title = input_el.value.trim();
        if (!save || !title || title === original_title) {
            chatHeader.innerHTML = original_html;
            return;
        }
        chatHeader.innerText = title;
        await set_conversation_title(conversation_id, title);
        await load_conversations();
    };
    input_el.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
            e.preventDefault();
            finish(true);
        } else if (e.key === "Escape") {
            e.preventDefault();
            finish(false);
        }
    });
    input_el.addEventListener("click", (e) => e.stopPropagation());
    input_el.addEventListener("blur", () => finish(true));
};

(window.domReady || Promise.resolve()).then(() => {
    const chatHeader = document.querySelector(".chat-top-panel .convo-title");
    if (!chatHeader) {
        return;
    }
    chatHeader.setAttribute("role", "button");
    chatHeader.setAttribute("tabindex", "0");
    chatHeader.title = framework.translate("Click to rename conversation");
    chatHeader.addEventListener("click", () => edit_conversation_title());
    chatHeader.addEventListener("keydown", (e) => {
        if (e.target !== chatHeader) {
            return;
        }
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            edit_conversation_title();
        }
    });
});

const show_option = async (conversation_id) => {
    const conv = document.getElementById(`conv-${conversation_id}`);
    const choi = document.getElementById(`cho-${conversation_id}`);

    conv.style.display = "none";
    choi.style.display  = "block";

    const el = document.getElementById(`convo-${conversation_id}`);
    const trash_el = el.querySelector(".fa-trash");
    const title_el = el.querySelector("span.convo-title");
    if (title_el) {
        const left_el = el.querySelector(".left");
        const input_el = document.createElement("input");
        input_el.value = title_el.innerText;
        input_el.classList.add("convo-title");
        input_el.onclick = (e) => e.stopPropagation()
        input_el.onfocus = () => trash_el.style.display = "none";
        input_el.onchange = () => set_conversation_title(conversation_id, input_el.value);
        input_el.onblur = () => set_conversation_title(conversation_id, input_el.value);
        left_el.removeChild(title_el);
        left_el.appendChild(input_el);
    }
};

const hide_option = async (conversation_id) => {
    const conv = document.getElementById(`conv-${conversation_id}`);
    const choi  = document.getElementById(`cho-${conversation_id}`);

    conv.style.display = "block";
    choi.style.display  = "none";

    const el = document.getElementById(`convo-${conversation_id}`);
    el.querySelector(".fa-trash").style.display = "";
    const input_el = el.querySelector("input.convo-title");
    if (input_el) {
        const left_el = el.querySelector(".left");
        const span_el = document.createElement("span");
        span_el.innerText = input_el.value;
        span_el.classList.add("convo-title");
        left_el.removeChild(input_el);
        left_el.appendChild(span_el);
    }
};

const on_delete_conversation = async (conversation_id) => {
    const conversation = await get_conversation(conversation_id);
    if (conversation) {
        for (const message of conversation.items)  {
            if (Array.isArray(message.content)) {
                for (const item of message.content) {
                    if (item.bucket_id) {
                        await framework.delete(item.bucket_id);
                    }
                }
            }
        }
        if (conversation.share) {
            await framework.delete(conversation.id);
        }

        await delete_conversation(conversation.id);
    }

    // Delete the server copy (secret storage) as well, so the conversation
    // doesn't come back on the next cross-device/startup sync.
    if (typeof window.deleteSecretConversation === "function") {
        await window.deleteSecretConversation(conversation_id);
    }

    if (window.conversation_id == conversation_id) {
        await new_conversation();
    }

    await load_conversations();
    return true;
};

const on_star_conversation = async (conversation_id, target) => {
    const conversation = await get_conversation(conversation_id);
    if (conversation.star) {
        target.classList.remove("active");
    } else {
        target.classList.add("active");
    }
    await save_conversation(update_conversation({
        ...conversation,
        star: !conversation.star
    }));
    await load_conversations();
};

const on_preset_conversation = async (conversation_id) => {
    const conversation = await get_conversation(conversation_id);
    delete conversation.data;
    delete conversation.share;
    delete conversation.star;
    conversation.id = generateUUID();
    conversation.items = conversation.items.slice(0, 2);
    conversation.title = `${framework.translate("1 Copy").split(" ").pop()}: ${conversation.title || framework.translate("No Title")}`;
    await save_conversation(update_conversation(conversation));
    await set_conversation(conversation.id);
}

const set_conversation = async (conversation_id, pushHistory = true) => {
    if (title_ids_storage[conversation_id]) {
        conversation_id = title_ids_storage[conversation_id];
    }
    if (pushHistory) add_url_to_history(`#${encodeURIComponent(conversation_id)}`);
    window.privateConversation = null;
    window.privateChat = false;
    window.conversation_id = conversation_id;

    window.suggestions = null;
    await clear_conversation();
    const conversation = await get_conversation(conversation_id);
    if (window.conversation_id !== conversation_id) return;
    await load_conversation(conversation);
    play_last_message();
    load_conversations();
    hide_sidebar(true);
};

function merge_messages(message1, message2) {
    if (Array.isArray(message2) || !message1) {
        return message2;
    }
    let newContent = message2;
    // Remove start tokens
    if (newContent.startsWith("```")) {
        const index = newContent.indexOf("\n");
        if (index != -1) {
            newContent = newContent.substring(index);
        }
    } else if (newContent.startsWith("...")) {
        newContent = " " + newContent.substring(3);
    } else if (newContent.startsWith(message1)) {
        newContent = newContent.substring(message1.length);
    } else {
        // Remove duplicate lines
        let lines = message1.trim().split("\n");
        let lastLine = lines[lines.length - 1];
        let foundLastLine = newContent.indexOf(lastLine + "\n");
        if (foundLastLine != -1) {
            foundLastLine += 1;
        } else {
            foundLastLine = newContent.indexOf(lastLine);
        }
        if (foundLastLine != -1) {
            newContent = newContent.substring(foundLastLine + lastLine.length);
        } // Remove duplicate words
        else if (newContent.indexOf(" ") > 0) {
            let words = message1.trim().split(" ");
            let lastWord = words[words.length - 1];
            if (newContent.startsWith(lastWord)) {
                newContent = newContent.substring(lastWord.length);
            }
        }
    }
    return message1 + newContent;
}

// console.log(merge_messages("Hello", "Hello,\nhow are you?"));
// console.log(merge_messages("Hello", "Hello, how are you?"));
// console.log(merge_messages("Hello", "Hello,\nhow are you?"));
// console.log(merge_messages("Hello,\n", "Hello,\nhow are you?"));
// console.log(merge_messages("Hello,\n", "how are you?"));
// console.log(merge_messages("1 != 2", "1 != 2;"));
// console.log(merge_messages("1 != 2", "```python\n1 != 2;"));
// console.log(merge_messages("1 != 2;\n1 != 3;\n", "1 != 2;\n1 != 3;\n"));

let lastUpdated = null;
const load_conversation = async (conversation, append = false) => {
    if (!conversation) {
        return;
    }
    lastUpdated = conversation.updated;
    let messages = conversation?.items || [];
    console.debug("Conversation:", conversation.id)

    const conversation_title = conversation.new_title || conversation.title || (conversation.id ? framework.translate("No Title", false) : "");
    const title = conversation_title ? `${conversation_title} - G4F` : window.title;
    if (title) {
        document.title = title;
    }
    const chatHeader = document.querySelector(".chat-top-panel .convo-title");
    if (conversation.share) {
        chatHeader.innerHTML = '<i class="fa-solid fa-qrcode"></i> ' + framework.escape(conversation_title);
    } else if (window.conversation_id) {
        chatHeader.innerText = conversation_title;
    }

    if (chatPrompt) {
        chatPrompt.value = conversation.system || "";
    }

    let elements = [];
    let last_model = null;
    let providers = [];
    let buffer = "";
    let completion_tokens = 0;
    const countTokensEnabled = appStorage.getItem("countTokens") != "false" && count_words_and_tokens instanceof Function;

    if (!append) {
        chatBody.innerHTML = "";
    }

    messages.forEach((item, i) => {
        if (item.continue) {
            elements.pop();
        } else {
            buffer = "";
        }
        buffer = filter_message_content(buffer);
        buffer = merge_messages(buffer, filter_message_content(item.content));
        last_model = item.provider?.model;
        providers.push(item.provider?.name);
        let next_i = parseInt(i) + 1;
        let next_provider = item.provider ? item.provider : (messages.length > next_i ? messages[next_i].provider : null);
        let provider_label = item.provider?.label ? item.provider.label : item.provider?.name;
        let provider_link = item.provider?.name ? `<a href="${item.provider.modelUrl || item.provider.url || ('#' + item.provider.name) || ''}" target="_blank">${provider_label}</a>` : "";
        let provider = provider_link ? `
            <div class="provider" data-provider="${item.provider.name}">
                ${provider_link}
                ${item.provider.model ? ' ' + framework.translate('with') + ' ' + (item.provider.modelLabel || item.provider.model) : ''}
            </div>
        ` : "";
        let synthesize_url = "";
        let synthesize_params;
        let synthesize_provider;
        let text = Array.isArray(buffer) && buffer.length ? buffer[0].text : buffer;
        if (!text) {
            text = item.reasoning ? item.reasoning.text : "";
        }
        if (text) {
            if (!framework.backendUrl || appStorage.getItem("voice")) {
                // synthesize_params = (new URLSearchParams({input: filter_message(text), voice: appStorage.getItem("voice") || "alloy"})).toString();
                // synthesize_url = `https://www.openai.fm/api/generate?${synthesize_params}`;
                synthesize_url = `https://g4f.space/ai/audio/${encodeURIComponent(filter_message(text))}?voice=${encodeURIComponent(appStorage.getItem("voice") || "alloy")}`;
            } else {
                if (item.synthesize) {
                    synthesize_params = item.synthesize.data
                    synthesize_provider = item.synthesize.provider;
                } else {
                    synthesize_params = {text: filter_message(text)}
                    synthesize_provider = "Gemini";
                }
                synthesize_params = (new URLSearchParams(synthesize_params)).toString();
                synthesize_url = `${framework.backendUrl}/backend-api/v2/synthesize/${synthesize_provider}?${synthesize_params}`;
            }
        }
        const file = new File([text], 'message.md', {type: 'text/plain'});
        const objectUrl = URL.createObjectURL(file);

        let add_buttons = [];
        // Find buttons to add
        const actions = ["variant"]
        // Add continue button if possible
        if (buffer && item.role == "assistant" && !Array.isArray(buffer)) {
            let reason = "stop";
            // Read finish reason from conversation
            if (item.finish && item.finish.reason) {
                reason = item.finish.reason;
            }
            let lines = buffer.trim().split("\n");
            let lastLine = lines[lines.length - 1];
            // Has a stop or error token at the end
            if (lastLine.endsWith("[aborted]") || lastLine.endsWith("[error]")) {
                reason = "error";
            // Has an even number of start or end code tags
            } else if (reason == "stop" && buffer.split("```").length - 1 % 2 === 1) {
                reason = "length";
            }
            if (reason != "stop") {
                actions.push("continue")
            }
        }

        if (document.body.classList.contains("screen-reader")) {
            add_buttons.push(`
                <div role="group" aria-label="Message controls">
                    <button class="delete-message" aria-label="Delete message">Delete Message</button>
                    <button class="volume-high" aria-label="Play audio" aria-pressed="false" title="Play audio">Play Audio</button>
                    <button class="copy-to-clipboard" aria-label="Copy message to clipboard">Copy</button>
                </div>
            `);
        } else {
            add_buttons.push(`<button class="options_button">
            <div>
                <span><i class="fa-solid fa-qrcode"></i></span>
                <span><svg class="brand-icon" width="16" height="16" aria-hidden="true"><use href="/dist/img/brand-icons.svg#whatsapp"></use></svg></span>
                <span><i class="fa-solid fa-volume-high"></i></i></span>
                <span><i class="fa-solid fa-print"></i></span>
                <span><i class="fa-solid fa-file-export"></i></span>
                <span><i class="fa-regular fa-clipboard"></i></span>
            </div>
            <i class="fa-solid fa-plus"></i>
        </button>`);
        }

        if (actions.includes("variant")) {
            add_buttons.push(`<button class="regenerate_button">
                <span>${framework.translate('Regenerate')}</span>
                <i class="fa-solid fa-rotate"></i>
            </button>`);
        }
        if (actions.includes("continue")) {
            //if (messages.length >= i - 1) {
                add_buttons.push(`<button class="continue_button">
                    <span>${framework.translate('Continue')}</span>
                    <i class="fa-solid fa-wand-magic-sparkles"></i>
                </button>`);
            //}
        }
        if (!Array.isArray(item.content)) {
            add_buttons.push(`<button class="edit_button" title="${framework.translate('Edit message')}">
                <span>${framework.translate('Edit')}</span>
                <i class="fa-solid fa-pen-to-square"></i>
            </button>`);
        }

        let next_usage;
        let prompt_tokens; 
        if (countTokensEnabled) {
            if (!item.continue) {
                completion_tokens = 0;
            }
            completion_tokens += item.usage?.completion_tokens ? item.usage.completion_tokens : 0;
            next_usage = messages.length > next_i ? messages[next_i].usage : null;
            prompt_tokens = next_usage?.prompt_tokens ? next_usage?.prompt_tokens : 0
        }

        const messageElement = `
            <div class="message${item.regenerate ? " regenerate": ""}" data-index="${i}" data-object_url="${objectUrl}" data-synthesize_url="${synthesize_url}">
                <div class="${item.role}">
                    ${item.role == "assistant" ? gpt_image : user_image}
                    <i class="fa-solid fa-xmark"></i>
                    ${item.role == "assistant"
                        ? `<i class="fa-regular fa-phone-arrow-down-left"></i>`
                        : `<i class="fa-regular fa-phone-arrow-up-right"></i>`
                    }
                </div>
                <div class="content">
                    ${provider}
                    <div class="content_inner">
                        ${item.reasoning ? render_reasoning(item.reasoning, true): ""}
                        ${renderer(buffer)}
                    </div>
                    <div class="count">
                        ${countTokensEnabled ? count_words_and_tokens(
                            item.reasoning ? item.reasoning.text + text : text,
                            next_provider?.model, completion_tokens, prompt_tokens,
                            item.usage?.cake_cost
                                ?? item.usage?.pollen_cost
                                ?? item.usage?.market_cost
                                ?? item.usage?.estimated_cost
                                ?? (item.usage?.neurons ? item.usage.neurons / 2000 : 0)
                        ) : ""}
                        ${add_buttons.join("")}
                    </div>
                </div>
            </div>
        `;
        const letter = document.createElement("div");
        letter.innerHTML = messageElement;
        chatBody.appendChild(letter.firstElementChild);
    });

    chatBody.querySelectorAll("video").forEach((el) => {
        el.onloadedmetadata = () => {
            if (el.videoWidth > 0) {
                el.muted = true;
                el.onclick = () => el.click();
                el.onmouseover = () => {
                    el.loop = true;
                    el.play()
                };
                el.onmouseleave = () => {
                    el.loop = false;
                };
                el.ontouchstart = () => {
                    el.loop = true;
                    el.play();
                };
                el.ontouchend = () => {
                    el.loop = false;
                };
            } else {
                el.style.width = "300px";
                el.style.height = "40px";
            }
        }
    });

    if (window.suggestions && suggestions.length > 0) {
        try {
                if (!Array.isArray(suggestions)) {
                window.suggestions = [suggestions];
            }
            const suggestions_el = document.createElement("div");
            suggestions_el.classList.add("suggestions");
            suggestions.forEach((suggestion)=> {
                if (!suggestion || suggestion == "answer_guess") {
                    return;
                }
                const el = document.createElement("button");
                el.classList.add("suggestion");
                el.innerHTML = `<span>${framework.escape(suggestion)}</span> <i class="fa-solid fa-turn-up"></i>`;
                el.onclick = async () => {
                    window.suggestions = null;
                    const suggestions_el = chatBody.querySelector('.suggestions');
                    suggestions_el ? suggestions_el.remove() : null;
                    await handle_ask(true, suggestion);
                }
                suggestions_el.appendChild(el);
            });
            chatBody.querySelectorAll('.suggestions').forEach((suggestions_el) => suggestions_el.remove());
            chatBody.appendChild(suggestions_el);
        } catch (e) {
            add_error("Error showing suggestions:", e);
        }
    } else if (countTokensEnabled) {
        try {
            let total_tokens = 0;
            for (const msg of messages) {
                if (msg.usage) {
                    total_tokens = msg.usage.total_tokens || msg.usage.prompt_tokens + msg.usage.completion_tokens;
                }
            }
            console.debug("Total tokens from usage:", total_tokens);
            let filtered = prepare_messages(messages, null, true, false);
            filtered = filtered.filter((item)=>!Array.isArray(item.content) && item.content);
            if (filtered.length > 0 || total_tokens > 0) {
                // No exact tokenizer is loaded; estimate from the text, or
                // reuse real usage data reported by the provider.
                const text = filtered.map((item) => item.content).join("\n");
                let count_total = total_tokens || (typeof estimate_tokens === "function"
                    ? estimate_tokens(text)
                    : 0);
                if (count_total > 0) {
                    const count_total_el = document.createElement("div");
                    count_total_el.classList.add("count_total");
                    count_total_el.innerText = framework.translate("{0} total tokens").replace("{0}", count_total);
                    chatBody.appendChild(count_total_el);
                }
            }
        } catch (e) {
            add_error("Error counting tokens:", e);
        }
    }

    await register_message_buttons();
    highlight(chatBody);
    regenerate_button.classList.remove("regenerate-hidden");
    chatBody.scrollTo({ top: chatBody.scrollHeight, behavior: document.body.classList.contains("no-animations") ? "auto" : "smooth" });
};

async function safe_load_conversation(conversation_id) {
    let is_running = false
    for (const key in controller_storage) {
        if (!controller_storage[key].signal.aborted) {
            is_running = true;
            break
        }
    }
    if (!is_running) {
        await load_conversation(await get_conversation(conversation_id));
        return true;
    }
    return false;
}

function update_conversation(conversation) {
    conversation.updated = Date.now();
    return conversation;
}

async function get_messages(conversation_id) {
    const conversation = await get_conversation(conversation_id);
    return conversation?.items || [];
}

async function add_conversation(conversation_id) {
    // Generate the id first, before anything is stored: a chat started
    // before the deferred startup id was assigned used to be kept only in
    // memory (like a private chat) and was lost on reload. Only an explicit
    // private chat stays without an id.
    if (!conversation_id && !window.privateChat) {
        conversation_id = window.conversation_id = generateUUID();
    }
    if (!conversation_id) {
        // Reuse the in-memory chat; handle_ask calls this for every turn.
        window.privateConversation ??= {
            id: conversation_id,
            title: "",
            added: Date.now(),
            system: chatPrompt?.value,
            items: [],
        }
        return;
    }
    if (!await get_conversation(conversation_id)) {
        await save_conversation(update_conversation({
            id: conversation_id,
            title: "",
            added: Date.now(),
            system: chatPrompt?.value,
            items: [],
        }));
    }
    add_url_to_history(`#${encodeURIComponent(conversation_id)}`);
}

async function save_system_message() {
    if (!window.conversation_id) {
        return;
    }
    const conversation = await get_conversation(window.conversation_id);
    if (conversation) {
        conversation.system = chatPrompt?.value;
        await save_conversation(update_conversation(conversation));
    }
}

const remove_message = async (conversation_id, index) => {
    const conversation = await get_conversation(conversation_id);
    const old_message = conversation.items[index];
    let new_items = [];
    for (const i in conversation.items) {
        if (i == index - 1) {
            if (!conversation.items[index]?.regenerate) {
                delete conversation.items[i]["regenerate"];
            }
        }
        if (i != index) {
            new_items.push(conversation.items[i])
        }
    }
    conversation.items = new_items;
    const data = update_conversation(conversation);
    await save_conversation(data);
    if (conversation.share) {
        const url = `${framework.backendUrl}/backend-api/v2/chat/${conversation.id}`;
        await fetch(url, {
            method: 'POST',
            headers: {'content-type': 'application/json'},
            body: JSON.stringify(data),
        });
    }
    if (Array.isArray(old_message.content)) {
        for (const item of old_message.content) {
            if (item.bucket_id) {
                await framework.delete(item.bucket_id);
            }
        }
    }
};

const get_message = async (conversation_id, index) => {
    const messages = await get_messages(conversation_id);
    if (index in messages)
        return messages[index]["content"];
};

const add_message = async (
    conversation_id, role, content,
    provider = null,
    message_index = -1,
    synthesize_data = null,
    regenerate = false,
    title = null,
    finish = null,
    usage = null,
    reasoning = null,
    do_continue = false
) => {
    const conversation = await get_conversation(conversation_id);
    if (!conversation) {
        return;
    }
    if (title) {
        conversation.title = title;
    } else if (!conversation.title && !Array.isArray(content)) {
        let new_value = content.trim();
        let new_lenght = new_value.indexOf("\n");
        new_lenght = new_lenght > 200 || new_lenght < 0 ? 200 : new_lenght;
        conversation.title = new_value.substring(0, new_lenght);
    }
    const new_message = {
        role: role,
        content: content,
        provider: provider,
    };
    if (synthesize_data) {
        new_message.synthesize = synthesize_data;
    }
    if (regenerate) {
        new_message.regenerate = true;
    }
    if (finish) {
        new_message.finish = finish;
    }
    if (usage) {
        new_message.usage = usage;
    }
    if (reasoning) {
        new_message.reasoning = reasoning;
    }
    if (do_continue) {
        new_message.continue = true;
    }
    if (message_index == -1) {
            conversation.items.push(new_message);
    } else {
        const new_messages = [];
        conversation.items.forEach((item, index)=>{
            new_messages.push(item);
            if (index == message_index) {
                new_messages.push(new_message);
            }
        });
        conversation.items = new_messages;
    }
    const data = update_conversation(conversation);
    await save_conversation(data);
    if (conversation.share) {
        const url = `${framework.backendUrl}/backend-api/v2/chat/${conversation.id}`;
        fetch(url, {
            method: 'POST',
            headers: {'content-type': 'application/json'},
            body: JSON.stringify(data),
        });
    }
    if (message_index == -1) {
        return conversation.items.length - 1;
    } else {
        return message_index + 1;
    }
};

const delete_conversations = async () => {
    if (!confirm(framework.translate("Delete all conversations?"))) {
        return;
    }
    // Delete all conversations
    const { store, done } = await withStore('readwrite');
    store.clear();

    hide_sidebar();
    await new_conversation();
    return done;
};

export default {
    show_option,
    hide_option,
    on_delete_conversation,
    on_star_conversation,
    on_preset_conversation,
    get_messages,
    add_conversation,
    save_system_message,
    remove_message,
    get_message,
    add_message,
    safe_load_conversation,
    load_conversation,
    load_conversations,
    set_conversation,
    delete_conversations,
    scroll_to_bottom,
    update_conversation,
    sanitize,
    sanitizeSelector
};