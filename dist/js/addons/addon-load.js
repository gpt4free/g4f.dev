
let startup_questions = [];

const generateUUID = () => {
    if (crypto.randomUUID) {
        return crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = crypto.getRandomValues(new Uint8Array(1))[0] % 16;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
};

// Keep the composer compact while it is empty and grow it with the text.
// The userInput-height setting acts as the maximum height in pixels.
function resizeUserInput() {
    if (!userInput) return;
    userInput.style.height = "auto";
    const configuredMax = parseInt(userInputHeight?.value, 10) || 320;
    const viewportMax = Math.max(56, Math.floor(window.innerHeight * 0.4));
    const maxHeight = Math.max(56, Math.min(configuredMax, viewportMax));
    const height = Math.min(userInput.scrollHeight, maxHeight);
    userInput.style.height = height + "px";
    userInput.style.overflowY = userInput.scrollHeight > maxHeight ? "auto" : "hidden";
}
window.resizeUserInput = resizeUserInput;

async function on_api() {
    let prompt_lock = false;
    userInput.addEventListener("keydown", async (evt) => {
        if (prompt_lock) return;
        // If not mobile and not shift enter
        let do_enter = userInput.value.endsWith("\n\n\n\n");
        if (do_enter || !window.matchMedia("(pointer:coarse)").matches && evt.keyCode === 13 && !evt.shiftKey) {
            evt.preventDefault();
            prompt_lock = true;
            setTimeout(()=>prompt_lock=false, 3000);
            await handle_ask(!do_enter);
        }
    });
    userInput.addEventListener("input", resizeUserInput);
    userInput.addEventListener("focus", resizeUserInput);
    window.addEventListener("resize", resizeUserInput);
    resizeUserInput();
    codeButton?.addEventListener("click", async () => {
        insertBackticksInTextarea(userInput);
    });
    sendButton.addEventListener(`click`, async () => {
        if (prompt_lock) return;
        prompt_lock = true;
        setTimeout(()=>prompt_lock=false, 3000);
        stopRecognition();
        await handle_ask();
    });
    addButton.addEventListener(`click`, async () => {
        stopRecognition();
        await handle_ask(false);
    });
    userInput.addEventListener(`click`, async () => {
        stopRecognition();
    });

    // Get the Providers tab containers (or fall back to settingsContent for backward compatibility)
    const providersApiKeysContainer = document.getElementById("providers-api-keys-container") || settingsContent;
    const providersToggleContainer = document.getElementById("providers-toggle-container") || settingsContent;

    let providersListContainer = document.createElement("div");
    providersListContainer.classList.add("field", "collapsible");
    providersListContainer.innerHTML = `
        <div class="collapsible-header">
            <span class="label">${framework.translate('Providers API key')}</span>
            <i class="fa-solid fa-chevron-down"></i>
        </div>
        <div class="collapsible-content api-key hidden"></div>
    `;
    providersApiKeysContainer.appendChild(providersListContainer);

    providersListContainer.querySelector(".collapsible-header").addEventListener('click', (e) => {
        providersListContainer.querySelector(".collapsible-content").classList.toggle('hidden');
        providersListContainer.querySelector(".collapsible-header").classList.toggle('active');
    });
    if (providerSelect) {
        // Show the saved provider/model right away, before the provider and
        // model lists finish loading.
        seedSavedSelection();
        // Add Live Providers optgroup
        const optgroup = document.createElement("optgroup");
        optgroup.id = "live-providers-optgroup";
        optgroup.label = framework.translate('Live Providers');
        const liveProvidersEnabled = appStorage.getItem("enableLiveProviders") !== "false";
        optgroup.dataset.providersDisabled = String(!liveProvidersEnabled);
        providerSelect.appendChild(optgroup);

        // Add Custom Providers optgroup
        const customOptgroup = document.createElement("optgroup");
        customOptgroup.id = "custom-providers-optgroup";
        customOptgroup.label = framework.translate('Custom Providers');
        const customProvidersEnabled = appStorage.getItem("enableCustomProviders") !== "false";
        customOptgroup.dataset.providersDisabled = String(!customProvidersEnabled);
        providerSelect.appendChild(customOptgroup);
        async function loadCustomProvidersSelect() {
            try {
                // Add Custom provider if configured (local custom provider)
                if (appStorage.getItem("Custom-api_base")) {
                    const customOption = document.createElement("option");
                    customOption.value = "custom";
                    customOption.dataset.live = "true";
                    customOption.dataset.custom = "true";
                    customOption.text = "Custom provider";
                    customOptgroup.appendChild(customOption);
                } 
                // Load custom providers from API and add to toggle list
                await loadCustomProvidersFromAPI(document.getElementById("custom-providers-optgroup"), providersToggleContainer);
            } catch(e) {
                add_error(e, true);
            }
        }

        async function loadCoreProvidersSelect() {
            let provider_options = [];
            // Stale-while-revalidate: render cached providers immediately
            // (even when expired), then re-fetch in the background and
            // re-render the dropdown when the fresh list differs.
            const renderProviders = (providers) => {
                if (!Array.isArray(providers) || providers.length === 0) return;
                providerSelect.querySelectorAll("optgroup:not(#live-providers-optgroup):not(#custom-providers-optgroup)").forEach((el)=>el.remove());
                providerSelect.querySelectorAll("option:not([data-live])").forEach((el)=>el.remove());
                load_providers(providers, provider_options, providersListContainer, providersToggleContainer);
            };
            await window.cache?.providers?.swr(
                () => api("providers"),
                renderProviders
            ).catch((e) => {
                // Backend absent (static hosting/CI): cached providers are
                // the designed fallback, so warn instead of erroring.
                console.warn("Providers API failed, using cached providers:", e);
                providerSelect.querySelectorAll("option:not([data-live])").forEach((el)=>el.remove());
                load_provider_login_urls(providersListContainer, []);
                load_settings(provider_options);
            });
        }

        await Promise.all([
            updateLiveProviderOptions(optgroup),
            loadCustomProvidersSelect(),
            loadCoreProvidersSelect()
        ]);

        await loadPaProviders();
        selectSavedProvider();
        await loadProviderModels(providerSelect.value);
        // The provider list is fully loaded now: if the saved provider still
        // only exists as a placeholder, it no longer exists at all.
        if (dropUnresolvedProviderOption()) {
            await loadProviderModels();
        }

        set_favorite_providers();
        removeUrlParams(["provider", "model"]);
    } else {
        await load_provider_login_urls(providersListContainer, providers);
        await load_settings({});
        await initClient();
        removeUrlParams(["provider", "model"]);
    }

    if (slide_systemPrompt_icon && chatPrompt) {
        const update_systemPrompt_icon = (hidden) => {
            hidden = !!hidden;
            slide_systemPrompt_icon.classList.toggle("fa-angles-up", !hidden);
            slide_systemPrompt_icon.classList.toggle("fa-angles-down", hidden);
            chatPrompt.classList.toggle("hidden", hidden);
            const button = slide_systemPrompt_icon.closest("button");
            if (button) {
                button.setAttribute("aria-expanded", String(!hidden));
                button.setAttribute("aria-label", hidden ? "Show system prompt" : "Hide system prompt");
            }
            if (hide_systemPrompt) {
                hide_systemPrompt.checked = hidden;
            }
            appStorage.setItem("hide-systemPrompt", hidden);
        };
        update_systemPrompt_icon(appStorage.getItem("hide-systemPrompt") == "true");
        // Bind to the whole button, not just the small icon inside it, so
        // clicks anywhere on the arrow control toggle the prompt.
        const slide_systemPrompt_button = slide_systemPrompt_icon.closest("button");
        (slide_systemPrompt_button || slide_systemPrompt_icon).addEventListener("click", () => {
            update_systemPrompt_icon(!chatPrompt.classList.contains("hidden"));
        });
        hide_systemPrompt ? hide_systemPrompt.addEventListener('change', async (event) => {
            update_systemPrompt_icon(event.target.checked);
        }) : null;
    }
    // Theme settings (dark mode, liquid, modern design, animations) are
    // edited in the Theme Manager; apply the stored values here so they
    // also take effect when the theme-manager addon is disabled. Storage
    // keys are unchanged from the old Appearance settings tab.
    document.body.classList.toggle("white", appStorage.getItem("darkMode") == "false");
    document.body.classList.toggle("liquid", appStorage.getItem("liquid") == "true");
    document.body.classList.toggle("no-animations", appStorage.getItem("disableAnimations") == "true");
    const modernLink = document.querySelector('link[href*="chat-modern.css"]');
    if (modernLink) modernLink.disabled = appStorage.getItem("modernUI") == "false";

    document.getElementById('recognition-language').placeholder = await get_recognition_language();
}

// Render the stored copy of the conversation linked in the URL (#<id>).
async function open_local_conversation(requestedId) {
    const conversation = await get_conversation(requestedId);
    if (!conversation || requestedId !== window.conversation_id) return conversation;
    await load_conversation(conversation);
    if (requestedId === window.conversation_id) {
        play_last_message().catch((e) => console.error("Failed to play last message:", e));
    }
    return conversation;
}

async function refresh_shared_conversation(requestedId) {
    const response = await fetch(`${framework.backendUrl}/backend-api/v2/chat/${encodeURIComponent(requestedId)}`, {
        headers: {'accept': 'application/json'},
    });
    if (!response.ok || requestedId !== window.conversation_id) return;
    const conversation = await response.json();
    if (conversation.id !== requestedId || requestedId !== window.conversation_id) return;
    await save_conversation(conversation);
    await load_conversations();
    if (requestedId === window.conversation_id) await load_conversation(conversation);
}

addonsLoaded.then(async () => {

    // Show AI usage consent dialog before any interaction. Called first and
    // independent of backend availability, so it also appears when startup
    // requests fail.
    show_ai_consent();

    cleanupStorage();

    await on_load();
    await on_api();

    if (!window.conversation_id && !window.privateChat) {
        // Deferred startup id; a private chat (#private) keeps none.
        window.conversation_id = generateUUID();
    }
        
    // Set default sidebar state based on screen size
    if (window.innerWidth >= 640) { // 40em = 640px
        sidebar.classList.add("shown");
        sidebar.classList.remove("minimized");
    } else {
        sidebar.classList.remove("shown");
    }
    // Ensure sidebar is shown by default on desktop
    if (window.innerWidth >= 640) { // 40em = 640px
        sidebar.classList.add("shown");
        sidebar.classList.remove("minimized");
    }
});

// One-time storage cleanup after load:
//   1. Remove legacy "models:*" cache keys — the model cache moved to
//      IndexedDB (addon-cache.js) and localStorage copies are dead weight
//      that can trigger QuotaExceededError.
//   2. Remove empty "*-api_key" entries (and their orphaned "-expires"
//      keys) left behind by cleared API key inputs.
function cleanupStorage() {
    try {
        const storage = window.localStorage;
        if (!storage || typeof storage.key !== 'function') return;
        const keys = [];
        for (let i = 0; i < storage.length; i++) {
            keys.push(storage.key(i));
        }
        for (const key of keys) {
            if (!key) continue;
            if (key.startsWith("models:")) {
                storage.removeItem(key);
            } else if (key.endsWith("-api_key") && !storage.getItem(key)) {
                storage.removeItem(key);
                storage.removeItem(key.replace("-api_key", "-expires"));
            }
        }
    } catch (e) {
        console.debug("Storage cleanup failed:", e);
    }
}

// AI usage consent: warn about AI-generated content and third-party provider
// forwarding before the first interaction. Accepted state is stored locally.
function show_ai_consent() {
    const dialog = document.getElementById("ai-consent-dialog");
    const overlay = document.getElementById("ai-consent-overlay");
    const accept = document.getElementById("ai-consent-accept");
    if (!dialog || !overlay || !accept) {
        return;
    }
    // The inline bootstrap in chat/index.html may already have shown and
    // wired the dialog so it can paint before addons finish loading.
    if (dialog.dataset.consentBound === "true") {
        return;
    }
    const storage = window.appStorage || window.localStorage;
    if (storage.getItem("aiConsentAccepted") === "true") {
        return;
    }
    dialog.classList.remove("hidden");
    overlay.classList.remove("hidden");
    accept.addEventListener("click", () => {
        storage.setItem("aiConsentAccepted", "true");
        dialog.classList.add("hidden");
        overlay.classList.add("hidden");
        userInput?.focus();
    }, {once: true});
}

let refreshOnHidden = true;
document.addEventListener("visibilitychange", () => {
    refreshOnHidden = !document.hidden;
});

let lastUpdated = null;
let isPollingShare = false;
// Get the changes others made in the open shared conversation.
async function poll_shared_conversation() {
    if (isPollingShare || !refreshOnHidden || !window.conversation_id) {
        return;
    }
    isPollingShare = true;
    try {
        let conversation = await get_conversation(window.conversation_id);
        if (!conversation || !conversation.share) {
            return;
        }
        // The user may open another chat while a request is running.
        const isOpen = () => conversation.id === window.conversation_id;
        const now = Math.floor(Date.now() / 1000);
        const response = await fetch(`${framework.backendUrl}/backend-api/v2/chat/${conversation.id}?now=${now - now % 5}`, {
            headers: {
                'accept': 'application/json',
                'if-none-match': conversation.updated,
            },
        });
        if (response.status == 200) {
            const new_conversation = await response.json();
            if (isOpen() && new_conversation.updated != conversation.updated) {
                conversation = new_conversation;
                await save_conversation(conversation);
            }
        }
        if (isOpen() && lastUpdated != conversation.updated) {
            lastUpdated = conversation.updated;
            await load_conversations();
            if (isOpen()) await load_conversation(conversation);
        }
    } catch (e) {
        // Offline or the server is down: the next round tries again.
        console.debug("Shared conversation was not refreshed:", e);
    } finally {
        isPollingShare = false;
    }
}
addonsLoaded.then(() => {
    setInterval(poll_shared_conversation, 5000);
});

window.addEventListener("load", (event) => {
    if (!window.location.hash.substring(1)) {
        render_startup_questions();
    }
});

function removeUrlParams(keys) {
    const url = new URL(window.location.href);
    let changed = false;
    for (const key of keys) {
        if (url.searchParams.has(key)) {
            url.searchParams.delete(key);
            changed = true;
        }
    }
    if (changed) {
        window.history.replaceState({}, document.title, url.pathname + url.search + url.hash);
    }
}

// Sidebar URLs encode IDs, including imported IDs such as "chatgpt:…".
function conversationIdFromHash(hash) {
    try {
        return decodeURIComponent(hash);
    } catch {
        // Older URLs could contain a literal percent sign.
        return hash;
    }
}

async function on_load() {
    count_input();
    const locationHash = window.location.hash.substring(1);
    let chatParams = new URLSearchParams(window.location.search);
    const urlProvider = chatParams.get("provider");
    const urlModel = chatParams.get("model");
    if (urlProvider) {
        appStorage.setItem("provider", urlProvider);
    }
    if (urlModel) {
        appStorage.setItem("model", urlModel);
        window.urlRequestedModel = urlModel;
    }
    if ((urlProvider || urlModel) && typeof seedSavedSelection === "function") {
        seedSavedSelection();
    }
    if (locationHash === "login") {
        if (window.G4FOAuth) {
            window.G4FOAuth.authorize(window.location.origin + window.location.pathname, {
                conversation: window.conversation_id || null,
            });
        } else {
            const loginUrl = '/members.html?redirect=' + encodeURIComponent(location.href.split('#')[0]) + '&conversation=' + encodeURIComponent(window.conversation_id);
            // Inside an iframe: open login in a popup instead of navigating
            // the frame away from the chat.
            if (!(window.G4FOAuth && window.G4FOAuth.openAuthPopup && window.G4FOAuth.openAuthPopup(loginUrl))) {
                window.location.href = loginUrl;
            }
        }
        return;
    }
    if (locationHash === "settings") {
        open_settings();
        await load_conversations();
        return;
    }
    let isNewConversation = locationHash === "" || ["new", "private"].includes(locationHash);
    if (!isNewConversation && !locationHash.startsWith("session=") && locationHash !== "menu") {
        window.conversation_id = conversationIdFromHash(locationHash);
    }
    if (chatPrompt) {
        chatPrompt.value = document.getElementById("systemPrompt")?.value || "";
    }
    if (chatParams.has("prompt")) {
        userInput.value = chatParams.get("prompt");
        resizeUserInput();
        userInput.focus();
        removeUrlParams(["prompt"]);
    }
    if (isNewConversation) {
        // Defer the random conversation id until after the startup backend
        // lookup below. Otherwise a brand-new chat asks the backend for an id
        // it cannot know, which always returns 404.
        await new_conversation(locationHash === "private");
    } else {
        // Render the linked conversation first: it only needs one IndexedDB
        // read, while the sidebar scans every stored conversation and
        // on_api() waits for the provider and model requests.
        const requestedId = window.conversation_id;
        let conversation = null;
        if (requestedId) {
            // Applied again with the other theme settings in on_api(), but
            // the initial scroll already depends on it.
            document.body.classList.toggle("no-animations", appStorage.getItem("disableAnimations") == "true");
            try {
                conversation = await open_local_conversation(requestedId);
            } catch (e) {
                console.error("Failed to open conversation:", e);
            }
        }
        load_conversations().catch((e) => console.error("Failed to load conversations:", e));
        if (requestedId && (!conversation || conversation.share)) {
            const refresh = refresh_shared_conversation(requestedId)
                .catch((e) => console.error("Failed to load shared conversation:", e));
            // A ?q= question must be added after the stored copy is replaced.
            if (chatParams.get("q")) await refresh;
        }
    }
    if (chatParams.get("q")) {
        await handle_ask(true, chatParams.get("q"));
    }
    // Ensure sidebar is shown by default on desktop
    if (window.innerWidth >= 640) {
        sidebar.classList.add("shown");
        sidebar.classList.remove("minimized");
    }
}

function render_startup_questions() {
    // The modern empty state already offers suggestion cards. Appending the
    // AI-generated chip list behind it would replace a large element with a
    // small one and cause a big layout shift on first visit.
    const emptyState = document.getElementById("chat-empty-state");
    if (emptyState && !emptyState.classList.contains("hidden")) {
        return;
    }
    if (!Array.isArray(startup_questions) || !startup_questions.length) {
        return;
    }
    try {
        const used_startup_questions = startup_questions.sort(() => .5 - Math.random()).slice(0, 4);
        const suggestions_el = document.createElement("div");
        suggestions_el.classList.add("suggestions");
        used_startup_questions.forEach((suggestion)=> {
            const el = document.createElement("button");
            el.classList.add("suggestion");
            el.innerHTML = `<span>${framework.escape(suggestion)}</span> <i class="fa-solid fa-turn-up"></i>`;
            el.onclick = async () => {
                startup_questions = startup_questions.filter((q) => q != suggestion);
                await handle_ask(true, suggestion);
            }
            suggestions_el.appendChild(el);
        });
        chatBody.querySelectorAll('.suggestions').forEach((suggestions_el) => suggestions_el.remove());
        chatBody.appendChild(suggestions_el);
    } catch (e) {
        add_error("Failed to render startup questions:", e);
    }
}
async function load_startup_questions() {
    let prompt = `Generate a JSON-formatted list of engaging and diverse questions I can ask you at the start of a new conversation.
Example: 
\`\`\`json
{
    "q": [
        "What are the latest advancements in AI?",
        "Can you help me plan a trip to Japan?",
        "What are some healthy meal ideas?"
    ]
}
\`\`\``;
    if (framework.getSelectedLanguage && framework.getSelectedLanguage() && framework.getLanguage().startsWith("en") == false) {
        prompt += `\nRespond in ${framework.getLanguage()}.`;
    }
    try {
        const response = await framework.query(prompt, {json: true, seed: Math.floor(Date.now() / 1000 / 3600 / 24 / 3)});
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${await response.text()}`);
        }
        startup_questions = await response.json()
        startup_questions = startup_questions.q || startup_questions.questions || startup_questions;
    } catch (e) {
        add_error("Failed to parse startup questions:", e);
    }
}
async function load_follow_up_questions(messages, new_response) {
    if (appStorage.getItem("aiFeatures") !== "true") {
        return;
    }
    if (suggestions) {
        return;
    }
    messages = messages.filter((msg) => !Array.isArray(msg.content) && msg.content && msg.role === "user");
    let prompt = `Suggest 3-4 follow-up questions that sound like they come from the user.
    Use first-person language and reflect the user's intent, curiosity, or goals.
    Stay relevant, avoid generic questions, and help deepen the conversation naturally.
    Generate a short conversation title without emoji. Keep it natural and relevant. Return as JSON with "questions" and "title" keys.`;
    prompt += `
\`\`\`json
{
  "title": "Weekend project ideas",
  "q": [
    "Can you help me brainstorm ideas for a weekend project?",
    "What are some interesting facts about Germany I might not know?",
    "How do I stay productive when working late at night?",
    "What are some relaxing things to do before bed?"
  ]
}
\`\`\``;
    if (framework.getSelectedLanguage && framework.getSelectedLanguage() && framework.getLanguage().startsWith("en") == false) {
        prompt += `\n\nRespond in language ${framework.getLanguage()}.`;
    }
    const new_messages = [{role: "assistant", content: new_response}, {role: "user", content: prompt}];
    console.log("Loading follow up questions with messages:", new_messages);
    try {
        const response = await fetch("https://g4f.space/v1", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                ...appStorage.getItem("g4f_session") ? {"Authorization": `Bearer ${appStorage.getItem("g4f_session")}`} : {}
            },
            body: JSON.stringify({
                messages: messages.concat(new_messages)
        })});
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${await response.text()}`);
        }
        window.captureUserTierHeaders?.(response.headers);
        let follow_up_questions = await response.json();
        follow_up_questions = follow_up_questions.choices?.[0]?.message?.content;
        follow_up_questions = typeof follow_up_questions === "string" ? JSON.parse(follow_up_questions) : follow_up_questions;
        suggestions = follow_up_questions.q || follow_up_questions.questions || follow_up_questions;
        const conversation = await get_conversation(window.conversation_id);
        conversation.title = follow_up_questions.title || conversation.title || "";
        await save_conversation(conversation);
        await load_conversations();
        await safe_load_conversation(window.conversation_id);
    } catch (e) {
        add_error("Failed to parse follow up questions:", e);
    }
}

async function hide_sidebar(remove_shown=false) {
    if (remove_shown && window.innerWidth < 640) { // Only apply on mobile
        sidebar.classList.remove("shown");
    }
    settings.classList.add("hidden");
    chat.classList.remove("hidden");
    logStorage?.classList.add("hidden");
    await hide_settings();
    if (window.location.hash.endsWith("#menu") || window.location.hash.endsWith("#settings")) {
        history.back();
    }
}

async function hide_settings() {
    settings.classList.add("hidden");
    let provider_forms = document.querySelectorAll(".provider_forms from");
    Array.from(provider_forms).forEach((form) => form.classList.add("hidden"));
}

addonsLoaded.then(() => {
    const emptyState = document.getElementById("chat-empty-state");
    if (emptyState && !emptyState.classList.contains("hidden")) {
        return;
    }
    load_startup_questions();
});
export default {
    conversationIdFromHash,
    load_startup_questions,
    load_follow_up_questions,
    render_startup_questions,
    hide_sidebar,
    hide_settings,
    generateUUID,
    resizeUserInput,
};