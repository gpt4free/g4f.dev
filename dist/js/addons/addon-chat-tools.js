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
    const count = (searchOn ? 1 : 0) + (codingOn ? 1 : 0);

    if (trigger) {
        trigger.classList.toggle("active", count > 0);
        trigger.title = count > 0
            ? `Chat tools: ${searchOn ? "web search" : ""}${searchOn && codingOn ? ", " : ""}${codingOn ? "coding mode" : ""}`
            : "Chat tools";
    }
    if (badge) {
        badge.textContent = String(count);
        badge.classList.toggle("hidden", count === 0);
    }
    document.body.classList.toggle("coding-mode", codingOn);
    window.dispatchEvent(new CustomEvent("chat-tools-change", {
        detail: { webSearch: searchOn, codingMode: codingOn }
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

function refreshMcpSummary() {
    const state = document.getElementById("chat-tools-mcp-state");
    if (!state) return;
    const selected = window.mcpClient?.selectedTools;
    const count = Array.isArray(selected) ? selected.length : 0;
    state.textContent = count > 0 ? `${count} selected` : "None";
    state.classList.toggle("selected", count > 0);
}

function initChatTools() {
    const trigger = document.getElementById("chat-tools-button");
    const menu = document.getElementById("chat-tools-menu");
    const searchToggle = document.getElementById("search");
    const codingToggle = document.getElementById("coding-mode");
    const field = trigger?.closest(".chat-tools-field") || menu?.parentElement || null;

    if (!searchToggle && !codingToggle) {
        return;
    }
    if (searchToggle?.dataset.chatToolsBound === "true") {
        return;
    }
    if (searchToggle) searchToggle.dataset.chatToolsBound = "true";

    // Restore the previous session. Both tools default to off.
    applySearch(readFlag(SEARCH_STORAGE_KEY), false);
    applyCoding(readFlag(CODING_STORAGE_KEY), false);
    refreshMcpSummary();

    searchToggle?.addEventListener("click", (event) => {
        event.preventDefault();
        applySearch(!searchToggle.classList.contains("active"));
    });

    codingToggle?.addEventListener("click", (event) => {
        event.preventDefault();
        applyCoding(!codingToggle.classList.contains("active"));
    });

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
window.isCodingMode = () => {
    const toggle = document.getElementById("coding-mode");
    return toggle ? toggle.classList.contains("active") : readFlag(CODING_STORAGE_KEY);
};
window.getChatToolsState = () => ({
    webSearch: !!document.getElementById("search")?.classList.contains("active"),
    codingMode: window.isCodingMode(),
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
    isCodingMode: window.isCodingMode,
    getChatToolsState: window.getChatToolsState,
};
