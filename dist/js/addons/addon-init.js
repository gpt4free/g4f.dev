const appStorage = window.localStorage || {
    setItem: (key, value) => window[key] = value,
    getItem: (key) => window[key],
    removeItem: (key) => delete window[key],
    length: 0,
};

window.providers = [
    {"name": "Airforce", "label": "Api.Airforce", "login_url": "https://panel.api.airforce/dashboard", "active_by_default": true},
    {"name": "HuggingFace", "login_url": "https://huggingface.co/settings/tokens", "active_by_default": true},
    {"name": "HuggingFaceMedia", "parent": "HuggingFace", "active_by_default": true},
    {"name": "Pollinations", "label": "Pollinations AI", "login_url": "https://enter.pollinations.ai", "active_by_default": true},
    {"name": "Puter", "label": "Puter.js", "login_url": "https://discord.gg/qXA4Wf4Fsm", "active_by_default": true},
];

window.client = null;

// Addon bootstrap (no-op if addon-host.js already booted us)
if (window.ChatAddons && typeof window.ChatAddons.boot === 'function') {
    window.ChatAddons.boot().then(() => window.ChatAddons.enableAll());
}

function add_url_to_history(url) {
    if (!window?.pywebview) {
        try {
            const next = new URL(url, window.location.href);
            if (next.href !== window.location.href) history.pushState({}, null, next.href);
        } catch (e) {
            console.error(e);
        }
    }
}

const new_conversation = async (is_private = false) => {
    window.privateChat = !!is_private;
    if (window.location.hash || window.conversation_id || window.privateChat) {
        await clear_conversation();
    }
    if (window.privateChat) {
        add_url_to_history("#private");
    } else if (window.location.hash && window.location.hash !== "#new") {
        add_url_to_history(window.location.pathname);
    }
    // Leave the previous chat, or the next message would be added to it. The
    // new id is generated on first use (add_conversation): creating it here
    // made the startup ask the backend for an id it cannot know (a 404).
    window.conversation_id = null;
    window.privateConversation = null;
    window.privateChat = !!is_private;
    document.title = window.title || document.title;
    document.querySelector(".chat-top-panel .convo-title").innerText = is_private ? framework.translate("Private Conversation") : framework.translate("New Conversation");
    
    window.suggestions = null;
    if (chatPrompt) {
        chatPrompt.value = document.getElementById("systemPrompt")?.value;
    }
    load_conversations();
    hide_sidebar(true);
    // say_hello();
    render_startup_questions?.();
};

document.querySelectorAll(".new_convo_icon, .new_convo").forEach((el) => {
    el.addEventListener("click", async () => {
        await new_conversation(el.classList.contains("private_conversation"));
    });
});

document.getElementById("pin")?.addEventListener("click", async () => {
    add_pinned(providerSelect?.value, get_selected_model());
});

(async () => {
    JSON.parse(appStorage.getItem("pinned") || "[]").forEach((el) => {
        add_pinned(el.provider, el.model, false);
    });
})();

function add_pinned(selected_provider, selected_model, save=true) {
    if (save) {
        const all_pinned_saved = JSON.parse(appStorage.getItem("pinned") || "[]");
        appStorage.setItem("pinned", JSON.stringify([{
            provider: selected_provider?.value || selected_provider,
            model: selected_model?.value || selected_model,
        }, ...all_pinned_saved]));
    }
    const pinned = document.createElement("button");
    pinned.classList.add("pinned");
    if (selected_provider) pinned.dataset.provider = selected_provider.value || selected_provider;
    if (selected_model) pinned.dataset.model = selected_model.value || selected_model;
    pinned.innerHTML = `
        <span>
        ${selected_provider && selected_provider.dataset ? selected_provider.dataset.label || selected_provider.text : selected_provider}
        ${selected_provider && selected_model ? "/" : ""}
        ${selected_model && selected_model.dataset ? selected_model.dataset.label || selected_model.text : selected_model}
        </span>
        <i class="fa-regular fa-circle-xmark"></i>`;
    pinned.addEventListener("click", () => {
        pin_container.removeChild(pinned);
        let all_pinned = JSON.parse(appStorage.getItem("pinned") || "[]");
        all_pinned = all_pinned.filter((el) => {
            return el.provider != pinned.dataset.provider || el.model != pinned.dataset.model;
        });
        appStorage.setItem("pinned", JSON.stringify(all_pinned));
    });
    let all_pinned = pin_container.querySelectorAll(".pinned");
    while (all_pinned.length > 4) {
        pin_container.removeChild(all_pinned[0])
        all_pinned = pin_container.querySelectorAll(".pinned");
    }
    pin_container.appendChild(pinned);
}

// Web search and coding mode are owned by the chat-tools addon
// (addon-chat-tools.js) which restores their persisted state and keeps
// the `.active` class and ARIA state in sync.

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

addonsLoaded.then(() => {
    regenerate_button.addEventListener("click", async () => {
        regenerate_button.classList.add("regenerate-hidden");
        setTimeout(()=>window.regenerate_button.classList.remove("regenerate-hidden"), 3000);
        const all_pinned = document.querySelectorAll("#pin_container button.pinned")
        if (all_pinned.length > 1) {
            all_pinned.forEach((el) => ask_gpt(get_message_id(), -1, true, el.dataset.provider, el.dataset.model, "variant"));
        } else {
            await ask_gpt(get_message_id(), -1, true, null, null, "variant");
        }
    });
    stop_generating.addEventListener("click", async () => {
        window.regenerate_button.classList.remove("regenerate-hidden");
        stop_generating.classList.add("stop_generating-hidden");
        // Stop the picker's auto-fallback retry chain so it doesn't
        // re-invoke ask_gpt with another provider after we abort.
        if (typeof window.resetFallback === "function") {
            window.resetFallback();
        }
        let key;
        for (key in controller_storage) {
            if (!controller_storage[key].signal.aborted) {
                console.log(`aborted ${window.conversation_id} #${key}`);
                try {
                    controller_storage[key].abort();
                } finally {
                    // Also abort the worker-side fetch if applicable
                    let message = message_storage[key];
                    if (message) {
                        content_storage[key].inner.innerHTML += " [aborted]";
                        message_storage[key] += " [aborted]";
                    }
                }
            }
        }
        await safe_load_conversation(window.conversation_id);
    });
    document.querySelector(".media-player .fa-x").addEventListener("click", ()=>{
        const media_player = document.querySelector(".media-player");
        media_player.classList.remove("show");
        const audio = document.querySelector(".media-player audio");
        media_player.removeChild(audio);
    });
    document.getElementById("close_provider_forms").addEventListener("click", async () => {
        const provider_forms = document.querySelector(".provider_forms");
        provider_forms.classList.add("hidden");
        chat.classList.remove("hidden");
    });
});

const toBase64 = file => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
});
const toUrl = async (file)=>{
    if (file instanceof File) {
        return await toBase64(file);
    }
    return file.url ? file.url : file;
}

function getExtraBody(provider) {
    const extraBody = {};
    for (const el of document.getElementById(`${sanitizeSelector(provider)}-form`)?.querySelectorAll(".saved input, .saved textarea") || []) {
        let value;
        if (el.type == "checkbox") {
            value = el.checked;
        } else {
            value = el.value;
            try {
                value = JSON.parse(value);
            } catch (e) {}
        }
        extraBody[el.name] = value;
    };
    return extraBody;
}

async function scroll_to_bottom() {
    if (document.body.classList.contains("screen-reader")) {
        return; // Skip enhancements for screen readers
    }
    window.scrollTo(0, 0);
    chatBody.scrollTop = chatBody.scrollHeight;
}

chatBody.addEventListener('scroll', () => {
    const atBottom = chatBody.scrollTop + chatBody.clientHeight >= chatBody.scrollHeight - 40;
    autoScrollEnabled = atBottom && chatBody.clientHeight > 0;
});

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
    for (i in conversation.items) {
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

const toLocaleDateString = (date) => {
    date = new Date(date);
    return date.toLocaleString('en-GB', {dateStyle: 'short', timeStyle: 'short', monthStyle: 'short'}).replace("/" + date.getFullYear(), "");
}

const load_conversations = async () => {
    let conversations = await list_conversations();
    conversations.sort((a, b) => (b.updated || b.added) - (a.updated || a.added));
    await clear_conversations();
    const box_conversations = document.querySelector(`#box_conversations, .top`);
    conversations.forEach((conversation) => {
        // const length = conversation.items.map((item) => (
        //     !item.content.toLowerCase().includes("hello") &&
        //     !item.content.toLowerCase().includes("hi") &&
        //     item.content
        // ) ? 1 : 0).reduce((a,b)=>a+b, 0);
        // if (!length) {
        //     appStorage.removeItem(`conversation:${conversation.id}`);
        //     return;
        // }
        const safeId = JSON.stringify(String(conversation.id ?? "")).replace(/"/g, "&quot;");
        const shareIcon = conversation.share ? '<i class="fa-solid fa-qrcode"></i>': '';
        const starIcon = conversation.star ? `<i onclick="on_preset_conversation(${safeId}, this); return false;" class="fa-solid fa-star" style="margin-right: 12px;"></i>`: '';
        let convo = document.createElement("div");
        convo.classList.add("convo");
        convo.id = `convo-${String(conversation.id ?? "")}`;
        let choise;
        if (document.body.classList.contains("screen-reader")) {
            choise = `<button onclick="on_delete_conversation(${safeId})" class="delete">
                    ${framework.translate('Delete Conversation')}
                </button>`;
        } else {
            choise = `
                <i onclick="show_option(${safeId})" class="fa-solid fa-ellipsis-vertical" id="conv-${framework.escape(String(conversation.id ?? ""))}"></i>
                <div id="cho-${framework.escape(String(conversation.id ?? ""))}" class="choise" style="display:none;">
                    <i onclick="on_star_conversation(${safeId}, this)" class="fa-solid fa-star ${conversation.star ? 'active' : ''}"></i>
                    <i onclick="on_delete_conversation(${safeId})" class="fa-solid fa-trash"></i>
                    <i onclick="hide_option(${safeId})" class="fa-regular fa-x"></i>
                </div>
            `;
        }
        convo.innerHTML = `
            <a class="left" href="#${encodeURIComponent(String(conversation.id ?? ""))}" onclick="set_conversation(${safeId}); return false;">
                <i class="fa-regular fa-comments"></i>
                <span class="datetime">${conversation.updated ? toLocaleDateString(conversation.updated) : ""}</span>
                <span class="convo-title">${shareIcon} ${framework.escape(conversation.new_title || conversation.title || framework.translate("No Title", false))}</span>
                ${starIcon}
            </a>
            ${choise}
        `;
        box_conversations.appendChild(convo);
    });
};

const hide_input = document.querySelector(".chat-toolbar .hide-input");
hide_input.addEventListener("click", async (e) => {
    const icon = hide_input.querySelector("i");
    const func = icon.classList.contains("fa-angles-down") ? "add" : "remove";
    const remv = icon.classList.contains("fa-angles-down") ? "remove" : "add";
    icon.classList[func]("fa-angles-up");
    icon.classList[remv]("fa-angles-down");
    document.querySelector(".chat-footer .user-input").classList[func]("hidden");
    document.querySelector(".chat-footer .chat-buttons").classList[func]("hidden");
});
function get_message_id() {
    const random_bytes = (Math.floor(Math.random() * 1338377565) + 2956589730).toString(
        2
    );
    const unix = Math.floor(Date.now() / 1000).toString(2);

    return BigInt(`0b${unix}${random_bytes}`).toString();
};
sidebar_buttons.forEach((el) => {
    if (el.dataset.click) {
        return;
    }
    el.dataset.click = true;
    el.addEventListener("click", async (e) => {
    e.preventDefault();
    // Animate sidebar buttons
    sidebar_buttons.forEach((el) => {
        el.classList.toggle("rotated");
    });
    // For desktop
    if (window.innerWidth >= 640) {
        // Toggle between shown and minimized only
        if (sidebar.classList.contains("shown")) {
            // Change from shown to minimized
            sidebar.classList.remove("shown");
            sidebar.classList.add("minimized");
        } else {
            // Change from minimized to shown
            sidebar.classList.remove("minimized");
            sidebar.classList.add("shown");
        }
    } 
    // For mobile
    else {
        if (sidebar.classList.contains("shown")) {
            // Hide sidebar on mobile
            sidebar.classList.remove("shown");
        } else {
            // Show sidebar on mobile
            sidebar.classList.add("shown");
        }
    }
    });
});

async function show_menu() {
    sidebar.classList.add("shown");
    sidebar.classList.remove("minimized");
    await hide_settings();
    add_url_to_history("#menu");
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

async function updateLiveProviderOptions(optgroup) {
    try {
        await window.cache?.liveProviders?.swr(window.loadProviders || (()=>[]), (providers) => {
            const isLocalhost = ["localhost", "127.0.0.1", "0.0.0.0"].includes(window.location.hostname);
            // SWR invokes this callback for cached data and again for fresh
            // data. Replace the previous options instead of appending a
            // duplicate copy of the live provider list.
            optgroup.querySelectorAll("option").forEach((option) => option.remove());
            Object.entries(providers).forEach(([name, config]) => {
                if (name === "custom") {
                    return; // Skip custom here, will be added separately
                }
                if (config.localhostOnly && !isLocalhost) {
                    return; // CORS-proxy providers are only usable (free) on localhost
                }
                if (["together", "huggingface", "typegpt"].includes(name) && !appStorage.getItem(window.providerLocalStorage[name])) {
                    return;
                }
                let option = document.createElement("option");
                option.dataset.providerDisabled = String(!!config.is_hidden || !!config.is_offline);
                option.value = name;
                option.dataset.live = "true";
                option.text = (config.label || name) + (config.tags ? ` ${config.tags} 🟢` : " 🟢");
                if (config.id) {
                    option.dataset.serverId = config.id;
                }
                optgroup.appendChild(option);
            });
        }).catch((e) => {
            console.debug("Failed to load live providers from API:", e);
        });
        
    } catch(e) {
        add_error(e, true);
    }
}

async function loadCustomProvidersFromAPI(customOptgroup, providersContainer = null) {
    if (!customOptgroup) {
        customOptgroup = document.getElementById("custom-providers-optgroup");
    }
    if (!customOptgroup) return;
    
    // Fetch the merged server list (public + private). Throws on failure so
    // the SWR wrapper can fall back to the cached copy.
    const fetchServers = async () => {
        let privateData;
        if (appStorage.getItem("g4f_session")) {
            const url = "https://g4f.space/custom/api/servers";
            const resp = await fetch(url, {
                headers: {'Authorization': `Bearer ${appStorage.getItem("g4f_session") || ""}`}
            });
            if (resp.status === 401) {
                appStorage.removeItem("g4f_session");
                framework.backendSocket?.refresh();
            }
            privateData = await resp.json();
        }
        const publicUrl = "https://g4f.space/custom/api/servers/public";
        const publicResp = await fetch(publicUrl);
        let data = await publicResp.json();
        data = data.servers;
        if (privateData) {
            const publicServerIds = new Set(data.map(server => server.id));
            if (privateData.servers) {
                data = data.concat(privateData.servers.filter(server => !publicServerIds.has(server.id)));
            }
        }
        return data;
    };

    // Render a server list into the dropdown + toggle list.
    const renderServers = async (data) => {
        if (!Array.isArray(data) || data.length === 0) return;

        // Filter out servers that are already live in the dropdown
        const liveServerIds = Object.values(await window.loadProviders()).map(p => p.id);
        data = data.filter(server => !liveServerIds.includes(server.id));

        // Store servers globally for client creation
        window.customServers = data;

        // Disabled custom providers stay out of the provider selection
        // menu (they keep their settings toggle below so they can be
        // re-enabled, which adds the option back).
        const createCustomOption = (server) => {
            const option = document.createElement("option");
            option.value = `custom:${server.id}`;
            option.dataset.live = "true";
            option.dataset.custom = "true";
            option.dataset.serverId = server.id;
            option.dataset.baseUrl = server.base_url;
            if (server.default_model) {
                option.dataset.defaultModel = server.default_model;
            }
            option.dataset.label = server.label;

            // Build label with model count if available
            let label = server.label || server.id;
            if (server.allowed_models && server.allowed_models.length > 0) {
                label += ` (${server.allowed_models.length} models)`;
            }
            option.text = `${label} 🌐`;
            option.dataset.providerDisabled = "false";
            return option;
        };
        const syncCustomOption = (server, isEnabled) => {
            const existingOption = providerSelect.querySelector(`option[data-server-id="${server.id}"]`);
            if (!isEnabled) {
                if (existingOption) {
                    const wasSelected = providerSelect.value === existingOption.value;
                    existingOption.remove();
                    if (wasSelected) {
                        providerSelect.dispatchEvent(new Event("change", { bubbles: true }));
                    }
                }
                return;
            }
            if (!existingOption) {
                customOptgroup.appendChild(createCustomOption(server));
            }
        };

        data.forEach(server => {
            let isEnabled = appStorage.getItem(`enableCustomServer_${server.id}`);
            if (isEnabled === null) {
                isEnabled = !server.is_hidden && !server.is_ollama && !server.is_offline;
            } else {
                isEnabled = isEnabled === "true";
            }
            syncCustomOption(server, isEnabled);
            // Add to providers toggle list if container provided
            if (providersContainer) {
                const toggleContent = providersContainer.querySelector(".collapsible-content");
                if (toggleContent && !toggleContent.querySelector(`#ProviderCustom${server.id}`)) {
                    const providerItem = document.createElement("div");
                    providerItem.classList.add("provider-item", "custom-server-item");
                    let isEnabled = appStorage.getItem(`enableCustomServer_${server.id}`);
                    if (isEnabled === null) {
                        isEnabled = !server.is_hidden && !server.is_ollama && !server.is_offline;
                    } else {
                        isEnabled = isEnabled === "true";
                    }
                    const statusIcon = server.is_hidden ? "⚫" : server.is_offline ? "🔴" : server.is_ollama ? "🦙" : "🌐";
                    providerItem.innerHTML = `
                        <span class="label">${framework.translate("Enable")} ${server.label || server.id} ${statusIcon}</span>
                        <input id="ProviderCustom${server.id}" type="checkbox" name="ProviderCustom${server.id}" value="custom:${server.id}" class="provider custom-server" data-server-id="${server.id}" ${isEnabled ? 'checked="checked"' : ''}/>
                        <label for="ProviderCustom${server.id}" class="toogle" title="Include or exclude this custom server from Auto selection"></label>
                    `;
                    providerItem.querySelector("input").addEventListener("change", (event) => {
                        appStorage.setItem(`enableCustomServer_${server.id}`, event.target.checked ? "true" : "false");
                        syncCustomOption(server, event.target.checked);
                    });
                    toggleContent.appendChild(providerItem);
                }
            }
        });
    };

    // Stale-while-revalidate: render cached servers immediately (even when
    // expired), then re-fetch in the background and re-render when the
    // fresh list differs.
    await window.cache?.servers?.swr(fetchServers, renderServers).catch((e) => {
        console.debug("Failed to load custom providers from API:", e);
    });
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

async function load_version() {
    let new_version = document.querySelector(".new_version");
    if (new_version) return;
    // The version API returns plain versions (e.g. "8.8.3"); the chat UI shows
    // them with a "v" prefix (e.g. "v8.8.3").
    const withV = (version) => {
        if (!version) return version || "";
        const value = String(version);
        return /^v/i.test(value) ? value : `v${value}`;
    };
    api("version").then((versions)=>{
        window.title = 'G4F - ' + withV(versions["version"]);
        if (document.title == "G4F Chat") {
            document.title = window.title;
        }
        let text = ""
        if (versions["latest_version"] && versions["version"] != versions["latest_version"]) {
            let release_url = 'https://github.com/xtekky/gpt4free/releases/latest';
            let title = `${framework.translate('New version:')} ${withV(versions["latest_version"])}`;
            text = `<a href="${release_url}" target="_blank" title="${title}">${withV(versions["version"])}</a> 🆕`;
            new_version = document.createElement("div");
            new_version.classList.add("new_version");
            const link = `<a href="${release_url}" target="_blank" title="${title}">${withV(versions["latest_version"])}</a>`;
            new_version.innerHTML = `G4F ${link}&nbsp;&nbsp;🆕`;
            new_version.addEventListener("click", ()=>new_version.parentElement.removeChild(new_version));
            document.body.appendChild(new_version);
        } else {
            text = withV(versions["version"]);
        }
        document.getElementById("version_text").innerHTML = text;
    }).catch((e)=>{
        // No backend (static hosting) is expected; fall back to GitHub.
        console.warn("Error loading version:", e);
        fetch("https://api.github.com/repos/xtekky/gpt4free/releases/latest").then((response)=>response.json()).then((data)=>{
            document.getElementById("version_text").innerText = withV(data.tag_name);
        }).catch((err)=>console.warn("Error loading latest release:", err));
    });
    setTimeout(load_version, 1000 * 60 * 60); // 1 hour
}

addonsLoaded.then(() => {
    load_version();
});

async function upload_image(file) {
    if (file instanceof File) {
        try {
            const url = "https://media.pollinations.ai/upload";
            const formData = new FormData();
            formData.append('file', file);
            const response = await fetch(url, {
                method: 'POST',
                body: formData,
                headers: {"Authorization": atob("QmVhcmVyIHNrX2VVY3NzbVE0ODJwUW5kbFJtcUFQelZ2VENwQmY2cVZY")}
            });
            if (!response.ok) {
                throw new Error(`Error uploading image: ${await response.text()}`);
            }
            return await response.json();
        } catch (error) {
            if (window.location.protocol == "https:") {
                const bucket_id = generateUUID();
                const formData = new FormData();
                formData.append('files', file);
                const response = await fetch(framework.backendUrl + "/backend-api/v2/files/" + bucket_id, {
                    method: 'POST',
                    body: formData
                });
                if (!response.ok) {
                    throw error;
                }
                const result = await response.json();
                let part = result.media?.[0];
                if (part) {
                    part = part.name ? part : {name: part};
                    const base = framework.backendUrl ? framework.backendUrl : window.location.origin;
                    return { bucket_id: bucket_id, url: `${base}/files/${bucket_id}/media/${part.name}`, ...part };
                }
            }
            throw error;
        }
    }
}

// Images on their way to the server, by their key in image_storage.
const uploading_images = new Set();

function renderMediaSelect() {
    const mediaSelect = document.querySelector(".media-select");
    const oldImages = mediaSelect.querySelectorAll("a:has(img)");
    oldImages.forEach((el)=>el.remove());
    Object.entries(image_storage).forEach(async ([object_url, file]) => {
        const link = document.createElement("a");
        link.title = file.name || "";
        const img = document.createElement("img");
        img.src = object_url;
        img.onclick = async () => {
            link.remove();
            delete image_storage[object_url];
        }
        img.onload = () => {
            link.title += `\n${img.naturalWidth}x${img.naturalHeight}`;
        };
        img.onerror = () => {
            img.remove();
            delete image_storage[object_url];
        }
        link.appendChild(img);
        mediaSelect.appendChild(link);
        // Links and images that are already uploaded stay as they are. This
        // runs again for every image that is added.
        if (!(file instanceof File) || uploading_images.has(object_url)) return;
        uploading_images.add(object_url);
        upload_image(file).then((result) => {
            // Keep the key: removing the preview deletes the entry by it. When
            // it is gone already, the image was removed or sent meanwhile.
            if (result && image_storage[object_url] === file) {
                image_storage[object_url] = result;
            }
        }).catch((error) => {
            add_error("Error uploading image:", error);
        }).finally(() => {
            uploading_images.delete(object_url);
        });
    });
}

const imageInput = document.querySelector(".image-label");
const mediaSelect = document.querySelector(".media-select");
function setMediaPanel(open) {
    mediaSelect.classList.toggle("hidden", !open);
    imageInput?.setAttribute("aria-expanded", String(open));
    if (!open && mediaSelect.contains(document.activeElement)) imageInput?.focus();
}
if (imageInput) {
    imageInput.onclick = (event) => {
        const open = mediaSelect.classList.contains("hidden");
        setMediaPanel(open);
        if (open && event.detail === 0) mediaSelect.querySelector("#image")?.focus();
    };
    mediaSelect.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        setMediaPanel(false);
    });
}
mediaSelect.querySelector(".close").onclick = () => {
    if (Object.values(image_storage).length) {
        Object.entries(image_storage).forEach(async ([object_url, file]) => {
            if (object_url.startsWith("blob:")) {
                URL.revokeObjectURL(object_url)
            }
            if (file.bucket_id) {
                await framework.delete(file.bucket_id);
            }
        });
        image_storage = {};
        renderMediaSelect();
    } else {
        setMediaPanel(false);
    }
}

[document.getElementById("image"), document.getElementById("camera")].filter(el=>el).forEach((el) => {
    el.addEventListener('change', async () => {
        if (el.files.length) {
            Array.from(el.files).forEach((file) => {
                image_storage[URL.createObjectURL(file)] = file;
            });
            el.value = "";
            renderMediaSelect();
        }
    });
});

async function upload_audio(blob) {
    const loadingIndicator = document.createElement('div');
    loadingIndicator.className = 'file-upload-loading';
    loadingIndicator.innerHTML = `
        <div class="upload-spinner"></div>
        <p>${framework.translate("Uploading audio...")}</p>
    `;
    document.body.appendChild(loadingIndicator);
    try {
        const formData = new FormData();
        formData.append('files', blob);
        const bucket_id = generateUUID();
        const response = await fetch(framework.backendUrl + "/backend-api/v2/files/" + bucket_id, {
            method: 'POST',
            body: formData,
            headers: {
                "x-recognition-language": await get_recognition_language()
            }
        });
        if (!response.ok) {
            inputCount.innerText = framework.translate("Error uploading audio");
            return;
        }
        const result = await response.json()
        if (result.media) {
            const media = [];
            result.media.forEach((part)=> {
                part = part.name ? part : {name: part};
                const url = `${framework.backendUrl}/files/${bucket_id}/media/${part.name}`;
                media.push({bucket_id: bucket_id, url: url, ...part});
            });
            await handle_ask(false, media);
        }
    } finally {
        document.body.removeChild(loadingIndicator);
    }
}

const audioButton = document.querySelector(".capture-audio");
audioButton.addEventListener('click', async (event) => {
    const i = audioButton.querySelector("i");
    const t = audioButton.querySelector("*");
    if (mediaRecorder) {
        i.classList.remove("fa-stop");
        i.classList.add("fa-microphone");
        mediaRecorder.stop();
        t.innerText = framework.translate("Upload Audio");
        if(mediaRecorder.stream) {
            mediaRecorder.stream.getTracks().forEach(track => track.stop());
        }
        if (mediaRecorder.wavBlob) {
            if (modelSelect.selectedIndex >= 0 && modelSelect.options[modelSelect.selectedIndex].dataset.audio) {
                await add_conversation(window.conversation_id);
                await ask_gpt(get_message_id(), -1, false, providerSelect.value, get_selected_model(), "next");
            } else {
                await upload_audio(mediaRecorder.wavBlob);
            }
            t.innerText = framework.translate("Record Audio");
        }
        mediaRecorder = null;
        return;
    }

    i.classList.remove("fa-microphone");
    i.classList.add("fa-stop");
    t.innerText = framework.translate("Stop Recording");

    try {
        const stream = await navigator.mediaDevices.getUserMedia({
            audio: true
        });

        //if (modelSelect.selectedIndex && modelSelect.options[modelSelect.selectedIndex].dataset.audio) {
            mediaRecorder = new Recorder(stream);
            mediaRecorder.start();
            return;
        //}

        if (!MediaRecorder.isTypeSupported('audio/webm')) {
            console.warn('audio/webm is not supported');
        }
        mediaRecorder = new MediaRecorder(stream, {
            mimeType: 'audio/webm',
        });
        
        mediaRecorder.addEventListener('dataavailable', async event => {
            await upload_audio(event.data);
            t.innerText = framework.translate("Record Audio");
        });

        mediaRecorder.start()
    } catch (err) {
        console.error('Error accessing microphone:', err);
        i.classList.remove("fa-stop");
        i.classList.add("fa-microphone");
        t.innerText = framework.translate("Record Audio");
        if(mediaRecorder?.stream) {
            mediaRecorder.stream.getTracks().forEach(track => track.stop());
        }
        mediaRecorder = null;
    }
});

const linkButton = document.querySelector(".add-link");
linkButton.addEventListener('click', async (event) => {
    const i = audioButton.querySelector("i");
    const link = prompt("Please enter a link");
    if (!link) {
        return;
    }
    if (link.startsWith("http") === false) {
        inputCount.innerText = framework.translate("Invalid link");
        return;
    }
    image_storage[link] = link;
    renderMediaSelect();
});

const fileInput = document.getElementById("file");
fileInput.addEventListener('click', async (event) => {
    fileInput.value = '';
});

const cameraInput = document.getElementById("camera");
cameraInput?.addEventListener("click", (e) => {
    if (window?.pywebview) {
        e.preventDefault();
        pywebview.api.take_picture();
    }
});
const imageSelect = document.getElementById("image");
imageSelect.addEventListener("click", (e) => {
    if (window?.pywebview) {
        e.preventDefault();
        pywebview.api.choose_image();
    }
});

async function upload_cookies() {
    const file = fileInput.files[0];
    const formData = new FormData();
    formData.append('files', file);
    const response = await fetch(framework.backendUrl + "/v1/upload_cookies", {
        method: 'POST',
        body: formData,
    });
    if (response.ok) {
        inputCount.innerText = framework.translate("{0} File(s) uploaded successfully").replace('{0}', file.name);
    }
    fileInput.value = "";
}

function formatFileSize(bytes) {
    const units = ['B', 'KB', 'MB', 'GB'];
    let unitIndex = 0;
    while (bytes >= 1024 && unitIndex < units.length - 1) {
        bytes /= 1024;
        unitIndex++;
    }
    return `${bytes.toFixed(2)} ${units[unitIndex]}`;
}

function connectToSSE(url, do_refine, bucket_id) {
    const eventSource = new EventSource(url);
    eventSource.onmessage = async (event) => {
        const data = JSON.parse(event.data);
        if (data.error) {
            inputCount.innerText = `${framework.translate('Error:')} ${data.error.message}`;
            paperclip.classList.remove("blink");
            fileInput.value = "";
        } else if (data.action == "load") {
            inputCount.innerText = `${framework.translate('Read data:')} ${formatFileSize(data.size)}`;
        } else if (data.action == "refine") {
            inputCount.innerText = `${framework.translate('Refine data:')} ${formatFileSize(data.size)}`;
        } else if (data.action == "download") {
            inputCount.innerText = `${framework.translate('Download:')} ${data.count} files`;
        } else if (data.action == "done") {
            fileInput.value = "";
            paperclip.classList.remove("blink");
            if (!data.size) {
                inputCount.innerText = framework.translate("No content found");
                return
            }
            appStorage.setItem(`bucket:${bucket_id}`, data.size);
            inputCount.innerText = framework.translate("Files are loaded successfully");

            const url = `${framework.backendUrl}/backend-api/v2/files/${encodeURIComponent(bucket_id)}`;
            const media = [{bucket_id: bucket_id, url: url}];
            await handle_ask(false, media);
        }
    };
    eventSource.onerror = (event) => {
        eventSource.close();
        paperclip.classList.remove("blink");
    }
}

async function upload_files(fileInput) {
    try {
        const bucket_id = generateUUID();
        paperclip.classList.add("blink");

        // Handle image files
        const imageFiles = Array.from(fileInput.files).filter(file => 
            file.type.startsWith('image/')
        );
        
        if (imageFiles.length > 0) {
            const urls = await Promise.all(imageFiles.map(async file => upload_image(file)));
            const media = urls.map((part)=> {
                return {type: "image_url", image_url: {url: part.url}}
            });
            await handle_ask(false, media);
        }
        const otherFiles = Array.from(fileInput.files).filter(file => !imageFiles.includes(file));
        if (!otherFiles.length) {
            paperclip.classList.remove("blink");
            fileInput.value = "";
            return;
        }

        const formData = new FormData();
        otherFiles.forEach(file => {
            formData.append('files', file);
        });
        const response = await fetch(framework.backendUrl + "/backend-api/v2/files/" + bucket_id, {
            method: 'POST',
            body: formData
        });
        const result = await response.json()
        if (!response.ok || !result.files) {
            throw new Error(result.error?.message || result.error || `Status ${response.status}`);
        }
        const count = result.files.length + (result.media?.length || 0);
        inputCount.innerText = framework.translate('{0} File(s) uploaded successfully').replace('{0}', count);
        if (result.files.length > 0) {
            connectToSSE(`${framework.backendUrl}/backend-api/v2/files/${bucket_id}/stream`, false, bucket_id);
        } else {
            paperclip.classList.remove("blink");
            fileInput.value = "";
        }
        // Text files come without media: that would add an empty message.
        if (result.media?.length) {
            const media = [];
            result.media.forEach((part)=> {
                part = part.name ? part : {name: part};
                const url = `${framework.backendUrl}/files/${bucket_id}/media/${part.name}`;
                media.push({bucket_id: bucket_id, url: url, ...part});
            });
            await handle_ask(false, media);
        }
    } catch(e) {
        paperclip.classList.remove("blink");
        fileInput.value = "";
        add_error(e, true);
    }
}

fileInput.addEventListener('change', async (event) => {
        if (fileInput.files.length) {
            const type = fileInput.files[0].name.split('.').pop()
            if (type == "har") {
                return await upload_cookies();
            } else if (type != "json") {
                await upload_files(fileInput);
            }
            fileInput.dataset.type = type
            if (type == "json") {
                const reader = new FileReader();
                reader.addEventListener('load', async (event) => {
                    const data = JSON.parse(event.target.result);
                    if (!(data.options && "g4f" in data.options) && window.detect_chat_format?.(data)) {
                        const result = await window.import_external_chats(data);
                        fileInput.value = "";
                        inputCount.innerText = result.count
                            ? framework.translate('{0} Conversations/Settings were imported successfully').replace('{0}', result.count)
                            : framework.translate('Nothing imported. Enable the source in Import / Export Chats first.');
                        return;
                    }
                    if (data.options && "g4f" in data.options) {
                        let count = 0;
                        for (const key of Object.keys(data)) {
                            if (key == "options") {
                                Object.keys(data[key]).forEach(keyOption => {
                                    appStorage.setItem(keyOption, data[key][keyOption]);
                                    count += 1;
                                });
                            } else if (!appStorage.getItem(key)) {
                                if (key.startsWith("conversation:")) {
                                    await save_conversation(data[key]);
                                    count += 1;
                                } else {
                                    appStorage.setItem(key, data[key]);
                                }
                            }
                        }
                        await load_conversations();
                        await load_settings_storage();
                        fileInput.value = "";
                        inputCount.innerText = framework.translate('{0} Conversations/Settings were imported successfully').replace('{0}', count);
                    } else {
                        let is_cookie_file = data.api_key;
                        if (Array.isArray(data)) {
                            data.forEach((item) => {
                                if (item.domain && item.name && item.value) {
                                    is_cookie_file = true;
                                }
                            });
                        }
                        if (is_cookie_file) {
                            await upload_cookies();
                        } else {
                            await upload_files(fileInput);
                        }
                    }
                });
                reader.readAsText(fileInput.files[0]);
            }
        }
    });
    
    if (!window.matchMedia("(pointer:coarse)").matches) {
        document.getElementById("image").setAttribute("multiple", "multiple");
    }

    chatPrompt?.addEventListener("input", async () => {
        await save_system_message();
    });

// Create overlay element for sidebar
function isLive() {
    if (!providerSelect) {
        return true;
    }
    return providerSelect.options[providerSelect.selectedIndex]?.dataset?.live;
}

async function initClient() {
    if (!isLive()) {
        window.client = null;
        return;
    }
    const selectedProviderOption = providerSelect.options[providerSelect.selectedIndex];
    const defaultModel = selectedProviderOption?.dataset?.defaultModel;
    let messageId = null;
    let count = 0;
    function logCallback(event) {
        if (event.request) {
            messageId = generateUUID();
            count = 0;
        }
        if (event.response || event.request) {
            logRequestResponse(event, messageId, count);
            count += 1;
        }
    }
    const provider = providerSelect?.value;
    const apiKey = get_api_key_by_provider(provider);
    const options = apiKey ? { apiKey } : {};
    if (defaultModel) {
        options.defaultModel = defaultModel;
    }
    if (appStorage.getItem("debugMode") == "true") {
        options.logCallback = logCallback;
    }
    // Route client fetch() calls through the Web Worker so streaming
    // continues even when the tab is backgrounded / the user switches apps.
    // Falls back to regular fetch() if the worker is unavailable.
    options.fetchFn = window.fetchFn;
    try {
        // Handle custom providers with custom:server_id format
        window.client = await window.createClient(provider, options);
    } catch (error) {
        console.warn('Failed to create client:', error);
        return;
    }
    await loadClientModels();
    return true;
}

/**
 * Insert or wrap text with Markdown triple back‑ticks (```).
 *
 * @param {HTMLTextAreaElement|HTMLInputElement} el   – The <textarea> (or <input type="text">).
 */
function insertBackticksInTextarea(el) {
  // Modern browsers expose selectionStart / selectionEnd.
  const start = el.selectionStart;
  const end   = el.selectionEnd;
  const value = el.value;

  // ---------- CASE 1: a range is selected → wrap it ----------
  if (start !== end) {
    const selected = value.slice(start, end);
    const before   = value.slice(0, start);
    const after    = value.slice(end);

    // Wrap the selected text: ```selected```
    const newText = `${before}\`\`\`\n${selected}\n\`\`\`${after}`;

    // Replace and bring focus back to the textarea
    el.value = newText;
    // Keep the wrapped text selected (optional)
    el.setSelectionRange(start, start + newText.length - after.length);
    el.focus();
    return;
  }

  // ---------- CASE 2: nothing selected → insert empty block ----------
  // Insert a block like:
  // ```
  // |
  // ```
  // where | is the new caret position.
  const fence = "```\n\n```";
  const before = value.slice(0, start);
  const after  = value.slice(start);

  const newValue = before + fence + after;
  el.value = newValue;

  // Put caret between the two newline characters (i.e. inside the empty block)
  const caretPos = start + 4; // after the opening ```\n
  el.setSelectionRange(caretPos, caretPos);
  el.focus();
}

// ============================================================
// MCP (Model Context Protocol) Integration
// ============================================================

const MOBILE_MCP_ORIGIN = 'http://127.0.0.1:1338';
const MOBILE_MCP_TOOLS = [
    'turnOnFlashlight', 'turnOffFlashlight', 'createContact', 'sendEmail',
    'showLocationOnMap', 'openWifiSettings', 'createCalendarEvent'
];
// URLs that older versions of this page used for the automatically created
// "Default" server. They are persisted in localStorage, so they have to be
// migrated even when the current page would never create them again.
const LEGACY_DEFAULT_MCP_URLS = new Set([
    'https://mcp.g4f.space',
    'https://mcp.g4f.space/mcp',
    'http://localhost:8765/mcp',
]);

const mcpClient = new MCPClient();
try {
    initializeMCPUI();
} catch(e) {
    add_error(e)
}

/**
 * Resolve the MCP endpoint that belongs to the current backend.
 *
 * The domain g4f.dev keeps using the shared MCP service. Every other origin
 * (a self-hosted G4F instance) serves MCP itself, so the local backend must be
 * used even if backend detection has not finished yet. Using the remote
 * service as a fallback here makes self-hosted installs silently lose their
 * tools.
 */
function getDefaultMCPServerUrl() {
    const baseUrl = framework.backendUrl || window.location.origin;
    try {
        return new URL('/mcp', baseUrl).toString();
    } catch (error) {
        return `${baseUrl.replace(/\/$/, '')}/mcp`;
    }
}

/**
 * Detect the Android app's native MCP server and register it as a known
 * server. The chat UI is served from loopback in the app, so a remote g4f.dev
 * page must never probe a user's local port.
 */
function isLoopbackPage() {
    const host = window.location.hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

async function mobileMcpServerIsRunning() {
    if (!isLoopbackPage()) return false;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 2000) : null;
    try {
        const response = await fetch(`${MOBILE_MCP_ORIGIN}/health`, {
            signal: controller ? controller.signal : undefined,
            cache: 'no-store'
        });
        if (!response.ok) return false;
        const info = await response.json();
        const tools = info && info.tools;
        return Array.isArray(tools) && MOBILE_MCP_TOOLS.every(name => tools.includes(name));
    } catch (error) {
        return false;
    } finally {
        if (timer) clearTimeout(timer);
    }
}

async function ensureMobileMCPServer() {
    const endpoint = `${MOBILE_MCP_ORIGIN}/mcp`;
    const existing = mcpClient.servers.find(server => server.url === endpoint);
    if (existing) return false;
    if (!(await mobileMcpServerIsRunning())) return false;

    try {
        mcpClient.addServer({
            name: 'Mobile Actions',
            url: MOBILE_MCP_ORIGIN,
            auto: true,
            mobile: true
        });
    } catch (error) {
        console.debug('Could not register mobile MCP server:', error);
        return false;
    }

    renderMCPServers();
    try {
        await mcpClient.fetchAllTools();
        mcpClient.getAllTools().forEach(tool => {
            if (tool.serverUrl === endpoint && !mcpClient.selectedTools.includes(tool.toolId)) {
                mcpClient.selectedTools.push(tool.toolId);
            }
        });
        mcpClient.saveSelectedTools();
        renderMCPTools();
    } catch (error) {
        console.debug('Could not load mobile MCP tools:', error);
    }
    return true;
}

/**
 * Point the automatically created default server at the current backend.
 * User-created servers are never modified, even when they are called
 * "Default"; only servers created by this page (server.auto) or entries with
 * a known legacy URL are candidates.
 */
function migrateDefaultMCPServer() {
    const defaultServers = mcpClient.servers.filter(server => server.name === 'Default');
    if (defaultServers.length !== 1) {
        return false;
    }

    const server = defaultServers[0];
    const defaultUrl = getDefaultMCPServerUrl();
    if (server.url === defaultUrl) {
        return false;
    }
    if (!server.auto && !LEGACY_DEFAULT_MCP_URLS.has(server.url)) {
        return false;
    }

    const oldUrl = server.url;
    server.url = defaultUrl;
    server.auto = true;
    mcpClient.tools.delete(oldUrl);
    mcpClient.saveServers();
    return true;
}

function ensureDefaultMCPServer() {
    if (mcpClient.servers.length === 0) {
        mcpClient.addServer({ name: 'Default', url: getDefaultMCPServerUrl(), auto: true });
        return;
    }
    migrateDefaultMCPServer();
}

/**
 * True on g4f's own hosts (g4f.dev / *.g4f.space, see isG4fHost in
 * framework.js), where the default MCP server is the shared service and
 * must not be migrated to a detected local backend.
 */
function isMcpG4fHost() {
    return typeof isG4fHost !== 'undefined' && isG4fHost;
}

/**
 * framework.connectToBackend() runs asynchronously while this addon loads, so
 * framework.backendUrl can still be empty when the default MCP server is
 * created. Once detection has finished, move the auto-created server to the
 * detected backend (if it differs from the current origin).
 */
async function refreshDefaultMCPServerWhenBackendReady() {
    if (isMcpG4fHost()) {
        return;
    }
    if (!framework.backendUrl) {
        const started = Date.now();
        // connectToBackend() gives up after its own checks (10s per URL);
        // this timeout only prevents waiting forever when no backend exists.
        while (!framework.backendUrl && Date.now() - started < 15000) {
            await new Promise(resolve => setTimeout(resolve, 250));
        }
    }
    if (migrateDefaultMCPServer()) {
        renderMCPServers();
        await refreshMCPTools();
    }
}

function initializeMCPUI() {
    ensureDefaultMCPServer();

    // Render servers list
    renderMCPServers();
    
    // Render tools list
    renderMCPTools();

    // Initial refresh of tools
    refreshMCPTools();

    // Re-check the default server once backend detection has finished.
    refreshDefaultMCPServerWhenBackendReady().catch(error => {
        console.debug('Failed to update default MCP server:', error);
    });

    // On the Android app, pick up the native mobile MCP server when present.
    ensureMobileMCPServer().catch(error => {
        console.debug('Failed to detect mobile MCP server:', error);
    });
    
    // Add server button
    document.getElementById('add-mcp-server-btn')?.addEventListener('click', showAddServerDialog);
    
    // Refresh tools button
    document.getElementById('refresh-mcp-tools-btn')?.addEventListener('click', async () => {
        await ensureMobileMCPServer();
        await refreshMCPTools();
    });

    // PA providers
    document.getElementById('refresh-pa-providers-btn')?.addEventListener('click', loadPaProviders);
}

function renderMCPServers() {
    const container = document.getElementById('mcp-servers-list');
    if (!container || !mcpClient) return;
    
    const servers = mcpClient.servers;
    
    if (servers.length === 0) {
        container.innerHTML = '<div class="mcp-empty">No MCP servers configured. Click + to add one.</div>';
        return;
    }
    
    container.innerHTML = servers.map(server => `
        <div class="mcp-server-item" data-server-id="${server.id}">
            <div class="mcp-server-info">
                <input type="checkbox" 
                       id="mcp-server-${server.id}" 
                       ${server.enabled ? 'checked' : ''}
                       onchange="toggleMCPServer('${server.id}')">
                <label for="mcp-server-${server.id}" class="mcp-server-name">${escapeHtml(server.name)}</label>
                <span class="mcp-server-url">${escapeHtml(server.url)}</span>
            </div>
            ${renderMCPAuthButton(server)}
            <button type="button" 
                    class="mcp-remove-btn" 
                    onclick="removeMCPServer('${server.id}')"
                    aria-label="Remove server">
                <i class="fa-solid fa-trash"></i>
            </button>
        </div>
    `).join('');
}

// OAuth sign-in for MCP servers that answer 401 (see mcp-client.js).
function renderMCPAuthButton(server) {
    const state = typeof mcpClient.getAuthState === 'function' ? mcpClient.getAuthState(server.url) : null;
    if (state === 'required') {
        return `<button type="button" class="mcp-auth-btn" onclick="signInMCPServer('${server.id}')" title="This server requires sign-in">Sign in</button>`;
    }
    if (state === 'signed-in') {
        return `<button type="button" class="mcp-auth-btn signed-in" onclick="signOutMCPServer('${server.id}')" title="Signed in with OAuth. Click to sign out">Sign out</button>`;
    }
    return '';
}

async function signInMCPServer(serverId) {
    const server = mcpClient.servers.find(s => s.id === serverId);
    if (!server) return;
    try {
        await mcpClient.signIn(server.url);
    } catch (error) {
        alert('Sign-in failed: ' + error.message);
    }
}

function signOutMCPServer(serverId) {
    const server = mcpClient.servers.find(s => s.id === serverId);
    if (!server) return;
    mcpClient.signOut(server.url);
    renderMCPServers();
    refreshMCPTools();
}
window.signInMCPServer = signInMCPServer;
window.signOutMCPServer = signOutMCPServer;
window.addEventListener('mcp-auth-changed', () => {
    renderMCPServers();
    renderMCPTools();
});

function renderMCPTools() {
    const container = document.getElementById('mcp-tools-list');
    if (!container || !mcpClient) return;
    
    const tools = mcpClient.getAllTools();
    
    if (tools.length === 0) {
        container.innerHTML = '<div class="mcp-empty">No tools available. Add an MCP server and refresh.</div>';
        return;
    }
    
    // Group tools by server
    const toolsByServer = {};
    tools.forEach(tool => {
        if (!toolsByServer[tool.serverName]) {
            toolsByServer[tool.serverName] = [];
        }
        toolsByServer[tool.serverName].push(tool);
    });
    
    container.innerHTML = Object.entries(toolsByServer).map(([serverName, serverTools]) => `
        <div class="mcp-server-tools">
            <div class="mcp-server-group-title">${escapeHtml(serverName)}</div>
            ${serverTools.map(tool => `
                <div class="mcp-tool-item">
                    <input type="checkbox" 
                           id="mcp-tool-${tool.toolId}" 
                           ${mcpClient.isToolSelected(tool.toolId) ? 'checked' : ''}
                           onchange="toggleMCPTool('${tool.toolId}')">
                    <label for="mcp-tool-${tool.toolId}" class="notranslate">
                        <span class="mcp-tool-name">${escapeHtml(tool.name)}</span>
                        ${tool.description ? `<span class="mcp-tool-desc">${escapeHtml(tool.description)}</span>` : ''}
                    </label>
                </div>
            `).join('')}
        </div>
    `).join('');
}

function showAddServerDialog() {
    const name = prompt('Enter MCP server name:');
    if (!name) return;
    
    const url = prompt('Enter MCP server URL (e.g., http://localhost:3000):');
    if (!url) return;
    
    try {
        mcpClient.addServer({ name, url });
        renderMCPServers();
        refreshMCPTools();
    } catch (error) {
        alert('Error adding server: ' + error.message);
    }
}

function removeMCPServer(serverId) {
    if (!confirm('Remove this MCP server?')) return;
    
    mcpClient.removeServer(serverId);
    renderMCPServers();
    renderMCPTools();
}

function toggleMCPServer(serverId) {
    mcpClient.toggleServer(serverId);
    renderMCPServers();
    renderMCPTools();
}

function toggleMCPTool(toolId) {
    mcpClient.toggleToolSelection(toolId);
}

async function refreshMCPTools() {
    const button = document.getElementById('refresh-mcp-tools-btn');
    if (button) {
        button.disabled = true;
        button.innerHTML = '<i class="fa-solid fa-sync fa-spin"></i>';
    }
    
    try {
        const enabledServers = mcpClient.servers.filter(server => server.enabled);
        await mcpClient.fetchAllTools();

        // A transient failure (backend still starting, request aborted) leaves
        // the tool list empty. Retry once before rendering the empty state.
        if (enabledServers.length > 0 && mcpClient.getAllTools().length === 0) {
            await new Promise(resolve => setTimeout(resolve, 1000));
            await mcpClient.fetchAllTools();
        }

        renderMCPTools();

        const needsAuth = enabledServers.filter(server => mcpClient.getAuthState?.(server.url) === 'required');
        if (needsAuth.length) renderMCPServers();
        if (enabledServers.length > 0 && mcpClient.getAllTools().length === 0) {
            const container = document.getElementById('mcp-tools-list');
            if (container && needsAuth.length === enabledServers.length) {
                container.innerHTML = `<div class="mcp-empty">Sign in to ${needsAuth.map(server => escapeHtml(server.name)).join(', ')} to load its tools.</div>`;
            } else if (container) {
                const urls = enabledServers.map(server => escapeHtml(server.url)).join(', ');
                container.innerHTML = `<div class="mcp-empty">No tools available. Could not load tools from ${urls}. Check that the server is running and allows requests from this page.</div>`;
            }
        }
    } catch (error) {
        alert('Error refreshing tools: ' + error.message);
    } finally {
        if (button) {
            button.disabled = false;
            button.innerHTML = '<i class="fa-solid fa-sync"></i>';
        }
    }
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// ============================================================
// PA Providers listing
// ============================================================

/**
 * Derive the base URL for PA endpoints.
 * Uses the first enabled MCP server URL (strips /mcp suffix) or falls back
 * to window.location.origin.
 */
function getPaBaseUrl() {
    if (typeof mcpClient !== 'undefined' && mcpClient.servers.length > 0) {
        const first = mcpClient.servers.find(s => s.enabled) || mcpClient.servers[0];
        // MCP server URLs end with /mcp — strip that to get the base
        return first.url.replace(/\/mcp$/, '');
    }
    return window.location.origin;
}

async function fetchPaProviders() {
    const res = await fetch(`${framework.backendUrl}/pa/providers`, { headers: { 'Accept': 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
}

async function loadPaProviderSelect(optgroup) {
    optgroup = optgroup || document.getElementById('pa-providers-optgroup');
        // Add PA Providers optgroup
    if (!optgroup) {
        optgroup = document.createElement("optgroup");
        optgroup.id = "pa-providers-optgroup";
        optgroup.label = framework.translate('PA Providers');
        providerSelect.appendChild(optgroup);
    }
    if (!optgroup) return;
    try {
        window._paProviders = window._paProviders || await fetchPaProviders();
        // Remove stale options
        optgroup.innerHTML = '';
        window._paProviders.forEach(p => {
            const opt = document.createElement('option');
            opt.value = `pa:${p.id}`;
            opt.dataset.pa = 'true';
            opt.dataset.paId = p.id;
            opt.dataset.label = p.label || p.id;
            const modelHint = Array.isArray(p.models) && p.models.length > 0 ? ` (${p.models.length} model${p.models.length > 1 ? 's' : ''})` : '';
            opt.text = `${p.label || p.id}${modelHint} 🔌`;
            optgroup.appendChild(opt);
        });
        providerSelect.value = appStorage.getItem("provider");
        clearPendingProviderOption();
    } catch (e) {
        console.debug('Failed to load PA providers into select:', e);
    }
}

async function loadPaProviders() {
    const btn = document.getElementById('refresh-pa-providers-btn');
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-sync fa-spin"></i>';
    }
    try {
        const providers = await fetchPaProviders();
        window._paProviders = providers;
        // Cache the PA list so it can be restored when /pa/providers is
        // unreachable on a later reload.
        window.cache?.set('pa_providers', providers);
        renderPaProviders(providers);
        // Also refresh the select dropdown
        loadPaProviderSelect();
    } catch (err) {
        // Fall back to the cached PA list so a selected PA provider still
        // has models after reload when the backend is unreachable.
        // Stale (expired) entries are accepted — better than an empty list.
        if (!window._paProviders) {
            const cached = await window.cache?.get('pa_providers', true);
            if (Array.isArray(cached) && cached.length > 0) {
                console.warn('PA providers fetch failed, using cached list:', err);
                window._paProviders = cached;
                renderPaProviders(cached);
                loadPaProviderSelect();
            }
        }
        const container = document.getElementById('pa-providers-list');
        if (container && !window._paProviders) container.innerHTML = `<div class="mcp-empty">Failed to load PA providers: ${escapeHtml(String(err))}</div>`;
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-sync"></i>';
        }
    }
}

function renderPaProviders(providers) {
    const container = document.getElementById('pa-providers-list');
    if (!container) return;
    if (!providers || providers.length === 0) {
        container.innerHTML = '<div class="mcp-empty">No PA providers found. Add <code>.pa.py</code> files to <code>~/.g4f/workspace</code> and refresh.</div>';
        return;
    }
    container.innerHTML = providers.map(p => {
        const models = Array.isArray(p.models) ? p.models.join(', ') : '';
        const url = p.url ? `<a href="${escapeHtml(p.url)}" target="_blank" rel="noopener noreferrer" class="mcp-server-url">${escapeHtml(p.url)}</a>` : '';
        return `<div class="mcp-tool-item">
            <div>
                <span class="mcp-tool-name">${escapeHtml(p.label || p.id)}</span>
                ${url}
                ${models ? `<span class="mcp-tool-desc">${escapeHtml(models)}</span>` : ''}
            </div>
        </div>`;
    }).join('');
}

document.getElementById('refresh-pa-providers-btn')?.addEventListener('click', loadPaProviders);

/**
 * Handle tool calls from assistant
 */
async function handleToolCalls(toolCalls, messages, model, provider, message_id, finish_message=()=>{}, depth=0) {
    try {
        if (depth > 8) {
            await add_message_chunk({type: "reasoning", token: "\n⚠️ **Tool loop stopped:** too many consecutive tool calls.\n"}, message_id);
            return;
        }
        console.debug('Handling tool calls:', toolCalls);
        // Display tool calls in the chat
        for (const toolCall of toolCalls) {
            const toolName = toolCall.function.name;
            const toolArgs = toolCall.function.arguments;

            const toolMessage = `\n🔧 **Tool Call:** \`${toolName}\`\n\`\`\`json\n${typeof toolArgs === 'string' ? toolArgs : JSON.stringify(toolArgs, null, 2)}\n\`\`\``;
            await add_message_chunk({type: "reasoning", token: toolMessage}, message_id);
        }
        
        // Execute tool calls
        const toolResults = await mcpClient.executeToolCalls(toolCalls);
        // Stopped while the tools were running.
        if (controller_storage[message_id]?.signal.aborted) {
            return;
        }

        // Display tool results
        for (const result of toolResults) {
            const resultContent = typeof result.content === 'string'
                ? result.content
                : JSON.stringify(result.content ?? null, null, 2);
            const resultMessage = `\n✅ **Tool Result:** \`${result.name}\`\n\`\`\`json\n${resultContent}\n\`\`\`\n`;
            await add_message_chunk({type: "reasoning", token: resultMessage}, message_id);
        }
        
        // Add tool results to messages and continue conversation
        const updatedMessages = [...messages, {
            role: 'assistant',
            content: '',
            tool_calls: toolCalls.map(tc => ({
                id: tc.id,
                type: 'function',
                function: {
                    name: tc.function.name,
                    arguments: tc.function.arguments
                }
            }))
        }, ...toolResults];

        // Keep the selected tools available for the next turn. Without this
        // the model could execute exactly one tool per user message and then
        // had to finish with prose.
        const selectedTools = mcpClient?.getSelectedToolsForAPI?.() || [];
        const toolRequest = selectedTools.length
            ? { tools: selectedTools, tool_choice: "auto" }
            : {};
        const reasoningEffort = window.getReasoningEffort?.() || "";
        if (reasoningEffort) {
            toolRequest.reasoning_effort = reasoningEffort;
        }

        // Make another API call with tool results
        controller_storage[message_id] = new AbortController();
        const { signal } = controller_storage[message_id];
        if (window.client) {
            const stream = await window.client.chat.completions.create({
                model: model,
                messages: updatedMessages,
                stream: true,
                signal,
                ...toolRequest
            });
            
            for await (const chunk of stream) {
                signal.throwIfAborted();
                if (chunk.error) {
                    add_message_chunk({type: "error", ...chunk.error}, message_id);
                    return;
                }
                if (chunk.choices) {
                    const choice = chunk.choices[0];
                    // A follow-up response can request another tool. Capture
                    // the delta exactly like the main ask_gpt stream does.
                    if (choice?.delta?.tool_calls) {
                        await add_message_chunk({type: "tool_calls", tool_calls: choice.delta.tool_calls}, message_id);
                    }
                    if (choice?.delta?.reasoning || choice?.delta?.reasoning_content) {
                        await add_message_chunk({type: "reasoning", token: choice.delta.reasoning || choice.delta.reasoning_content}, message_id);
                    }
                    if (choice?.delta?.content) {
                        const delta = choice?.delta?.content || '';
                        if (delta) {
                            await add_message_chunk({type: "content", content: delta}, message_id);
                        }
                    }
                    if (choice?.finish_reason) {
                        finish_storage[message_id] = choice.finish_reason;
                    }
                }
            }
            // Run any tools requested by this follow-up before handing the
            // message back to finish_message().
            if (tool_calls_storage[message_id] && mcpClient) {
                const nextCalls = Object.values(tool_calls_storage[message_id]);
                delete tool_calls_storage[message_id];
                await handleToolCalls(nextCalls, updatedMessages, model, provider, message_id, finish_message, depth + 1);
            }
        } else {
            const apiKey = get_api_key_by_provider(provider);
            const downloadMedia = document.getElementById("download_media")?.checked;
            let apiBase;
            if (provider == "Custom") {
                apiBase = appStorage.getItem("Custom-api_base");
            }
            const ignored = Array.from(settings.querySelectorAll("input.provider:not(:checked):not(.custom-server)")).map((el)=>el.value);
            await api("conversation", {
                id: message_id,
                conversation_id: window.conversation_id,
                model: model,
                provider: provider,
                messages: updatedMessages,
                action: "next",
                download_media: downloadMedia,
                ...(document.getElementById("store_request")?.checked ? { store_request: true } : {}),
                debug_mode: appStorage.getItem("debugMode") == "true",
                api_key: apiKey,
                base_url: apiBase,
                ignored: ignored,
                ...toolRequest
            }, [], message_id, finish_message);
        }
    } catch (error) {
        if (controller_storage[message_id]?.signal.aborted) {
            delete tool_calls_storage[message_id];
            return;
        }
        console.error('Error handling tool calls:', error);
        const errorMessage = `\n❌ **Tool Execution Error:** ${error.message}`;
        await add_message_chunk({type: "reasoning", token: errorMessage}, message_id);
    }
}

// Cloud Sync Functions
const CLOUD_SYNC_API = "https://auth.g4f.space/members/api";
const DISCORD_INVITE_URL = "https://discord.gg/qXA4Wf4Fsm";

async function membersApiFetch(endpoint, options = {}) {
    const token = appStorage.getItem("g4f_session");
    const headers = { ...(options.headers || {}) };
    if (token) headers["Authorization"] = `Bearer ${token}`;
    return fetch(`${CLOUD_SYNC_API}${endpoint}`, {
        ...options,
        headers,
        credentials: "include"
    });
}

/**
 * Show a compact "unlock Free tier" banner in the chat sidebar for members
 * on the new/anonymous tier. Verifying checks both the Discord connection and
 * the G4F support server membership before the worker upgrades the account.
 */
async function updateDiscordUpgradeBanner(user) {
    const banner = document.getElementById("discord-upgrade-banner");
    if (!banner) return;

    const eligible = user && (user.tier === "new" || user.tier === "anonymous");
    if (!eligible) {
        banner.classList.add("hidden");
        return;
    }

    let status;
    try {
        const response = await membersApiFetch("/discord/status");
        if (!response.ok) {
            banner.classList.add("hidden");
            return;
        }
        status = await response.json();
    } catch (error) {
        console.error("Failed to load Discord membership status:", error);
        banner.classList.add("hidden");
        return;
    }
    if (!status || status.error) {
        banner.classList.add("hidden");
        return;
    }

    const text = document.getElementById("discord-upgrade-text");
    const connectLink = document.getElementById("discord-connect-link");
    const joinLink = document.getElementById("discord-join-link");
    const verifyBtn = document.getElementById("discord-verify-btn");

    banner.classList.remove("hidden");
    if (text) {
        if (status.needs_reconnect) {
            text.textContent = "Reconnect Discord so we can verify your support server membership.";
        } else if (!status.connected) {
            text.textContent = "Connect Discord and join the G4F support server to upgrade instantly.";
        } else if (!status.joined) {
            text.textContent = "Join the G4F support server, then verify to unlock the Free tier.";
        } else {
            text.textContent = "Support server membership confirmed. Verify to unlock the Free tier.";
        }
    }

    if (connectLink) {
        const redirect = encodeURIComponent(window.location.origin + window.location.pathname);
        connectLink.href = `https://auth.g4f.space/members/auth/discord?link=1&redirect=${redirect}`;
        const discordIcon = '<svg class="brand-icon" width="14" height="14" aria-hidden="true"><use href="/dist/img/brand-icons.svg#discord"></use></svg>';
        connectLink.innerHTML = status.connected && !status.needs_reconnect
            ? `${discordIcon} Reconnect`
            : `${discordIcon} Connect`;
        connectLink.style.display = status.connected && !status.needs_reconnect ? "none" : "";
    }

    if (joinLink) {
        joinLink.href = status.invite || DISCORD_INVITE_URL;
        joinLink.style.display = status.joined ? "none" : "";
    }

    if (verifyBtn) {
        verifyBtn.disabled = !status.connected || !!status.needs_reconnect;
        verifyBtn.onclick = async () => {
            verifyBtn.disabled = true;
            verifyBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin" aria-hidden="true"></i> Verifying';
            try {
                const response = await membersApiFetch("/discord/verify", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: "{}"
                });
                const result = await response.json().catch(() => ({}));
                if (!response.ok || result.error) {
                    console.warn("Discord verification failed:", result.error || response.status);
                    if (text) text.textContent = result.error || "Discord verification failed. Please try again.";
                    return;
                }
                if (result.user) {
                    appStorage.setItem("g4f_user", JSON.stringify(result.user));
                    showCloudSyncLoggedIn(result.user);
                }
            } catch (error) {
                console.error("Discord verification failed:", error);
                if (text) text.textContent = "Discord verification failed. Please try again.";
            } finally {
                verifyBtn.innerHTML = '<i class="fa-solid fa-check" aria-hidden="true"></i> Verify';
                verifyBtn.disabled = false;
            }
        };
    }
}

async function checkCloudSyncSession() {
    const token = appStorage.getItem("g4f_session");
    if (!token) {
        showCloudSyncLogin();
        return;
    }
    try {
        const url = token.startsWith("g4f_") ? `${CLOUD_SYNC_API}/keys/validate` : `${CLOUD_SYNC_API}/session`;
        const response = await fetch(url, {
            headers: { "Authorization": `Bearer ${token}` }
        });
        if (response.ok) {
            const data = await response.json();
            if (data.expires) {
                appStorage.setItem("g4f_expires", data.expires);
            }
            if (data.authenticated || data.username) {
                showCloudSyncLoggedIn(data.user || {name: data.username, tier: data.tier});
                return;
            } else {
                appStorage.removeItem("g4f_session");
                framework.backendSocket?.refresh();
                appStorage.removeItem("g4f_user");
                appStorage.removeItem("g4f_expires");
                showCloudSyncLogin();
                return;
            }
        } else {
            // appStorage.removeItem("g4f_session");
            // appStorage.removeItem("g4f_user");
            // appStorage.removeItem("g4f_expires");
            // showCloudSyncLogin();
            return;
        }
    } catch (e) {
        console.error("Cloud sync session check failed:", e);
        // Keep the token but show login section on error (network issue)
        showCloudSyncLogin();
    }
}

function showCloudSyncLogin() {
    const loginSection = document.getElementById("cloudSyncLogin");
    const syncSection = document.getElementById("cloudSyncSection");
    if (loginSection) loginSection.style.display = "block";
    if (syncSection) syncSection.style.display = "none";
    
    // Update sidebar login/logout buttons
    const sidebarLoginBtn = document.getElementById("sidebar-login-btn");
    const sidebarLogoutBtn = document.getElementById("sidebar-logout-btn");
    const tierText = document.getElementById("user-tier-text");
    const tierLimitsRow = document.getElementById("tier-limits-row");
    if (sidebarLoginBtn) sidebarLoginBtn.classList.remove("hidden");
    if (sidebarLogoutBtn) sidebarLogoutBtn.classList.add("hidden");
    if (tierText) tierText.textContent = "Guest";
    if (tierLimitsRow) tierLimitsRow.classList.add("hidden");
    const discordBanner = document.getElementById("discord-upgrade-banner");
    if (discordBanner) discordBanner.classList.add("hidden");
}

function showCloudSyncLoggedIn(user) {
    const loginSection = document.getElementById("cloudSyncLogin");
    const syncSection = document.getElementById("cloudSyncSection");
    const userEl = document.getElementById("cloudSyncUser");
    if (loginSection) loginSection.style.display = "none";
    if (syncSection) syncSection.style.display = "block";
    if (userEl) userEl.textContent = "";
    const displayName = user.name || user.email || "User";
    const parentText = userEl.parentElement.innerText;
    if (parentText.includes("{0}")) {
        userEl.textContent = displayName;
        userEl.parentElement.innerHTML = parentText.replace("{0}", userEl.outerHTML);
    } else {
        userEl.textContent = displayName;
    }

    // Derive and store workspace secret for cross-device sync
    if (user.id) {
        ensureWorkspaceSecret().then((secret) => {
            if (secret && appStorage.getItem("secretConversationSync") === "true") {
                syncSecretStorageDiff().catch(() => {});
            }
        }).catch(() => {});
    }

    // Update sidebar login/logout buttons
    const sidebarLoginBtn = document.getElementById("sidebar-login-btn");
    const sidebarLogoutBtn = document.getElementById("sidebar-logout-btn");
    const tierText = document.getElementById("user-tier-text");
    const tierLimitsRow = document.getElementById("tier-limits-row");
    const infoBar = document.getElementById("user-tier-info");
    if (sidebarLoginBtn) sidebarLoginBtn.classList.add("hidden");
    if (sidebarLogoutBtn) sidebarLogoutBtn.classList.remove("hidden");
    if (tierText) tierText.textContent = user.name || user.email || "User";
    if (tierLimitsRow) tierLimitsRow.classList.remove("hidden");
    if (infoBar && user.tier) {
        infoBar.setAttribute("data-tier", user.tier);
    }

    void updateDiscordUpgradeBanner(user);

    // Login stores the session/API key in appStorage. Recreate the client so
    // subsequent requests use the new key instead of the pre-login instance.
    // Wait for the addons to finish loading: get_api_key_by_provider() is
    // provided by a later addon chunk.
    addonsLoaded
        .then(() => initClient())
        .catch((error) => {
            console.error("Failed to reinitialize client after login:", error);
        });
}

function isTokenExpired(expires) {
    if (!expires) return false;
    const expiresMs = expires > 1e12 ? expires : expires * 1000;
    return Date.now() > expiresMs;
}

function handleCloudSyncCallback() {
    // Check hash fragment for provider-specific API keys or session tokens
    const hashStr = window.location.hash ? decodeURIComponent(window.location.hash.substring(1)) : "";
    const hashParams = new URLSearchParams(hashStr);
    const token = hashParams.get("session");
    const userParam = hashParams.get("user");
    const expires = hashParams.get("expires");
    const openSettings = hashParams.has("settings");

    // Handle central G4F OAuth code callback (?code=&state=)
    if (window.G4FOAuth && new URLSearchParams(window.location.search).get("code")) {
        window.G4FOAuth.handleCallback(window.location.origin + window.location.pathname).then((result) => {
            if (!result) return;
            appStorage.setItem("g4f_session", result.token);
            framework.backendSocket?.refresh();
            if (result.expires) appStorage.setItem("g4f_expires", String(result.expires));
            if (result.user) appStorage.setItem("g4f_user", JSON.stringify(result.user));
            const stateData = result.stateData || {};
            if (stateData.conversation) {
                window.location.hash = `#${stateData.conversation}`;
            }
            showCloudSyncLoggedIn(result.user);
            if (openSettings) open_settings();
            // Running as the login popup: notify the framed chat and close.
            if (window.G4FOAuth && window.G4FOAuth.closeAuthPopup) {
                window.G4FOAuth.closeAuthPopup();
            }
        }).catch((e) => {
            console.error("OAuth callback failed:", e);
        });
        return;
    }

    // Handle provider API keys from URL hash (set by members page after OAuth)
    if (token) {
        const location_url = window.location.href.split("#")[0] + (hashParams.get("conversation") ? `#${hashParams.get("conversation")}` : "");
        window.history.replaceState({}, document.title, location_url);

        if (!isTokenExpired(expires)) {
            appStorage.setItem("g4f_expires", expires);
        } else if (expires) {
            console.warn("Received expired token, not saving.");
            return;
        }
        appStorage.setItem("g4f_session", token);
        framework.backendSocket?.refresh();

        // Parse and use user info if provided
        if (userParam) {
            try {
                const user = JSON.parse(decodeURIComponent(userParam));
                appStorage.setItem("g4f_user", JSON.stringify(user));
                // Also store provider-specific API key if included in user info
                if (user.pollinations?.api_key) {
                    if (!isTokenExpired(user.pollinations.expires)) {
                        appStorage.setItem("Pollinations-api_key", user.pollinations.api_key);
                        if (user.pollinations.expires) {
                            appStorage.setItem("Pollinations-expires", user.pollinations.expires);
                        } else {
                            appStorage.removeItem("Pollinations-expires");
                        }
                    }
                }
                if (user.huggingface?.access_token) {
                    if (!isTokenExpired(user.huggingface.expires)) {
                        appStorage.setItem("HuggingFace-api_key", user.huggingface.access_token);
                        // After login with HuggingFace, select/show it.
                        appStorage.setItem("provider", "HuggingFace");
                        window.dispatchEvent(new CustomEvent("g4f-provider-login", { detail: { provider: "HuggingFace" } }));
                        if (user.huggingface.expires) {
                            appStorage.setItem("HuggingFace-expires", user.huggingface.expires);
                        } else {
                            appStorage.removeItem("HuggingFace-expires");
                        }
                    }
                }
                if (user.airforce?.access_token) {
                    if (!isTokenExpired(user.airforce.expires)) {
                        appStorage.setItem("Airforce-api_key", user.airforce.access_token);
                        if (user.airforce.expires) {
                            appStorage.setItem("Airforce-expires", user.airforce.expires);
                        } else {
                            appStorage.removeItem("Airforce-expires");
                        }
                    }
                }
                showCloudSyncLoggedIn(user);
            } catch (e) {
                console.error("Failed to parse user data:", e);
            }
        }
        
        // Open settings to cloud sync tab if requested
        if (openSettings) {
            setTimeout(() => {
                open_settings();
                const cloudSyncTab = document.querySelector(`.settings-tab[data-tab="${hashParams.get("tab")}"]`);
                if (cloudSyncTab) cloudSyncTab.click();
            }, 100);
        }
        
        checkCloudSyncSession();
    }
}

async function cloudSyncLogout() {
    const token = appStorage.getItem("g4f_session");
    if (token) {
        try {
            if (window.G4FOAuth && window.G4FOAuth.revoke) {
                // OAuth-compatible logout (RFC 7009 revocation endpoint) —
                // also clears the g4f_session cookie server-side
                await window.G4FOAuth.revoke(token);
            } else {
                await fetch(`${CLOUD_SYNC_API}/logout`, {
                    method: "POST",
                    headers: { "Authorization": `Bearer ${token}` }
                });
            }
        } catch (e) {
            console.error("Logout failed:", e);
        }
    }
    appStorage.removeItem("g4f_session");
    framework.backendSocket?.refresh();
    appStorage.removeItem("g4f_user");
    appStorage.removeItem("g4f_expires");
    appStorage.removeItem("g4f_workspace_secret"); // legacy cache cleanup
    window.framework?.clearCookies?.();
    showCloudSyncLogin();
}

// Helper function to show/hide cloud sync loading indicator
function showCloudSyncLoading(message) {
    let loadingEl = document.getElementById("cloudSyncLoading");
    if (!loadingEl) {
        loadingEl = document.createElement("div");
        loadingEl.id = "cloudSyncLoading";
        loadingEl.className = "file-upload-loading";
        document.body.appendChild(loadingEl);
    }
    loadingEl.innerHTML = `
        <div class="upload-spinner"></div>
        <p>${framework.translate(message)}</p>
    `;
    loadingEl.style.display = "flex";
}

function hideCloudSyncLoading() {
    const loadingEl = document.getElementById("cloudSyncLoading");
    if (loadingEl) {
        loadingEl.style.display = "none";
    }
}

// ============================================================
// Secret Conversation Storage (local server or cloud, per-user)
// ============================================================

/**
 * Resolve the secret storage API base URL and headers for the current
 * storage mode:
 *   - "local": the g4f backend server (/v1/secret/conversations*)
 *   - "cloud": the members worker on auth.g4f.space, same paths
 * Returns null if the mode is not usable (e.g. cloud without login).
 */
function getSecretStorageMode() {
    return appStorage.getItem("secretStorageMode") === "cloud" ? "cloud" : "local";
}

async function getSecretStorageTarget() {
    if (getSecretStorageMode() === "cloud") {
        const token = appStorage.getItem("g4f_session");
        if (!token) return null;
        const secret = await deriveWorkspaceSecret();
        const headers = await getSecretHeaders({ "Authorization": `Bearer ${token}` });
        if (secret) {
            // Ask the server for raw ciphertext blobs so conversations are
            // decrypted locally with the private account secret (E2E).
            headers["x-raw-blob"] = "true";
        }
        return { baseUrl: SECRET_API, headers, cloud: true, secret };
    }
    return { baseUrl: framework.backendUrl || window.location.origin, headers: await getSecretHeaders(), cloud: false, secret: null };
}

// ---------------------------------------------------------------
// Client-side (E2E) encryption for cloud secret storage.
// Conversations are encrypted in the browser with the private
// workspace secret (derived from the account) before upload, so the
// cloud only ever stores ciphertext. Blob format matches the server:
// "G4FENC" || version(1) || nonce(12) || AES-256-GCM ciphertext.
// ---------------------------------------------------------------

async function deriveConversationKey(secret) {
    const keyMaterial = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
    return crypto.subtle.importKey("raw", keyMaterial, "AES-GCM", false, ["encrypt", "decrypt"]);
}

function uint8ArrayToBase64(bytes) {
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
}

function base64ToUint8Array(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

async function encryptConversationBlob(conversation, secret) {
    const key = await deriveConversationKey(secret);
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const raw = new TextEncoder().encode(JSON.stringify(conversation));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, raw);
    const magic = new TextEncoder().encode("G4FENC");
    const blob = new Uint8Array(magic.length + 1 + nonce.length + ciphertext.byteLength);
    blob.set(magic, 0);
    blob.set([1], magic.length);
    blob.set(nonce, magic.length + 1);
    blob.set(new Uint8Array(ciphertext), magic.length + 1 + nonce.length);
    return blob;
}

async function decryptConversationBlob(buffer, secret) {
    try {
        const bytes = new Uint8Array(buffer);
        const magic = new TextEncoder().encode("G4FENC");
        if (bytes.length > magic.length + 1 + 12 && magic.every((b, i) => bytes[i] === b)) {
            if (bytes[magic.length] !== 1) return null;
            const nonce = bytes.slice(magic.length + 1, magic.length + 13);
            const ciphertext = bytes.slice(magic.length + 13);
            const key = await deriveConversationKey(secret);
            const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ciphertext);
            return JSON.parse(new TextDecoder().decode(plain));
        }
        // Legacy plaintext blob
        return JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) {
        return null;
    }
}

/**
 * Encrypt a conversation for cloud upload: returns the metadata envelope
 * (used by the server index) plus the base64 ciphertext blob. The
 * conversation content never leaves the browser in plaintext.
 */
async function encryptConversationForUpload(conversation, secret) {
    const blob = await encryptConversationBlob(conversation, secret);
    return {
        id: conversation.id,
        title: conversation.title || "",
        updated: conversation.updated || Date.now(),
        added: conversation.added || Date.now(),
        items_count: Array.isArray(conversation.items) ? conversation.items.length : 0,
        encrypted: true,
        blob: uint8ArrayToBase64(blob)
    };
}

// ============================================================
// Secret Conversation Storage (local server, per-user)
// ============================================================

/**
 * Derive a deterministic workspace secret from the user's login details.
 * Uses SHA-256(user.id + ":" + g4f_session token) so the same user on
 * any device produces the same secret, enabling cross-device sync.
 * Returns null if user is not logged in.
 */
async function deriveWorkspaceSecret() {
    const raw = appStorage.getItem("g4f_user");
    if (!raw) return null;
    try {
        const user = JSON.parse(raw);
        if (!user || !user.id) return null;
        // Prefer a persistent secret from the remote user object (user.secret).
        // This is stable across logins/devices, unlike the session token.
        if (user.secret) {
            const input = `${user.id}:${user.secret}`;
            const data = await new TextEncoder().encode(input);
            const hashBuffer = await crypto.subtle.digest("SHA-256", data);
            const hashArray = Array.from(new Uint8Array(hashBuffer));
            return hashArray.map(b => b.toString(16).padStart(2, "0")).join("");
        }
        return null;
    } catch (e) {
        console.error("Failed to derive workspace secret:", e);
        return null;
    }
}

/**
 * Ensure the workspace secret is generated and stored after login.
 * Called from showCloudSyncLoggedIn and handleCloudSyncCallback.
 * Falls back to requesting the secret from an online device if
 * user.secret is not available in the local user object.
 */
async function ensureWorkspaceSecret() {
    // Always derive fresh from the user record — nothing is cached, so a
    // changed or re-issued user.secret is picked up immediately.
    return deriveWorkspaceSecret();
}

// ============================================================
// Cross-device workspace secret sharing
// ============================================================

/**
 * Request the workspace secret from an already-online device.
 * Creates a pending request on the server, then polls until the
 * online device confirms (or timeout).
 */
const SECRET_API = "https://auth.g4f.space";

async function requestSecretFromOnlineDevice(timeoutMs = 120000) {
    const userId = getSecretUserId();
    if (!userId) return null;
    const baseUrl = SECRET_API;
    const deviceName = navigator.userAgent.includes("Mobile") ? "Mobile" : "Desktop";
    try {
        const resp = await fetch(`${baseUrl}/v1/secret/request`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-user-id": userId },
            body: JSON.stringify({ device_name: deviceName }),
        });
        if (!resp.ok) return null;
        const data = await resp.json();
        const requestId = data.request_id;
        if (!requestId) return null;
        console.log(`Secret request created: ${requestId}. Waiting for online device to confirm...`);
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 3000));
            const pollResp = await fetch(`${baseUrl}/v1/secret/request/${encodeURIComponent(requestId)}`, {
                headers: { "x-user-id": userId },
            });
            if (!pollResp.ok) continue;
            const pollData = await pollResp.json();
            if (pollData.status === "confirmed" && pollData.secret) {
                console.log("Workspace secret received from online device.");
                return pollData.secret;
            }
            if (pollData.status === "expired" || pollData.status === "not_found") {
                console.warn("Secret request expired or not found.");
                return null;
            }
        }
        console.warn("Secret request timed out.");
        return null;
    } catch (e) {
        console.error("requestSecretFromOnlineDevice failed:", e);
        return null;
    }
}

/**
 * Check for pending secret requests from other devices and confirm them.
 * Called periodically when this device already has the workspace secret.
 */
async function checkAndConfirmSecretRequests() {
    const userId = getSecretUserId();
    if (!userId) return;
    const existingSecret = await deriveWorkspaceSecret();
    if (!existingSecret) return;
    const baseUrl = SECRET_API;
    try {
        const resp = await fetch(`${baseUrl}/v1/secret/requests`, {
            headers: { "x-user-id": userId },
        });
        if (!resp.ok) return;
        const data = await resp.json();
        const requests = data.requests || [];
        for (const req of requests) {
            if (req.status === "pending") {
                console.log(`Confirming secret request from device: ${req.device_name} (${req.id})`);
                await fetch(`${baseUrl}/v1/secret/request/confirm`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "x-user-id": userId },
                    body: JSON.stringify({ request_id: req.id, workspace_secret: existingSecret }),
                });
            }
        }
    } catch (e) {
        console.error("checkAndConfirmSecretRequests failed:", e);
    }
}

// let _secretRequestCheckInterval = null;
// let _secretRequestPollingRunning = false;
// function startSecretRequestPolling() {
//     if (_secretRequestCheckInterval) clearInterval(_secretRequestCheckInterval);
//     _secretRequestCheckInterval = setInterval(() => {
//         if (_secretRequestPollingRunning) return;
//         _secretRequestPollingRunning = true;
//         if (appStorage.getItem("g4f_workspace_secret") && getSecretUserId()) {
//             checkAndConfirmSecretRequests().catch(() => {}).finally(() => {
//                 _secretRequestPollingRunning = false;
//             });
//         }
//     }, 10000);
// }

/**
 * Get the user ID from the stored g4f_user JSON.
 */
function getSecretUserId() {
    const raw = appStorage.getItem("g4f_user");
    if (!raw) return null;
    try {
        const user = JSON.parse(raw);
        return user && user.id ? user.id : null;
    } catch (e) {
        return null;
    }
}

/**
 * Build headers for secret conversation API calls.
 * Includes x-user-id and x-workspace-secret when available.
 */
async function getSecretHeaders(extra = {}) {
    const headers = { "Content-Type": "application/json", ...extra };
    const userId = getSecretUserId();
    if (userId) headers["x-user-id"] = userId;
    const secret = await deriveWorkspaceSecret();
    if (secret) headers["x-workspace-secret"] = secret;
    return headers;
}

/**
 * Delete a conversation from the user's secret storage (server).
 * Called when a conversation is deleted locally, so the server copy
 * is removed too and doesn't come back on the next sync.
 * Returns true if the server confirmed deletion (or had nothing to delete).
 */
async function deleteSecretConversation(conversationId) {
    try {
        if (!conversationId || !getSecretUserId()) return false;
        const target = await getSecretStorageTarget();
        if (!target) return false;
        const response = await fetchSecretStorage(
            `${target.baseUrl}/v1/secret/conversations/${encodeURIComponent(conversationId)}`,
            { method: "DELETE", headers: target.headers }
        );
        if (response.ok || response.status === 404) {
            console.log(`Conversation ${conversationId} deleted from secret storage`);
            return true;
        }
        console.error(`Failed to delete conversation ${conversationId} from secret storage:`, response.statusText);
        return false;
    } catch (e) {
        console.error("Secret storage delete failed:", e);
        return false;
    }
}

/**
 * Upload all local conversations to the user's secret storage on the local server.
 */
async function syncConversationsToSecret() {
    const target = await getSecretStorageTarget();
    if (!target) {
        alert("Please log in to use Secret Storage.");
        cloudSyncLoginRedirect();
        return;
    }
    showCloudSyncLoading("Uploading to Secret Storage...");
    try {
        let conversations = await list_conversations();
        conversations = conversations.filter(c => c && c.items && c.items.length > 0 && c.title);
        if (!conversations || conversations.length === 0) {
            hideCloudSyncLoading();
            alert("No conversations to upload.");
            return;
        }
        // Cloud mode: encrypt client-side with the private account secret
        if (target.cloud) {
            if (!target.secret) {
                hideCloudSyncLoading();
                alert("No private secret available. Please log out and log in again.");
                return;
            }
        }
        await uploadConversationsToSecret(target, conversations);
        hideCloudSyncLoading();
        alert(`${conversations.length} conversations uploaded to Secret Storage!`);
    } catch (e) {
        hideCloudSyncLoading();
        console.error("Secret storage upload failed:", e);
        alert("Failed to upload to Secret Storage: " + e.message);
    }
}

/**
 * Download all conversations from the user's secret storage and save locally.
 */
async function syncConversationsFromSecret() {
    const target = await getSecretStorageTarget();
    if (!target) {
        alert("Please log in to use Secret Storage.");
        cloudSyncLoginRedirect();
        return;
    }
    showCloudSyncLoading("Downloading from Secret Storage...");
    try {
        const response = await fetchSecretStorage(`${target.baseUrl}/v1/secret/conversations`, { headers: target.headers });
        if (response.ok) {
            const data = await response.json();
            const items = data.conversations || data.index || [];
            if (items.length === 0) {
                hideCloudSyncLoading();
                alert("No conversations found in Secret Storage.");
                return;
            }
            let downloaded = 0;
            for (const item of items) {
                if (item.items_count === 0) continue;
                const convId = item.id || item.conversation_id;
                if (!convId) continue;
                const convResp = await fetchSecretStorage(`${target.baseUrl}/v1/secret/conversations/${encodeURIComponent(convId)}`, { headers: target.headers });
                if (convResp.ok) {
                    const conv = target.cloud ? await decryptConversationBlob(await convResp.arrayBuffer(), target.secret) : await convResp.json();
                    if (!conv) {
                        console.error(`Failed to decrypt conversation ${convId} with your private secret`);
                        continue;
                    }
                    delete conv.synced_at;
                    delete conv.user_id;
                    await save_conversation(conv);
                    downloaded++;
                } else if (convResp.status === 403) {
                    await deleteSecretConversation(convId);
                } else if (convResp.status === 404) {
                    await deleteSecretConversation(convId);
                } else {
                    console.error(`Failed to download conversation ${convId}:`, convResp.statusText);
                }
            }
            await load_conversations();
            hideCloudSyncLoading();
            console.log(`Downloaded ${downloaded} conversations from Secret Storage`);
            alert(`Downloaded ${downloaded} conversations from Secret Storage!`);
        } else {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.detail || error.error || "Download failed");
        }
    } catch (e) {
        hideCloudSyncLoading();
        console.error("Secret storage download failed:", e);
        alert("Failed to download from Secret Storage: " + e.message);
    }
}

let _secretStartupSyncPromise = null;

// Cloudflare answers its edge rate limit (error 1015) without CORS headers, so
// fetch() only reports a TypeError ("blocked by CORS policy"). Space the cloud
// requests out, and wait for Retry-After (10 s) once before giving up.
const SECRET_CLOUD_GAP_MS = 500;
const SECRET_CLOUD_RETRY_MS = 10000;
let _secretCloudNextSlot = 0;

async function fetchSecretStorage(url, options) {
    const send = () => (window.fetchFn || fetch)(url, options);
    if (!url.startsWith(`${SECRET_API}/`)) return send();
    const now = Date.now();
    const slot = Math.max(now, _secretCloudNextSlot);
    _secretCloudNextSlot = slot + SECRET_CLOUD_GAP_MS;
    if (slot > now) await new Promise(resolve => setTimeout(resolve, slot - now));
    try {
        return await send();
    } catch (e) {
        if (e?.name !== "TypeError" || navigator.onLine === false) throw e;
        console.warn(`Secret storage request failed (${e.message}); possibly Cloudflare's rate limit, retrying in ${SECRET_CLOUD_RETRY_MS / 1000} s`);
        _secretCloudNextSlot = Date.now() + SECRET_CLOUD_RETRY_MS + SECRET_CLOUD_GAP_MS;
        await new Promise(resolve => setTimeout(resolve, SECRET_CLOUD_RETRY_MS));
        return send();
    }
}

// One request with the whole history can exceed the worker's body and memory
// limits, which also fails without CORS headers. Upload in batches instead.
const SECRET_UPLOAD_MAX_CHARS = 5 * 1000 * 1000;
const SECRET_UPLOAD_MAX_ITEMS = 100;

async function uploadConversationsToSecret(target, conversations) {
    let batch = [];
    let size = 0;
    const flush = async () => {
        if (batch.length === 0) return;
        const body = `{"conversations":[${batch.join(",")}]}`;
        batch = [];
        size = 0;
        const response = await fetchSecretStorage(`${target.baseUrl}/v1/secret/conversations/sync`, {
            method: "POST",
            headers: target.headers,
            body
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.detail || error.error || `Sync failed (HTTP ${response.status})`);
        }
    };
    for (const conversation of conversations) {
        // Cloud mode: encrypt client-side with the private account secret
        const item = JSON.stringify(target.cloud ? await encryptConversationForUpload(conversation, target.secret) : conversation);
        if (batch.length >= SECRET_UPLOAD_MAX_ITEMS || size + item.length > SECRET_UPLOAD_MAX_CHARS) await flush();
        batch.push(item);
        size += item.length;
    }
    await flush();
}

async function syncSecretStorageDiff() {
    if (_secretStartupSyncPromise) return _secretStartupSyncPromise;
    _secretStartupSyncPromise = (async () => {
        const userId = getSecretUserId();
        if (!userId || appStorage.getItem("secretConversationSync") !== "true") return;

        try {
            const target = await getSecretStorageTarget();
            if (!target) return;
            const response = await fetchSecretStorage(`${target.baseUrl}/v1/secret/conversations`, { headers: target.headers });
            if (!response.ok) return;

            const data = await response.json();
            const remoteIndex = (data.conversations || data.index || []).filter(item => item.items_count > 0);
            const remoteMap = new Map(remoteIndex.map(item => [item.id || item.conversation_id, item]));
            const localConversations = (await list_conversations()).filter(item => item.items && item.items.length > 0 && item.title);
            const localMap = new Map(localConversations.map(conversation => [conversation.id, conversation]));
            const toUpload = [];
            const toDownload = [];

            for (const conversation of localConversations) {
                if (conversation.updated < 1789947763634) continue;
                const remote = remoteMap.get(conversation.id);
                if (!remote || (conversation.updated || 0) > (remote.updated || 0)) {
                    toUpload.push(conversation);
                }
            }

            for (const item of remoteIndex) {
                if (item.updated < 1789947763634) continue;
                const conversationId = item.id || item.conversation_id;
                const local = localMap.get(conversationId);
                if (!local || (item.updated || 0) > (local.updated || 0)) {
                    toDownload.push(conversationId);
                }
            }

            if (toUpload.length > 0) {
                // Cloud mode: encrypt client-side with the private account secret.
                // Never upload plaintext conversations to the cloud.
                if (target.cloud && !target.secret) {
                    console.warn("Cloud sync skipped: no private secret available for encryption.");
                    return;
                }
                await uploadConversationsToSecret(target, toUpload);
            }

            let downloaded = 0;
            for (const conversationId of toDownload) {
                const conversationResponse = await fetchSecretStorage(
                    `${target.baseUrl}/v1/secret/conversations/${encodeURIComponent(conversationId)}`,
                    { headers: target.headers }
                );
                if (conversationResponse.status === 403) {
                    await delete_conversation(conversationId);
                    await deleteSecretConversation(conversationId);
                    continue;
                }
                if (!conversationResponse.ok) continue;
                const conversation = target.cloud ? await decryptConversationBlob(await conversationResponse.arrayBuffer(), target.secret) : await conversationResponse.json();
                if (!conversation) continue;
                delete conversation.synced_at;
                delete conversation.user_id;
                await save_conversation(conversation);
                downloaded++;
            }

            if (downloaded > 0) await load_conversations();
            if (toUpload.length > 0 || downloaded > 0) {
                console.log(`Secret storage startup sync: uploaded ${toUpload.length}, downloaded ${downloaded}`);
            }
        } catch (e) {
            console.error("Secret storage startup sync failed:", e);
        }
    })().finally(() => {
        _secretStartupSyncPromise = null;
    });
    return _secretStartupSyncPromise;
}

/**
 * Auto-sync the current conversation to secret storage if the toggle is enabled.
 * Called after each conversation update.
 */
let refreshOnHidden = true;
document.addEventListener("visibilitychange", () => {
    refreshOnHidden = !document.hidden;
});
let _autoSyncRunning = false; 
async function autoSyncCurrentConversation() {
    if (!refreshOnHidden) return;
    if (appStorage.getItem("secretConversationSync") !== "true") return;
    if (_autoSyncRunning) return;
    _autoSyncRunning = true;

    const userId = getSecretUserId();
    if (!userId) return;
    try {
        const conversations = await list_conversations();
        const current = conversations.find(c => c.id === window.conversation_id);
        if (!current) return;
        const target = await getSecretStorageTarget();
        if (!target) return;
        // Cloud mode: encrypt client-side with the private account secret.
        // Never upload plaintext conversations to the cloud.
        if (target.cloud && !target.secret) {
            console.warn("Auto-sync skipped: no private secret available for encryption.");
            return;
        }
        const payload = target.cloud ? await encryptConversationForUpload(current, target.secret) : current;
        await fetchSecretStorage(`${target.baseUrl}/v1/secret/conversations`, {
            method: "POST",
            headers: target.headers,
            body: JSON.stringify(payload)
        });
    } catch (e) {
        console.error("Auto-sync to secret storage failed:", e);
    } finally {
        _autoSyncRunning = false;
    }
}

/**
 * Pull new/updated conversations from secret storage that don't exist
 * locally or have a newer `updated` timestamp. Used for cross-device sync.
 * Returns the number of conversations pulled.
 */
async function pullNewSecretConversations() {
    if (!refreshOnHidden) return;
    if (appStorage.getItem("secretConversationSync") !== "true") return 0;
    const userId = getSecretUserId();
    if (!userId) return 0;
    try {
        const target = await getSecretStorageTarget();
        if (!target) return 0;
        const response = await fetchSecretStorage(`${target.baseUrl}/v1/secret/conversations`, { headers: target.headers });
        if (!response.ok) return 0;
        const data = await response.json();
        const remoteIndex = data.conversations || data.index || [];
        if (remoteIndex.length === 0) return 0;

        const localConversations = await list_conversations();
        const localMap = new Map(localConversations.map(c => [c.id, c]));

        let pulled = 0;
        for (const item of remoteIndex) {
            if (item.items_count === 0) continue;
            const convId = item.id || item.conversation_id;
            if (!convId) continue;
            const local = localMap.get(convId);
            const remoteUpdated = item.updated || 0;
            if (remoteUpdated < 1789947763634) continue;
            const localUpdated = local ? (local.updated || 0) : 0;
            // Pull if remote is newer or doesn't exist locally
            if (!local || remoteUpdated > localUpdated) {
                const convResp = await fetchSecretStorage(`${target.baseUrl}/v1/secret/conversations/${encodeURIComponent(convId)}`, { headers: target.headers });
                if (convResp.ok) {
                    const conv = target.cloud ? await decryptConversationBlob(await convResp.arrayBuffer(), target.secret) : await convResp.json();
                    if (!conv) continue;
                    delete conv.synced_at;
                    delete conv.user_id;
                    await save_conversation(conv);
                    pulled++;
                } else if (convResp.status === 403) {
                    await delete_conversation(convId);
                    await deleteSecretConversation(convId);
                } else if (convResp.status === 404) {
                    await deleteSecretConversation(convId);
                }
            }
        }
        if (pulled > 0) {
            await load_conversations();
            console.log(`Cross-device sync: pulled ${pulled} conversations from secret storage`);
        }
        return pulled;
    } catch (e) {
        console.error("Cross-device sync pull failed:", e);
        return 0;
    }
}

// Periodic cross-device sync: poll secret storage every 30 seconds
let _secretSyncInterval = null;
function startSecretSyncPolling() {
    _secretSyncInterval = setTimeout(async () => {
        if (appStorage.getItem("secretConversationSync") === "true" && getSecretUserId()) {
            await pullNewSecretConversations().catch(() => {});
        }
        if (_secretSyncInterval) clearTimeout(_secretSyncInterval);
        startSecretSyncPolling();
    }, 30000); // 30 seconds
}

// Initialize cloud sync on page load
handleCloudSyncCallback();
window.addEventListener("load", () => {
    checkCloudSyncSession();
});
// Start cross-device sync polling
startSecretSyncPolling();
// Start cross-device secret request polling (confirm requests from other devices)
// startSecretRequestPolling();

// Redirect to members login page (central G4F OAuth when available)
function cloudSyncLoginRedirect(provider = null) {
    if (window.G4FOAuth) {
        // Central OAuth flow: returns to this page with ?code=, handled by
        // handleCloudSyncCallback. Round-trip the provider choice + current
        // conversation through the state parameter.
        const redirectUri = window.location.origin + window.location.pathname;
        window.G4FOAuth.authorize(redirectUri, {
            conversation: window.conversation_id || null,
            provider: provider,
        });
        return;
    }
    const returnUrl = encodeURIComponent(window.location.href.split("#")[0]);
    const conversation = window.conversation_id ? `&conversation=${encodeURIComponent(window.conversation_id)}` : "";
    const providerParam = provider ? `&provider=${encodeURIComponent(provider)}` : "";
    const loginUrl = `/members.html?redirect=${returnUrl}${conversation}${providerParam}`;
    // Inside an iframe: open login in a popup instead of navigating the
    // frame away from the chat (helper comes from oauth-client.js).
    if (window.G4FOAuth && window.G4FOAuth.openAuthPopup && window.G4FOAuth.openAuthPopup(loginUrl)) return;
    window.location.href = loginUrl;
}

// Cloud Sync button event listeners
const cloudSyncLoginBtn = document.getElementById("cloudSyncLoginBtn");
const cloudSyncLogoutBtn = document.getElementById("cloudSyncLogoutBtn");
const secretSyncUploadBtn = document.getElementById("secretSyncUpload");
const secretSyncDownloadBtn = document.getElementById("secretSyncDownload");
const secretConversationSyncToggle = document.getElementById("secretConversationSync");
const storageModeLocalBtn = document.getElementById("storageModeLocal");
const storageModeCloudBtn = document.getElementById("storageModeCloud");

/**
 * Highlight the active storage mode button and disable the cloud option
 * while the user is not logged in (cloud storage requires a session).
 */
function updateStorageModeUI() {
    const mode = getSecretStorageMode();
    const loggedIn = Boolean(appStorage.getItem("g4f_session"));
    if (storageModeLocalBtn) storageModeLocalBtn.classList.toggle("active", mode === "local");
    if (storageModeCloudBtn) storageModeCloudBtn.classList.toggle("active", mode === "cloud");
    if (storageModeCloudBtn) storageModeCloudBtn.disabled = !loggedIn;
    if (storageModeCloudBtn) storageModeCloudBtn.title = loggedIn ? "Store conversations encrypted on g4f.space" : "Login required for cloud storage";
}

if (storageModeLocalBtn) storageModeLocalBtn.addEventListener("click", () => {
    appStorage.setItem("secretStorageMode", "local");
    updateStorageModeUI();
});
if (storageModeCloudBtn) storageModeCloudBtn.addEventListener("click", () => {
    if (!appStorage.getItem("g4f_session")) {
        alert("Please log in to use cloud secret storage.");
        cloudSyncLoginRedirect();
        return;
    }
    appStorage.setItem("secretStorageMode", "cloud");
    updateStorageModeUI();
});
updateStorageModeUI();

if (cloudSyncLoginBtn) cloudSyncLoginBtn.addEventListener("click", () => cloudSyncLoginRedirect());
if (cloudSyncLogoutBtn) cloudSyncLogoutBtn.addEventListener("click", cloudSyncLogout);
if (secretSyncUploadBtn) secretSyncUploadBtn.addEventListener("click", syncConversationsToSecret);
if (secretSyncDownloadBtn) secretSyncDownloadBtn.addEventListener("click", syncConversationsFromSecret);
const secretRequestBtn = document.getElementById("secretRequestBtn");
if (secretRequestBtn) secretRequestBtn.addEventListener("click", async () => {
    const userId = getSecretUserId();
    if (!userId) {
        alert("Please log in first.");
        cloudSyncLoginRedirect();
        return;
    }
    secretRequestBtn.disabled = true;
    try {
        const secret = await deriveWorkspaceSecret();
        if (secret) {
            alert("Workspace secret derived from your account.");
            if (appStorage.getItem("secretConversationSync") === "true") {
                pullNewSecretConversations().catch(() => {});
            }
        } else {
            alert("No user secret available. Please log out and log in again.");
        }
    } catch (e) {
        alert("Failed to get secret: " + e.message);
    } finally {
        secretRequestBtn.disabled = false;
    }
});
if (secretConversationSyncToggle) {
    // Restore saved state
    secretConversationSyncToggle.checked = appStorage.getItem("secretConversationSync") === "true";
    secretConversationSyncToggle.addEventListener("change", (e) => {
        appStorage.setItem("secretConversationSync", e.target.checked ? "true" : "false");
    });
}

// Re-evaluate the storage mode switch after login state changes
const _origShowCloudSyncLoggedIn = showCloudSyncLoggedIn;
showCloudSyncLoggedIn = function(user) {
    _origShowCloudSyncLoggedIn(user);
    updateStorageModeUI();
};
const _origShowCloudSyncLogin = showCloudSyncLogin;
showCloudSyncLogin = function() {
    _origShowCloudSyncLogin();
    updateStorageModeUI();
};

// Expose functions to global scope
window.toggleMCPServer = toggleMCPServer;
window.removeMCPServer = removeMCPServer;
window.toggleMCPTool = toggleMCPTool;
window.renderMCPServers = renderMCPServers;
window.renderMCPTools = renderMCPTools;
window.refreshMCPTools = refreshMCPTools;
window.showAddServerDialog = showAddServerDialog;
window.cloudSyncLoginRedirect = cloudSyncLoginRedirect;
window.cloudSyncLogout = cloudSyncLogout;
window.syncConversationsToSecret = syncConversationsToSecret;
window.syncConversationsFromSecret = syncConversationsFromSecret;
window.deleteSecretConversation = deleteSecretConversation;
window.autoSyncCurrentConversation = autoSyncCurrentConversation;
window.pullNewSecretConversations = pullNewSecretConversations;
window.deriveWorkspaceSecret = deriveWorkspaceSecret;
window.ensureWorkspaceSecret = ensureWorkspaceSecret;
window.checkAndConfirmSecretRequests = checkAndConfirmSecretRequests;

export default {
    CLOUD_SYNC_API,
    isTokenExpired,
    insertBackticksInTextarea,
    handleToolCalls,
    checkCloudSyncSession,
    cloudSyncLoginRedirect,
    cloudSyncLogout,
    new_conversation,
    load_conversations,
    getPaBaseUrl,
    load_version,
    renderMCPServers,
    renderMCPTools,
    ensureMobileMCPServer,
    loadPaProviders,
    loadPaProviderSelect,
    renderPaProviders,
    loadCustomProvidersFromAPI,
    initClient,
    updateLiveProviderOptions,
    mcpClient,
    connectToSSE,
    get_message_id,
    formatFileSize,
    add_url_to_history,
    autoScrollEnabled,
    isLive,
}
