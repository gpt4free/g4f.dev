/* ================================================================== *
 * Addon: Chat Tools
 *
 * The compact tool menu above the composer. It owns the web-search
 * toggle and the coding-mode toggle, persists both choices locally and
 * keeps the send flow in sync through the legacy `.active` class.
 * ================================================================== */

(function () {
    'use strict';

    if (window.ChatAddons) {
        ChatAddons.register({
            id: 'builtin:chat-tools',
            name: 'Chat Tools',
            version: '1.0.0',
            description: 'Tool menu with web search and coding mode toggles.',
            author: 'g4f',
            builtin: true,
            permissions: ['dom:query', 'dom:write'],

            load() {
                return (async () => {})
            }
        });
    }
})();

const SEARCH_STORAGE_KEY = "webSearch";
const CODING_STORAGE_KEY = "codingMode";
const REASONING_STORAGE_KEY = "reasoningEffort";
const REASONING_VALUES = new Set(["", "none", "low", "medium", "high", "xhigh"]);
const REASONING_LABELS = {
    none: "None",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "Extra high",
};

function storage() {
    return window.appStorage || window.localStorage;
}

function readFlag(key) {
    try {
        return storage().getItem(key) === "true";
    } catch (e) {
        return false;
    }
}

function writeFlag(key, enabled) {
    try {
        storage().setItem(key, enabled ? "true" : "false");
    } catch (e) {
        // Storage can be unavailable in private browsing; the in-memory
        // class state still works for the current session.
    }
}

function readValue(key) {
    try {
        return storage().getItem(key);
    } catch (e) {
        return null;
    }
}

function writeValue(key, value) {
    try {
        if (value) {
            storage().setItem(key, value);
        } else {
            storage().removeItem(key);
        }
    } catch (e) {
        // Storage can be unavailable in private browsing.
    }
}

function normalizeReasoningEffort(value) {
    const normalized = String(value || "").trim().toLowerCase();
    return REASONING_VALUES.has(normalized) ? normalized : "";
}

function readReasoningEffort() {
    return normalizeReasoningEffort(readValue(REASONING_STORAGE_KEY));
}

function writeReasoningEffort(value) {
    writeValue(REASONING_STORAGE_KEY, normalizeReasoningEffort(value));
}

function currentReasoningEffort() {
    const select = document.getElementById("chat-tools-reasoning-effort")
        || document.getElementById("reasoningEffort");
    return select ? normalizeReasoningEffort(select.value) : readReasoningEffort();
}

function reasoningEffortLabel(value) {
    return translate(REASONING_LABELS[value] || "Default");
}

function translate(text) {
    try {
        return window.framework?.translate?.(text) || text;
    } catch (e) {
        return text;
    }
}

function setToggleState(el, enabled) {
    if (!el) return;
    el.classList.toggle("active", enabled);
    if (el.getAttribute("role") === "menuitemcheckbox") {
        el.setAttribute("aria-checked", String(enabled));
    } else {
        el.setAttribute("aria-pressed", String(enabled));
    }

    const state = el.querySelector(".chat-tools-item-state");
    if (state) {
        state.textContent = enabled ? translate("On") : translate("Off");
    }
    if (el.id === "search") {
        el.title = enabled ? "Web search is on" : "Add fresh web results to the answer";
    } else if (el.id === "coding-mode") {
        el.title = enabled
            ? "Coding mode is on"
            : "Get code-first answers with complete snippets";
    }
}

function refreshToolsUI() {
    const trigger = document.getElementById("chat-tools-button");
    const badge = document.getElementById("chat-tools-badge");
    const searchOn = !!document.getElementById("search")?.classList.contains("active");
    const codingOn = !!document.getElementById("coding-mode")?.classList.contains("active");
    const reasoningEffort = currentReasoningEffort();
    const count = (searchOn ? 1 : 0) + (codingOn ? 1 : 0) + (reasoningEffort ? 1 : 0);

    if (trigger) {
        const parts = [];
        if (searchOn) parts.push(translate("web search"));
        if (codingOn) parts.push(translate("coding mode"));
        if (reasoningEffort) {
            parts.push(`${reasoningEffortLabel(reasoningEffort)} ${translate("reasoning effort")}`);
        }
        trigger.classList.toggle("active", count > 0);
        trigger.title = count > 0
            ? `${translate("Chat tools")}: ${parts.join(", ")}`
            : translate("Chat tools");
    }
    if (badge) {
        badge.textContent = String(count);
        badge.classList.toggle("hidden", count === 0);
    }
    document.body.classList.toggle("coding-mode", codingOn);
    refreshMcpSummary();
    window.dispatchEvent(new CustomEvent("chat-tools-change", {
        detail: { webSearch: searchOn, codingMode: codingOn, reasoningEffort }
    }));
}

function applySearch(enabled, persist = true) {
    const toggle = document.getElementById("search");
    setToggleState(toggle, enabled);
    if (persist) writeFlag(SEARCH_STORAGE_KEY, enabled);
    refreshToolsUI();
}

function applyCoding(enabled, persist = true) {
    const toggle = document.getElementById("coding-mode");
    setToggleState(toggle, enabled);
    if (persist) writeFlag(CODING_STORAGE_KEY, enabled);
    refreshToolsUI();
}

function applyReasoningEffort(value, persist = true) {
    const normalized = normalizeReasoningEffort(value);
    for (const id of ["chat-tools-reasoning-effort", "reasoningEffort"]) {
        const select = document.getElementById(id);
        if (select) select.value = normalized;
    }
    if (persist) writeReasoningEffort(normalized);
    refreshToolsUI();
}

function refreshMcpSummary() {
    const state = document.getElementById("chat-tools-mcp-state");
    if (!state) return;
    // Count what a request will carry: the default server's tools follow
    // coding mode, other servers' tools the user's selection.
    let count = 0;
    try {
        count = window.mcpClient?.getSelectedToolsForAPI?.()?.length || 0;
    } catch (e) {
        count = 0;
    }
    state.textContent = count > 0 ? `${count} selected` : "None";
    state.classList.toggle("selected", count > 0);
}

function initChatTools() {
    const trigger = document.getElementById("chat-tools-button");
    const menu = document.getElementById("chat-tools-menu");
    const searchToggle = document.getElementById("search");
    const codingToggle = document.getElementById("coding-mode");
    const reasoningSelect = document.getElementById("chat-tools-reasoning-effort");
    const settingsReasoningSelect = document.getElementById("reasoningEffort");
    const field = trigger?.closest(".chat-tools-field") || menu?.parentElement || null;

    if (!searchToggle && !codingToggle && !reasoningSelect && !settingsReasoningSelect) {
        return;
    }
    if (searchToggle?.dataset.chatToolsBound === "true") {
        return;
    }
    if (searchToggle) searchToggle.dataset.chatToolsBound = "true";
    if (reasoningSelect) reasoningSelect.dataset.chatToolsBound = "true";

    // Restore the previous session. Both tools default to off and the
    // reasoning effort defaults to the provider's own default.
    applySearch(readFlag(SEARCH_STORAGE_KEY), false);
    applyCoding(readFlag(CODING_STORAGE_KEY), false);
    applyReasoningEffort(readReasoningEffort(), false);
    refreshMcpSummary();

    searchToggle?.addEventListener("click", (event) => {
        event.preventDefault();
        applySearch(!searchToggle.classList.contains("active"));
    });

    codingToggle?.addEventListener("click", (event) => {
        event.preventDefault();
        applyCoding(!codingToggle.classList.contains("active"));
    });

    for (const select of [reasoningSelect, settingsReasoningSelect]) {
        select?.addEventListener("change", () => applyReasoningEffort(select.value));
    }

    if (trigger && menu) {
        const menuItems = () => Array.from(
            menu.querySelectorAll('.chat-tools-item:not([disabled])')
        );

        const openMenu = () => {
            menu.classList.remove("hidden");
            trigger.setAttribute("aria-expanded", "true");
            refreshMcpSummary();
            const [first] = menuItems();
            first?.focus();
        };

        const closeMenu = (restoreFocus = false) => {
            menu.classList.add("hidden");
            trigger.setAttribute("aria-expanded", "false");
            if (restoreFocus) trigger.focus();
        };

        trigger.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (menu.classList.contains("hidden")) {
                openMenu();
            } else {
                closeMenu();
            }
        });

        // Jump straight to the MCP tool selection UI in Advanced settings.
        document.getElementById("chat-tools-manage")?.addEventListener("click", (event) => {
            event.preventDefault();
            closeMenu();
            document.querySelector('.settings-tab[data-tab="advanced"]')?.click();
            window.open_settings?.();
        });

        document.addEventListener("pointerdown", (event) => {
            if (menu.classList.contains("hidden")) return;
            if (field && field.contains(event.target)) return;
            closeMenu();
        });

        document.addEventListener("keydown", (event) => {
            if (event.key === "Escape" && !menu.classList.contains("hidden")) {
                event.preventDefault();
                closeMenu(true);
            }
        });

        menu.addEventListener("keydown", (event) => {
            const items = menuItems();
            const index = items.indexOf(document.activeElement);
            if (event.key === "ArrowDown") {
                event.preventDefault();
                items[(index + 1) % items.length]?.focus();
            } else if (event.key === "ArrowUp") {
                event.preventDefault();
                items[(index - 1 + items.length) % items.length]?.focus();
            } else if (event.key === "Home") {
                event.preventDefault();
                items[0]?.focus();
            } else if (event.key === "End") {
                event.preventDefault();
                items[items.length - 1]?.focus();
            }
        });
    }
}

window.setWebSearchEnabled = (enabled) => applySearch(!!enabled);
window.setCodingModeEnabled = (enabled) => applyCoding(!!enabled);
window.setReasoningEffort = (value) => applyReasoningEffort(value);
window.getReasoningEffort = () => currentReasoningEffort();
window.isCodingMode = () => {
    const toggle = document.getElementById("coding-mode");
    return toggle ? toggle.classList.contains("active") : readFlag(CODING_STORAGE_KEY);
};
window.getChatToolsState = () => ({
    webSearch: !!document.getElementById("search")?.classList.contains("active"),
    codingMode: window.isCodingMode(),
    reasoningEffort: currentReasoningEffort(),
});
window.initChatTools = initChatTools;

if (window.domReady) {
    window.domReady.then(initChatTools);
} else {
    initChatTools();
}

export default {
    initChatTools,
    setWebSearchEnabled: window.setWebSearchEnabled,
    setCodingModeEnabled: window.setCodingModeEnabled,
    setReasoningEffort: window.setReasoningEffort,
    getReasoningEffort: window.getReasoningEffort,
    isCodingMode: window.isCodingMode,
    getChatToolsState: window.getChatToolsState,
};
