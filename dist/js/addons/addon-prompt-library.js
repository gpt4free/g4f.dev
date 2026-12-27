/* ================================================================== *
 * Addon: Prompt Library (opt-in, hidden until enabled)
 *
 * A searchable library of free, built-in prompt templates plus the
 * user's own prompts. Custom prompts live only in localStorage on
 * this device; nothing is sent anywhere. Inserting a prompt puts it
 * in the composer (it is never sent automatically) and selects the
 * first {{placeholder}} so it can be typed over right away.
 * ================================================================== */

const PROMPT_LIBRARY_ID = 'builtin:prompt-library';
const STORAGE_KEY = 'g4f.promptLibrary.v1';
const MAX_CUSTOM = 200;
const MAX_BODY = 8000;

export const BUILTIN_PROMPTS = [
    { id: 'builtin:summarize', category: 'Writing', title: 'Summarize',
      body: 'Summarize the following text in {{number}} bullet points. Keep names, numbers and dates exact:\n\n{{text}}' },
    { id: 'builtin:rewrite', category: 'Writing', title: 'Rewrite clearly',
      body: 'Rewrite this in a {{tone}} tone, shorter and clearer, without changing the meaning:\n\n{{text}}' },
    { id: 'builtin:translate', category: 'Writing', title: 'Translate',
      body: 'Translate the following into {{language}}. Keep formatting, code and proper names unchanged:\n\n{{text}}' },
    { id: 'builtin:email', category: 'Writing', title: 'Draft an email',
      body: 'Draft a short, polite email to {{recipient}} about {{topic}}. Goal: {{goal}}. Offer two subject lines.' },
    { id: 'builtin:explain-code', category: 'Coding', title: 'Explain code',
      body: 'Explain what this code does, step by step, then list bugs, edge cases and one simpler alternative:\n\n```\n{{code}}\n```' },
    { id: 'builtin:debug', category: 'Coding', title: 'Debug an error',
      body: 'I get this error:\n\n{{error}}\n\nRelevant code:\n\n```\n{{code}}\n```\n\nGive the most likely cause first, then a minimal fix and how to verify it.' },
    { id: 'builtin:review', category: 'Coding', title: 'Code review',
      body: 'Review this code for correctness, security and readability. Rank findings by severity and show a patch for the top one:\n\n```\n{{code}}\n```' },
    { id: 'builtin:tests', category: 'Coding', title: 'Write tests',
      body: 'Write unit tests for this function, covering the happy path, empty/invalid input and boundary values:\n\n```\n{{code}}\n```' },
    { id: 'builtin:eli5', category: 'Learning', title: 'Explain simply',
      body: 'Explain {{topic}} as if I am smart but new to it: one analogy, the 3 key ideas, then one common misconception.' },
    { id: 'builtin:quiz', category: 'Learning', title: 'Quiz me',
      body: 'Quiz me on {{topic}}: ask one question at a time, wait for my answer, then grade it and explain briefly.' },
    { id: 'builtin:plan', category: 'Productivity', title: 'Make a plan',
      body: 'Make a realistic plan to {{goal}} in {{timeframe}}. Break it into daily steps, name the risks and a fallback for each.' },
    { id: 'builtin:pros-cons', category: 'Productivity', title: 'Pros and cons',
      body: 'Compare {{option A}} vs {{option B}} for {{use case}}: table of pros/cons, hidden costs, and a clear recommendation.' },
    { id: 'builtin:brainstorm', category: 'Productivity', title: 'Brainstorm',
      body: 'Brainstorm 10 ideas for {{topic}}. Mix safe and wild ones, one line each, then pick your top 3 and say why.' },
];

// ------------------------------------------------------------------
// Pure helpers (unit-tested in scripts/prompt-library.test.mjs)
// ------------------------------------------------------------------

export function sanitizePrompt(raw, fallbackId) {
    const p = raw && typeof raw === 'object' ? raw : {};
    const title = String(p.title || '').trim().slice(0, 80);
    const body = String(p.body || '').slice(0, MAX_BODY);
    if (!title || !body.trim()) return null;
    return {
        id: String(p.id || fallbackId || '').slice(0, 80) || 'custom:unnamed',
        category: String(p.category || 'Custom').trim().slice(0, 40) || 'Custom',
        title,
        body,
        custom: p.custom === true,
    };
}

export function sanitizeLibrary(raw) {
    const list = Array.isArray(raw) ? raw : [];
    const seen = new Set();
    const out = [];
    for (const [i, item] of list.entries()) {
        const prompt = sanitizePrompt(item, `custom:${i}`);
        if (!prompt || seen.has(prompt.id)) continue;
        seen.add(prompt.id);
        out.push({ ...prompt, custom: true });
        if (out.length >= MAX_CUSTOM) break;
    }
    return out;
}

export function mergeLibrary(custom) {
    return [...BUILTIN_PROMPTS, ...sanitizeLibrary(custom)];
}

export function filterPrompts(prompts, query = '', category = '') {
    const q = String(query || '').trim().toLowerCase();
    return (Array.isArray(prompts) ? prompts : []).filter((p) => {
        if (category && p.category !== category) return false;
        if (!q) return true;
        return `${p.title} ${p.category} ${p.body}`.toLowerCase().includes(q);
    });
}

export function placeholders(body) {
    return [...String(body || '').matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)].map((m) => m[1]);
}

export function exportJson(custom) {
    return JSON.stringify(
        { app: 'g4f-prompt-library', version: 1, prompts: sanitizeLibrary(custom) },
        null, 2,
    );
}

// Import: only our own export shape, always re-sanitized and capped.
export function parseImport(text) {
    const data = JSON.parse(text);
    if (!data || data.app !== 'g4f-prompt-library' || !Array.isArray(data.prompts)) {
        throw new Error('Not a g4f prompt library export');
    }
    return sanitizeLibrary(data.prompts);
}

// ------------------------------------------------------------------
// State + panel
// ------------------------------------------------------------------
let custom = [];
const els = {};
let open = false;

function loadCustom() {
    try { custom = sanitizeLibrary(JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]')); }
    catch (e) { custom = []; }
}

function saveCustom() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(custom)); }
    catch (e) { /* storage full/blocked: keep in-memory copy */ }
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

function setStatus(text) { if (els.status) els.status.textContent = text; }

function ensureCss() {
    if (document.getElementById('prompt-library-css')) return;
    const style = el('style');
    style.id = 'prompt-library-css';
    style.textContent = `
#prompt-library-panel{position:fixed;inset:auto 16px 16px auto;width:min(480px,calc(100vw - 24px));max-height:min(84vh,780px);overflow:auto;z-index:9500;background:var(--colour-1,#171717);color:var(--colour-3,#eee);border:1px solid var(--blur-border,#333);border-radius:18px;box-shadow:0 18px 60px rgba(0,0,0,.45);padding:18px;display:none;font:inherit}
#prompt-library-panel.open{display:block}
#prompt-library-panel h2{margin:0;font-size:18px}
#prompt-library-panel h3{margin:18px 0 8px;font-size:13px;text-transform:uppercase;letter-spacing:.06em;opacity:.75}
#prompt-library-panel .pl-head{display:flex;align-items:center;gap:10px}
#prompt-library-panel .pl-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}
#prompt-library-panel input[type=text],#prompt-library-panel input[type=search],#prompt-library-panel select,#prompt-library-panel textarea{box-sizing:border-box;background:rgba(127,127,127,.12);color:inherit;border:1px solid var(--blur-border,#333);border-radius:10px;padding:9px 11px;font:inherit}
#prompt-library-panel .pl-search{flex:1;min-width:140px}
#prompt-library-panel textarea{width:100%}
#prompt-library-panel button{border:1px solid var(--blur-border,#333);background:rgba(127,127,127,.12);color:inherit;border-radius:999px;padding:7px 13px;cursor:pointer;font:inherit}
#prompt-library-panel .pl-card{border:1px solid var(--blur-border,#333);border-radius:12px;padding:10px 12px;margin:8px 0}
#prompt-library-panel .pl-card b{display:block}
#prompt-library-panel .pl-meta{font-size:12px;opacity:.65}
#prompt-library-panel .pl-body{font-size:13px;opacity:.85;white-space:pre-wrap;max-height:72px;overflow:hidden;margin:6px 0}
#prompt-library-panel .pl-note{font-size:12px;opacity:.7}
@media (max-width:560px){#prompt-library-panel{inset:auto 8px 8px 8px;width:auto}}`;
    document.head.append(style);
}

// Insert at the composer cursor (never auto-send) and select the first
// {{placeholder}} so the user can type over it immediately.
function insertPrompt(body) {
    const input = document.getElementById('userInput');
    if (!input) { setStatus('Composer not found on this page.'); return; }
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const before = input.value.slice(0, start);
    const sep = before && !/\s$/.test(before) ? '\n' : '';
    input.value = before + sep + body + input.value.slice(end);
    const insertedAt = start + sep.length;
    const first = body.match(/\{\{[^{}]+\}\}/);
    input.focus();
    if (first) {
        input.setSelectionRange(insertedAt + first.index, insertedAt + first.index + first[0].length);
    } else {
        input.setSelectionRange(insertedAt + body.length, insertedAt + body.length);
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    togglePanel(false);
}

function renderList() {
    if (!els.list) return;
    const prompts = filterPrompts(mergeLibrary(custom), els.search.value, els.category.value);
    els.list.textContent = '';
    if (!prompts.length) {
        els.list.append(el('p', 'pl-note', 'No prompts match.'));
        return;
    }
    for (const prompt of prompts) {
        const card = el('div', 'pl-card');
        card.append(el('b', null, prompt.title));
        card.append(el('span', 'pl-meta',
            `${prompt.category}${prompt.custom ? ' · yours' : ' · built-in'}`));
        card.append(el('div', 'pl-body', prompt.body));
        const row = el('div', 'pl-row');
        const insert = el('button', null, 'Insert');
        insert.type = 'button';
        insert.addEventListener('click', () => insertPrompt(prompt.body));
        const copy = el('button', null, 'Copy');
        copy.type = 'button';
        copy.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(prompt.body);
                setStatus(`Copied “${prompt.title}”.`);
            } catch (e) { setStatus('Copy failed in this browser.'); }
        });
        row.append(insert, copy);
        if (prompt.custom) {
            const del = el('button', null, 'Delete');
            del.type = 'button';
            del.addEventListener('click', () => {
                custom = custom.filter((p) => p.id !== prompt.id);
                saveCustom(); renderList(); setStatus(`Deleted “${prompt.title}”.`);
            });
            row.append(del);
        }
        card.append(row);
        els.list.append(card);
    }
}

function buildPanel() {
    if (els.panel) return;
    ensureCss();
    const panel = el('section');
    panel.id = 'prompt-library-panel';
    panel.setAttribute('aria-label', 'Prompt library');

    const head = el('div', 'pl-head');
    head.append(el('h2', null, 'Prompt Library'));
    const close = el('button', null, '✕');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close prompt library');
    close.style.marginLeft = 'auto';
    close.addEventListener('click', () => togglePanel(false));
    head.append(close);
    panel.append(head, el('p', 'pl-note',
        'Free built-in templates plus your own. Yours stay in this browser only. Insert never sends.'));

    const controls = el('div', 'pl-row');
    els.search = el('input', 'pl-search');
    els.search.type = 'search';
    els.search.placeholder = 'Search prompts…';
    els.search.setAttribute('aria-label', 'Search prompts');
    els.search.addEventListener('input', renderList);
    els.category = el('select');
    els.category.setAttribute('aria-label', 'Prompt category');
    for (const name of ['', ...new Set(mergeLibrary(custom).map((p) => p.category))]) {
        const option = el('option', null, name || 'All categories');
        option.value = name;
        els.category.append(option);
    }
    els.category.addEventListener('change', renderList);
    controls.append(els.search, els.category);
    panel.append(controls);

    els.list = el('div');
    panel.append(els.list);

    panel.append(el('h3', null, 'Add your own'));
    els.newTitle = el('input');
    els.newTitle.type = 'text';
    els.newTitle.maxLength = 80;
    els.newTitle.placeholder = 'Title';
    els.newTitle.setAttribute('aria-label', 'New prompt title');
    els.newTitle.style.width = '100%';
    els.newBody = el('textarea');
    els.newBody.rows = 4;
    els.newBody.maxLength = MAX_BODY;
    els.newBody.placeholder = 'Prompt text — use {{placeholder}} for fill-in parts';
    els.newBody.setAttribute('aria-label', 'New prompt text');
    const add = el('button', null, 'Save prompt');
    add.type = 'button';
    add.addEventListener('click', () => {
        const prompt = sanitizePrompt(
            { title: els.newTitle.value, body: els.newBody.value, custom: true },
            `custom:${Date.now().toString(36)}`,
        );
        if (!prompt) { setStatus('Give the prompt a title and text first.'); return; }
        if (custom.length >= MAX_CUSTOM) { setStatus(`Limit of ${MAX_CUSTOM} custom prompts reached.`); return; }
        custom = [prompt, ...custom];
        saveCustom();
        els.newTitle.value = ''; els.newBody.value = '';
        renderList();
        setStatus(`Saved “${prompt.title}” locally.`);
    });
    panel.append(els.newTitle, els.newBody, add);

    const io = el('div', 'pl-row');
    const exp = el('button', null, 'Export mine (JSON)');
    exp.type = 'button';
    exp.addEventListener('click', () => {
        const url = URL.createObjectURL(new Blob([exportJson(custom)], { type: 'application/json' }));
        const a = el('a');
        a.href = url; a.download = 'g4f-prompts.json'; a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    const imp = el('button', null, 'Import JSON');
    imp.type = 'button';
    const file = el('input');
    file.type = 'file';
    file.accept = 'application/json,.json';
    file.hidden = true;
    file.setAttribute('aria-label', 'Import prompts JSON file');
    imp.addEventListener('click', () => file.click());
    file.addEventListener('change', async () => {
        try {
            const imported = parseImport(await file.files[0].text());
            const ids = new Set(custom.map((p) => p.id));
            custom = sanitizeLibrary([...imported.filter((p) => !ids.has(p.id)), ...custom]);
            saveCustom(); renderList();
            setStatus(`Imported ${imported.length} prompt(s).`);
        } catch (e) { setStatus(e.message || 'Import failed.'); }
        file.value = '';
    });
    io.append(exp, imp, file);
    panel.append(io);

    els.status = el('p', 'pl-note');
    els.status.setAttribute('role', 'status');
    panel.append(els.status);

    document.body.append(panel);
    els.panel = panel;
}

function togglePanel(force) {
    buildPanel();
    open = force != null ? force : !open;
    els.panel.classList.toggle('open', open);
    if (open) renderList();
}

function load() {
    loadCustom();
    // Hidden by default: nothing is injected until the user enables this
    // addon in the Addon Manager; then only a sidebar entry appears.
    if (window.ChatAddonHost?.sidebar) {
        window.ChatAddonHost.sidebar.register({
            id: 'prompt-library-btn',
            title: 'Prompt Library',
            label: 'Prompt Library',
            ariaLabel: 'Open prompt library',
            icon: 'fa-solid fa-book-open',
            order: 96,
            onClick: () => togglePanel(),
        });
    } else {
        const btn = el('button', null, '📚 Prompts');
        btn.id = 'prompt-library-btn';
        btn.type = 'button';
        btn.style.cssText = 'position:fixed;bottom:16px;left:16px;z-index:9400;border-radius:999px;padding:8px 14px;cursor:pointer';
        btn.addEventListener('click', () => togglePanel());
        document.body.append(btn);
    }
}

function unload() {
    window.ChatAddonHost?.sidebar?.unregister?.('prompt-library-btn');
    document.getElementById('prompt-library-panel')?.remove();
    document.getElementById('prompt-library-css')?.remove();
    document.getElementById('prompt-library-btn')?.remove();
    open = false;
    for (const key of Object.keys(els)) delete els[key];
}

if (typeof window !== 'undefined' && window.ChatAddons) {
    window.ChatAddons.register({
        id: PROMPT_LIBRARY_ID,
        name: 'Prompt Library',
        version: '1.0.0',
        description: 'Hidden until enabled: searchable free prompt templates plus your own prompts, stored only in this browser; insert into the composer without sending.',
        author: 'g4f',
        builtin: true,
        defaultEnabled: false,
        permissions: ['ui:sidebar', 'storage:local', 'dom:write'],
        load,
        unload,
    });
}

export default {
    BUILTIN_PROMPTS, sanitizePrompt, sanitizeLibrary, mergeLibrary,
    filterPrompts, placeholders, exportJson, parseImport,
    togglePromptLibrary: togglePanel,
};
