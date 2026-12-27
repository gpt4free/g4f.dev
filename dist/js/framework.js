/* ================================================================== *
 * g4f.dev framework — shared runtime for all pages
 *
 * Classic script (no build step), loaded in <head> before the addons.
 * Everything public is exposed as window globals plus the `framework`
 * object at the end of this file.
 *
 * Sections:
 *   1. Constants & environment
 *   2. Log panel (lazy element resolution)
 *   3. Error reporting (add_error)
 *   4. Backend connection
 *   5. Translations
 *   6. DOM & string utilities
 *   7. Markdown rendering & model queries
 *   8. Auth headers
 *   9. Conversation storage (IndexedDB)
 *  10. Ads & iframe messaging
 *  11. Public API exports
 * ================================================================== */

// ---------------------------------------------------------------------------
// 1. Constants & environment
// ---------------------------------------------------------------------------

const G4F_HOST = "https://g4f.dev";
const G4F_WILDCARD = ".g4f.space";
const G4F_HOST_PASS = "https://g4f.space";
const DB_NAME = 'chat-db';
const STORE_NAME = 'conversations';
const VERSION = 1;
const COUNTRY_IP_URL = "https://g4f.space/country-ip";

const isG4fHost = window.location.origin === G4F_HOST || window.location.origin.endsWith(G4F_WILDCARD);

window.framework = {}

if (localStorage.getItem("debugMode") === "true") {
    if (!document.querySelector('script[src="https://g4f.dev/dist/js/debug.js"]')) {
        if (window.location === window.parent.location) {
            const debugEl = document.createElement('script');
            debugEl.src = '/dist/js/debug.js';
            document.head.appendChild(debugEl);
        }
    }
}

// ---------------------------------------------------------------------------
// 2. Log panel (lazy element resolution)
//
// This classic script runs in <head> before the body (and the .log section)
// exists, so an eager query would return null. Resolved on DOMContentLoaded
// and re-queried whenever the cached node is no longer connected (e.g. after
// a UI re-render).
// ---------------------------------------------------------------------------

let logStorage = null;
let logContent = null;

function resolveLogElements() {
    if (!logStorage || !logStorage.isConnected) {
        logStorage = document.querySelector(".log");
        logContent = document.querySelector(".log-content") || logStorage;
    }
    return logContent;
}

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", resolveLogElements);
} else {
    resolveLogElements();
}

let privateConversation = null;

// ---------------------------------------------------------------------------
// 3. Error reporting (add_error)
//
// Legacy entry point used by all addons — delegates to ErrorTracker
// (window.ErrorTracker, provided by debug.js) when present.
// ---------------------------------------------------------------------------

function add_error(event, log = false) {
    if (log instanceof Error) {
        log.message = event + " " + (log.message || "");
        event = log;
        log = true;
    }
    if (log) {
        // console.error is hooked by ErrorTracker (debug.js) when loaded.
        console.error(event);
    }
}

window.addEventListener('error', add_error, true);

// A request the browser blocks for CORS rejects with a bare TypeError
// ("Failed to fetch" in Chrome, "NetworkError when attempting to fetch
// resource." in Firefox, "Load failed" in Safari); the page cannot tell it
// from an unreachable server. The fetch Web Worker forwards only the message.
const NETWORK_ERROR_PATTERN = /failed to fetch|networkerror|load failed|network request failed|fetch failed|err_failed/i;

function isNetworkError(error) {
    if (!error || error.name === 'AbortError') return false;
    return NETWORK_ERROR_PATTERN.test(String(error.message || error));
}

/** A chat-ready message for a fetch that failed for CORS (or because the
 *  server was unreachable), naming the server; null for any other error. */
function describeFetchError(error, url = null) {
    if (!isNetworkError(error)) return null;
    let host = '';
    try {
        host = url ? new URL(url, window.location.href).host : '';
    } catch (e) {
        host = '';
    }
    const text = framework.translate(
        'The request to {0} was blocked: the server does not allow requests from this page (CORS), or it cannot be reached.'
    );
    return text.replace('{0}', host || framework.translate('the server'));
}

framework.isNetworkError = isNetworkError;
framework.describeFetchError = describeFetchError;

// ---------------------------------------------------------------------------
// 4. Backend connection
// ---------------------------------------------------------------------------

const checkUrls = [];
if (window.location.protocol === "file:") {
    checkUrls.push("http://localhost:1337");
    checkUrls.push("http://localhost:8080");
}
if (["https:", "http:"].includes(window.location.protocol)) {
    checkUrls.push(window.location.origin);
}
checkUrls.push(G4F_HOST_PASS);

async function checkUrl(url, connectStatus) {
    let response;
    try {
        response = await fetch(`${url}/backend-api/v2/version?cache=true`, {signal: AbortSignal.timeout(10000)});
    } catch (error) {
        console.debug("Error check url: ", url, error);
        console.warn(`Backend unreachable: ${url} — ${error.message || error}`);
        return false;
    }
    if (response.ok) {
        connectStatus ? connectStatus.innerText = url : null;
        localStorage.setItem('backendUrl', url);
        framework.backendUrl = url;
        return true;
    }
    console.warn(`Backend responded ${response.status}: ${url}`);
    return false;
}

framework.backendUrl = localStorage.getItem('backendUrl') || '';

// Delete every cookie this page can see, on logout. A cookie is removed
// only with the path and domain it was set with, so expire each name for
// every parent path and every parent domain of this host. HttpOnly cookies
// are invisible here; the logout endpoints clear those server-side.
framework.clearCookies = () => {
    const names = document.cookie.split(';')
        .map((part) => part.split('=')[0].trim())
        .filter(Boolean);
    if (!names.length) return 0;
    const host = location.hostname;
    const parts = host.split('.');
    const domains = [''];
    for (let i = 0; i < parts.length - 1; i++) {
        const domain = parts.slice(i).join('.');
        domains.push(`; domain=${domain}`, `; domain=.${domain}`);
    }
    const paths = ['/'];
    const segments = location.pathname.split('/').filter(Boolean);
    for (let i = 1; i <= segments.length; i++) {
        const path = '/' + segments.slice(0, i).join('/');
        paths.push(path, path + '/');
    }
    const expired = '=; expires=Thu, 01 Jan 1970 00:00:00 GMT; max-age=0';
    for (const name of new Set(names)) {
        for (const domain of domains) {
            for (const path of paths) {
                document.cookie = `${name}${expired}; path=${path}${domain}`;
                if (location.protocol === 'https:') {
                    document.cookie = `${name}${expired}; path=${path}${domain}; secure; samesite=none`;
                }
            }
        }
    }
    return names.length;
};
framework.logUrl = localStorage.getItem('log_routing') === 'true' ? `${framework.backendUrl}/api` : '';
framework.getRoutedUrl = (url) => framework.logUrl ? `${framework.logUrl}/${url}` : url;
// Central language resolution: the language package selected on the language
// selection page wins, navigator.language is the fallback for explicit
// translate actions. Automatic translation never guesses the language; it
// detects a candidate with framework.detectLanguage() and asks first through
// framework.maybePromptTranslation().
framework.getLanguage = () => {
    const selected = framework.getSelectedLanguage ? framework.getSelectedLanguage() : null;
    return selected || navigator.language || "en-US";
};
// Normalized display locale ("de" → "de-DE", "en*" → "en-US"), always
// reflecting the current selection.
Object.defineProperty(framework, "language", {
    get: () => {
        const lang = framework.getLanguage();
        const locale = lang === "de" ? 'de-DE' : lang === "es" ? 'es-ES' : lang;
        return !locale || locale.startsWith("en") ? "en-US" : locale;
    },
    configurable: true,
});

framework.connectToBackend = async (connectStatus) => {
    for (const url of checkUrls) {
        if(await checkUrl(url, connectStatus)) {
            return;
        }
    }
    if (framework.backendUrl) {
        if(await checkUrl(framework.backendUrl, connectStatus)) {
            return;
        }
        localStorage.removeItem('backendUrl');
        framework.backendUrl = "";
    }
};

function escapeHtml(str) {
    const div = document.createElement('div');
    div.appendChild(document.createTextNode(str));
    return div.innerHTML;
}

let newTranslations = [];
framework.translate = (text, escape = true) => {
    const stripText = text.replace(/\s+/g, ' ').trim();
    if (stripText && !stripText.startsWith("https://") && !stripText.startsWith("http://")) {
        const startWithSpace = text.startsWith(" ");
        const endWithSpace = text.endsWith(" ");
        if (!newTranslations.includes(stripText)) {
            newTranslations.push(stripText);
        }
        if (stripText in framework.translations && framework.translations[stripText]) {
            return (startWithSpace ? " " : "") + (escape ? escapeHtml(framework.translations[stripText]) : framework.translations[stripText]) + (endWithSpace ? " " : "");
        }
    }
    return text;
};
function hasWords(text) {
    return text.trim().match(/[a-zA-Z]+/gu)?.length > 0;
}

// ---- Global translations store -------------------------------------------
// Community translations from the challenge worker, kept per base language
// ("de-DE" → "de") in localStorage under "globalTranslations". Used by
// translateAll() as a free first source and by the translations UI to show
// coverage per language.
const GLOBAL_TRANSLATIONS_KEY = "globalTranslations";
const CHALLENGE_TRANSLATIONS_URL = "https://g4f.space/challenge/translations";
framework.globalTranslations = (() => {
    try {
        return JSON.parse(localStorage.getItem(GLOBAL_TRANSLATIONS_KEY) || "{}");
    } catch (e) {
        return {};
    }
})();

function storeGlobalTranslations(store) {
    framework.globalTranslations = store || {};
    try {
        localStorage.setItem(GLOBAL_TRANSLATIONS_KEY, JSON.stringify(framework.globalTranslations));
    } catch (e) { /* private mode — in-memory copy still works */ }
}

// Single-selection policy: only one community language package stays loaded
// at a time. The language selection page stores the chosen base language here
// and unloads the previous package when a new one is picked.
const SELECTED_LANGUAGE_KEY = "selectedTranslationLanguage";
framework.getSelectedLanguage = () => {
    try {
        return localStorage.getItem(SELECTED_LANGUAGE_KEY);
    } catch (e) {
        return null;
    }
};
framework.setSelectedLanguage = (language) => {
    try {
        if (language) {
            localStorage.setItem(SELECTED_LANGUAGE_KEY, language);
        } else {
            localStorage.removeItem(SELECTED_LANGUAGE_KEY);
        }
    } catch (e) { /* private mode — selection stays in-memory only */ }
};

// In-memory view of the community translations for the currently selected
// language. Populated from the global store at startup and refreshed by
// loadGlobalTranslations()/translateAll() — there are no per-page caches and
// no model-generated translations anymore; the community store is the only
// source.
framework.translations = (() => {
    try {
        // Only an explicit selection may preload a package. Falling back to
        // navigator.language here used to translate the page silently; the
        // detected language is now offered through a confirmation prompt
        // instead (see maybePromptTranslation()).
        const selected = framework.getSelectedLanguage ? framework.getSelectedLanguage() : null;
        const base = (selected || "").split(/[-_]/)[0].toLowerCase();
        const entry = base ? framework.globalTranslations?.[base] : null;
        return entry?.translations ? {...entry.translations} : {};
    } catch (e) {
        return {};
    }
})();

/** Fetch the community translation store for one base language and merge it
 *  into the global store. Returns the entry: {language, count, translations,
 *  total?, remaining?, percent?} — progress fields come from the worker when
 *  its snippet catalog is loadable. */
framework.loadGlobalTranslations = async (language) => {
    const base = (language || framework.getLanguage() || "en").split(/[-_]/)[0].toLowerCase();
    if (!base || base === "en") {
        throw new Error("invalid_language");
    }
    const response = await fetch(`${CHALLENGE_TRANSLATIONS_URL}?lang=${encodeURIComponent(base)}`);
    if (!response.ok) {
        throw new Error(`translations fetch failed: HTTP ${response.status}`);
    }
    const data = await response.json();
    const entry = {
        language: data.language || base,
        count: data.count || 0,
        translations: data.translations || {},
    };
    if (typeof data.total === "number") {
        entry.total = data.total;
        entry.remaining = data.remaining;
        entry.percent = data.percent;
    }
    const store = framework.globalTranslations || {};
    store[entry.language] = entry;
    storeGlobalTranslations(store);
    // Refresh the in-memory view when this package is the active selection,
    // so newly loaded community translations apply without a reload.
    if (framework.getSelectedLanguage && framework.getSelectedLanguage() === entry.language) {
        framework.translations = {...entry.translations};
    }
    return entry;
};

/** List every language in the community store with translation counts and
 *  translated percent: {languages: [{language, count, total?, remaining?,
 *  percent?}], total_snippets}. Cached for 60s by the worker. */
framework.listGlobalTranslations = async () => {
    const response = await fetch(`${CHALLENGE_TRANSLATIONS_URL}/languages`);
    if (!response.ok) {
        throw new Error(`translations listing failed: HTTP ${response.status}`);
    }
    return await response.json();
};

/** Clear translations: without arguments the global community store (and,
 *  with clearLocal, the per-page localStorage copies too). With a language,
 *  only that language's community entry is dropped. Server-side clearing is
 *  an admin action on the worker (DELETE /challenge/translations). */
framework.clearTranslations = (language = null, clearLocal = false) => {
    let cleared = false;
    if (language) {
        const base = String(language).split(/[-_]/)[0].toLowerCase();
        if (framework.globalTranslations && framework.globalTranslations[base]) {
            delete framework.globalTranslations[base];
            cleared = true;
        }
        if (framework.getSelectedLanguage && framework.getSelectedLanguage() === base) {
            framework.translations = {};
            // Unloading a package must also drop the persisted selection;
            // otherwise the next page load silently re-applies it and the
            // language appears to be impossible to unload.
            framework.setSelectedLanguage(null);
        }
    } else if (framework.globalTranslations && Object.keys(framework.globalTranslations).length) {
        framework.globalTranslations = {};
        framework.translations = {};
        if (framework.getSelectedLanguage && framework.getSelectedLanguage()) {
            framework.setSelectedLanguage(null);
        }
        cleared = true;
    }
    if (clearLocal) {
        cleared = framework.deleteTranslations() || cleared;
    }
    storeGlobalTranslations(framework.globalTranslations);
    return cleared;
};

// Head metadata (title, description, Open Graph/Twitter) sits outside the
// body text nodes translateElements() walks, so it used to stay English
// while the page body translated, and <html lang> stayed "en" — assistive
// tech then read e.g. German text with English pronunciation. Originals
// are remembered so a language switch re-translates from the English
// source, not from the previously applied language.
const headOriginals = new WeakMap();
framework.translateHead = function (language = null) {
    if (!framework.translations ||
            Object.keys(framework.translations).length === 0) {
        return;
    }
    const base = String(language ||
        (framework.getSelectedLanguage && framework.getSelectedLanguage()) ||
        "").split(/[-_]/)[0].toLowerCase();
    if (base && base !== "en" && document.documentElement) {
        document.documentElement.lang = base;
        // og:locale follows the applied language ("de" → "de_DE"); locales
        // without a territory are left alone rather than guessed.
        const locale = framework.language;
        const ogLocale = document.querySelector &&
            document.querySelector('meta[property="og:locale"]');
        if (ogLocale && locale && locale.includes("-") &&
                !locale.startsWith("en")) {
            ogLocale.content = locale.replace("-", "_");
        }
    }
    const translateValue = (element, get, set) => {
        if (!element) {
            return;
        }
        if (!headOriginals.has(element)) {
            headOriginals.set(element, get());
        }
        const original = headOriginals.get(element);
        if (original && hasWords(original)) {
            set(framework.translate(original, false));
        }
    };
    if (document.querySelector) {
        translateValue(document.querySelector("title"),
            () => document.title, (value) => { document.title = value; });
    }
    if (document.querySelectorAll) {
        document.querySelectorAll(
            'meta[name="description"], meta[property="og:title"], ' +
            'meta[property="og:description"], ' +
            'meta[property="og:image:alt"], meta[name="twitter:title"], ' +
            'meta[name="twitter:description"], ' +
            'meta[name="twitter:image:alt"]'
        ).forEach((meta) => translateValue(meta,
            () => meta.content, (value) => { meta.content = value; }));
    }
};

framework.translateElements = function (elements = null) {
    if (!framework.translations) {
        return;
    }
    // Before the element walk, which also reaches the <title> text node:
    // translateHead must capture the English original first.
    framework.translateHead();
    elements = elements || document.querySelectorAll("*");
    elements.forEach(function (element) {
        let parent = element.parentElement;
        if (element.classList.contains("notranslate") || parent && parent.classList.contains("notranslate")) {
            return;
        }
        if (["SCRIPT", "STYLE"].includes(element.tagName)) {
            return;
        } 
        for (const child of element.childNodes) {
            if (child.nodeType === Node.TEXT_NODE) {
                if (hasWords(child.textContent)) {
                    child.textContent = framework.translate(child.textContent, false);
                }
            }
        }
        if (element.alt) {
            element.alt = framework.translate(element.alt, false);
        }
        if (element.title) {
            element.title = framework.translate(element.title, false);
        }
        if (element.placeholder) {
            element.placeholder = framework.translate(element.placeholder, false);
        }
        if (element.dataset && element.dataset.prompt) {
            element.dataset.prompt = framework.translate(element.dataset.prompt, false);
        }
        // Accessibility and tooltip attributes use getAttribute because they
        // have no matching DOM property.
        for (const attribute of ["aria-label", "aria-description", "aria-placeholder", "data-tooltip", "data-title"]) {
            const value = element.getAttribute ? element.getAttribute(attribute) : null;
            if (value && hasWords(value) && element.setAttribute) {
                element.setAttribute(attribute, framework.translate(value, false));
            }
        }
    });
}

/** Translate only elements explicitly marked with data-translate="true".
 *  Useful for UI that is cloned or inserted after the initial page-wide
 *  translateElements() pass (for example the chat empty state), while user
 *  and model messages stay untouched. */
framework.translateMarked = function (root = document) {
    if (!framework.translations || Object.keys(framework.translations).length === 0 || !root) {
        return 0;
    }
    const selector = '[data-translate="true"]';
    const marked = [];
    if (root.nodeType === 1 && root.matches && root.matches(selector)) {
        marked.push(root);
    }
    if (typeof root.querySelectorAll === "function") {
        marked.push(...root.querySelectorAll(selector));
    }
    if (marked.length === 0) {
        return 0;
    }
    const seen = new Set();
    for (const element of marked) {
        if (seen.has(element)) continue;
        const tree = [element];
        if (typeof element.querySelectorAll === "function") {
            tree.push(...element.querySelectorAll("*"));
        }
        const pending = tree.filter((node) => !seen.has(node));
        pending.forEach((node) => seen.add(node));
        framework.translateElements(pending);
    }
    return marked.length;
}
// ---- Language detection & consent prompt --------------------------------
// Translations are never applied just because the browser reports a
// language. detectLanguage() suggests a target (browser locales first, then
// the IP country served by /country-ip) and maybePromptTranslation() asks the
// visitor before any community package is loaded.
const DISMISSED_PROMPT_KEY = "translationPromptDismissed";
const COUNTRY_LANGUAGES = {
    ES: "es", MX: "es", AR: "es", CO: "es", CL: "es", PE: "es", VE: "es",
    UY: "es", PY: "es", BO: "es", EC: "es", CR: "es", PA: "es", DO: "es",
    GT: "es", HN: "es", SV: "es", NI: "es", CU: "es", PR: "es",
    FR: "fr", BE: "fr", CH: "fr", CA: "fr", LU: "fr", MC: "fr", SN: "fr",
    CI: "fr", CM: "fr", HT: "fr",
    DE: "de", AT: "de", LI: "de",
    IT: "it", PT: "pt", BR: "pt", NL: "nl", PL: "pl", RU: "ru", UA: "uk",
    TR: "tr", CN: "zh", TW: "zh", HK: "zh", JP: "ja", KR: "ko", IN: "hi",
    SA: "ar", AE: "ar", EG: "ar", IL: "he", ID: "id", VN: "vi", TH: "th",
    SE: "sv", DK: "da", FI: "fi", NO: "nb", CZ: "cs", GR: "el", HU: "hu",
    RO: "ro", BG: "bg",
};

function baseLanguage(tag) {
    return String(tag || "").split(/[-_]/)[0].toLowerCase();
}

function dismissedPromptLanguages() {
    try {
        const parsed = JSON.parse(localStorage.getItem(DISMISSED_PROMPT_KEY) || "{}");
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch (e) {
        return {};
    }
}

function dismissTranslationPrompt(language) {
    try {
        const dismissed = dismissedPromptLanguages();
        dismissed[language] = true;
        localStorage.setItem(DISMISSED_PROMPT_KEY, JSON.stringify(dismissed));
    } catch (e) { /* private mode — the prompt may reappear */ }
}

function languageDisplayName(language) {
    try {
        const names = new Intl.DisplayNames([navigator.language || "en"], {type: "language"});
        return names.of(language) || language;
    } catch (e) {
        return language;
    }
}

/** Detect a likely translation target: browser languages win over the IP
 *  country. Returns {language, source, country?} or null. Every failure is
 *  non-fatal so static hosting and private mode keep working. */
framework.detectLanguage = async () => {
    const candidates = Array.isArray(navigator.languages) && navigator.languages.length
        ? navigator.languages
        : [navigator.language];
    for (const tag of candidates) {
        const base = baseLanguage(tag);
        if (base && base !== "en") {
            return {language: base, source: "browser"};
        }
    }
    let country = typeof window.g4fCountry === "string" ? window.g4fCountry.toUpperCase() : "";
    if (!country) {
        country = (document.documentElement.getAttribute("data-g4f-country") || "").toUpperCase();
    }
    if (!country) {
        try {
            const response = await fetch(COUNTRY_IP_URL, {
                cache: "no-store",
                signal: AbortSignal.timeout(2500),
            });
            if (response.ok) {
                const data = await response.json();
                country = String(data.country || "").toUpperCase();
            }
        } catch (e) { /* static hosting has no geo endpoint */ }
    }
    const language = country ? COUNTRY_LANGUAGES[country] : null;
    if (language && language !== "en") {
        return {language, source: "country", country};
    }
    return null;
};

/** Ask before switching the UI language. Returns true when the prompt was
 *  shown (it removes itself on Translate / Not now). */
framework.askForTranslation = (language, options = {}) => {
    if (!language || language === "en" || !document.body) {
        return false;
    }
    if (document.getElementById("g4f-translate-prompt")) {
        return false;
    }
    const name = languageDisplayName(language);
    const prompt = document.createElement("div");
    prompt.id = "g4f-translate-prompt";
    prompt.className = "notranslate";
    prompt.setAttribute("role", "dialog");
    prompt.setAttribute("aria-live", "polite");
    prompt.style.cssText = [
        "position:fixed", "left:50%", "bottom:24px", "transform:translateX(-50%)",
        "z-index:2147483647", "max-width:min(92vw,420px)", "display:flex",
        "flex-direction:column", "gap:10px", "padding:14px 16px",
        "border:1px solid rgba(255,255,255,.12)", "border-radius:12px",
        "background:#111113", "color:#ededef", "font:14px/1.45 'Mona Sans',system-ui,sans-serif",
        "box-shadow:0 20px 50px -16px rgba(0,0,0,.7)", "box-sizing:border-box",
    ].join(";");

    const message = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = `Translate this page to ${name}?`;
    const reason = document.createElement("div");
    reason.style.cssText = "color:#a1a1aa;font-size:12.5px;margin-top:4px";
    reason.textContent = options.source === "country"
        ? "Detected from your approximate location."
        : "Detected from your browser language.";
    message.append(title, reason);

    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end";
    const button = (label, primary) => {
        const el = document.createElement("button");
        el.type = "button";
        el.textContent = label;
        el.style.cssText = [
            "cursor:pointer", "border-radius:8px", "padding:7px 12px",
            "font:inherit", "font-size:13px",
            primary
                ? "border:1px solid #ff5a1f;background:#ff5a1f;color:#0b0b0c;font-weight:600"
                : "border:1px solid rgba(255,255,255,.14);background:transparent;color:#ededef",
        ].join(";");
        return el;
    };
    const accept = button(`Translate to ${name}`, true);
    const decline = button("Not now", false);
    const choose = button("Choose language", false);
    actions.append(choose, decline, accept);
    prompt.append(message, actions);

    decline.addEventListener("click", () => {
        dismissTranslationPrompt(language);
        prompt.remove();
    });
    choose.addEventListener("click", () => {
        dismissTranslationPrompt(language);
        prompt.remove();
        if (typeof window.open_language_selection === "function") {
            window.open_language_selection();
        } else {
            window.location.href = "/language-selection.html";
        }
    });
    accept.addEventListener("click", async () => {
        accept.disabled = decline.disabled = choose.disabled = true;
        title.textContent = "Loading translations…";
        try {
            const entry = await framework.loadGlobalTranslations(language);
            if (!entry || !entry.count) {
                title.textContent = `No ${name} translations are available yet.`;
                reason.textContent = "You can keep using English or pick another language.";
                accept.remove();
                decline.textContent = "Close";
                decline.disabled = choose.disabled = false;
                return;
            }
            framework.setSelectedLanguage(language);
            framework.translations = {...entry.translations};
            framework.translateElements();
            if (typeof framework.translateAll === "function") {
                await framework.translateAll().catch(() => {});
            }
            prompt.remove();
        } catch (e) {
            title.textContent = "Translations could not be loaded.";
            reason.textContent = String(e.message || e);
            accept.disabled = decline.disabled = choose.disabled = false;
        }
    });

    document.body.appendChild(prompt);
    return true;
};

/** Called on load for pages that opted into translation (body.translate).
 *  An explicit selection is applied directly; otherwise the detected
 *  language is offered and only applied after the visitor accepts. */
framework.maybePromptTranslation = async () => {
    if (!document.body || !document.body.classList.contains("translate")) {
        return null;
    }
    if (framework.getSelectedLanguage && framework.getSelectedLanguage()) {
        return null;
    }
    if (/\/language-selection\.html?$/.test(location.pathname)) {
        return null;
    }
    if (document.getElementById("g4f-translate-prompt")) {
        return null;
    }
    const detected = await framework.detectLanguage();
    if (!detected || dismissedPromptLanguages()[detected.language]) {
        return null;
    }
    framework.askForTranslation(detected.language, detected);
    return detected.language;
};

try {
    const lastConnect = parseInt(localStorage.getItem('lastConnectToBackend') || '0', 10);
    const oneHour = 60 * 60 * 1000;
    if (!framework.backendUrl || (Date.now() - lastConnect) > oneHour) {
        framework.connectToBackend().catch(e => console.warn(`Backend connection probe failed: ${e.message || e}`));
        localStorage.setItem('lastConnectToBackend', Date.now().toString());
    }
} catch (e) {
    add_error(`Backend connection init failed: ${e}`, e);
}
window.addEventListener('load', async () => {
    framework.translateElements();
    if (framework.getSelectedLanguage && framework.getSelectedLanguage()) {
        // An explicit selection (URL locale or language selection page) may
        // be applied immediately.
        try {
            await framework.translateAll();
        } catch (e) {
            add_error(e, true);
        }
        return;
    }
    try {
        await framework.maybePromptTranslation();
    } catch (e) {
        add_error(e, true);
    }
});

function filterMarkdown(text, allowedTypes = null, defaultValue = null) {
    const match = text.match(/```(.+)\n(?<code>[\s\S]+?)(\n```|$)/);
    if (match) {
        const [, type, code] = match;
        if (!allowedTypes || allowedTypes.includes(type)) {
            return code;
        }
    }
    return defaultValue;
}

async function query(prompt, options = { json: false, cache: true }) {
    if (options === true || options === false) {
        options = { json: options, cache: true };
    }
    const chatUrl = `https://g4f.space/v1/chat/completions`;
    const body = {
        messages: [
            {
                role: "user",
                content: prompt
            }
        ],
        ...(options.json ? {"response_format": {"type": "json_object"}} : {})
    };
    const request = () => fetch(chatUrl, {
        method: "POST",
        body: JSON.stringify(body),
        headers: {
            "Content-Type": "application/json",
            ...(localStorage.getItem("g4f_session") ? {
                'Authorization': `Bearer ${localStorage.getItem("g4f_session")}`
            } : {})
        }
    });
    let response;
    try {
        response = await request();
        window.captureUserTierHeaders?.(response.headers);
    } catch (e) {
        add_error(`Error fetching URL: \`${chatUrl}\``, e);
    }
    if (response && !response.ok) {
        const delay = parseInt(response.headers.get('Retry-After'), 10);
        if (delay > 0 && delay <= 60) {
            console.log(`Retrying after ${delay} seconds...`);
            await new Promise(resolve => setTimeout(resolve, delay * 1000));
            try {
                response = await request();
                window.captureUserTierHeaders?.(response.headers);
            } catch (e) {
                add_error(`Error fetching URL: \`${chatUrl}\`\n ${e}`, e);
            }
        }
    }
    if (response && response.ok) {
        try {
            const json = await response.clone().json();
            const data = json.choices[0].message.content;
            if (options.json) {
                return new Response(filterMarkdown(data, ["json"], data), response);
            }
            return new Response(data, response);
        } catch (e) {
            add_error(`Error parsing JSON response from URL: \`${chatUrl}\`\n ${e}`, e);
        }
    }
    return response;
}

framework.translateAll = async () => {
    const targetLanguage = framework.getLanguage();
    if (targetLanguage === "en" || targetLanguage.startsWith("en-")) {
        return false;
    }
    if (newTranslations.length === 0) {
        console.log("No new translations to process.");
        return false;
    }
    // Community translations are the only source: refresh the package for
    // the target language from the challenge worker and apply it to every
    // text rendered so far. No model queries, no per-page persistence.
    let community = null;
    try {
        const entry = await framework.loadGlobalTranslations(targetLanguage);
        community = entry.translations;
    } catch (e) {
        console.warn(`Community translation store unavailable, using bundled translations: ${e.message || e}`);
        const base = targetLanguage.split(/[-_]/)[0].toLowerCase();
        community = framework.globalTranslations?.[base]?.translations;
    }
    if (!community || Object.keys(community).length === 0) {
        return false;
    }
    const translations = {};
    newTranslations.forEach(text => {
        if (community[text]) {
            translations[text] = community[text];
        }
    });
    if (Object.keys(translations).length === 0) {
        return false;
    }
    // Keep the complete community package, not just the strings collected so
    // far. UI that is rendered after translateAll() (for example the members
    // dashboard, activity lists or Discord status text) calls
    // framework.translate() later and would otherwise fall back to English.
    framework.translations = {...community, ...translations};
    // Explicit target: the chat translate button reaches translateAll()
    // via navigator.language without a stored selection, and <html lang>
    // must still follow the language actually applied.
    framework.translateHead(targetLanguage);
    framework.translateElements();
    return translations;
}

framework.deleteAllTranslations = () => {
    framework.setSelectedLanguage();
    return framework.deleteTranslations();
}

framework.deleteTranslations = () => {
    let hasDeleted = false;
    // Legacy per-page translation caches (no longer written) + in-memory copy.
    for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key && key.startsWith("translations")) {
            localStorage.removeItem(key);
            hasDeleted = true;
        }
    }
    if (framework.translations && Object.keys(framework.translations).length) {
        framework.translations = {};
        hasDeleted = true;
    }
    if (localStorage.getItem(GLOBAL_TRANSLATIONS_KEY)) {
        localStorage.removeItem(GLOBAL_TRANSLATIONS_KEY);
        hasDeleted = true;
    }
    return hasDeleted;
}
framework.delete = async (bucketId) => {
    const deleteUrl = `${framework.backendUrl}/backend-api/v2/files/${encodeURIComponent(bucketId)}`;
    return await fetch(deleteUrl, {
        method: 'DELETE'
    });
}
const sanitizedConfig = () => {
    return {
        allowedTags: window?.sanitizeHtml?.defaults.allowedTags.concat(['img', 'iframe', 'audio', 'video', 'source', 'details', 'summary', 'div', 'button']),
        allowedAttributes: {
            a: [ 'href', 'title', 'target', 'rel', 'data-width', 'data-height', 'data-src' ],
            i: [ 'class' ],
            span: [ 'class', 'style' ],
            code: [ 'class' ],
            button: [ 'class', 'type' ],
            img: [ 'src', 'alt', 'width', 'height' ],
            iframe: [ 'src', 'type', 'title', 'frameborder', 'allow', 'allowfullscreen', 'height', 'width' ],
            audio: [ 'src', 'controls', 'loop', 'muted' ],
            video: [ 'src', 'controls', 'loop', 'autoplay', 'muted', 'poster', 'playsinline', 'width', 'height' ],
            source: [ 'src', 'type' ],
            div: [ 'class' ]
        },
        allowedIframeHostnames: ['www.youtube.com', 'www.youtube-nocookie.com'],
        allowedSchemes: [ 'http', 'https', 'data' ]
    }
};
const renderMarkdown = (content) => {
    if (!content) {
        return "";
    }
    if (Array.isArray(content)) {
        content = content.map((item) => {
            if (!item.name) {
                if (item.text) {
                    return item.text;
                }
                if (item.bucket_id) {
                    const size = parseInt(localStorage.getItem(`bucket:${item.bucket_id}`), 10);
                    return `**Bucket:** [[${item.bucket_id}]](${item.url})${size ? ` (${formatFileSize(size)})` : ""}`
                }
                return `![](${item.image_url?.url})`
            }
            if (item.name.endsWith(".wav") || item.name.endsWith(".mp3")) {
                return `<audio controls src="${item.url}"></audio>` + (item.text ? `\n${item.text}` : "");
            }
            if (item.name.endsWith(".mp4") || item.name.endsWith(".webm")) {
                return `<video controls src="${item.url}"></video>` + (item.text ? `\n${item.text}` : "");
            }
            if (item.width && item.height) {
                return `<a href="${item.url}" data-width="${item.width}" data-height="${item.height}"><img src="${item.url.replaceAll("/media/", "/thumbnail/") || item.image_url?.url}" alt="${framework.escape(item.name)}"></a>`;
            }
            return `[![${item.name}](${item.url.replaceAll("/media/", "/thumbnail/") || item.image_url?.url})](${item.url || item.image_url?.url})`;
        }).join("\n");
    }
    if (!window.markdownit) {
        console.warn("markdownit not loaded, falling back to escaped HTML");
        return escapeHtml(content);
    }
    let markdown;
    try {
        markdown = window.markdownit({
            html: window.sanitizeHtml ? true : false,
            breaks: true
        });
    } catch (e) {
        add_error(`markdownit init failed: ${e}`, e);
        return escapeHtml(content);
    }
    let rendered = content;
    try {
        // Reasoning tags become a collapsible block. This has to happen before
        // the one and only rendering: rendering HTML again as Markdown escapes
        // it or breaks code at blank lines.
        const summary = `<summary>${framework.translate('Reasoning')}</summary>`;
        for (const tag of ["think", "thought"]) {
            if (rendered.includes(`</${tag}>`)) {
                rendered = rendered.replaceAll(`<${tag}>`, `\n<details>${summary}\n\n`)
                    .replaceAll(`</${tag}>`, "\n\n</details>\n\n");
            } else if (rendered.trimStart().startsWith(`<${tag}>`)) {
                // Still thinking: show the thoughts while they are streamed.
                rendered = rendered.replace(`<${tag}>`, `\n<details open>${summary}\n\n`) + "\n\n</details>\n";
            }
        }
        rendered = markdown.render(rendered)
        .replace(/<table(\s[^>]*)?>/g, '<div class="markdown-table-scroll"><table$1>')
        .replace(/<\/table>/g, '</table></div>')
        .replaceAll("<a href=", '<a target="_blank" href=')
        .replaceAll('<code>', '<code class="language-plaintext">')
        .replaceAll('<iframe src="', '<iframe frameborder="0" height="224" width="400" src="')
        .replaceAll('<iframe type="text/html" src="', '<iframe type="text/html" frameborder="0" allow="fullscreen" height="224" width="400" src="')
        .replaceAll('"></iframe>', `?enablejsapi=1"></iframe>`)
        .replaceAll('src="/media/', `src="${framework.backendUrl}/media/`)
        .replaceAll('src="/thumbnail/', `src="${framework.backendUrl}/thumbnail/`)
        .replaceAll('poster="/media/', `poster="${framework.backendUrl}/media/`)
        .replaceAll('poster="/thumbnail/', `poster="${framework.backendUrl}/thumbnail/`)
        .replaceAll('href="/media/', `href="${framework.backendUrl}/media/`)
        .replaceAll('data-src="/media/', `data-src="${framework.backendUrl}/media/`)
    } catch (e) {
        add_error(`Markdown render failed: ${e}`, e);
        return escapeHtml(content);
    }
    if (window.sanitizeHtml) {
        try {
            rendered = window.sanitizeHtml(rendered, sanitizedConfig());
        } catch (e) {
            rendered = escapeHtml(rendered);
            add_error(`sanitizeHtml failed: ${e}`, e);
        }
    }
    return rendered;
};
// ---------------------------------------------------------------------------
// 7. DOM & string utilities
// ---------------------------------------------------------------------------

function nl2br(str) {
    const div = document.createElement('div');
    div.appendChild(document.createTextNode(str));
    return div.innerHTML.replace(/\n/g, "<br>");
}
// Backends that serve no public key (only demo mode does): skip the fetch.
const noPublicKey = new Set();
async function getPublicKey(backendUrl) {
    const base = backendUrl || framework.backendUrl;
    if (noPublicKey.has(base)) {
        throw new Error("The backend uses no public key");
    }
    let response;
    try {
        response = await fetch(`${base}/backend-api/v2/public-key`);
    } catch (e) {
        // Backend absent/unreachable is an expected state (static hosting,
        // no-backend mode) — warn, don't report as an error.
        console.warn(`Public key fetch failed: ${e}`);
        throw new Error("Failed to load public key: " + (e.message || e));
    }
    // 404: backend serves no public key. 403: e.g. g4f.space refusing the
    // public-key endpoint to this client — equally "no key available", so
    // remember it and stop refetching instead of erroring on every request.
    if (response.status === 404 || response.status === 403) {
        noPublicKey.add(base);
        throw new Error("The backend uses no public key");
    }
    if (response.ok) {
        try {
            return await response.json();
        } catch (e) {
            console.warn(`Public key parse failed: ${e}`);
            throw new Error("Failed to parse public key response");
        }
    }
    throw new Error(`Failed to load public key: HTTP ${response.status}`);
}
async function getHeaders(){
    const _0x2658 = {};
    const _0x3f7c = localStorage.getItem("user");
    if (_0x3f7c) {
        _0x2658["x-user"] = _0x3f7c;
    }
    try {
        const _0x5f9a = new JSEncrypt();
        const _0x1c9e = await getPublicKey();
        _0x5f9a.setPublicKey(_0x1c9e['public_key']);
        const _0x36a5 = ["x-", "sec", "ret"].join("");
        _0x2658[_0x36a5] = _0x5f9a.encrypt(_0x1c9e['data']);
    } catch (_0x4b7f) {
        // No usable public key (backend absent, 403/404, unparsable) means
        // encryption is simply unavailable — warn. Anything else is a
        // genuine JSEncrypt failure and stays an error.
        if (/public key/i.test(_0x4b7f?.message || "")) {
            console.warn("Encryption unavailable:", _0x4b7f);
        } else {
            console.error("Encryption failed:", _0x4b7f);
        }
    }
    return {..._0x2658, ...(localStorage.getItem("g4f_session") ? {'authorization': `Bearer ${localStorage.getItem("g4f_session")}`} : {})};
}
async function includeAdsense() {
    const pathname = window.location.pathname;
    if (pathname.includes("/chat/") || pathname.includes("/playground/") || pathname.includes("/providers/")) {
        return;
    }
    const script = document.createElement("script");
    script.src = "https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-5896143631849307";
    script.async = true;
    script.crossOrigin = "anonymous";
    document.head.appendChild(script);
}

// Global listener for content-rendered messages from child iframes
window.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'g4f-content-rendered') {
        const iframes = document.querySelectorAll('iframe');
        iframes.forEach(iframe => {
            if (iframe.contentWindow === event.source) {
                iframe.style.height = event.data.height + 'px';
            }
        });
    }
});

framework.query = query;
framework.markdown = renderMarkdown;
framework.filterMarkdown = filterMarkdown;
framework.escape = escapeHtml;
// ---------------------------------------------------------------------------
// Backend WebSocket: the chat's backend-api requests over one connection
// (server: g4f/api/backend_ws.py, route /backend-api/v2/ws). Login and credit
// headers (x-user, authorization, a one-time x-secret) go once in a hello,
// which answers with the server version; each later request is a frame on
// the same socket, so no per-request preflight, public-key round trip or
// edge rate limit. Optional: off with localStorage backend_ws = "false";
// a server without the route, or a socket that drops, falls back to HTTP.
// ---------------------------------------------------------------------------
const BACKEND_WS_PATH = "/backend-api/v2/ws";
// Other same-origin endpoints the server also dispatches over the socket
// (the MCP JSON-RPC endpoint, see g4f/api/backend_ws.py).
const BACKEND_WS_EXTRA_PATHS = new Set(["/mcp"]);
const BACKEND_WS_RETRY_MS = 60000;
// Parallel requests per socket: the g4f.dev Worker refuses more than 8.
const BACKEND_WS_MAX_PARALLEL = 8;
const backendSocket = (() => {
    let socket = null;
    let socketBase = null;
    let connecting = null;
    let failedUntil = 0;
    let seq = 0;
    let hello = null;
    const pending = new Map();
    const slotWaiters = [];
    const inflight = (ws) => [...pending.values()].filter((entry) => entry.ws === ws).length;
    async function acquireSlot(ws) {
        while (inflight(ws) >= BACKEND_WS_MAX_PARALLEL && ws.readyState === WebSocket.OPEN) {
            await new Promise((resolve) => slotWaiters.push(resolve));
        }
    }
    function release(id) {
        pending.delete(id);
        for (const wake of slotWaiters.splice(0)) wake();
    }

    const enabled = () => typeof WebSocket !== "undefined"
        && localStorage.getItem("backend_ws") !== "false"
        && !window.pywebview;
    const baseOf = (backendUrl) => {
        try {
            return new URL(backendUrl || window.location.href).origin;
        } catch (e) {
            return null;
        }
    };
    const socketUrl = (base) => {
        const url = new URL(BACKEND_WS_PATH, base);
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        return url.href;
    };
    async function helloHeaders() {
        let headers = {};
        try {
            headers = await getHeaders();
        } catch (e) {
            console.debug("backend ws: no login headers", e);
        }
        try {
            const user = JSON.parse(localStorage.getItem("g4f_user") || "{}").username;
            if (user && !headers["x-user"]) headers["x-user"] = user;
        } catch (e) { /* ignore a broken g4f_user */ }
        return headers;
    }
    // retryable: the server closed with 4000 (request budget spent) only
    // once idle, so requests it has not answered never ran there.
    function failAll(ws, message, retryable = false) {
        for (const entry of [...pending.values()]) {
            if (entry.ws !== ws) continue;
            const error = new TypeError(message);
            if (retryable && !entry.started) error.retry = true;
            entry.fail(error);
        }
    }
    // Stop sending new requests on the current socket (the server asked us
    // to reconnect); requests still streaming on it finish there.
    function retire() {
        const ws = socket;
        socket = null;
        hello = null;
        if (ws && ![...pending.values()].some((entry) => entry.ws === ws)) ws.close();
        return ws;
    }
    function onMessage(event) {
        let message;
        try {
            message = JSON.parse(event.data);
        } catch (e) {
            return;
        }
        if (message.type === "hello") {
            hello = message;
            window.dispatchEvent(new CustomEvent("g4f:backend-hello", { detail: message }));
            return;
        }
        const entry = pending.get(message.id);
        if (entry) entry.handle(message);
    }
    function connect(base) {
        if (socket && socketBase === base && socket.readyState === WebSocket.OPEN && hello) {
            return Promise.resolve(socket);
        }
        if (connecting && socketBase === base) return connecting;
        if (Date.now() < failedUntil && socketBase === base) return Promise.resolve(null);
        retire();
        socketBase = base;
        connecting = (async () => {
            const headers = await helloHeaders();
            return await new Promise((resolve) => {
                let ws;
                try {
                    ws = new WebSocket(socketUrl(base));
                } catch (e) {
                    resolve(null);
                    return;
                }
                const timer = setTimeout(() => ws.close(), 10000);
                const settle = (value) => {
                    clearTimeout(timer);
                    resolve(value);
                };
                ws.onopen = () => ws.send(JSON.stringify({ type: "hello", headers }));
                ws.onmessage = (event) => {
                    if (!hello) {
                        let message = null;
                        try { message = JSON.parse(event.data); } catch (e) { /* not json */ }
                        if (message?.type !== "hello") {
                            console.warn("backend ws refused:", message?.message || event.data);
                            ws.close();
                            return;
                        }
                        socket = ws;
                        ws.onmessage = onMessage;
                        onMessage(event);
                        settle(ws);
                    }
                };
                let opened = false;
                const prevOnMessage = ws.onmessage;
                ws.onmessage = (event) => {
                    prevOnMessage(event);
                    if (socket === ws) opened = true;
                };
                ws.onclose = (event) => {
                    if (socket === ws) {
                        socket = null;
                        hello = null;
                    }
                    failAll(ws, "Backend WebSocket closed", event.code === 4000);
                    // A socket that never answered the hello: no route on
                    // this server (or refused); use HTTP for a while.
                    if (!opened) failedUntil = Date.now() + BACKEND_WS_RETRY_MS;
                    settle(null);
                };
            });
        })().finally(() => { connecting = null; });
        return connecting;
    }
    async function encodeBody(url, options) {
        const body = options.body;
        if (body === undefined || body === null) return { headers: {} };
        if (typeof body === "string") return { body, headers: {} };
        // FormData, Blob, URLSearchParams, buffers: let Request serialize it
        // (with the multipart boundary in its content-type).
        const request = new Request(url, { method: options.method || "POST", body });
        const bytes = new Uint8Array(await request.arrayBuffer());
        let binary = "";
        for (let i = 0; i < bytes.length; i += 0x8000) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        const headers = {};
        const type = request.headers.get("content-type");
        if (type) headers["content-type"] = type;
        return { body_b64: btoa(binary), headers };
    }
    // Resolves to a Response, or to null when the request should go over HTTP.
    async function request(url, options = {}) {
        try {
            return await requestOnce(url, options);
        } catch (error) {
            if (!error?.retry) throw error;
            retire();
            return await requestOnce(url, options);
        }
    }
    async function requestOnce(url, options) {
        if (!enabled()) return null;
        let target;
        try {
            target = new URL(url, window.location.href);
        } catch (e) {
            return null;
        }
        const base = baseOf(framework.backendUrl);
        if (!base || target.origin !== base
            || (!target.pathname.startsWith("/backend-api/")
                && !BACKEND_WS_EXTRA_PATHS.has(target.pathname))
            || target.pathname === BACKEND_WS_PATH) {
            return null;
        }
        const ws = await connect(base);
        if (!ws) return null;
        await acquireSlot(ws);
        if (ws.readyState !== WebSocket.OPEN) return null;
        const encoded = await encodeBody(target.href, options);
        const headers = { ...encoded.headers };
        for (const [key, value] of new Headers(options.headers || {})) headers[key] = value;
        const id = String(++seq);
        const signal = options.signal;
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        return await new Promise((resolve, reject) => {
            let controller = null;
            let started = false;
            const encoder = new TextEncoder();
            const stream = new ReadableStream({
                start(c) { controller = c; },
                cancel() {
                    release(id);
                    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "cancel", id }));
                },
            });
            const entry = {
                ws,
                get started() { return started; },
                handle(message) {
                    if (message.type === "response") {
                        started = true;
                        const status = message.status;
                        const noBody = [204, 205, 304].includes(status) || status < 200;
                        resolve(new Response(noBody ? null : stream, {
                            status: status < 200 ? 502 : status,
                            headers: message.headers || {},
                        }));
                    } else if (message.type === "data") {
                        const chunk = "data" in message
                            ? encoder.encode(message.data)
                            : Uint8Array.from(atob(message.data_b64), (c) => c.charCodeAt(0));
                        try { controller.enqueue(chunk); } catch (e) { /* stream cancelled */ }
                    } else if (message.type === "end") {
                        release(id);
                        if (ws !== socket && ![...pending.values()].some((e) => e.ws === ws)) ws.close();
                        try { controller.close(); } catch (e) { /* already closed */ }
                    } else if (message.type === "error") {
                        const error = new Error(message.message || "Backend WebSocket request failed");
                        // The request never ran; a new socket may take it.
                        if (message.retry && !started) error.retry = true;
                        entry.fail(error);
                    }
                },
                fail(error) {
                    release(id);
                    // A retired socket closes once its last request is done.
                    if (ws !== socket && ![...pending.values()].some((e) => e.ws === ws)) ws.close();
                    if (started) {
                        try { controller.error(error); } catch (e) { /* already closed */ }
                    } else {
                        reject(error);
                    }
                },
            };
            pending.set(id, entry);
            if (signal) {
                signal.addEventListener("abort", () => {
                    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "cancel", id }));
                    entry.fail(new DOMException("Aborted", "AbortError"));
                }, { once: true });
            }
            const { body_b64, body } = encoded;
            ws.send(JSON.stringify({
                type: "request", id,
                method: (options.method || "GET").toUpperCase(),
                path: target.pathname + target.search,
                headers,
                ...(body_b64 !== undefined ? { body_b64 } : body !== undefined ? { body } : {}),
            }));
        });
    }
    // Send new login headers on the open socket (after login or logout).
    async function refresh() {
        if (socket && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "hello", headers: await helloHeaders() }));
        }
    }
    window.addEventListener("storage", (event) => {
        if (["g4f_session", "user", "g4f_user"].includes(event.key)) refresh();
    });
    return {
        request,
        refresh,
        enabled,
        // True when requests to backendUrl go over an open socket.
        isOpen: (backendUrl) => !!(socket && hello && socket.readyState === WebSocket.OPEN
            && socketBase === baseOf(backendUrl ?? framework.backendUrl)),
        connect: () => enabled() ? connect(baseOf(framework.backendUrl)) : Promise.resolve(null),
        get version() { return hello?.version || null; },
        close() { if (socket) socket.close(); },
    };
})();
// fetch() for backend-api URLs: over the WebSocket when it is up, else HTTP
// (with fallbackFetch, e.g. the chat's streaming Web Worker).
async function backendFetch(url, options = {}, fallbackFetch = fetch) {
    try {
        const response = await backendSocket.request(url, options);
        if (response) return response;
    } catch (error) {
        if (error?.name === "AbortError") throw error;
        // The socket failed before any response arrived (refused, dropped,
        // spent): send the request as a normal HTTP request instead. Credits
        // and rate limits are charged per request on either path, so a
        // request is only billed where it actually runs. Once a response
        // has started, errors surface through its body stream instead.
        console.debug("backend ws: falling back to HTTP", error);
    }
    return fallbackFetch(url, options);
}
framework.backendSocket = backendSocket;
framework.backendFetch = backendFetch;
framework.getHeaders = getHeaders;
framework.getPublicKey = getPublicKey;
framework.nl2br = nl2br;
framework.sanitizedConfig = sanitizedConfig;
framework.errors = window.ErrorTracker || null;

function openDB() {
  return new Promise((resolve, reject) => {
    let request;
    try {
        request = indexedDB.open(DB_NAME, VERSION);
    } catch (e) {
        console.error("IndexedDB open failed:", e);
        reject(e);
        return;
    }
    request.onerror = () => {
        console.error("IndexedDB open error:", request.error);
        reject(request.error);
    };
    request.onsuccess = () => resolve(request.result);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
  });
}

function withStore(mode) {
  return openDB().then(db => {
    const tx = db.transaction(STORE_NAME, mode);
    return {
      store: tx.objectStore(STORE_NAME),
      done: new Promise((res, rej) => {
        tx.oncomplete = () => res();
        tx.onerror = () => {
            console.error("IndexedDB transaction error:", tx.error);
            rej(tx.error);
        };
      }),
    };
  }).catch(e => {
      console.error("IndexedDB withStore failed:", e);
      throw e;
  });
}

// Get one conversation by id
async function get_conversation(id) {
    // A private chat lives in memory only and has no id. Other chats can be
    // starred, renamed or imported while it is open.
    if (window.privateChat && (!id || id === window.conversation_id)) {
        return window.privateConversation;
    }
    if (!id) {
        return null;
    }
    try {
        const { store } = await withStore('readonly');
        return new Promise((resolve, reject) => {
            const request = store.get(id);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => {
                console.error("IndexedDB get failed:", request.error);
                reject(request.error);
            };
        });
    } catch (e) {
        add_error(`get_conversation failed for id "${id}": ${e}`, e);
        return null;
    }
}

// Save conversation (insert or update)
async function save_conversation(conv) {
    if (conv && window.privateChat && (!conv.id || conv.id === window.conversation_id)) {
        window.privateConversation = conv;
        return true;
    }
    if (!conv || !conv.id) {
        return false;
    }
    try {
        const { store, done } = await withStore('readwrite');
        store.put(conv);
        return done;
    } catch (e) {
        add_error(`save_conversation failed for id "${conv.id}": ${e}`, e);
        return false;
    }
}

// List all conversations
async function list_conversations() {
  try {
    const { store } = await withStore('readonly');
    return new Promise((resolve, reject) => {
        const conversations = [];
        const recent = Date.now() - 24 * 60 * 60 * 1000;
        const request = store.openCursor();

        request.onsuccess = event => {
            const cursor = event.target.result;
            if (cursor) {
                const conversation = cursor.value;
                // A sidebar refresh or export must never delete stored history.
                // A first attachment can arrive before a title, and a greeting
                // or imported assistant reply can be the only message.
                const hasMessages = Array.isArray(conversation.items) && conversation.items.length > 0;
                const recentDraft = (conversation.title || conversation.new_title) && conversation.added > recent;
                if (hasMessages || recentDraft) {
                    conversations.push(conversation);
                }
                cursor.continue();
            } else {
                resolve(conversations);
            }
        };

        request.onerror = () => {
            console.error("IndexedDB list cursor error:", request.error);
            reject(request.error);
        };
    });
  } catch (e) {
      console.error("IndexedDB not available:", e);
      add_error(`list_conversations failed: ${e}`, e);
      return [];
  }
}

const delete_conversation = async (id) => {
    if (!id) {
        return false;
    }
    try {
        const { store, done } = await withStore('readwrite');
        store.delete(id);
        if (window.deleteSecretConversation) {
            window.deleteSecretConversation(id);
        }
        return done;
    } catch (e) {
        add_error(`delete_conversation failed for id "${id}": ${e}`, e);
        return false;
    }
};

function chunkArray(array, chunkSize) {
    return Array.from(
        { length: Math.ceil(array.length / chunkSize) },
        (_, index) => array.slice(index * chunkSize, index * chunkSize + chunkSize)
    );
}

if (isG4fHost) {
    if (window.self === window.top) {
        const onLoaded = () => {
            if (!document.body.classList.contains("noads")) {
                includeAdsense().catch(e => add_error(`Adsense load failed:`, e));
            }
        }
        if (document.readyState === "loading") {
            document.addEventListener("DOMContentLoaded", onLoaded);
        } else {
            setTimeout(onLoaded, 10);
        }
    }
}

// Expose module-style exports as window globals (classic script — loaded
// directly by the pages instead of through the v2.js addon loader).
Object.assign(window, {
    framework,
    get_conversation,
    save_conversation,
    list_conversations,
    delete_conversation,
    chunkArray,
    add_error,
    getHeaders,
    escapeHtml,
    deleteTranslations: framework.deleteTranslations,
    deleteAllTranslations: framework.deleteAllTranslations,
    storeGlobalTranslations,
    getSelectedLanguage: framework.getSelectedLanguage,
    setSelectedLanguage: framework.setSelectedLanguage,
});

// Live bindings for the log panel: getters so window.logStorage /
// window.logContent always reflect the current elements instead of the
// null captured at head-parse time.
Object.defineProperties(window, {
    logStorage: { get: () => logStorage, configurable: true },
    logContent: { get: () => logContent, configurable: true },
});