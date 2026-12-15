/* ================================================================== *
 * Addon: Providers UI
 *
 * Provider forms, parameters, and UI interactions.
 * ================================================================== */

(function () {
    'use strict';

    ChatAddons.register({
        id: 'builtin:providers-ui',
        name: 'Providers UI',
        version: '1.0.0',
        description: 'Provider forms, parameters, and UI interactions.',
        author: 'g4f',
        builtin: true,
        permissions: ['dom:write', 'dom:query'],

        load() {
            return (async () => {})
        }
    })
})();


const load_provider_option = (input, provider_name) => {
    if (input.checked) {
        providerSelect.querySelectorAll(`option[value="${provider_name}"]:not([data-live="true"])`).forEach(
            (el) => el.removeAttribute("disabled")
        );
        providerSelect.querySelectorAll(`option[data-parent="${provider_name}"]:not([data-live="true"])`).forEach(
            (el) => el.removeAttribute("disabled")
        );
        settings.querySelector(`.field.box:has(label[for="${provider_name}-api_key"])`)?.classList.remove("hidden");
        settings.querySelector(`.field.box:has(label[for="${provider_name}-api_base"])`)?.classList.remove("hidden");
    } else {
        providerSelect.querySelectorAll(`option[value="${provider_name}"]:not([data-live="true"])`).forEach(
            (el) => el.setAttribute("disabled", "disabled")
        );
        providerSelect.querySelectorAll(`option[data-parent="${provider_name}"]:not([data-live="true"])`).forEach(
            (el) => el.setAttribute("disabled", "disabled")
        );
    }
};

async function load_providers(providers, provider_options, providersListContainer, providersToggleContainer) {
    providersToggleContainer = providersToggleContainer
        || document.getElementById("providers-toggle-container")
        || settingsContent;
    // The provider list can be rendered more than once (cached data followed
    // by a background revalidation, or an OAuth refresh). Rendering is
    // idempotent: replace our previous entries instead of appending
    // duplicates to the settings panel.
    if (providerSelect) {
        providerSelect.querySelectorAll('optgroup[data-core="true"]').forEach((el) => el.remove());
    }
    providers.sort((a, b) => a.label.localeCompare(b.label));
    const optGroupCore = document.createElement("optgroup");
    optGroupCore.label = "Core Providers";
    optGroupCore.dataset.core = "true";
    providers.forEach((provider) => {
        if (provider.hf_space) {
            return;
        }
        let option = document.createElement("option");
        option.value = provider.name;
        option.dataset.label = provider.label;
        option.text = provider.label
            + (window.getModelTags ? getModelTags(provider) : "")
            + (provider.hf_space ? " 🤗" : "")
            + (provider.nodriver ? " 🌐" : "")
            + (!provider.nodriver && provider.auth ? " 🔑" : "")
            + (provider.live > 0 ? " 🟢" : "")
        if (provider.parent)
            option.dataset.parent = provider.parent;
        optGroupCore.appendChild(option);
    });
    providerSelect.appendChild(optGroupCore);
    // Keep the saved provider selected instead of resetting to the first entry.
    const savedProvider = appStorage.getItem("provider");
    if (savedProvider && providerSelect.querySelector(`option[value="${savedProvider}"]`)) {
        providerSelect.value = savedProvider;
    } else if (!providerSelect.querySelector('option[data-pending="true"]')) {
        providerSelect.selectedIndex = 0;
    }
    clearPendingProviderOption();
    if (!document.body.classList.contains("screen-reader")) {
        // Reuse the existing container when this is a re-render, so provider
        // entries added by other modules (e.g. custom servers) survive.
        let providersContainer = providersToggleContainer.querySelector(".providers-toggle-list");
        if (!providersContainer) {
            providersContainer = document.createElement("div");
            providersContainer.classList.add("field", "collapsible", "providers-toggle-list");
            providersContainer.innerHTML = `
                <div class="collapsible-header">
                    <span class="label">${framework.translate('Providers (Enable/Disable)')}</span>
                    <i class="fa-solid fa-chevron-down"></i>
                </div>
                <div class="collapsible-content hidden"></div>
            `;
            providersToggleContainer.appendChild(providersContainer);

            providersContainer.querySelector(".collapsible-header").addEventListener('click', (e) => {
                providersContainer.querySelector(".collapsible-content").classList.toggle('hidden');
                providersContainer.querySelector(".collapsible-header").classList.toggle('active');
            });
        }
        const providersContent = providersContainer.querySelector(".collapsible-content");
        // Only remove the entries owned by this function; custom server
        // toggles rendered elsewhere are left untouched.
        providersContent.querySelectorAll("[data-core-toggle]").forEach((el) => el.remove());

        providers.forEach((provider) => {
            if (!provider.parent || provider.name == "Puter") {
                const name = provider.parent || provider.name;
                let option = document.createElement("div");
                option.classList.add("provider-item");
                option.dataset.coreToggle = "true";
                let api_key = appStorage.getItem(`${name}-api_key`);
                option.innerHTML = `
                    <span class="label provider-name" title="${framework.escape(framework.translate("Enable") + " " + provider.label)}">${framework.translate("Enable")} ${framework.escape(provider.label)}</span>
                    <input id="Provider${name}" type="checkbox" name="Provider${name}" value="${name}" class="provider" ${(provider.active_by_default || api_key) ? 'checked="checked"' : ''}/>
                    <label for="Provider${name}" class="toogle" title="Remove provider from dropdown"></label>
                `;
                option.querySelector("input").addEventListener("change", (event) => load_provider_option(event.target, name));
                providersContent.appendChild(option);
                provider_options[name] = option;
            }
        });

        // Add Live Providers toggle
        let liveProvidersToggle = document.createElement("div");
        liveProvidersToggle.classList.add("provider-item");
        liveProvidersToggle.dataset.coreToggle = "true";
        const liveEnabled = appStorage.getItem("enableLiveProviders") !== "false";
        liveProvidersToggle.innerHTML = `
            <span class="label provider-name" title="Enable Live Providers">Enable Live Providers</span>
            <input id="enableLiveProviders" type="checkbox" name="enableLiveProviders" value="live" class="provider-toggle" ${liveEnabled ? 'checked="checked"' : ''}/>
            <label for="enableLiveProviders" class="toogle" title="Enable or disable all live providers in dropdown"></label>
        `;
        liveProvidersToggle.querySelector("input").addEventListener("change", (event) => {
            appStorage.setItem("enableLiveProviders", event.target.checked ? "true" : "false");
            const optgroup = document.getElementById("live-providers-optgroup");
            if (optgroup) {
                optgroup.disabled = !event.target.checked;
            }
        });
        providersContent.insertBefore(liveProvidersToggle, providersContent.firstChild);

        // Add Custom Providers toggle
        let customProvidersToggle = document.createElement("div");
        customProvidersToggle.classList.add("provider-item");
        customProvidersToggle.dataset.coreToggle = "true";
        const customEnabled = appStorage.getItem("enableCustomProviders") !== "false";
        customProvidersToggle.innerHTML = `
            <span class="label provider-name" title="Enable Custom Providers">Enable Custom Providers</span>
            <input id="enableCustomProviders" type="checkbox" name="enableCustomProviders" value="custom" class="provider-toggle" ${customEnabled ? 'checked="checked"' : ''}/>
            <label for="enableCustomProviders" class="toogle" title="Enable or disable custom providers in dropdown"></label>
        `;
        customProvidersToggle.querySelector("input").addEventListener("change", (event) => {
            appStorage.setItem("enableCustomProviders", event.target.checked ? "true" : "false");
            const optgroup = document.getElementById("custom-providers-optgroup");
            if (optgroup) {
                optgroup.disabled = !event.target.checked;
            }
        });
        providersContent.insertBefore(customProvidersToggle, providersContent.firstChild.nextSibling);
    }
    load_provider_login_urls(providersListContainer, providers);
    await load_settings(provider_options);
}
function load_provider_login_urls(providersListContainer, providers = []) {
    const content = providersListContainer?.querySelector(".collapsible-content");
    if (!content) {
        return;
    }
    // Re-rendering (SWR/OAuth refresh) must not append a second copy of the
    // API key fields.
    content.querySelectorAll(".provider-login-box").forEach((el) => el.remove());
    for (const provider of providers) {
        if (provider.parent || provider.name == "AnyProvider") {
            continue;
        }
        let childs = providers.filter((p) => p.parent == provider.name).map((p) => p.name);
        let providerBox = document.createElement("div");
        providerBox.classList.add("field", "box", "provider-login-box");
        if (!provider.active_by_default || appStorage.getItem(`Provider${provider.name}`) === "false") {
            providerBox.classList.add("hidden");
        }
        let isChecked = false;
        async function checkStatus() {
            setTimeout(async () => {
                if (isChecked) {
                    return;
                }
                isChecked = true;
                const label = providerBox.querySelector('label');
                if (!label) {
                    return;
                }
                label.textContent = label.textContent.replaceAll(" ✅", "") + " 🔄";
                const quota = await get_quota(provider.name);
                label.textContent = label.textContent.replaceAll(" 🔄", "").replaceAll(" ✅", "")
                if (quota) {
                    label.textContent += " ✅";
                }
            }, Math.random() * 100);
        }
        providerBox.addEventListener('mouseenter', checkStatus);
        const label = provider.label || provider.name;
        childs = childs.map((child) => `${child}-api_key`).join(" ");
        const login_provider = provider.name.replace("AI", "").replace("Api", "").toLowerCase();
        let oauthButton = "";

        // Login button for providers with a backend login flow (CDP
        // browser login: Gemini/Google, ChatGPT Account, GLM, Ollama,
        // Arena, GitHub Copilot, …). The named set is a fallback for
        // provider lists cached before the backend advertised `login`.
        const BACKEND_LOGIN_PROVIDERS = ["Gemini", "OpenaiAccount", "GLM", "Ollama", "Arena", "Grok", "Copilot"];
        if (provider.login || BACKEND_LOGIN_PROVIDERS.includes(provider.name)) {
            oauthButton = `<button class="oauth-btn" data-provider="${provider.name}" data-login-url="/backend-api/v2/oauth/${provider.name}" title="${framework.translate("Login to")} ${framework.escape(label)}">${framework.translate('Login')}</button>`;
        }

        const apiKeyLink = ["Pollinations", "HuggingFace", "Airforce"].includes(provider.name)
            ? `<a class="get-api-key-link oauth-btn" href="/members.html?provider=${login_provider}&redirect=${encodeURIComponent(window.location.href.split("#")[0])}" data-members-login title="${framework.translate("Login to")} ${framework.escape(label)}">${framework.translate('Login')}</a>`
            : (provider.login_url ? `<a class="get-api-key-link" href="${framework.escape(provider.login_url)}" target="_blank" title="${framework.translate("Login to")} ${framework.escape(label)}">${framework.translate('Get API key')}</a>` : "");
        // Providers with nothing to set (no API key, no login) get no box.
        if (!apiKeyLink && !oauthButton) {
            continue;
        }
        const inputId = `${provider.name}-api_key`;
        const storageKey = provider.name == "Puter" ? "puter.auth.token" : inputId;
        // Browser-login providers without API keys (ChatGPT Account, Arena,
        // Gemini, GLM, Grok, …) only get the Login button.
        const showInput = !!apiKeyLink;
        providerBox.innerHTML = `
            <label for="${inputId}" class="label" title="">${framework.escape(label)}:</label>
        ` + (showInput ? `
            <input type="text" id="${inputId}" name="${provider.name}[api_key]" class="${childs}" placeholder="api_key" autocomplete="off" data-storage-key="${storageKey}"/>
        ` : "") + oauthButton + apiKeyLink;

        // Direct OAuth sign-in to the provider (provider-oauth.js, e.g.
        // Kilo, HuggingFace): the issued token lands in the api_key field.
        if (!oauthButton && apiKeyLink) addProviderSignIn(providerBox, provider.name, label, inputId);

        if (provider.name == "Puter") {
            const link = providerBox.querySelector("a");
            link.textContent = framework.translate("Login");
            link.addEventListener("click", async (event) => {
                event.preventDefault();
                await createClient("puter").signIn().then((res) => {
                    console.log('Puter signed in:', res);
                    providerBox.querySelector("input").value = res.token;
                    appStorage.setItem(storageKey, res.token);
                });
            });
        }

        providerBox.addEventListener("click", () => {
            isChecked = false;
            setTimeout(checkStatus, 100);
        });

        // Add OAuth button event listener
        if (oauthButton) {
            providerBox.querySelector(".oauth-btn").addEventListener("click", async (event) => {
                const provider = event.target.dataset.provider;
                event.target.disabled = true;
                event.target.textContent = "Authenticating...";
                try {
                    const loginUrl = event.target.dataset.loginUrl || `/backend-api/v2/oauth/${provider}`;
                    const response = await fetch(loginUrl, {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json"
                        },
                        body: JSON.stringify({ action: "start" })
                    });
                    const result = await response.json();

                    if (result.status === "pending" && result.user_code && result.verification_uri) {
                        showOAuthCodePrompt(result.user_code, result.verification_uri);
                        showToast("GitHub Copilot authorization started. Click Open GitHub and enter the code.", "info", 10000);

                        // Poll for completion
                        let pollResult;
                        const maxPollAttempts = 45;
                        let pollAttempts = 0;
                        while (pollAttempts < maxPollAttempts) {
                            pollAttempts += 1;
                            await new Promise(resolve => setTimeout(resolve, result.interval ? result.interval * 1000 : 5000));
                            const pollResponse = await fetch(loginUrl, {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ action: "poll", device_code: result.device_code })
                            });
                            pollResult = await pollResponse.json();

                            if (pollResult.status === "success") {
                                showToast("OAuth authentication successful!", "success");
                                await load_providers(providers, {}, providersListContainer, null);
                                selectProviderAfterLogin(provider);
                                break;
                            }
                            if (pollResult.status !== "pending") {
                                showToast(`OAuth failed: ${pollResult.error?.message || pollResult.message || "Unknown error"}`, "error");
                                break;
                            }
                        }

                        if (pollAttempts >= maxPollAttempts) {
                            showToast("OAuth poll timed out. Please retry.", "error");
                        }

                    } else if (result.status === "success") {
                        // A login can come with an API key (e.g. Ollama with a plan).
                        if (result.api_key) {
                            const keyId = `${provider}-api_key`;
                            appStorage.setItem(keyId, result.api_key);
                            const keyInput = document.getElementById(keyId);
                            if (keyInput) keyInput.value = result.api_key;
                        }
                        showToast("OAuth authentication successful!", "success");
                        await load_providers(providers, {}, providersListContainer, null);
                        selectProviderAfterLogin(provider);
                    } else {
                        showToast(`OAuth failed: ${result.error?.message || result.message || "Unknown error"}`, "error");
                    }
                } catch (error) {
                    showToast(`OAuth error: ${error.message}`, "error");
                } finally {
                    event.target.disabled = false;
                    event.target.textContent = framework.translate('Login');
                }
            });
        }
        content.appendChild(providerBox);
    }
}

// --- Framed-context login handling ------------------------------------
// When the chat runs inside an iframe (e.g. the browser-extension side
// panel), plain <a href> logins would navigate the frame away. Intercept
// members.html login links and open them in a popup instead.
if (window.G4FOAuth && window.G4FOAuth.isFramed && window.G4FOAuth.isFramed()) {
    document.addEventListener("click", (event) => {
        const link = event.target && event.target.closest && event.target.closest("a[data-members-login]");
        if (!link) return;
        if (window.G4FOAuth.openAuthPopup(link.href)) {
            event.preventDefault();
        }
    }, true);
}

// Refresh the login UI when the login popup stores the session in the
// shared localStorage (storage events fire in every same-origin tab/frame
// except the one that wrote the value). checkCloudSyncSession lives in
// addon-init.js and is exposed on window by the addon loader.
window.addEventListener("g4f-login:changed", () => {
    if (typeof window.checkCloudSyncSession === "function") {
        window.checkCloudSyncSession();
    }
});

// ------------------------------------------------------------------
// Provider OAuth sign-in (see /dist/js/provider-oauth.js)
// ------------------------------------------------------------------
const oauthToast = (...args) => (typeof window.showToast === "function" ? window.showToast(...args) : console.info(...args));
(function injectOAuthCss() {
    if (document.getElementById("g4f-oauth-css")) return;
    const style = document.createElement("style");
    style.id = "g4f-oauth-css";
    style.textContent = `
.provider-login-box .get-api-key-link:not(.oauth-btn) { display: block; margin-top: 6px; }
.provider-item .provider-name { flex: 1 1 auto; min-width: 0; max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.provider-item .toogle { flex: 0 0 auto; }
/* Every login control (backend login, provider OAuth, members login) is
   an .oauth-btn, so they all look the same. */
.provider-login-box .oauth-btn, .g4f-oauth-detected .oauth-btn { margin: 6px 6px 0 0; white-space: nowrap; }
.provider-login-box .oauth-btn.hidden { display: none; }
.g4f-oauth-signin:disabled { opacity: .6; cursor: progress; }
.g4f-oauth-signin.hidden, .g4f-oauth-detected.hidden { display: none; }
.g4f-oauth-detected { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 6px; font-size: 13px; opacity: .85; }`;
    document.head.appendChild(style);
})();

function addProviderSignIn(providerBox, providerName, label, inputId) {
    const PO = window.G4FProviderOAuth;
    if (!PO || !PO.hintForName(providerName)) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "oauth-btn g4f-oauth-signin";
    button.textContent = framework.translate("Login");
    button.title = `${framework.translate("Sign in to")} ${label}`;
    // Next to the api_key field, like the other Login buttons.
    const input = providerBox.querySelector(`#${CSS.escape(inputId)}`);
    if (input) input.insertAdjacentElement("afterend", button);
    else providerBox.appendChild(button);
    // One Login per provider: with a members-page login link, the direct
    // sign-in stays hidden until discovery confirms it works, then
    // replaces the link.
    const membersLink = providerBox.querySelector("a[data-members-login]");
    if (membersLink) button.classList.add("hidden");
    PO.discover(providerName).then((info) => {
        if (!PO.canSignIn(info)) {
            if (membersLink) return;
            // No usable OAuth from this origin: keep the button visible
            // but disabled, the Get-API-key link stays usable.
            button.disabled = true;
            button.title = framework.translate("Login is not available here");
            return;
        }
        button.classList.remove("hidden");
        membersLink?.classList.add("hidden");
    });
    button.addEventListener("click", async (event) => {
        event.preventDefault();
        event.stopPropagation();
        button.disabled = true;
        try {
            await PO.signIn(providerName, { storageKey: inputId, provider: providerName });
        } catch (e) {
            button.disabled = false;
            oauthToast(`${framework.translate("Sign-in failed")}: ${e.message || e}`, "error");
        }
    });
}

// Base URL field of the Custom provider: detect the provider from its
// .well-known metadata and offer sign-in; the token goes to Custom-api_key.
function setupCustomProviderSignIn() {
    const PO = window.G4FProviderOAuth;
    const baseInput = document.getElementById("Custom-api_base");
    if (!PO || !baseInput || baseInput.dataset.oauthReady) return;
    baseInput.dataset.oauthReady = "1";
    const row = document.createElement("div");
    row.className = "g4f-oauth-detected hidden";
    row.innerHTML = `<span class="g4f-oauth-name"></span><button type="button" class="oauth-btn g4f-oauth-signin"></button>`;
    baseInput.insertAdjacentElement("afterend", row);
    const nameEl = row.querySelector(".g4f-oauth-name"), button = row.querySelector("button");
    let seq = 0, timer = null, current = null;
    const update = async () => {
        const id = ++seq;
        const info = await PO.discover(baseInput.value.trim());
        if (id !== seq) return;
        current = info;
        row.classList.toggle("hidden", !info);
        if (!info) return;
        nameEl.textContent = `${info.name} · ${new URL(info.issuer).host}`;
        button.classList.toggle("hidden", !PO.canSignIn(info));
        button.textContent = `${framework.translate("Sign in with")} ${info.name}`;
    };
    baseInput.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(update, 400); });
    button.addEventListener("click", async (event) => {
        event.preventDefault();
        if (!current) return;
        button.disabled = true;
        try {
            await PO.signIn(current, { storageKey: "Custom-api_key", baseKey: "Custom-api_base", provider: "Custom" });
        } catch (e) {
            button.disabled = false;
            oauthToast(`${framework.translate("Sign-in failed")}: ${e.message || e}`, "error");
        }
    });
    update();
}

// Select (and show) a provider after a successful login: enable its
// toggle if needed, persist the selection and fire the change event the
// model loader listens to. The option may not exist yet when a login
// redirect returns, so poll briefly for it.
function selectProviderAfterLogin(providerName) {
    if (!providerName) return;
    appStorage.setItem("provider", providerName);
    let attempts = 0;
    const timer = setInterval(() => {
        attempts += 1;
        const option = providerSelect?.querySelector(`option[value="${providerName}"]`);
        if (!option && attempts < 50) return;
        clearInterval(timer);
        if (!option) return;
        const toggle = document.getElementById(`Provider${providerName}`);
        if (toggle && !toggle.checked) {
            toggle.checked = true;
            toggle.dispatchEvent(new Event("change", { bubbles: true }));
        }
        option.removeAttribute("disabled");
        providerSelect.value = providerName;
        providerSelect.dispatchEvent(new Event("change", { bubbles: true }));
    }, 200);
}
window.selectProviderAfterLogin = selectProviderAfterLogin;
window.addEventListener("g4f-provider-login", (event) => {
    selectProviderAfterLogin(event.detail?.provider);
});

// Report the result of a sign-in redirect that completed on this page load.
if (window.G4FProviderOAuth) {
    window.G4FProviderOAuth.callback.then((result) => {
        if (result) {
            oauthToast(`${framework.translate("Signed in with")} ${result.name}`, "success");
            // After login (e.g. HuggingFace) select/show that provider.
            selectProviderAfterLogin(result.context?.provider);
        }
    }, (e) => oauthToast(`${framework.translate("Sign-in failed")}: ${e.message || e}`, "error"));
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", setupCustomProviderSignIn, { once: true });
else setupCustomProviderSignIn();

export default {
    load_provider_option,
    load_providers,
    load_provider_login_urls,
};