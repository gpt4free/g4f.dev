/* ================================================================== *
 * Addon: Message Search (opt-in, hidden until enabled)
 *
 * Search within the messages of the current conversation: matches
 * are highlighted in place, Enter / Shift+Enter (or the arrow
 * buttons) jump between them, and a result list jumps straight to
 * a matching message. Open with the sidebar entry or
 * Ctrl/Cmd+Shift+F (plain Ctrl+F stays the browser's own find).
 * Everything runs locally on the already-rendered messages —
 * nothing is sent anywhere and the composer is never touched.
 * Highlights are built by splitting text nodes and wrapping them
 * in <mark> elements, never via HTML strings, so message content
 * cannot inject markup through the search.
 * ================================================================== */

const MESSAGE_SEARCH_ID = 'builtin:message-search';
const STORAGE_KEY = 'g4f.messageSearch.v1';
export const MAX_HIGHLIGHTS = 1000;
const SNIPPET_RADIUS = 60;

// ------------------------------------------------------------------
// Pure helpers (unit-tested in scripts/message-search.test.mjs)
// ------------------------------------------------------------------

export function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Build the search pattern, or null for an empty query. The query
// is always literal text (regex metacharacters are escaped);
// wholeWord uses unicode letter/number boundaries.
export function searchPattern(query, options = {}) {
    const needle = String(query || '');
    if (!needle) return null;
    const core = escapeRegExp(needle);
    const source = options.wholeWord
        ? `(?<![\\p{L}\\p{N}_])${core}(?![\\p{L}\\p{N}_])`
        : core;
    return new RegExp(source, options.caseSensitive ? 'gu' : 'giu');
}

// Non-overlapping match ranges [{start, end}] in text, capped.
export function findMatches(text, query, options = {}) {
    const pattern = searchPattern(query, options);
    const value = String(text || '');
    if (!pattern || !value) return [];
    const limit = Math.max(1, options.limit || MAX_HIGHLIGHTS);
    const matches = [];
    let match;
    while ((match = pattern.exec(value)) !== null && matches.length < limit) {
        if (match[0].length === 0) { pattern.lastIndex += 1; continue; }
        matches.push({ start: match.index, end: match.index + match[0].length });
    }
    return matches;
}

// messages: [{role, text}] -> [{index, role, matches, snippet}]
// for messages with at least one match. options.role filters to
// 'user' or 'assistant'; anything else searches every role.
export function searchMessages(messages, query, options = {}) {
    const list = Array.isArray(messages) ? messages : [];
    const results = [];
    let total = 0;
    list.forEach((message, index) => {
        const role = ['user', 'assistant'].includes(message?.role)
            ? message.role : 'other';
        if (['user', 'assistant'].includes(options.role) && role !== options.role) return;
        const text = String(message?.text || '');
        const matches = findMatches(text, query, options);
        if (!matches.length) return;
        total += matches.length;
        results.push({ index, role, matches, snippet: makeSnippet(text, matches[0]) });
    });
    return { results, total };
}

// Plain-text snippet around a match; rendered via textContent.
export function makeSnippet(text, match, radius = SNIPPET_RADIUS) {
    const value = String(text || '').replace(/\s+/g, ' ');
    if (!match) return { before: value.slice(0, radius * 2), match: '', after: '' };
    // Whitespace was collapsed above, so re-locate the matched text
    // near its original offset instead of trusting the raw index.
    const needle = String(text || '').slice(match.start, match.end).replace(/\s+/g, ' ');
    let at = value.indexOf(needle, Math.max(0, match.start - radius));
    if (at < 0) at = value.indexOf(needle);
    if (at < 0) return { before: value.slice(0, radius * 2), match: '', after: '' };
    const from = Math.max(0, at - radius);
    const to = Math.min(value.length, at + needle.length + radius);
    return {
        before: (from > 0 ? '…' : '') + value.slice(from, at),
        match: value.slice(at, at + needle.length),
        after: value.slice(at + needle.length, to) + (to < value.length ? '…' : ''),
    };
}

// Wrap-around navigation: direction +1/-1 from current (-1 = none).
export function nextIndex(current, total, direction) {
    if (!total || total < 1) return -1;
    if (current < 0 || current >= total) return direction < 0 ? total - 1 : 0;
    return (current + (direction < 0 ? -1 : 1) + total) % total;
}

// ------------------------------------------------------------------
// State + panel
// ------------------------------------------------------------------
const options = { caseSensitive: false, wholeWord: false, role: 'all' };
const els = {};
let open = false;
let hits = [];        // <mark> elements in document order
let current = -1;     // index into hits
let capped = false;
let applying = false; // guard: our own highlight mutations
let observer = null;
let refreshTimer = null;

function loadOptions() {
    try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
        if (saved && typeof saved === 'object') {
            options.caseSensitive = saved.caseSensitive === true;
            options.wholeWord = saved.wholeWord === true;
            if (['all', 'user', 'assistant'].includes(saved.role)) options.role = saved.role;
        }
    } catch (e) { /* defaults */ }
}

function saveOptions() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(options)); }
    catch (e) { /* storage unavailable */ }
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

function ensureCss() {
    if (document.getElementById('message-search-css')) return;
    const style = el('style');
    style.id = 'message-search-css';
    style.textContent = `
#message-search-panel{position:fixed;inset:16px 16px auto auto;width:min(430px,calc(100vw - 24px));max-height:min(84vh,760px);overflow:auto;z-index:9500;background:var(--colour-1,#171717);color:var(--colour-3,#eee);border:1px solid var(--blur-border,#333);border-radius:18px;box-shadow:0 18px 60px rgba(0,0,0,.45);padding:18px;display:none;font:inherit}
#message-search-panel.open{display:block}
#message-search-panel h2{margin:0;font-size:18px}
#message-search-panel .ms-head{display:flex;align-items:center;gap:10px}
#message-search-panel .ms-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}
#message-search-panel input[type=search]{flex:1 1 160px;min-width:0;box-sizing:border-box;background:rgba(127,127,127,.12);color:inherit;border:1px solid var(--blur-border,#333);border-radius:10px;padding:9px 11px;font:inherit}
#message-search-panel select{box-sizing:border-box;background:rgba(127,127,127,.12);color:inherit;border:1px solid var(--blur-border,#333);border-radius:10px;padding:9px 11px;font:inherit}
#message-search-panel button{border:1px solid var(--blur-border,#333);background:rgba(127,127,127,.12);color:inherit;border-radius:999px;padding:7px 13px;cursor:pointer;font:inherit}
#message-search-panel button:disabled{opacity:.45;cursor:default}
#message-search-panel .ms-note{font-size:12px;opacity:.7}
#message-search-panel .ms-result{display:block;width:100%;text-align:left;border-radius:12px;padding:9px 11px;margin:6px 0;line-height:1.4}
#message-search-panel .ms-role{font-size:11px;text-transform:uppercase;letter-spacing:.06em;opacity:.65;display:block}
mark.ms-hit{background:rgba(250,204,21,.45);color:inherit;border-radius:2px;padding:0 1px}
mark.ms-hit.ms-current{background:#f59e0b;color:#111;outline:2px solid #f59e0b}
@media (max-width:560px){#message-search-panel{inset:8px 8px auto 8px;width:auto}}`;
    document.head.append(style);
}

// Visible conversation: .message blocks carry the role as a child
// class (.user/.assistant) and the rendered text in .content_inner.
function collectMessages() {
    const messages = [];
    for (const node of document.querySelectorAll('.message')) {
        const content = node.querySelector('.content_inner');
        if (!content) continue;
        const role = node.querySelector(':scope > .user') ? 'user'
            : node.querySelector(':scope > .assistant') ? 'assistant' : 'other';
        messages.push({ node, content, role, text: content.textContent || '' });
    }
    return messages;
}

function clearHighlights() {
    const parents = new Set();
    for (const mark of document.querySelectorAll('mark.ms-hit')) {
        const parent = mark.parentNode;
        if (!parent) continue;
        parent.replaceChild(document.createTextNode(mark.textContent), mark);
        parents.add(parent);
    }
    for (const parent of parents) parent.normalize();
    hits = [];
    current = -1;
    capped = false;
}

// Wrap every match in a <mark> by splitting text nodes. Matches
// spanning several text nodes (e.g. across <strong>) are not
// highlighted; the DOM marks are the source of truth for counts.
function applyHighlights(query) {
    applying = true;
    try {
        clearHighlights();
        if (!query) return;
        for (const message of collectMessages()) {
            if (hits.length >= MAX_HIGHLIGHTS) { capped = true; break; }
            if (['user', 'assistant'].includes(options.role)
                && message.role !== options.role) continue;
            const walker = document.createTreeWalker(message.content, NodeFilter.SHOW_TEXT, {
                acceptNode(node) {
                    if (!node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
                    const parent = node.parentElement;
                    if (!parent || parent.closest('script,style,textarea,mark.ms-hit')) {
                        return NodeFilter.FILTER_REJECT;
                    }
                    return NodeFilter.FILTER_ACCEPT;
                },
            });
            const textNodes = [];
            while (walker.nextNode()) textNodes.push(walker.currentNode);
            for (const node of textNodes) {
                if (hits.length >= MAX_HIGHLIGHTS) { capped = true; break; }
                const matches = findMatches(node.nodeValue, query,
                    { ...options, limit: MAX_HIGHLIGHTS - hits.length });
                if (!matches.length) continue;
                const fragment = document.createDocumentFragment();
                let pos = 0;
                for (const match of matches) {
                    fragment.append(document.createTextNode(node.nodeValue.slice(pos, match.start)));
                    const mark = el('mark', 'ms-hit', node.nodeValue.slice(match.start, match.end));
                    mark.dataset.msRole = message.role;
                    fragment.append(mark);
                    hits.push(mark);
                    pos = match.end;
                }
                fragment.append(document.createTextNode(node.nodeValue.slice(pos)));
                node.parentNode.replaceChild(fragment, node);
            }
        }
    } finally {
        endApplying();
    }
}

function renderResults(query) {
    els.results.textContent = '';
    if (!query) {
        els.count.textContent = 'Type to search this conversation.';
        return;
    }
    if (!hits.length) {
        els.count.textContent = 'No matches in this conversation.';
        return;
    }
    els.count.textContent = `${current >= 0 ? current + 1 : 0} / ${hits.length} matches`
        + (capped ? ` (first ${MAX_HIGHLIGHTS} highlighted)` : '');
    // One result row per matching message, snippet as plain text.
    const byMessage = new Map();
    hits.forEach((mark, i) => {
        const messageNode = mark.closest('.message');
        if (!byMessage.has(messageNode)) byMessage.set(messageNode, { first: i, count: 0 });
        byMessage.get(messageNode).count += 1;
    });
    for (const [messageNode, info] of byMessage) {
        const content = messageNode?.querySelector('.content_inner');
        const text = content?.textContent || '';
        const match = findMatches(text, query, options)[0];
        const snippet = makeSnippet(text, match);
        const row = el('button', 'ms-result');
        row.type = 'button';
        row.append(el('span', 'ms-role',
            `${hits[info.first].dataset.msRole} · ${info.count} match${info.count === 1 ? '' : 'es'}`));
        row.append(document.createTextNode(snippet.before));
        if (snippet.match) row.append(el('mark', 'ms-hit', snippet.match));
        row.append(document.createTextNode(snippet.after));
        row.addEventListener('click', () => jumpTo(info.first));
        els.results.append(row);
    }
}

function updateNav() {
    const has = hits.length > 0;
    els.prev.disabled = !has;
    els.next.disabled = !has;
    if (has && els.query.value) {
        els.count.textContent = `${current >= 0 ? current + 1 : 0} / ${hits.length} matches`
            + (capped ? ` (first ${MAX_HIGHLIGHTS} highlighted)` : '');
    }
}

function jumpTo(index) {
    if (!hits.length) return;
    // The stream renderer may have replaced a message since the
    // search ran; re-highlight once instead of jumping to a
    // detached node.
    if (hits.some((mark) => !mark.isConnected)) runSearch(false);
    if (!hits.length) return;
    current = Math.min(Math.max(index, 0), hits.length - 1);
    hits.forEach((mark, i) => mark.classList.toggle('ms-current', i === current));
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    hits[current].scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
    updateNav();
}

function step(direction) {
    if (!hits.length) return;
    jumpTo(nextIndex(current, hits.length, direction));
}

function runSearch(jumpFirst = true) {
    const query = els.query?.value || '';
    applyHighlights(query);
    renderResults(query);
    updateNav();
    if (jumpFirst && hits.length) jumpTo(0);
}

// MutationObserver callbacks run as microtasks after the mutation,
// so keep the guard up until then or our own highlight edits would
// retrigger a refresh (and reset the current match).
function endApplying() {
    queueMicrotask(() => { applying = false; });
}

function scheduleRefresh(records) {
    if (applying || !open) return;
    // Ignore mutations inside our own panel (result list rendering).
    if (records?.length && records.every((r) => els.panel?.contains(r.target))) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { if (open && els.query?.value) runSearch(false); }, 600);
}

function buildPanel() {
    if (els.panel) return;
    ensureCss();
    const panel = el('section');
    panel.id = 'message-search-panel';
    panel.setAttribute('aria-label', 'Search messages');

    const head = el('div', 'ms-head');
    head.append(el('h2', null, 'Search Messages'));
    const close = el('button', null, '✕');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close message search');
    close.style.marginLeft = 'auto';
    close.addEventListener('click', () => togglePanel(false));
    head.append(close);
    panel.append(head, el('p', 'ms-note',
        'Searches the messages in this conversation and highlights matches. ' +
        'Local only — nothing is sent. Shortcut: Ctrl/Cmd+Shift+F, Enter for next match.'));

    const searchRow = el('div', 'ms-row');
    els.query = el('input');
    els.query.type = 'search';
    els.query.placeholder = 'Search this conversation…';
    els.query.setAttribute('aria-label', 'Search this conversation');
    els.query.addEventListener('input', () => runSearch(true));
    els.query.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            togglePanel(false);
        }
    });
    els.prev = el('button', null, '↑');
    els.prev.type = 'button';
    els.prev.setAttribute('aria-label', 'Previous match');
    els.prev.addEventListener('click', () => step(-1));
    els.next = el('button', null, '↓');
    els.next.type = 'button';
    els.next.setAttribute('aria-label', 'Next match');
    els.next.addEventListener('click', () => step(1));
    searchRow.append(els.query, els.prev, els.next);
    panel.append(searchRow);

    const optionRow = el('div', 'ms-row');
    const caseLabel = el('label', 'ms-note');
    els.caseSensitive = el('input');
    els.caseSensitive.type = 'checkbox';
    els.caseSensitive.checked = options.caseSensitive;
    els.caseSensitive.addEventListener('change', () => {
        options.caseSensitive = els.caseSensitive.checked;
        saveOptions(); runSearch(true);
    });
    caseLabel.append(els.caseSensitive, document.createTextNode(' Case sensitive'));
    const wordLabel = el('label', 'ms-note');
    els.wholeWord = el('input');
    els.wholeWord.type = 'checkbox';
    els.wholeWord.checked = options.wholeWord;
    els.wholeWord.addEventListener('change', () => {
        options.wholeWord = els.wholeWord.checked;
        saveOptions(); runSearch(true);
    });
    wordLabel.append(els.wholeWord, document.createTextNode(' Whole word'));
    els.role = el('select');
    els.role.setAttribute('aria-label', 'Search in messages from');
    for (const [value, label] of [['all', 'All messages'], ['user', 'My messages'], ['assistant', 'Assistant']]) {
        const option = el('option', null, label);
        option.value = value;
        els.role.append(option);
    }
    els.role.value = options.role;
    els.role.addEventListener('change', () => {
        options.role = els.role.value;
        saveOptions(); runSearch(true);
    });
    optionRow.append(caseLabel, wordLabel, els.role);
    panel.append(optionRow);

    els.count = el('p', 'ms-note', 'Type to search this conversation.');
    els.count.setAttribute('role', 'status');
    els.results = el('div');
    panel.append(els.count, els.results);

    document.body.append(panel);
    els.panel = panel;
    updateNav();
}

function togglePanel(force) {
    buildPanel();
    open = force != null ? force : !open;
    els.panel.classList.toggle('open', open);
    if (open) {
        els.query.focus();
        els.query.select();
        if (els.query.value) runSearch(false);
    } else {
        applying = true;
        try { clearHighlights(); } finally { endApplying(); }
        updateNav();
    }
}

function onKeydown(event) {
    if ((event.ctrlKey || event.metaKey) && event.shiftKey
        && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        togglePanel(true);
    }
}

function load() {
    loadOptions();
    // Hidden by default: nothing is injected until the user enables
    // this addon in the Addon Manager; then only a sidebar entry
    // appears (plus the keyboard shortcut).
    if (window.ChatAddonHost?.sidebar) {
        window.ChatAddonHost.sidebar.register({
            id: 'message-search-btn',
            title: 'Search Messages',
            label: 'Search Messages',
            ariaLabel: 'Open message search',
            icon: 'fa-solid fa-magnifying-glass',
            order: 98,
            onClick: () => togglePanel(),
        });
    } else {
        const btn = el('button', null, '🔍 Search');
        btn.id = 'message-search-btn';
        btn.type = 'button';
        btn.style.cssText = 'position:fixed;top:16px;right:16px;z-index:9400;border-radius:999px;padding:8px 14px;cursor:pointer';
        btn.addEventListener('click', () => togglePanel());
        document.body.append(btn);
    }
    document.addEventListener('keydown', onKeydown);
    // Keep highlights current while new messages stream in.
    observer = new MutationObserver(scheduleRefresh);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
}

function unload() {
    observer?.disconnect();
    observer = null;
    clearTimeout(refreshTimer);
    document.removeEventListener('keydown', onKeydown);
    applying = true;
    try { clearHighlights(); } finally { endApplying(); }
    window.ChatAddonHost?.sidebar?.unregister?.('message-search-btn');
    document.getElementById('message-search-panel')?.remove();
    document.getElementById('message-search-css')?.remove();
    document.getElementById('message-search-btn')?.remove();
    open = false;
    for (const key of Object.keys(els)) delete els[key];
}

if (typeof window !== 'undefined' && window.ChatAddons) {
    window.ChatAddons.register({
        id: MESSAGE_SEARCH_ID,
        name: 'Message Search',
        version: '1.0.0',
        description: 'Hidden until enabled: search and highlight text in the current conversation, jump between matches (Ctrl/Cmd+Shift+F). Local only, never sends anything.',
        author: 'g4f',
        builtin: true,
        defaultEnabled: false,
        permissions: ['ui:sidebar', 'storage:local', 'dom:read', 'dom:write'],
        load,
        unload,
    });
}

export default {
    MAX_HIGHLIGHTS, escapeRegExp, searchPattern, findMatches,
    searchMessages, makeSnippet, nextIndex, toggleMessageSearch: togglePanel,
};
