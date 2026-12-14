const v = "2026.12.12.3";
// "framework" is loaded as a classic script (dist/js/framework.js) by the
// pages themselves — it no longer ships as an addon chunk.
const addons = [["core", "globals", "worker", "load"], ["init", "chat-tools"], ["cache"], ["photoswipe", "host", "manager"], ["api-worker", "voice-preview", "baked-credits", "highlight", "renderers", "mobile-experience", "ask", "messages", "ask-gpt", "conversations", "settings", "providers-ui", "providers-models", "select-menu", "mobile", "theme-manager", "picker", "chat-transfer"]];

window.domReady = new Promise((resolve) => {
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", resolve);
    } else {
        resolve();
    }
});

// Small status pill while the addons load: the last loaded module and a
// count, then "Ready", then it fades out. role=status, so screen readers
// announce it without moving focus.
function showAddonProgress(text, done, total, finished = false) {
    if (!document.body) return;
    let el = document.getElementById("addon-loading");
    if (!el) {
        el = document.createElement("div");
        el.id = "addon-loading";
        el.setAttribute("role", "status");
        el.className = "notranslate";
        el.style.cssText = "position:fixed;left:12px;bottom:12px;z-index:9999;padding:4px 10px;"
            + "border-radius:999px;font:12px/1.6 system-ui,sans-serif;pointer-events:none;"
            + "background:rgba(20,20,22,.85);color:#ddd;border:1px solid rgba(255,90,31,.35);"
            + "transition:opacity .4s";
        document.body.appendChild(el);
    }
    el.textContent = finished ? `${text} (${total} modules)` : `${text}… ${done}/${total}`;
    el.style.opacity = "1";
    clearTimeout(showAddonProgress.timer);
    if (finished) {
        showAddonProgress.timer = setTimeout(() => {
            el.style.opacity = "0";
            setTimeout(() => el.remove(), 450);
        }, 900);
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
        showAddonProgress("Loading", 0, addons.flat().length);
        // Rendering libraries (sanitize-html, highlight.js) are deferred to
        // first interaction as well; resolve them before message-rendering
        // addons are imported.
        if (typeof window.loadRenderLibs === "function") {
            try {
                await window.loadRenderLibs();
            } catch (e) {
                console.warn("Failed to load render libraries:", e);
            }
        }
        const total = addons.flat().length;
        let loaded = 0;
        let lastLoaded = "";
        try {
            for (let i = 0; i < addons.length; i++) {
                const chunks = addons[i];
                const jobs = chunks.map((addon) => {
                    return new Promise((resolve) => {
                        const script = document.createElement("script");
                        script.type = "module";
                        window[`resolve_${addon.replaceAll("-", "_")}`] = resolve;
                        // A dynamic import inside try/finally: one addon that
                        // fails to load (network error, syntax error, blocked
                        // CDN dependency) must not leave addonsLoaded pending
                        // forever, which froze the whole chat.
                        script.textContent = `try {
                            const { default: container } = await import("/dist/js/addons/addon-${addon}.js?v=${v}");
                            window.addon_${addon.replaceAll("-", "_")} = container;
                            for (const [key, value] of Object.entries(container || {})) {
                                window[key] = value;
                            }
                        } catch (error) {
                            console.error("[addons] failed to load addon-${addon}", error);
                        } finally {
                            window.resolve_${addon.replaceAll("-", "_")}();
                        }`;
                        document.head.appendChild(script);
                    }).then(() => {
                        loaded++;
                        lastLoaded = addon;
                        showAddonProgress(`Loading ${lastLoaded}`, loaded, total);
                    });
                });
                await Promise.all(jobs);
            }
        } catch (error) {
            console.error("[addons] failed to load", error);
        } finally {
            showAddonProgress("Ready", total, total, true);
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
    window.addEventListener("pointerover", (event) => {
        const target = event.target;
        if (target && typeof target.closest === "function" && target.closest(".chat-buttons, #open_picker")) {
            trigger();
        }
    }, { once: true, passive: true });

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
    if (document.readyState === "complete") {
        whenIdle();
    } else {
        window.addEventListener("load", whenIdle, { once: true });
    }
});
