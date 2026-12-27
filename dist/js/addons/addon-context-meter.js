/* ================================================================== *
 * Addon: Context Meter (opt-in, hidden until enabled)
 *
 * Estimates how much of a context window the visible conversation
 * uses: per-role token estimates, the draft in the composer, the
 * system prompt, reading time and a usage bar against a selectable
 * window size. The composer already shows a per-draft count; this
 * is the whole-conversation view. Estimates only (same heuristic
 * as addon-settings: ~4 chars/token, wide glyphs ~1 token each) —
 * real tokenizers and provider limits differ, and no model or
 * price data is claimed. Everything is computed locally.
 * ================================================================== */

const CONTEXT_METER_ID = 'builtin:context-meter';
const STORAGE_KEY = 'g4f.contextMeter.v1';
export const CONTEXT_SIZES = [8000, 16000, 32000, 64000, 128000, 256000];
const DEFAULT_SIZE = 32000;

// ------------------------------------------------------------------
// Pure helpers (unit-tested in scripts/context-meter.test.mjs)
// ------------------------------------------------------------------

// Same estimate as addon-settings' estimate_tokens, kept in sync by
// test so the two counters never disagree wildly.
export function estimateTokens(text) {
    if (!text) return 0;
    const value = String(text);
    const wide = value.match(/[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/g)?.length || 0;
    const rest = value.length - wide;
    return Math.max(0, wide + Math.ceil(rest / 4));
}

export function countWords(text) {
    return String(text || '')
        .match(/[\p{L}\p{N}_][\p{L}\p{M}\p{N}_]*(?:['’][\p{L}\p{M}\p{N}_]+)*/gu)?.length || 0;
}

// messages: [{role, text}] -> totals + per-role breakdown.
export function analyzeMessages(messages) {
    const byRole = {};
    let tokens = 0, words = 0, chars = 0, longest = 0;
    const list = Array.isArray(messages) ? messages : [];
    for (const message of list) {
        const role = ['user', 'assistant', 'system'].includes(message?.role)
            ? message.role : 'other';
        const text = String(message?.text || '');
        const t = estimateTokens(text);
        tokens += t;
        words += countWords(text);
        chars += text.length;
        longest = Math.max(longest, t);
        byRole[role] = byRole[role] || { messages: 0, tokens: 0 };
        byRole[role].messages += 1;
        byRole[role].tokens += t;
    }
    return {
        messages: list.length,
        tokens, words, chars, longest,
        byRole,
        readingMinutes: words ? Math.max(1, Math.round(words / 200)) : 0,
    };
}

export function contextUsage(tokens, size) {
    const limit = CONTEXT_SIZES.includes(size) ? size : DEFAULT_SIZE;
    const used = Math.max(0, Number(tokens) || 0);
    const percent = Math.min(100, Math.round((used / limit) * 1000) / 10);
    return {
        limit,
        used,
        remaining: Math.max(0, limit - used),
        percent,
        level: percent >= 90 ? 'full' : percent >= 70 ? 'warn' : 'ok',
    };
}

export function formatCount(n) {
    const value = Math.max(0, Math.round(Number(n) || 0));
    return value >= 1000 ? `${(value / 1000).toFixed(value >= 10000 ? 0 : 1)}k` : String(value);
}

export function summaryText(stats, usage) {
    const roles = Object.entries(stats.byRole)
        .map(([role, r]) => `${role}: ${r.messages} msg, ~${formatCount(r.tokens)} tokens`)
        .join('; ');
    return `Conversation: ${stats.messages} messages, ~${formatCount(stats.tokens)} tokens ` +
        `(~${usage.percent}% of ${formatCount(usage.limit)}), ${stats.words} words` +
        (roles ? ` (${roles})` : '') + '. Estimate only.';
}

// ------------------------------------------------------------------
// State + panel
// ------------------------------------------------------------------
let size = DEFAULT_SIZE;
const els = {};
let open = false;
let observer = null;
let refreshTimer = null;

function loadSize() {
    try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
        if (CONTEXT_SIZES.includes(saved?.size)) size = saved.size;
    } catch (e) { /* default */ }
}

function saveSize() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ size })); }
    catch (e) { /* storage unavailable */ }
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

function ensureCss() {
    if (document.getElementById('context-meter-css')) return;
    const style = el('style');
    style.id = 'context-meter-css';
    style.textContent = `
#context-meter-panel{position:fixed;inset:auto 16px 16px auto;width:min(430px,calc(100vw - 24px));max-height:min(84vh,760px);overflow:auto;z-index:9500;background:var(--colour-1,#171717);color:var(--colour-3,#eee);border:1px solid var(--blur-border,#333);border-radius:18px;box-shadow:0 18px 60px rgba(0,0,0,.45);padding:18px;display:none;font:inherit}
#context-meter-panel.open{display:block}
#context-meter-panel h2{margin:0;font-size:18px}
#context-meter-panel .cm-head{display:flex;align-items:center;gap:10px}
#context-meter-panel .cm-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}
#context-meter-panel select{box-sizing:border-box;background:rgba(127,127,127,.12);color:inherit;border:1px solid var(--blur-border,#333);border-radius:10px;padding:9px 11px;font:inherit}
#context-meter-panel button{border:1px solid var(--blur-border,#333);background:rgba(127,127,127,.12);color:inherit;border-radius:999px;padding:7px 13px;cursor:pointer;font:inherit}
#context-meter-panel .cm-bar{height:12px;border-radius:999px;background:rgba(127,127,127,.2);overflow:hidden;margin:10px 0 6px}
#context-meter-panel .cm-fill{height:100%;background:#22c55e;transition:width .2s}
#context-meter-panel .cm-fill.warn{background:#eab308}
#context-meter-panel .cm-fill.full{background:#ef4444}
#context-meter-panel .cm-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:10px 0}
#context-meter-panel .cm-stat{background:rgba(127,127,127,.1);border-radius:12px;padding:10px;text-align:center}
#context-meter-panel .cm-stat b{display:block;font-size:18px}
#context-meter-panel .cm-note{font-size:12px;opacity:.7}
#context-meter-panel table{width:100%;border-collapse:collapse;font-size:13px}
#context-meter-panel td,#context-meter-panel th{padding:5px 4px;text-align:left;border-bottom:1px solid var(--blur-border,#333)}
@media (max-width:560px){#context-meter-panel{inset:auto 8px 8px 8px;width:auto}}`;
    document.head.append(style);
}

// Read the visible conversation: .message blocks carry the role as a
// child class (.user/.assistant) and text in .content_inner.
function collectMessages() {
    const messages = [];
    for (const node of document.querySelectorAll('.message')) {
        const role = node.querySelector(':scope > .user') ? 'user'
            : node.querySelector(':scope > .assistant') ? 'assistant' : 'other';
        const text = node.querySelector('.content_inner')?.textContent || '';
        if (text.trim()) messages.push({ role, text });
    }
    const system = document.getElementById('chatPrompt')?.value || '';
    if (system.trim()) messages.push({ role: 'system', text: system });
    return messages;
}

function refresh() {
    if (!els.panel) return;
    const stats = analyzeMessages(collectMessages());
    const draft = document.getElementById('userInput')?.value || '';
    const draftTokens = estimateTokens(draft);
    const usage = contextUsage(stats.tokens + draftTokens, size);
    els.usage.textContent =
        `~${formatCount(usage.used)} / ${formatCount(usage.limit)} tokens (${usage.percent}%)` +
        (draftTokens ? ` · draft ~${formatCount(draftTokens)}` : '');
    els.fill.style.width = `${usage.percent}%`;
    els.fill.className = `cm-fill ${usage.level === 'ok' ? '' : usage.level}`;
    els.bar.setAttribute('aria-valuenow', String(Math.round(usage.percent)));
    els.stats.textContent = '';
    for (const [value, label] of [
        [stats.messages, 'messages'],
        [`~${formatCount(stats.tokens)}`, 'tokens (est.)'],
        [stats.words, 'words'],
        [formatCount(stats.chars), 'chars'],
        [`~${formatCount(stats.longest)}`, 'longest msg'],
        [stats.readingMinutes ? `${stats.readingMinutes} min` : '—', 'reading time'],
    ]) {
        const card = el('div', 'cm-stat');
        card.append(el('b', null, String(value)), el('span', 'cm-note', label));
        els.stats.append(card);
    }
    els.table.textContent = '';
    const head = el('tr');
    head.append(el('th', null, 'Role'), el('th', null, 'Messages'), el('th', null, '~Tokens'));
    els.table.append(head);
    for (const [role, r] of Object.entries(stats.byRole)) {
        const row = el('tr');
        row.append(el('td', null, role), el('td', null, String(r.messages)),
            el('td', null, formatCount(r.tokens)));
        els.table.append(row);
    }
    if (!stats.messages) {
        els.table.append(el('caption', 'cm-note', 'No messages in this conversation yet.'));
    }
    els.summary = summaryText(stats, usage);
}

// At most every 400 ms, also while an answer keeps streaming in.
function scheduleRefresh() {
    if (!open || refreshTimer) return;
    refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (open) refresh();
    }, 400);
}

// The panel is a part of the page too: its own updates must not start the
// next one, or it would never stop.
function onMutations(records) {
    if (records.some((record) => !els.panel?.contains(record.target))) scheduleRefresh();
}

function buildPanel() {
    if (els.panel) return;
    ensureCss();
    const panel = el('section');
    panel.id = 'context-meter-panel';
    panel.setAttribute('aria-label', 'Context meter');

    const head = el('div', 'cm-head');
    head.append(el('h2', null, 'Context Meter'));
    const close = el('button', null, '✕');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close context meter');
    close.style.marginLeft = 'auto';
    close.addEventListener('click', () => togglePanel(false));
    head.append(close);
    panel.append(head, el('p', 'cm-note',
        'Estimated tokens for the whole visible conversation. Estimates only — ' +
        'the real tokenizer and your provider limit may differ. Computed locally.'));

    const controls = el('div', 'cm-row');
    const label = el('label', null, 'Window: ');
    els.size = el('select');
    els.size.setAttribute('aria-label', 'Context window size');
    for (const value of CONTEXT_SIZES) {
        const option = el('option', null, `${formatCount(value)} tokens`);
        option.value = String(value);
        els.size.append(option);
    }
    els.size.value = String(size);
    els.size.addEventListener('change', () => {
        size = Number(els.size.value);
        saveSize(); refresh();
    });
    label.append(els.size);
    const refreshBtn = el('button', null, 'Refresh');
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', refresh);
    const copy = el('button', null, 'Copy summary');
    copy.type = 'button';
    copy.addEventListener('click', async () => {
        refresh();
        try {
            await navigator.clipboard.writeText(els.summary || '');
            els.status.textContent = 'Summary copied.';
        } catch (e) { els.status.textContent = 'Copy failed in this browser.'; }
    });
    controls.append(label, refreshBtn, copy);
    panel.append(controls);

    els.bar = el('div', 'cm-bar');
    els.bar.setAttribute('role', 'progressbar');
    els.bar.setAttribute('aria-label', 'Estimated context usage');
    els.bar.setAttribute('aria-valuemin', '0');
    els.bar.setAttribute('aria-valuemax', '100');
    els.fill = el('div', 'cm-fill');
    els.bar.append(els.fill);
    els.usage = el('div', 'cm-note');
    els.usage.setAttribute('role', 'status');
    panel.append(els.bar, els.usage);

    els.stats = el('div', 'cm-grid');
    els.table = el('table');
    els.status = el('p', 'cm-note');
    els.status.setAttribute('role', 'status');
    panel.append(els.stats, els.table, els.status);

    document.body.append(panel);
    els.panel = panel;
}

function togglePanel(force) {
    buildPanel();
    open = force != null ? force : !open;
    els.panel.classList.toggle('open', open);
    if (open) refresh();
}

function load() {
    loadSize();
    // Hidden by default: nothing is injected until the user enables this
    // addon in the Addon Manager; then only a sidebar entry appears.
    if (window.ChatAddonHost?.sidebar) {
        window.ChatAddonHost.sidebar.register({
            id: 'context-meter-btn',
            title: 'Context Meter',
            label: 'Context Meter',
            ariaLabel: 'Open context meter',
            icon: 'fa-solid fa-gauge',
            order: 97,
            onClick: () => togglePanel(),
        });
    } else {
        const btn = el('button', null, '📊 Context');
        btn.id = 'context-meter-btn';
        btn.type = 'button';
        btn.style.cssText = 'position:fixed;bottom:16px;left:16px;z-index:9400;border-radius:999px;padding:8px 14px;cursor:pointer';
        btn.addEventListener('click', () => togglePanel());
        document.body.append(btn);
    }
    // Keep an open panel current while messages stream in.
    observer = new MutationObserver(onMutations);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    document.getElementById('userInput')?.addEventListener('input', scheduleRefresh);
}

function unload() {
    observer?.disconnect();
    observer = null;
    clearTimeout(refreshTimer);
    refreshTimer = null;
    document.getElementById('userInput')?.removeEventListener('input', scheduleRefresh);
    window.ChatAddonHost?.sidebar?.unregister?.('context-meter-btn');
    document.getElementById('context-meter-panel')?.remove();
    document.getElementById('context-meter-css')?.remove();
    document.getElementById('context-meter-btn')?.remove();
    open = false;
    for (const key of Object.keys(els)) delete els[key];
}

if (typeof window !== 'undefined' && window.ChatAddons) {
    window.ChatAddons.register({
        id: CONTEXT_METER_ID,
        name: 'Context Meter',
        version: '1.0.0',
        description: 'Hidden until enabled: estimated token usage of the whole conversation against a selectable context window, with per-role breakdown. Local estimate only.',
        author: 'g4f',
        builtin: true,
        defaultEnabled: false,
        permissions: ['ui:sidebar', 'storage:local', 'dom:read'],
        load,
        unload,
    });
}

export default {
    CONTEXT_SIZES, estimateTokens, countWords, analyzeMessages,
    contextUsage, formatCount, summaryText, toggleContextMeter: togglePanel,
};
