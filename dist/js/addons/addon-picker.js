/* ================================================================== *
 * Addon: Provider & Model Picker
 *
 * Full-screen modal panel for browsing all providers and models with
 * tag filters, model-name search, quick-select, and easy copy of the
 * provider base URL and model id.
 *
 * Uses: dom:read, dom:write, net:fetch, ui:notify
 * ================================================================== */

const apiExport = {};

(function () {
    'use strict';

    // ------------------------------------------------------------------
    // Tag metadata (mirrors model.js modelTags + provider tags)
    // ------------------------------------------------------------------
    const PICKER_TAG_META = {
        image: { icon: "🎨", label: "Image" },
        "image-edit": { icon: "🎨", label: "Image Edit" },
        vision: { icon: "👓", label: "Vision" },
        audio: { icon: "🎧", label: "Audio" },
        video: { icon: "🎥", label: "Video" },
        paid_only: { icon: "💰", label: "Paid" },
        free: { icon: "🆓", label: "Free" },
        tools: { icon: "🧰", label: "Tools" },
    };
    const TAG_KEYS = Object.keys(PICKER_TAG_META);

    // ------------------------------------------------------------------
    // CSS (injected once on load, removed on unload)
    // ------------------------------------------------------------------
    const CSS_ID = 'addon-picker-css';
    const CSS = `
.picker-overlay {
    position: fixed;
    inset: 0;
    z-index: 1500;
    background: rgba(0, 0, 0, 0.55);
    backdrop-filter: blur(4px);
    -webkit-backdrop-filter: blur(4px);
    opacity: 0;
    transition: opacity var(--transition-speed, 0.2s) ease;
    pointer-events: none;
}
.picker-overlay:not(.hidden) {
    opacity: 1;
    pointer-events: auto;
}
.picker-panel {
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%) scale(0.96);
    width: min(960px, 94vw);
    max-height: min(680px, 88vh);
    background: var(--blur-bg, #16101b80);
    border: 1px solid var(--blur-border, #8471904d);
    border-radius: var(--border-radius-2, 16px);
    box-shadow: 0 24px 80px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 90, 31, 0.08);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    z-index: 1501;
    opacity: 0;
    transition: opacity var(--transition-speed, 0.2s) ease, transform var(--transition-speed, 0.2s) ease;
    pointer-events: none;
}
.picker-panel:not(.hidden) {
    opacity: 1;
    transform: translate(-50%, -50%) scale(1);
    pointer-events: auto;
}
.picker-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 14px 18px;
    border-bottom: 1px solid var(--blur-border, #8471904d);
    gap: 12px;
}
.picker-header h2 {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    color: var(--colour-3, #ededef);
    display: flex;
    align-items: center;
    gap: 10px;
}
.picker-header h2 i {
    color: var(--accent, #ff5a1f);
}
.picker-header-actions {
    display: flex;
    gap: 6px;
}
.picker-icon-btn {
    width: 32px;
    height: 32px;
    border-radius: var(--border-radius-1, 10px);
    border: 1px solid var(--blur-border, #8471904d);
    background: transparent;
    color: var(--colour-3, #ededef);
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: background var(--transition-speed, 0.2s), color var(--transition-speed, 0.2s);
}
.picker-icon-btn:hover {
    background: var(--button-hover, rgba(255, 255, 255, 0.06));
    color: var(--accent-hover, #ff7340);
}
.picker-icon-btn.spinning i {
    animation: picker-spin 0.9s linear infinite;
}
@keyframes picker-spin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
}
.picker-show-hidden {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 32px;
    padding: 0 12px;
    border-radius: var(--border-radius-1, 10px);
    border: 1px solid var(--blur-border, #8471904d);
    background: transparent;
    color: var(--colour-3, #ededef);
    cursor: pointer;
    font-size: 12px;
    transition: background var(--transition-speed, 0.2s), color var(--transition-speed, 0.2s), border-color var(--transition-speed, 0.2s);
}
.picker-show-hidden:hover {
    background: var(--button-hover, rgba(255, 255, 255, 0.06));
    color: var(--accent-hover, #ff7340);
}
.picker-show-hidden.active {
    background: var(--accent, #ff5a1f);
    color: #fff;
    border-color: var(--accent, #ff5a1f);
}
.picker-show-hidden i {
    font-size: 12px;
}
.picker-search-row {
    padding: 12px 18px 6px;
}
.picker-search-box {
    position: relative;
    display: flex;
    align-items: center;
    background: var(--input-bg, #1b1b1e);
    border: 1px solid var(--blur-border, #8471904d);
    border-radius: var(--border-radius-1, 10px);
    padding: 0 12px;
    transition: border-color var(--transition-speed, 0.2s), box-shadow var(--transition-speed, 0.2s);
}
.picker-search-box:focus-within {
    border-color: var(--accent, #ff5a1f);
    box-shadow: 0 0 0 3px var(--accent-glow, rgba(255, 90, 31, 0.25));
}
.picker-search-box > i {
    color: var(--colour-4, #f0f0f0);
    opacity: 0.6;
    font-size: 13px;
}
.picker-search-box input {
    flex: 1;
    background: transparent;
    border: none;
    outline: none;
    color: var(--colour-3, #ededef);
    font-size: 14px;
    padding: 10px 10px;
}
.picker-search-box input::placeholder {
    color: var(--colour-4, #f0f0f0);
    opacity: 0.45;
}
.picker-clear-btn {
    background: transparent;
    border: none;
    color: var(--colour-4, #f0f0f0);
    opacity: 0.6;
    cursor: pointer;
    padding: 4px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
}
.picker-clear-btn:hover {
    opacity: 1;
    color: var(--accent-hover, #ff7340);
}
.picker-tags-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 6px 18px 10px;
}
.picker-tag {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid var(--blur-border, #8471904d);
    background: transparent;
    color: var(--colour-3, #ededef);
    font-size: 12px;
    cursor: pointer;
    transition: background var(--transition-speed, 0.2s), border-color var(--transition-speed, 0.2s), color var(--transition-speed, 0.2s);
}
.picker-tag:hover {
    background: var(--button-hover, rgba(255, 255, 255, 0.06));
    border-color: var(--accent, #ff5a1f);
}
.picker-tag.active {
    background: var(--accent, #ff5a1f);
    border-color: var(--accent, #ff5a1f);
    color: #fff;
}
.picker-tag .picker-tag-count {
    font-size: 10px;
    opacity: 0.7;
    padding: 1px 6px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.12);
}
.picker-tag.active .picker-tag-count {
    background: rgba(255, 255, 255, 0.25);
}
.picker-body {
    flex: 1;
    display: grid;
    grid-template-columns: 240px 1fr;
    gap: 0;
    overflow: hidden;
    min-height: 0;
}
.picker-providers,
.picker-models {
    overflow-y: auto;
    padding: 10px 12px;
}
.picker-providers {
    border-right: 1px solid var(--blur-border, #8471904d);
    background: rgba(0, 0, 0, 0.18);
}
.picker-section-title {
    margin: 0 0 8px;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    opacity: 0.6;
    color: var(--colour-3, #ededef);
    display: flex;
    align-items: center;
    gap: 6px;
}
.picker-section-title i {
    color: var(--accent, #ff5a1f);
}
.picker-count {
    margin-left: auto;
    font-size: 11px;
    padding: 1px 8px;
    border-radius: 999px;
    background: var(--accent, #ff5a1f);
    color: #fff;
    opacity: 0.9;
}
.picker-providers-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
}
.picker-provider {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border-radius: var(--border-radius-1, 10px);
    cursor: pointer;
    border: 1px solid transparent;
    transition: background var(--transition-speed, 0.2s), border-color var(--transition-speed, 0.2s);
}
.picker-provider:hover {
    background: var(--button-hover, rgba(255, 255, 255, 0.06));
}
.picker-provider.active {
    background: var(--accent-glow, rgba(255, 90, 31, 0.25));
    border-color: var(--accent, #ff5a1f);
}
.picker-provider .picker-provider-label {
    flex: 1;
    font-size: 13px;
    color: var(--colour-3, #ededef);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.picker-provider .picker-provider-tags {
    font-size: 11px;
    opacity: 0.7;
}
.picker-provider .picker-provider-count {
    font-size: 10px;
    padding: 1px 7px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.1);
    color: var(--colour-3, #ededef);
}
.picker-provider .picker-provider-marker {
    font-size: 12px;
    flex-shrink: 0;
}
.picker-provider.picker-provider-dim {
    opacity: 0.5;
}
.picker-provider .picker-provider-dim-badge {
    font-size: 11px;
    flex-shrink: 0;
}
.picker-provider .picker-provider-toggle {
    appearance: none;
    border: 0;
    background: transparent;
    color: var(--colour-3, #ededef);
    cursor: pointer;
    padding: 2px 4px;
    border-radius: 6px;
    line-height: 1;
    flex-shrink: 0;
    font-size: 14px;
}
.picker-provider .picker-provider-toggle:hover {
    background: var(--button-hover, rgba(255, 255, 255, 0.1));
    color: var(--accent, #ff5a1f);
}
.picker-models-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
}
.picker-model-group {
    display: flex;
    flex-direction: column;
    gap: 4px;
}
.picker-model-group-label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    opacity: 0.5;
    color: var(--colour-3, #ededef);
    padding: 4px 6px;
    border-bottom: 1px solid var(--blur-border, #8471904d);
    margin-bottom: 2px;
}
.picker-model {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border-radius: var(--border-radius-1, 10px);
    border: 1px solid transparent;
    cursor: pointer;
    transition: background var(--transition-speed, 0.2s), border-color var(--transition-speed, 0.2s);
}
.picker-model:hover {
    background: var(--button-hover, rgba(255, 255, 255, 0.06));
}
.picker-model.active {
    background: var(--accent-glow, rgba(255, 90, 31, 0.18));
}
.picker-model.selected {
    border-color: var(--accent, #ff5a1f);
    background: var(--accent-glow, rgba(255, 90, 31, 0.25));
}
.picker-model-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
}
.picker-model-name {
    font-size: 13px;
    color: var(--colour-3, #ededef);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.picker-model-meta {
    font-size: 11px;
    opacity: 0.55;
    color: var(--colour-4, #f0f0f0);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.picker-model-tags {
    font-size: 13px;
    letter-spacing: 2px;
    opacity: 0.85;
}
.picker-model-actions {
    display: flex;
    gap: 4px;
    opacity: 0;
    transition: opacity var(--transition-speed, 0.2s);
}
.picker-model:hover .picker-model-actions,
.picker-model.active .picker-model-actions {
    opacity: 1;
}
.picker-model-action {
    width: 28px;
    height: 28px;
    border-radius: var(--border-radius-1, 10px);
    border: 1px solid var(--blur-border, #8471904d);
    background: transparent;
    color: var(--colour-3, #ededef);
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 12px;
    transition: background var(--transition-speed, 0.2s), color var(--transition-speed, 0.2s);
}
.picker-model-action:hover {
    background: var(--accent, #ff5a1f);
    color: #fff;
    border-color: var(--accent, #ff5a1f);
}
.picker-empty {
    padding: 24px;
    text-align: center;
    opacity: 0.5;
    color: var(--colour-3, #ededef);
    font-size: 13px;
}
.picker-footer {
    border-top: 1px solid var(--blur-border, #8471904d);
    padding: 12px 18px;
    background: rgba(0, 0, 0, 0.22);
}
.picker-detail {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: var(--colour-3, #ededef);
}
.picker-detail-empty {
    opacity: 0.5;
    font-style: italic;
}
.picker-detail-label {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    opacity: 0.55;
    margin-right: 2px;
}
.picker-detail-value {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    background: var(--input-bg, #1b1b1e);
    padding: 3px 8px;
    border-radius: 6px;
    border: 1px solid var(--blur-border, #8471904d);
    max-width: 320px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.picker-detail-copy {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 10px;
    border-radius: var(--border-radius-1, 10px);
    border: 1px solid var(--blur-border, #8471904d);
    background: transparent;
    color: var(--colour-3, #ededef);
    cursor: pointer;
    font-size: 11px;
    transition: background var(--transition-speed, 0.2s), color var(--transition-speed, 0.2s);
}
.picker-detail-copy:hover {
    background: var(--button-hover, rgba(255, 255, 255, 0.06));
    color: var(--accent-hover, #ff7340);
}
.picker-detail-copy.copied {
    color: #2ecc71;
    border-color: rgba(46, 204, 113, 0.4);
}
.picker-detail-quick {
    margin-left: auto;
    display: flex;
    gap: 6px;
}
.picker-detail-quick button {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 14px;
    border-radius: var(--border-radius-1, 10px);
    border: 1px solid var(--accent, #ff5a1f);
    background: var(--accent, #ff5a1f);
    color: #fff;
    cursor: pointer;
    font-size: 12px;
    font-weight: 600;
    transition: background var(--transition-speed, 0.2s);
}
.picker-detail-quick button:hover {
    background: var(--accent-hover, #ff7340);
    border-color: var(--accent-hover, #ff7340);
}
@media (max-width: 720px) {
    .picker-panel {
        width: 100vw;
        max-height: 100dvh;
        height: 100dvh;
        border-radius: 0;
        border: none;
    }
    .picker-body {
        grid-template-columns: 1fr;
        grid-template-rows: auto 1fr;
    }
    .picker-providers {
        border-right: none;
        border-bottom: 1px solid var(--blur-border, #8471904d);
        max-height: 160px;
    }
    .picker-detail-quick {
        margin-left: 0;
        width: 100%;
        margin-top: 6px;
    }
    .picker-detail-quick button {
        flex: 1;
        justify-content: center;
    }
}
`;

    function ensureCss() {
        if (document.getElementById(CSS_ID)) return;
        const style = document.createElement('style');
        style.id = CSS_ID;
        style.textContent = CSS;
        document.head.appendChild(style);
    }

    // ------------------------------------------------------------------
    // Picker state + element refs (resolved lazily so the addon can boot
    // before the v2.html markup is parsed)
    // ------------------------------------------------------------------
    const state = {
        providers: [],          // [{name, label, tags, baseUrl, backupUrl, models, type, isHidden, isDisabled, marker}]
        activeProvider: null,   // selected provider name (or "__all__")
        activeTags: new Set(),  // selected tag names
        searchTerm: '',
        selectedModel: null,    // {provider, model}
        loaded: false,
        showHidden: false,      // when true, show hidden/disabled providers
    };

    let el = null; // element refs cache

    function refs() {
        if (el) return el;
        el = {
            overlay: document.getElementById('picker-overlay'),
            panel: document.getElementById('picker-panel'),
            openBtn: document.getElementById('open_picker'),
            closeBtn: document.getElementById('picker_close'),
            refreshBtn: document.getElementById('picker_refresh'),
            showHiddenBtn: document.getElementById('picker_show_hidden'),
            searchInput: document.getElementById('picker_search'),
            clearBtn: document.getElementById('picker_clear'),
            tagsRow: document.getElementById('picker_tags'),
            providersList: document.getElementById('picker_providers'),
            modelsList: document.getElementById('picker_models'),
            countEl: document.getElementById('picker_count'),
            detailEl: document.getElementById('picker_detail'),
        };
        return el;
    }

    // ------------------------------------------------------------------
    // Helpers — reach shared globals exposed by other addons
    // ------------------------------------------------------------------
    function escapeHtml(s) {
        if (s == null) return '';
        return String(s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function notify(message, type = 'info', duration = 2000) {
        if (typeof window.showNotification === 'function') {
            window.showNotification(message, type, duration);
        } else if (window.ChatAddonHost && typeof window.ChatAddonHost.notify === 'function') {
            window.ChatAddonHost.notify(message, type, duration);
        }
    }

    async function copyText(text, btn) {
        if (!text) {
            notify('Nothing to copy', 'info');
            return;
        }
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(text);
            } else if (typeof window.fallback_clipboard === 'function') {
                window.fallback_clipboard(text);
            } else {
                throw new Error('No clipboard API');
            }
            if (btn) {
                const orig = btn.innerHTML;
                btn.classList.add('copied');
                btn.innerHTML = '<i class="fa-solid fa-check"></i> Copied';
                setTimeout(() => {
                    btn.classList.remove('copied');
                    btn.innerHTML = orig;
                }, 1200);
            } else {
                notify('Copied to clipboard', 'success');
            }
        } catch (e) {
            if (typeof window.fallback_clipboard === 'function') {
                window.fallback_clipboard(text);
                notify('Copied (fallback)', 'success');
            } else {
                console.error('Picker: clipboard failed', e);
                notify('Copy failed', 'error');
            }
        }
    }

    // ------------------------------------------------------------------
    // Open / close
    // ------------------------------------------------------------------
    function open() {
        const r = refs();
        r.overlay?.classList.remove('hidden');
        r.panel?.classList.remove('hidden');
        document.body.style.overflow = 'hidden';
        if (!state.loaded) {
            loadAll();
        }
        setTimeout(() => r.searchInput?.focus(), 50);
    }

    function close() {
        const r = refs();
        r.overlay?.classList.add('hidden');
        r.panel?.classList.add('hidden');
        document.body.style.overflow = '';
    }

    // ------------------------------------------------------------------
    // Data loading
    // ------------------------------------------------------------------

    // Read the enabled/disabled state of a provider from the settings
    // checkboxes (input.provider:not(:checked)) in the providers toggle list.
    function isProviderDisabled(providerName) {
        // Map provider name to the checkbox id pattern used in the UI.
        // Core providers use id="Provider{Name}" (capitalized first letter).
        // Live providers use id="ProviderLive{name}".
        // Custom servers use id="ProviderCustom{serverId}".
        // PA providers use id="ProviderPa{paId}".
        const candidates = [
            `Provider${providerName}`,
            `ProviderLive${providerName}`,
        ];
        for (const id of candidates) {
            const cb = document.getElementById(id);
            if (cb && cb.type === 'checkbox') {
                return !cb.checked;
            }
        }
        // Check by value attribute (custom servers use value="custom:{id}", pa uses "pa:{id}")
        const cbByValue = document.querySelector(`input.provider[type="checkbox"][value="${providerName}"]`);
        if (cbByValue) return !cbByValue.checked;
        // Live providers (and any provider without a settings checkbox) keep
        // their enabled state in appStorage under Provider{name}.
        if (typeof appStorage !== 'undefined') {
            const stored = appStorage.getItem(`Provider${providerName}`);
            if (stored === 'false') return true;
            if (stored === 'true') return false;
        }
        // Disabled providers remain selectable; keep their filtering state in data attributes.
        const opt = document.querySelector(`#provider option[value="${providerName}"]`);
        if (opt?.dataset.providerDisabled === 'true') return true;
        if (opt?.parentElement?.dataset.providersDisabled === 'true') return true;
        if (opt?.dataset.providerDisabled === 'false') return false;
        if (opt?.disabled) return true;
        return false;
    }

    // Toggle a provider directly from the picker. This mirrors the
    // settings checkbox handlers so the dropdown updates immediately.
    function findProviderCheckbox(providerName) {
        for (const id of [`Provider${providerName}`, `ProviderLive${providerName}`]) {
            const cb = document.getElementById(id);
            if (cb && cb.type === 'checkbox') return cb;
        }
        return document.querySelector(`input.provider[type="checkbox"][value="${providerName}"]`);
    }

    function setProviderEnabled(provider, enabled) {
        const name = provider.name;
        const checkbox = findProviderCheckbox(name);
        if (checkbox) {
            checkbox.checked = enabled;
            checkbox.dispatchEvent(new Event('change', { bubbles: true }));
        } else if (typeof appStorage !== 'undefined') {
            const key = name.startsWith('custom:')
                ? `enableCustomServer_${name.slice('custom:'.length)}`
                : `Provider${name}`;
            appStorage.setItem(key, enabled ? 'true' : 'false');
        }
        // Update the matching dropdown option(s) even when no settings
        // checkbox exists (live providers, PA providers).
        document.querySelectorAll('#provider option').forEach((opt) => {
            const matches = opt.value === name
                || opt.dataset.parent === name
                || (name.startsWith('custom:') && opt.dataset.serverId === name.slice('custom:'.length));
            if (matches) {
                opt.dataset.providerDisabled = String(!enabled);
                opt.removeAttribute('disabled');
            }
        });
        provider.isDisabled = !enabled;
    }

    async function loadModelsForProvider(provider) {
        if (provider.models.length > 0) return;
        try {
            if (provider.type === 'core') {
                provider.models = normalizeModels(await fetchCoreProviderModels(provider.name), provider.name);
            } else if (provider.type === 'live' || provider.type === 'custom') {
                provider.models = normalizeModels(
                    await fetchLiveProviderModels(provider.baseUrl || provider.backupUrl || provider.name),
                    provider.name
                );
            }
        } catch (e) {
            console.warn('Picker: failed to load models for', provider.name, e);
        }
    }

    async function toggleProvider(provider) {
        const enabled = !!provider.isDisabled;
        setProviderEnabled(provider, enabled);
        if (enabled) {
            await loadModelsForProvider(provider);
            const all = state.providers.find(p => p.name === '__all__');
            if (all && provider.models.length) {
                const seen = new Set(all.models.map(m => `${m.provider}:${m.id}`));
                for (const model of provider.models) {
                    const key = `${model.provider}:${model.id}`;
                    if (!seen.has(key)) all.models.push(model);
                }
            }
        } else if (state.activeProvider === provider.name) {
            state.activeProvider = '__all__';
        }
        renderProviders();
        renderTags();
        renderModels();
        notify(`${provider.label}: ${enabled ? 'enabled' : 'disabled'}`, 'success');
    }

    // Fetch with timeout and retry.
    // Returns { ok, status, data } or null on failure.
    const FETCH_TIMEOUT = 8000;   // 8s per attempt
    const FETCH_RETRIES = 0;      // 2 retries = 3 total attempts

    // ------------------------------------------------------------------
    // Persistent cache via the shared cache addon (addon-cache.js):
    // IndexedDB first, localStorage fallback. Replaces the legacy
    // picker-only IndexedDB database (g4f_picker_cache), which is
    // migrated once and then removed.
    // ------------------------------------------------------------------
    const MODEL_CACHE_TTL = 60 * 60 * 1000;       // 1 hour
    const PROVIDER_CACHE_TTL = 60 * 60 * 1000;    // 1 hour
    const CACHE_CONTAINER_TTL = 24 * 60 * 60 * 1000; // container outlives its entries

    const MODEL_CACHE_KEY = 'picker_models';
    const PROVIDER_CACHE_KEY = 'picker_providers';

    // Shared cache (IndexedDB with localStorage fallback).
    const sharedCache = () => window.cache;

    // One-time migration from the legacy picker-only IndexedDB database.
    (async () => {
        try {
            if (typeof indexedDB === 'undefined') return;
            const legacy = await new Promise((resolve) => {
                try {
                    const req = indexedDB.open('g4f_picker_cache', 1);
                    req.onsuccess = () => {
                        const db = req.result;
                        if (!db.objectStoreNames.contains('cache')) { resolve(null); return; }
                        const tx = db.transaction('cache', 'readonly');
                        const getModels = tx.objectStore('cache').get('models');
                        const getProviders = tx.objectStore('cache').get('providers');
                        tx.oncomplete = () => resolve({ models: getModels.result, providers: getProviders.result });
                        tx.onerror = () => resolve(null);
                    };
                    req.onerror = () => resolve(null);
                } catch (e) { resolve(null); }
            });
            if (legacy && (legacy.models || legacy.providers)) {
                if (legacy.models) await sharedCache()?.set(MODEL_CACHE_KEY, legacy.models, CACHE_CONTAINER_TTL);
                const legacyProviders = legacy.providers?.data || legacy.providers;
                if (legacyProviders && Array.isArray(legacyProviders.models)) {
                    await sharedCache()?.set(PROVIDER_CACHE_KEY, legacyProviders, PROVIDER_CACHE_TTL);
                }
            }
            if (legacy) indexedDB.deleteDatabase('g4f_picker_cache');
        } catch (e) { /* migration is best-effort */ }
    })();

    // In-memory model cache (hot path, synchronous reads).
    // Hydrated from the shared cache on init; writes go to both.
    const modelCache = new Map(); // url -> { data, expires }
    let modelCacheHydrated = false;

    // Restore persisted model cache from the shared cache into memory (async, fire-and-forget)
    (async () => {
        try {
            const saved = await sharedCache()?.get(MODEL_CACHE_KEY);
            if (saved && typeof saved === 'object') {
                // Keep expired entries too — they serve as stale fallback
                // when fetches fail (fresh entries are preferred at read time).
                for (const [url, entry] of Object.entries(saved)) {
                    if (entry && entry.data !== undefined && entry.data !== null) {
                        modelCache.set(url, entry);
                    }
                }
            }
        } catch (e) { /* corrupt — start fresh */ }
        modelCacheHydrated = true;
    })();

    async function persistModelCache() {
        try {
            const obj = {};
            for (const [url, entry] of modelCache.entries()) {
                obj[url] = entry;
            }
            await sharedCache()?.set(MODEL_CACHE_KEY, obj, CACHE_CONTAINER_TTL);
        } catch (e) { /* keep in-memory only */ }
    }

    function getCachedModels(url, allowStale = false) {
        const entry = modelCache.get(url);
        if (entry && (allowStale || entry.expires > Date.now())) {
            return entry.data;
        }
        return null;
    }

    function setCachedModels(url, data) {
        modelCache.set(url, { data, expires: Date.now() + MODEL_CACHE_TTL });
        persistModelCache(); // fire-and-forget
    }

    async function clearModelCache() {
        modelCache.clear();
        try {
            await sharedCache()?.remove(MODEL_CACHE_KEY);
            await sharedCache()?.remove(PROVIDER_CACHE_KEY);
        } catch (e) {}
    }

    // Providers cache (the full "All Providers" entry) — via the shared
    // cache (IndexedDB with localStorage fallback).

    async function getCachedProviders() {
        try {
            const entry = await sharedCache()?.get(PROVIDER_CACHE_KEY);
            if (entry && Array.isArray(entry.models)) {
                return entry;
            }
        } catch (e) {}
        return null;
    }

    // One-time migration: remove legacy sessionStorage key that caused
    // QuotaExceededError. (The legacy 'picker_providers' localStorage key
    // is now owned by the shared cache and must not be removed.)
    // Fire-and-forget.
    (async () => {
        try {
            sessionStorage.removeItem('picker_model_cache');
        } catch (e) {}
    })();

    async function setCachedProviders(providers) {
        try {
            await sharedCache()?.set(PROVIDER_CACHE_KEY, providers, PROVIDER_CACHE_TTL);
        } catch (e) {}
    }

    async function fetchWithRetry(url, headers, label) {
        // Serve from cache when available and fresh
        const cached = getCachedModels(url);
        if (cached !== null) {
            return { ok: true, status: 200, data: cached };
        }
        for (let attempt = 0; attempt <= FETCH_RETRIES; attempt++) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
            try {
                const resp = await fetch(url, { headers, signal: controller.signal });
                clearTimeout(timer);
                if (resp.ok) {
                    const data = await resp.json();
                    setCachedModels(url, data);
                    return { ok: true, status: resp.status, data };
                }
                console.warn(`Picker: ${label} fetch failed (${resp.status}) on attempt ${attempt + 1}`);
                if (resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429) {
                    return { ok: false, status: resp.status, data: null }; // don't retry client errors
                }
            } catch (e) {
                clearTimeout(timer);
                if (e.name === 'AbortError') {
                    console.warn(`Picker: ${label} timed out on attempt ${attempt + 1}/${FETCH_RETRIES + 1}`);
                } else {
                    console.warn(`Picker: ${label} error on attempt ${attempt + 1}`, e);
                }
            }
        }
        // All attempts failed — serve a stale (expired) cached copy if one
        // exists, so the picker still shows the last known model list.
        const stale = getCachedModels(url, true);
        if (stale !== null) {
            console.warn(`Picker: ${label} fetch failed — serving stale cache`);
            return { ok: true, status: 200, data: stale };
        }
        return { ok: false, status: 0, data: null };
    }

    // Fetch models for a single provider via direct fetch.
    // Live providers:   https://g4f.space/api/{name}/models
    // Custom servers:   https://g4f.space/custom/{serverId}/models
    // Local client-side providers (webgpu/bonsai/bonsai2/chromeai) list their models client-side.
    const LOCAL_WEBGPU_PROVIDERS = {
        'webgpu': [
            { id: 'Llama-3.1-8B-Instruct-q4f32_1-MLC', label: 'Llama-3.1-8B-Instruct-q4f32_1-MLC · 6.0 GB', type: 'chat', default: true },
        ],
        'bonsai': [
            { id: '1.7b', label: 'Bonsai 1.7B (1-bit WebGPU)', type: 'chat', default: true },
        ],
        'bonsai2': [
            { id: '27b', label: 'Bonsai 2 27B (WebGPU)', type: 'chat', default: true },
        ],
        'diffusers': [
            { id: 'bonsai-image', label: 'Bonsai Image (WebGPU) · 3.9 GB', type: 'image', default: true },
            { id: 'dreamlite', label: 'DreamLite (WebGPU) · 3.6 GB', type: 'image' },
            { id: 'qwen-image-2.1-turbo', label: 'Qwen-Image 2.1 Turbo (WebGPU) · 9.3 GB', type: 'image' },
            { id: 'flux-3-klein', label: 'FLUX.3 Klein (WebGPU) · 13.1 GB', type: 'image' },
        ],
        'chromeai': [
            { id: 'gemini-nano', label: 'Gemini Nano (Chrome built-in)', type: 'chat', default: true },
        ],
    };

    async function fetchLiveProviderModels(providerName) {
        const localModels = LOCAL_WEBGPU_PROVIDERS[providerName];
        if (localModels) {
            return localModels;
        }
        try {
            let url;
            if (providerName.startsWith('https://') || providerName.startsWith('http://')) {
                url = `${providerName}/models`;
            } else if (providerName && providerName.startsWith('custom:')) {
                const serverId = providerName.slice('custom:'.length);
                url = `https://g4f.space/custom/${serverId}/models`;
            } else {
                url = `https://g4f.space/api/${providerName}/models`;
            }
            const result = await fetchWithRetry(url, {
                'Accept': 'application/json',
                ...typeof appStorage !== 'undefined' && appStorage.getItem('g4f_session') ? {'Authorization': `Bearer ${appStorage.getItem('g4f_session') || ''}`} : {},
            }, `models for ${providerName}`);
            return result.ok ? (result.data || []) : [];
        } catch (e) {
            console.warn(`Failed to fetch models for ${providerName} (backend unavailable?):`, e);
            return [];
        }
    }

    // Fetch models for a core provider via the backend API.
    // Core providers: {backendUrl}/backend-api/v2/models/{name}
    async function fetchCoreProviderModels(providerName) {
        try {
            const backendUrl = (window.framework && window.framework.backendUrl)
                || window.location.origin;
            const url = `${backendUrl}/backend-api/v2/models/${providerName}`;
            const headers = { 'Accept': 'application/json' };
            // Pass API key if the provider requires auth
            if (typeof window.get_api_key_by_provider === 'function') {
                const apiKey = window.get_api_key_by_provider(providerName);
                if (apiKey) headers['x-api-key'] = apiKey;
            }
            const result = await fetchWithRetry(url, headers, `core models for ${providerName}`);
            return result.ok ? (result.data || []) : [];
        } catch (e) {
            console.warn(`Failed to fetch core models for ${providerName} (backend unavailable?):`, e);
            return [];
        }
    }

    // Build a prefix emoji for a core provider based on its attributes.
    // Mirrors the logic in addon-providers-ui.js load_providers().
    function coreProviderMarker(provider) {
        if (provider.hf_space) return '🤗';
        if (provider.nodriver) return '🌐';
        if (!provider.nodriver && provider.auth) return '🔑';
        if (provider.live > 0) return '🟢';
        return '⭐';
    }

    async function loadProvidersState(allEntry) {
        state.providers.unshift(allEntry);
        state.loaded = true;
        state.activeProvider = '__all__';
        renderProviders();
        renderTags();
        renderModels();
    }

    async function loadAll() {
        const r = refs();
        if (!r.refreshBtn) return;
        r.refreshBtn.classList.add('spinning');
        state.providers = [];
        const cachedProviders = await getCachedProviders();
        if (cachedProviders && Array.isArray(cachedProviders.models)) {
            await loadProvidersState(cachedProviders);
        }
        const seen = new Set();

        // "All Providers" pseudo-entry — collects models from all visible providers
        const allEntry = {
            name: '__all__',
            label: 'All Providers',
            tags: '',
            baseUrl: '',
            backupUrl: '',
            models: [],
            type: 'all',
            isHidden: false,
            isDisabled: false,
            marker: '',
        };
        async function loadCoreProviders() {
            // ----------------------------------------------------------
            // 0. Core providers (from /backend-api/v2/providers)
            // ----------------------------------------------------------
            try {
                const backendUrl = (window.framework && window.framework.backendUrl)
                    || window.location.origin;
                const coreUrl = `${backendUrl}/backend-api/v2/providers`;
                const coreResult = await fetchWithRetry(coreUrl, { 'Accept': 'application/json' }, 'core providers');
                if (coreResult.ok && Array.isArray(coreResult.data)) {
                    const coreProviders = coreResult.data;
                    // Sort alphabetically by label, matching load_providers()
                    coreProviders.sort((a, b) => (a.label || '').localeCompare(b.label || ''));
                    for (const provider of coreProviders) {
                        const name = provider.name;
                        if (!name || name === 'default' || seen.has(name)) continue;
                        seen.add(name);
                        const isDisabled = isProviderDisabled(name);
                        const isHidden = !!provider.hf_space;
                        if (isHidden && !state.showHidden) continue;
                        // Build prefix emoji from provider attributes
                        const marker = coreProviderMarker(provider);
                        let models = isDisabled && !state.showHidden
                            ? []
                            : await fetchCoreProviderModels(name);
                        models = normalizeModels(models, name);
                        state.providers.push({
                            name,
                            label: provider.label || name,
                            tags: '',
                            baseUrl: `${backendUrl}/api/${name}`,
                            backupUrl: '',
                            models,
                            type: 'core',
                            isHidden: provider.hf_space,
                            isDisabled,
                            marker,
                        });
                        allEntry.models = allEntry.models.concat(models);
                    }
                }
            } catch (e) {
                console.warn('Picker: failed to load core providers', e);
            }
        }

        const providerConfigs = (typeof window.loadProviders === 'function')
            ? (await window.loadProviders())
            : {};

        async function loadLiveProviders() {
            // ----------------------------------------------------------
            // 1. Live providers (from window.loadProviders() / providers.json)
            // ----------------------------------------------------------

            // Bulk models index (used as a fallback / for non-live providers)
            let allModels = {};
            try {
                allModels = (typeof window.api === 'function') ? (await window.api('models') || {}) : {};
            } catch (e) {
                console.warn('Picker: failed to load models index', e);
            }

            for (const [name, config] of Object.entries(providerConfigs || {})) {
                if (seen.has(name)) continue;
                // Skip providers that require auth tokens the user hasn't set
                if (window.providerLocalStorage && window.providerLocalStorage[name]
                    && (typeof appStorage !== 'undefined')
                    && !appStorage.getItem(window.providerLocalStorage[name])) {
                    continue;
                }
                // CORS-proxy providers (Kilo) only on localhost
                if (config.localhostOnly && !['localhost', '127.0.0.1', '0.0.0.0'].includes(window.location.hostname)) continue;
                seen.add(name);
                const isHidden = !!config.is_hidden;
                const isDisabled = isProviderDisabled(name);
                if (isHidden && !state.showHidden) continue;
                // Live providers fetch models on-demand via api('models', providerName)
                let models = isDisabled && !state.showHidden
                    ? []
                    : await fetchLiveProviderModels(config.backupUrl || config.baseUrl || name);
                models = normalizeModels(models, name);
                state.providers.push({
                    name,
                    label: config.label || name,
                    tags: config.tags || '',
                    baseUrl: config.backupUrl ? '' : (config.baseUrl || ''),
                    backupUrl: config.backupUrl || '',
                    models,
                    type: 'live',
                    isHidden,
                    isDisabled,
                    marker: '🟢',
                });
                allEntry.models = allEntry.models.concat(models);
            }
        }

        async function loadCustomProviders() {
            // ----------------------------------------------------------
            // 2. Custom providers (local Custom + API custom servers)
            // ----------------------------------------------------------
            // 2a. Local Custom provider (configured via Custom-api_base)
            if ((typeof appStorage !== 'undefined') && appStorage.getItem('Custom-api_base')) {
                const customName = 'custom';
                if (!seen.has(customName)) {
                    seen.add(customName);
                    const baseUrl = appStorage.getItem('Custom-api_base') || '';
                    const isDisabled = isProviderDisabled(customName);
                    let models = [];
                    if (!isDisabled) {
                        models = await fetchLiveProviderModels(baseUrl);
                    }
                    models = normalizeModels(models, customName);
                    state.providers.push({
                        name: customName,
                        label: 'Custom Provider',
                        tags: '🔧',
                        baseUrl,
                        backupUrl: '',
                        models,
                        type: 'custom',
                        isHidden: false,
                        isDisabled,
                        marker: '🔧',
                    });
                    if (!isDisabled) allEntry.models = allEntry.models.concat(models);
                }
            }
            // 2b. Custom servers from the API (private + public merge)
            // Mirrors loadCustomProvidersFromAPI() in addon-init.js so the
            // picker works even when addon-init hasn't populated window.customServers.
            let customServers = window.customServers;
            if (!Array.isArray(customServers)) {
                try {
                    let privateData;
                    if (typeof appStorage !== 'undefined' && appStorage.getItem("g4f_session")) {
                        const privUrl = "https://g4f.space/custom/api/servers";
                        const privResp = await fetch(privUrl, {
                            headers: { 'Authorization': `Bearer ${appStorage.getItem("g4f_session") || ""}` }
                        });
                        if (privResp.status === 401) {
                            appStorage.removeItem("g4f_session");
                            framework.backendSocket?.refresh();
                        }
                        privateData = await privResp.json();
                    }
                    const publicUrl = "https://g4f.space/custom/api/servers/public";
                    const publicResult = await fetchWithRetry(publicUrl, { 'Accept': 'application/json' }, 'custom servers (public)');
                    let pubData = publicResult.ok && publicResult.data ? publicResult.data.servers : [];
                    if (!Array.isArray(pubData)) pubData = [];
                    if (privateData) {
                        const publicServerIds = new Set(pubData.map(s => s.id));
                        if (privateData.servers) {
                            pubData = pubData.concat(
                                privateData.servers.filter(s => !publicServerIds.has(s.id))
                            );
                        }
                    }
                    // Filter out servers that are already live in the dropdown
                    const liveServerIds = Object.values(providerConfigs || {}).map(p => p.id);
                    customServers = pubData.filter(s => !liveServerIds.includes(s.id));
                    window.customServers = customServers;
                } catch (e) {
                    console.warn('Picker: failed to load custom servers from API', e);
                    customServers = [];
                }
            }
            for (const server of customServers) {
                if (server.is_offline || server.is_ollama) continue;
                if (server.is_hidden && !state.showHidden) continue;
                const srvName = `custom:${server.id}`;
                if (seen.has(srvName)) continue;
                seen.add(srvName);
                let isEnabled = (typeof appStorage !== 'undefined')
                    && appStorage.getItem(`enableCustomServer_${server.id}`);
                if (isEnabled === null) {
                    isEnabled = !server.is_hidden && !server.is_ollama && !server.is_offline;
                } else {
                    isEnabled = isEnabled === "true";
                }
                const isHidden = !!server.is_hidden;
                const isDisabled = !isEnabled;
                if (isHidden && !state.showHidden) continue;
                let models = isDisabled
                    ? []
                    : await fetchLiveProviderModels(srvName);
                models = normalizeModels(models, srvName);
                if (models.length === 0 && !isDisabled) continue;
                const label = server.label || server.id;
                state.providers.push({
                    name: srvName,
                    label,
                    tags: '',
                    baseUrl: `https://g4f.space/custom/${server.id}`,
                    backupUrl: '',
                    models,
                    type: 'custom',
                    isHidden,
                    isDisabled,
                    marker: '🌐',
                });
                allEntry.models = allEntry.models.concat(models);
            }
        }

        async function loadPaProviders() {
            // ----------------------------------------------------------
            // 3. PA providers (from window._paProviders or /pa/providers)
            // ----------------------------------------------------------
            let paProviders = window._paProviders;
            if (!paProviders && typeof window.fetch === 'function') {
                try {
                    const backendUrl = (window.framework && window.framework.backendUrl)
                        || window.location.origin;
                    const paUrl = `${backendUrl}/pa/providers`;
                    const paResult = await fetchWithRetry(paUrl, { 'Accept': 'application/json' }, 'PA providers');
                    if (paResult.ok && Array.isArray(paResult.data)) {
                        paProviders = paResult.data;
                        window._paProviders = paProviders;
                    }
                } catch (e) {
                    console.warn('Picker: failed to fetch PA providers', e);
                }
            }
            if (Array.isArray(paProviders)) {
                const backendUrl = (window.framework && window.framework.backendUrl)
                    || window.location.origin;
                for (const p of paProviders) {
                    const paName = `pa:${p.id}`;
                    if (seen.has(paName)) continue;
                    seen.add(paName);
                    const isDisabled = isProviderDisabled(paName);
                    // PA models come from p.models directly (not the models API)
                    const models = normalizeModels(p.models || [], paName);
                    if (models.length === 0) continue;
                    state.providers.push({
                        name: paName,
                        label: p.label || p.id,
                        tags: '',
                        baseUrl: `${backendUrl}/api/pa:${p.id}`,
                        backupUrl: '',
                        models,
                        type: 'pa',
                        isHidden: false,
                        isDisabled,
                        marker: '🔌',
                    });
                    if (!isDisabled) allEntry.models = allEntry.models.concat(models);
                }
            }
        }
        try {
            let timmer = 0;
            const runner = setInterval(() => { ++timmer; console.log(`Loading providers for ${timmer} seconds...`); }, 1000);
            await Promise.all([
                loadCoreProviders().then(e => console.log('Loaded core providers in ', timmer, ' seconds', e)).catch(e => console.warn('Failed to load core providers (backend unavailable?)', e)),
                loadLiveProviders().then(e => console.log('Loaded live providers in ', timmer, ' seconds', e)).catch(e => console.warn('Failed to load live providers (backend unavailable?)', e)),
                loadCustomProviders().then(e => console.log('Loaded custom providers in ', timmer, ' seconds', e)).catch(e => console.warn('Failed to load custom providers (backend unavailable?)', e)),
                loadPaProviders().then(e => console.log('Loaded PA providers in ', timmer, ' seconds', e)).catch(e => console.warn('Failed to load PA providers (backend unavailable?)', e))
            ]);
            clearInterval(runner);

            await setCachedProviders(allEntry);
            // if (!cachedProviders || !Array.isArray(cachedProviders.models)) {
                await loadProvidersState(allEntry);
            // }
            console.log('Finished loading providers in ', timmer, ' seconds');
        } catch (e) {
            console.error('Picker: failed to load', e);
            notify('Picker: failed to load providers', 'error');
        } finally {
            r.refreshBtn?.classList.remove('spinning');
        }
    }

    function normalizeModels(modelList, providerName) {
        if (modelList.data) modelList = modelList.data;
        if (!Array.isArray(modelList)) return [];
        const out = [];
        for (const raw of modelList) {
            if (raw && raw.models && Array.isArray(raw.models)) {
                for (const sub of raw.models) {
                    out.push(normalizeModel(sub, providerName, raw.group));
                }
            } else {
                out.push(normalizeModel(raw, providerName));
            }
        }
        return out;
    }

    function normalizeModel(raw, providerName, group) {
        const model = raw && typeof raw === 'object' ? { ...raw } : { id: String(raw) };
        if (typeof window.convertModel === 'function' && model.id) {
            try { window.convertModel(model); } catch (e) {}
        }
        model.provider = providerName;
        if (group) model.group = group;
        if (!model.id) model.id = model.name || model.model_name || model.model || '';
        if (!model.label) model.label = model.id;
        return model;
    }

    // ------------------------------------------------------------------
    // Rendering
    // ------------------------------------------------------------------
    function renderProviders() {
        const r = refs();
        if (!r.providersList) return;
        r.providersList.innerHTML = '';
        // Hidden providers stay out of the list unless requested. Disabled
        // providers remain visible so they can be re-enabled in one click.
        // "__all__" is always shown.
        const visible = state.providers.filter(p => {
            if (p.name === '__all__') return true;
            return !p.isHidden || state.showHidden;
        });
        const sorted = [...visible].sort((a, b) => {
            if (a.name === '__all__') return -1;
            if (b.name === '__all__') return 1;
            return a.label.localeCompare(b.label);
        });
        if (sorted.length <= 1) {
            const empty = document.createElement('div');
            empty.className = 'picker-empty';
            empty.textContent = state.showHidden
                ? 'No providers loaded.'
                : 'No visible providers. Enable "Show hidden" to see hidden ones.';
            r.providersList.appendChild(empty);
            return;
        }
        for (const p of sorted) {
            const div = document.createElement('div');
            div.className = 'picker-provider';
            if (p.name === state.activeProvider) div.classList.add('active');
            if (p.isHidden || p.isDisabled) div.classList.add('picker-provider-dim');
            const count = p.models.length;
            const markerHtml = p.marker ? `<span class="picker-provider-marker">${p.marker}</span>` : '';
            const dimBadge = (p.isHidden || p.isDisabled)
                ? `<span class="picker-provider-dim-badge" title="${p.isHidden ? 'Hidden' : 'Disabled — still selectable'}">${p.isHidden ? '⚫ hidden' : '⛔ disabled'}</span>`
                : '';
            const toggleTitle = p.isDisabled ? 'Enable provider' : 'Disable provider';
            const toggleHtml = p.name === '__all__'
                ? ''
                : `<button class="picker-provider-toggle" type="button" title="${toggleTitle}" aria-label="${toggleTitle}" aria-pressed="${!p.isDisabled}"><i class="fa-solid ${p.isDisabled ? 'fa-toggle-off' : 'fa-toggle-on'}" aria-hidden="true"></i></button>`;
            div.innerHTML = `
                ${markerHtml}
                <span class="picker-provider-label">${escapeHtml(p.label)}</span>
                ${p.tags ? `<span class="picker-provider-tags">${escapeHtml(p.tags)}</span>` : ''}
                ${dimBadge}
                ${count ? `<span class="picker-provider-count">${count}</span>` : ''}
                ${toggleHtml}
            `;
            div.addEventListener('click', async () => {
                state.activeProvider = p.name;
                if (p.isDisabled) await loadModelsForProvider(p);
                renderProviders();
                renderTags();
                renderModels();
                // Disabled providers are selectable: load their models on
                // demand (skipped during initial load) so the click shows
                // models instead of an empty list.
                if (p.isDisabled && p.models.length === 0) {
                    await loadModelsForProvider(p);
                    if (state.activeProvider === p.name) {
                        renderProviders();
                        renderTags();
                        renderModels();
                    }
                }
            });
            div.querySelector('.picker-provider-toggle')?.addEventListener('click', (event) => {
                event.stopPropagation();
                toggleProvider(p);
            });
            r.providersList.appendChild(div);
        }
    }

    function collectTags() {
        const counts = {};
        const providers = state.activeProvider === '__all__'
            ? state.providers
            : state.providers.filter(p => p.name === state.activeProvider);
        for (const p of providers) {
            // Skip hidden/disabled providers in tag counts unless showHidden is on
            if (p.name !== '__all__' && (p.isHidden || p.isDisabled) && !state.showHidden) continue;
            for (const m of p.models) {
                for (const k of TAG_KEYS) {
                    if (m[k]) counts[k] = (counts[k] || 0) + 1;
                }
            }
        }
        return counts;
    }

    function renderTags() {
        const r = refs();
        if (!r.tagsRow) return;
        r.tagsRow.innerHTML = '';
        const counts = collectTags();
        const keys = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
        if (keys.length === 0) {
            r.tagsRow.innerHTML = '<span class="picker-detail-empty">No tags available</span>';
            return;
        }
        for (const k of keys) {
            const meta = PICKER_TAG_META[k] || { icon: "🏷️", label: k };
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'picker-tag';
            if (state.activeTags.has(k)) btn.classList.add('active');
            btn.innerHTML = `${meta.icon} <span>${escapeHtml(meta.label)}</span><span class="picker-tag-count">${counts[k]}</span>`;
            btn.addEventListener('click', () => {
                if (state.activeTags.has(k)) state.activeTags.delete(k);
                else state.activeTags.add(k);
                renderTags();
                renderModels();
            });
            r.tagsRow.appendChild(btn);
        }
    }

    function modelMatches(m) {
        if (state.searchTerm) {
            const haystack = (`${m.id || ''} ${m.label || ''} ${m.name || ''} ${m.provider || ''}`).replaceAll('.', '-').toLowerCase();
            if (!haystack.includes(state.searchTerm.replaceAll('.', '-').toLowerCase())) return false;
        }
        if (state.activeTags.size > 0) {
            for (const t of state.activeTags) {
                if (!m[t]) return false;
            }
        }
        return true;
    }

    function renderModels() {
        const r = refs();
        if (!r.modelsList) return;
        r.modelsList.innerHTML = '';
        const provider = state.providers.find(p => p.name === state.activeProvider);
        const models = provider ? provider.models : [];
        const filtered = models.filter(modelMatches);
        if (r.countEl) r.countEl.textContent = filtered.length;
        if (filtered.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'picker-empty';
            empty.textContent = 'No models match your search.';
            r.modelsList.appendChild(empty);
            return;
        }
        let groups;
        if (state.activeProvider === '__all__') {
            const byProv = {};
            for (const m of filtered) {
                if (m.provider === 'default') continue;
                // Skip models from hidden/disabled providers unless showHidden is on
                const prov = state.providers.find(p => p.name === m.provider);
                if (!prov || (prov.isHidden || prov.isDisabled) && !state.showHidden) continue;
                const key = prov.label || prov.name;
                if (!byProv[key]) byProv[key] = [];
                byProv[key].push(m);
            }
            groups = Object.entries(byProv).sort((a, b) => a[0].localeCompare(b[0]));
        } else {
            groups = [[provider.label, filtered]];
        }
        for (const [groupLabel, groupModels] of groups) {
            const groupEl = document.createElement('div');
            groupEl.className = 'picker-model-group';
            const labelEl = document.createElement('div');
            labelEl.className = 'picker-model-group-label';
            labelEl.textContent = `${groupLabel} (${groupModels.length})`;
            groupEl.appendChild(labelEl);
            for (const m of groupModels) {
                groupEl.appendChild(buildModelRow(m));
            }
            r.modelsList.appendChild(groupEl);
        }
    }

    function buildModelRow(m) {
        const row = document.createElement('div');
        row.className = 'picker-model';
        const isSelected = state.selectedModel
            && state.selectedModel.model.id === m.id
            && state.selectedModel.provider === m.provider;
        if (isSelected) row.classList.add('selected');
        const tagsHtml = window.getModelTags ? getModelTags(m) : "";
        const metaParts = [];
        if (m.provider) metaParts.push(m.provider);
        if (m.type && m.type !== 'chat') metaParts.push(m.type);
        if (m.cost_label) metaParts.push(m.cost_label);
        row.innerHTML = `
            <div class="picker-model-main">
                <div class="picker-model-name">${escapeHtml(window.cleanModelLabel ? window.cleanModelLabel(m.label || m.id) : (m.label || m.id))}</div>
                <div class="picker-model-meta">${escapeHtml(metaParts.join(' · '))}</div>
            </div>
            <div class="picker-model-tags">${tagsHtml}</div>
            <div class="picker-model-actions">
                <button class="picker-model-action" data-action="copy" title="Copy model id" aria-label="Copy model id">
                    <i class="fa-regular fa-copy"></i>
                </button>
                <button class="picker-model-action" data-action="select" title="Quick select" aria-label="Quick select model">
                    <i class="fa-solid fa-bolt"></i>
                </button>
            </div>
        `;
        row.addEventListener('click', (e) => {
            if (e.target.closest('.picker-model-action')) return;
            selectModel(m);
        });
        row.querySelector('[data-action="copy"]')?.addEventListener('click', (e) => {
            e.stopPropagation();
            copyText(m.id || m.label, e.currentTarget);
        });
        row.querySelector('[data-action="select"]')?.addEventListener('click', async (e) => {
            e.stopPropagation();
            await quickSelect(m);
        });
        return row;
    }

    function selectModel(m) {
        state.selectedModel = { provider: m.provider, model: m };
        renderModels();
        renderDetail();
    }

    function renderDetail() {
        const r = refs();
        if (!r.detailEl) return;
        if (!state.selectedModel) {
            r.detailEl.innerHTML = '<span class="picker-detail-empty">Select a model to see base URL &amp; quick actions</span>';
            return;
        }
        const { provider, model } = state.selectedModel;
        const provConfig = state.providers.find(p => p.name === provider);
        const baseUrl = provConfig?.baseUrl || provConfig?.backupUrl || '';
        const modelId = model.id || model.label;
        const typeLabel = provConfig
            ? `${provConfig.marker ? provConfig.marker + ' ' : ''}${provConfig.type}`
            : '';
        r.detailEl.innerHTML = `
            <span class="picker-detail-label">Provider</span>
            <span class="picker-detail-value" title="${escapeHtml(typeLabel)}">${escapeHtml(typeLabel || '—')}</span>
            <span class="picker-detail-label">Base URL</span>
            <span class="picker-detail-value" title="${escapeHtml(baseUrl)}">${escapeHtml(baseUrl || '—')}</span>
            <button class="picker-detail-copy" data-copy="baseurl" title="Copy base URL">
                <i class="fa-regular fa-copy"></i> Copy URL
            </button>
            <span class="picker-detail-label">Model</span>
            <span class="picker-detail-value" title="${escapeHtml(modelId)}">${escapeHtml(modelId)}</span>
            <button class="picker-detail-copy" data-copy="model" title="Copy model id">
                <i class="fa-regular fa-copy"></i> Copy Model
            </button>
            <div class="picker-detail-quick">
                <button data-action="quickselect" title="Use this model now">
                    <i class="fa-solid fa-bolt"></i> Quick Select
                </button>
            </div>
        `;
        r.detailEl.querySelector('[data-copy="baseurl"]')?.addEventListener('click', (e) => {
            copyText(baseUrl, e.currentTarget);
        });
        r.detailEl.querySelector('[data-copy="model"]')?.addEventListener('click', (e) => {
            copyText(modelId, e.currentTarget);
        });
        r.detailEl.querySelector('[data-action="quickselect"]')?.addEventListener('click', async () => {
            await quickSelect(state.selectedModel.model);
        });
    }

    async function quickSelect(m) {
        if (!m || !m.provider) return;
        const providerName = m.provider;
        const modelId = m.id || m.label;
        try {
            const providerSelect = document.getElementById('provider');
            const modelSelect = document.getElementById('model');
            if (providerSelect && providerName !== '__all__') {
                const provOption = providerSelect.querySelector(`option[value="${providerName}"]`);
                if (provOption) {
                    providerSelect.value = providerName;
                    providerSelect.dispatchEvent(new Event('change'));
                    // Wait for the model option to appear in the dropdown.
                    // loadClientModels()/refreshModels() replace modelSelect.innerHTML
                    // asynchronously, so a fixed timeout is unreliable. Poll instead.
                    const selected = await waitForModelOption(modelSelect, modelId, 10000);
                    if (selected) {
                        modelSelect.value = modelId;
                        modelSelect.dispatchEvent(new Event('change'));
                        notify(`Selected ${modelId} on ${providerName}`, 'success');
                        close(); // close the picker panel after successful selection
                    } else {
                        // Model not in the provider's list — notify the user
                        notify(`Provider set to ${providerName}; model ${modelId} not in list`, 'info');
                    }
                } else {
                    notify(`Provider ${providerName} not available in dropdown`, 'info');
                }
            }
            selectModel(m);
        } catch (e) {
            console.error('Picker: quick select failed', e);
            notify('Quick select failed', 'error');
        }
    }

    // Poll modelSelect until an option with the given value exists, or timeout.
    async function waitForModelOption(modelSelect, modelId, timeoutMs) {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
            const opt = modelSelect.querySelector(`option[value="${modelId}"]`);
            if (opt && !opt.disabled) return opt;
            // Also check if the dropdown is still loading ("Loading..." placeholder)
            const loading = modelSelect.querySelector('option[disabled][selected]');
            if (loading && /loading/i.test(loading.textContent || '')) {
                // still loading — keep waiting
            } else if (opt) {
                // option exists but disabled — still return it
                return opt;
            }
            await new Promise(r => setTimeout(r, 100));
        }
        return modelSelect.querySelector(`option[value="${modelId}"]`);
    }

    // ------------------------------------------------------------------
    // Auto-fallback: try next provider/model when a chat request fails
    // ------------------------------------------------------------------
    const fallback = {
        active: false,        // true while a fallback chain is in progress
        tried: new Set(),     // "provider/model" keys already attempted
        lastMessageId: null,  // message_id of the failed request
        retryCount: 0,        // safety cap on total retries per message
        autoStage: 0,         // next entry of AUTO_FALLBACK_STAGES to try
    };
    const MAX_FALLBACK_RETRIES = 10;
    // When an auto/default selection fails, try these in order, each once
    // per message: the backend server's own auto routing (the local g4f
    // server in the app, whose default pool includes KiloCode), the Kilo
    // Gateway's free auto model straight from the browser, then Chrome's
    // built-in model where the browser has one.
    const AUTO_FALLBACK_STAGES = ['backend', 'kilo', 'chromeai'];

    // True for the "Provider: Auto" and "Model: Default" selections, which
    // have no concrete provider/model pair to fall back to.
    function isAutoOrNoneSelection(providerName, modelId) {
        const provider = String(providerName || '').trim().toLowerCase();
        const model = String(modelId || '').trim().toLowerCase();
        return !provider
            || ['anyprovider', 'default', 'auto'].includes(provider)
            || !model
            || ['default', 'none', 'auto'].includes(model);
    }

    // Build an ordered list of candidate {provider, model} pairs from the
    // picker's loaded providers. Excludes disabled/hidden providers and
    // already-tried pairs. Returns [] if the picker hasn't loaded.
    function buildFallbackCandidates(failedProvider, failedModel) {
        if (!state.loaded || !state.providers.length) return [];
        const normalizedFailedModel = normalizeModelId(failedModel);
        const candidates = [];
        for (const prov of state.providers) {
            if (prov.name === '__all__' || prov.name === 'AnyProvider' || prov.name === 'default') continue;
            if (prov.isDisabled || prov.isHidden) continue;
            if (!prov.models || !prov.models.length) continue;
            for (const m of prov.models) {
                const normalizedModelId = normalizeModelId(m.id);
                if (normalizedModelId.startsWith(normalizedFailedModel)) {
                    const key = `${prov.name}/${m.id || m.label}`;
                    if (fallback.tried.has(key)) continue;
                    candidates.push({ provider: prov.name, model: m.id, key });
                }
            }
        }
        return candidates;
    }

    function normalizeModelId(modelId) {
        if (!modelId) return '';
        return String(modelId).split("/").pop().replaceAll(".", "-").trim().toLowerCase();
    }

    // Record that a provider/model pair was attempted (so we don't retry it).
    function markTried(providerName, modelId) {
        fallback.tried.add(`${providerName}/${modelId}`);
    }

    // Reset the fallback chain (called when a new user message starts).
    function resetFallback() {
        fallback.active = false;
        fallback.tried.clear();
        fallback.lastMessageId = null;
        fallback.retryCount = 0;
        fallback.autoStage = 0;
    }

    function isChromeAISupported() {
        const mod = window.G4FClient
            || (window.Client && window.ChromeAI && window);
        return !!(mod && mod.ChromeAI && mod.isSupported);
    }

    // Resolve the next usable auto-fallback stage into the arguments for
    // ask_gpt, or null when none is left. `failed` is the provider id of
    // the request that just failed, so a stage never retries itself.
    async function nextAutoFallback(failed) {
        while (fallback.autoStage < AUTO_FALLBACK_STAGES.length) {
            const stage = AUTO_FALLBACK_STAGES[fallback.autoStage++];
            try {
                if (stage === 'backend') {
                    // Without a client the failed request already went to
                    // the backend's auto routing.
                    if (!framework.backendUrl || !window.client || failed === 'AnyProvider') continue;
                    return { provider: 'AnyProvider', model: 'auto', route: { backend: true }, label: 'backend auto' };
                }
                if (stage === 'kilo') {
                    if (failed === 'kilo' || typeof window.createClient !== 'function') continue;
                    const client = await window.createClient('kilo', { fetchFn: window.fetchFn });
                    return { provider: 'kilo', model: client.defaultModel, route: { client, label: 'Kilo Gateway' }, label: `Kilo ${client.defaultModel}` };
                }
                if (stage === 'chromeai') {
                    if (failed === 'chromeai' || !isChromeAISupported()) continue;
                    const client = await window.createClient('chromeai', { fetchFn: window.fetchFn });
                    return { provider: 'chromeai', model: null, route: { client, label: 'Chrome AI' }, label: 'Chrome AI' };
                }
            } catch (e) {
                console.warn(`Picker: auto-fallback stage ${stage} unavailable`, e);
            }
        }
        return null;
    }

    // Called by ask_gpt's error handler. If there is a next candidate,
    // selects it in the dropdown and re-invokes ask_gpt. Returns true if
    // a retry was started, false if no candidates remain.
    async function tryNextProvider(messageId, messages, action, message) {
        // Reset retry count when the message_id changes (new user message)
        if (fallback.lastMessageId !== messageId) {
            fallback.tried.clear();
            fallback.retryCount = 0;
            fallback.autoStage = 0;
            fallback.lastMessageId = messageId;
        }
        const providerSelect = document.getElementById('provider');
        const modelSelect = document.getElementById('model');
        const failedProvider = providerSelect?.value;
        const failedModel = window.get_selected_model ? window.get_selected_model() : modelSelect?.value;

        // Auto/default selections do not name a concrete provider/model:
        // fall back through the auto stages instead, without changing the
        // user's selection.
        if (isAutoOrNoneSelection(failedProvider, failedModel)) {
            // The selection never changes, so this is always the provider
            // of the original request; later stages are each tried once.
            const next = await nextAutoFallback(window.client?.id || failedProvider);
            if (!next) {
                console.warn('Picker: auto-fallback stages exhausted, stopping');
                fallback.active = false;
                return false;
            }
            fallback.retryCount += 1;
            fallback.active = true;
            fallback.lastMessageId = messageId;
            console.info(`Picker: auto-fallback → ${next.label}`);
            notify(`Retrying with ${next.label}`, 'info');
            if (typeof window.ask_gpt === 'function') {
                window.ask_gpt(messageId, -1, false, next.provider, next.model, action, message, next.route);
            }
            return true;
        }

        if (!state.loaded) return false;
        // Safety cap to prevent infinite loops
        if (fallback.retryCount >= MAX_FALLBACK_RETRIES) {
            console.warn('Picker: fallback retry limit reached, stopping');
            fallback.active = false;
            return false;
        }
        // Reload the conversation to flush any partial responses from the failed provider/model
        await load_conversation(window.conversation_id);
        // Mark the just-failed provider/model as tried
        if (failedProvider && failedModel) {
            markTried(failedProvider, failedModel);
        }
        // A single pinned provider/model is the preferred fallback.
        const pinnedButtons = document.querySelectorAll('#pin_container button.pinned');
        let next = null;
        if (pinnedButtons.length === 1) {
            const { provider, model } = pinnedButtons[0].dataset;
            const key = `${provider}/${model}`;
            if (provider && model && !fallback.tried.has(key)) {
                next = { provider, model, key };
            }
        }
        if (!next) {
            // Build candidates starting AFTER the just-failed pair, so we
            // advance through the picker's list instead of jumping back to
            // the first (default) model.
            next = buildFallbackCandidates(failedProvider, failedModel)[0];
        }
        if (!next) {
            fallback.active = false;
            return false;
        }
        console.info(`Picker: auto-fallback → ${next.provider}/${next.model} (attempt ${fallback.retryCount + 1}/${MAX_FALLBACK_RETRIES})`);
        notify(`Retrying with ${next.provider}/${next.model}`, 'info');
        fallback.active = true;
        fallback.retryCount += 1;
        fallback.lastMessageId = messageId;
        // Select the next provider/model in the dropdown
        if (providerSelect) {
            const provOpt = providerSelect.querySelector(`option[value="${next.provider}"]`);
            if (provOpt) {
                providerSelect.value = next.provider;
                providerSelect.dispatchEvent(new Event('change'));
                await waitForModelOption(modelSelect, next.model, 10000);
            }
        }
        if (modelSelect) {
            const modelOpt = modelSelect.querySelector(`option[value="${next.model}"]`);
            if (modelOpt) {
                modelSelect.value = next.model;
                modelSelect.dispatchEvent(new Event('change'));
            }
        }
        // Re-invoke ask_gpt with the new provider/model
        if (typeof window.ask_gpt === 'function') {
            window.ask_gpt(messageId, -1, false, next.provider, next.model, action, message);
        }
        return true;
    }

    // ------------------------------------------------------------------
    // Event wiring
    // ------------------------------------------------------------------
    let wired = false;
    function wireEvents() {
        if (wired) return;
        const r = refs();
        r.openBtn?.addEventListener('click', open);
        r.closeBtn?.addEventListener('click', close);
        r.overlay?.addEventListener('click', close);
        r.refreshBtn?.addEventListener('click', async () => {
            state.loaded = false;
            await loadAll();
        });
        r.showHiddenBtn?.addEventListener('click', () => {
            state.showHidden = !state.showHidden;
            if (r.showHiddenBtn) {
                r.showHiddenBtn.classList.toggle('active', state.showHidden);
                r.showHiddenBtn.setAttribute('aria-pressed', String(state.showHidden));
            }
            renderProviders();
            renderTags();
            renderModels();
        });
        r.searchInput?.addEventListener('input', (e) => {
            state.searchTerm = e.target.value.toLowerCase().trim();
            if (r.clearBtn) r.clearBtn.classList.toggle('hidden', !state.searchTerm);
            renderModels();
        });
        r.clearBtn?.addEventListener('click', () => {
            if (r.searchInput) r.searchInput.value = '';
            state.searchTerm = '';
            r.clearBtn.classList.add('hidden');
            renderModels();
            r.searchInput?.focus();
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && r.panel && !r.panel.classList.contains('hidden')) {
                close();
            }
        });
        wired = true;
    }

    // ------------------------------------------------------------------
    // Register addon
    // ------------------------------------------------------------------
    ChatAddons.register({
        id: 'builtin:picker',
        name: 'Provider & Model Picker',
        version: '1.0.0',
        description: 'Browse all providers and models with tag filters, search, quick-select, and copy base URL/model id.',
        author: 'g4f',
        builtin: true,
        permissions: ['dom:read', 'dom:write', 'net:fetch', 'ui:notify'],

        load() {
            ensureCss();
            // The panel markup lives in v2.html. Wire events once the DOM
            // is ready; retry briefly if the page is still parsing.
            const mount = () => {
                const r = refs();
                if (!r.panel) {
                    // Markup not present (e.g. loaded on a non-v2 page) — nothing to do.
                    return;
                }
                wireEvents();
                console.info('[picker] loaded');
            };
            if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', mount, { once: true });
            } else {
                mount();
            }
        },

        unload() {
            const r = refs();
            r.openBtn?.removeEventListener('click', open);
            r.closeBtn?.removeEventListener('click', close);
            r.overlay?.removeEventListener('click', close);
            wired = false;
            clearModelCache();
            const css = document.getElementById(CSS_ID);
            if (css) css.remove();
            console.info('[picker] unloaded');
        },

        // Public API (also copied to window by v2.js)
        open,
        close,
        refresh: () => { state.loaded = false; clearModelCache(); return loadAll(); },
        tryNextProvider,
        resetFallback,
        isFallbackActive: () => fallback.active,
    });

    // Expose the real functions on the export container so v2.js
    // copies them to window.* (window.tryNextProvider, etc.)
    apiExport.picker = {
        open,
        close,
        refresh: () => { state.loaded = false; clearModelCache(); return loadAll(); },
        quickSelect
    };
    apiExport.tryNextProvider = tryNextProvider;
    apiExport.resetFallback = resetFallback;
    apiExport.isFallbackActive = () => fallback.active;
})();

export default apiExport;
