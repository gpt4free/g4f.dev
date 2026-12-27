const v = "2026.12.27.14";
// "framework" is loaded as a classic script (dist/js/framework.js) by the
// pages themselves — it no longer ships as an addon chunk.

const addons = [["core", "globals", "worker", "load"], ["init", "chat-tools"], ["cache"], ["photoswipe", "host", "manager"], ["api-worker", "voice-preview", "baked-credits", "highlight", "renderers", "stream-render", "mobile-experience", "ask", "messages", "ask-gpt", "conversations", "settings", "providers-ui", "providers-models", "select-menu", "mobile", "theme-manager", "picker", "chat-transfer", "live-chat", "public-chat", "dev-platform", "profile", "context-meter", "prompt-library", "message-search", "magic-input"]];

window.domReady = new Promise((resolve) => {
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", resolve);
    } else {
        resolve();
    }
});

const addonUrl = (name) => `/dist/js/addons/addon-${name}.js?v=${v}`;

// Warm the module map during render-library loading, not at first paint.
// Modulepreload fetches but does not evaluate a module; dependencies must
// still execute in the groups above. Import works without this optimization.
function preloadAddons() {
    if (!document.createElement("link").relList?.supports?.("modulepreload")) return [];
    const hints = [];
    const fragment = document.createDocumentFragment();
    for (const name of addons.flat()) {
        const hint = document.createElement("link");
        hint.rel = "modulepreload";
        hint.href = addonUrl(name);
        hint.fetchPriority = "low";
        hints.push(hint);
        fragment.append(hint);
    }
    document.head.append(fragment);
    return hints;
}

async function loadAddon(name) {
    try {
        const { default: container } = await import(addonUrl(name));
        window[`addon_${name.replaceAll("-", "_")}`] = container;
        for (const [key, value] of Object.entries(container || {})) window[key] = value;
    } catch (error) {
        // One unavailable optional addon must never hang chat initialization.
        console.error(`[addons] failed to load addon-${name}`, error);
    }
}

// Addons provide interactive features (settings, providers, voice, etc.) that
// are not needed for first paint. Load them on the first user interaction
// instead of on page load, keeping the main thread free for FCP/LCP and
// driving TBT toward zero for visitors who just read the page.
let addonLoadStarted = false;
window.addonsLoaded = new Promise((resolve) => {
    let settled = false;
    const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
    };
    const startLoad = async () => {
        if (addonLoadStarted) return;
        addonLoadStarted = true;
        window.removeEventListener("pointerover", hoverControls);
        // Avoid flashing a loader on fast starts or announcing every module.
        const status = document.createElement("div");
        status.id = "addon-loading";
        status.setAttribute("role", "status");
        const timer = setTimeout(() => {
            status.textContent = "Loading chat…";
            document.body?.append(status);
        }, 350);
        let hints = [];
        try {
            try {
                hints = preloadAddons();
            } catch (error) {
                // Hints are optional. A restricted DOM must not stop imports.
                console.warn("[addons] preload skipped", error);
            }
            if (typeof window.loadRenderLibs === "function") {
                try {
                    await window.loadRenderLibs();
                } catch (error) {
                    console.warn("Failed to load render libraries:", error);
                }
            }
            for (const group of addons) await Promise.all(group.map(loadAddon));
        } catch (error) {
            console.error("[addons] failed to load", error);
        } finally {
            for (const hint of hints) hint.remove();
            clearTimeout(timer);
            status.remove();
            // Resolve only after every addon has been imported and its
            // exports are on window. Early init code (on_load, load_version)
            // depends on functions such as count_input and api.
            finish();
        }
    };

    // Start loading addons on the first user interaction.
    const trigger = () => { startLoad(); };
    window.addEventListener("pointerdown", trigger, { once: true, passive: true });
    window.addEventListener("keydown", trigger, { once: true, passive: true });

    // The provider/model controls open their menus on hover, so load the
    // addons as soon as the pointer reaches the chat controls instead of
    // waiting for a click or the fallback timer.
    const hoverControls = (event) => {
        if (event.target?.closest?.(".chat-buttons, #open_picker")) trigger();
    };
    window.addEventListener("pointerover", hoverControls, { passive: true });

    // Otherwise start as soon as the browser is idle after the first paint.
    // Waiting for a fixed 5 s left returning visitors staring at an empty
    // conversation list and an inert composer.
    const whenIdle = () => {
        if ("requestIdleCallback" in window) {
            requestIdleCallback(trigger, { timeout: 1500 });
        } else {
            setTimeout(trigger, 300);
        }
    };
    if (window.location?.hash?.length > 1) {
        // The URL links to a conversation (#<id>): the visitor waits for its
        // messages, so do not hold the addons back until the page is idle.
        // DOMContentLoaded (not domReady, which resolves at "interactive")
        // guarantees that the page's other deferred modules have run.
        if (document.readyState === "complete") {
            trigger();
        } else {
            document.addEventListener("DOMContentLoaded", trigger, { once: true });
            window.addEventListener("load", trigger, { once: true });
        }
    } else if (document.readyState === "complete") {
        whenIdle();
    } else {
        window.addEventListener("load", whenIdle, { once: true });
    }
});
