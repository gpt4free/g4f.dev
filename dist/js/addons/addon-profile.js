/* ================================================================== *
 * Addon: Profile, Themes & Stats (opt-in, hidden until enabled)     *
 *                                                                    *
 * A personal corner for the chat: display name/avatar/bio, quick    *
 * theme presets + accent/density/font-size, and honest local-only  *
 * stats (visits, streak, conversations in the sidebar, storage).   *
 * Everything stays in localStorage on this device; nothing is sent *
 * anywhere. Profile can be exported/imported as JSON.               *
 * ================================================================== */

const PROFILE_ID = 'builtin:profile';
const STORAGE_KEY = 'g4f.profile.v1';
const MAX_EVENTS = 400;

const ACCENTS = ['#ff7a1a', '#8b3dff', '#0ea5e9', '#22c55e', '#ec4899', '#eab308', '#ef4444', '#14b8a6'];
const AVATARS = ['🦊', '🐺', '🦉', '🐙', '🤖', '🚀', '🎧', '🌙', '⚡', '🍀'];

// ------------------------------------------------------------------
// Pure helpers (unit-tested in scripts/profile.test.mjs)
// ------------------------------------------------------------------

export function sanitizeProfile(raw) {
    const p = raw && typeof raw === 'object' ? raw : {};
    const accent = ACCENTS.includes(p.accent) ? p.accent : ACCENTS[0];
    return {
        name: String(p.name || '').slice(0, 40),
        bio: String(p.bio || '').slice(0, 160),
        avatar: AVATARS.includes(p.avatar) ? p.avatar : '',
        accent,
        theme: String(p.theme || '').slice(0, 48),
        density: p.density === 'compact' ? 'compact' : 'comfortable',
        fontScale: Math.min(1.3, Math.max(0.85, Number(p.fontScale) || 1)),
        reduceMotion: p.reduceMotion === true,
        events: Array.isArray(p.events)
            ? p.events.filter((e) => e && typeof e.t === 'number' && typeof e.k === 'string')
                .slice(-MAX_EVENTS).map((e) => ({ t: e.t, k: e.k.slice(0, 24) }))
            : [],
        createdAt: typeof p.createdAt === 'number' ? p.createdAt : Date.now(),
    };
}

export function initials(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    return parts.slice(0, 2).map((w) => w[0].toUpperCase()).join('');
}

// Visit days + current streak (consecutive days ending today/yesterday).
export function computeStats(events, now = Date.now()) {
    const day = 86400000;
    const dayOf = (t) => Math.floor((t - new Date(t).getTimezoneOffset() * 60000) / day);
    const visits = events.filter((e) => e.k === 'visit');
    const days = new Set(visits.map((e) => dayOf(e.t)));
    let streak = 0;
    let cursor = dayOf(now);
    if (!days.has(cursor)) cursor -= 1; // streak survives until end of today
    while (days.has(cursor)) { streak += 1; cursor -= 1; }
    const counts = {};
    for (const e of events) counts[e.k] = (counts[e.k] || 0) + 1;
    return { visitDays: days.size, visits: visits.length, streak, counts };
}

// Import: only our own export shape, always re-sanitized.
export function parseImport(text) {
    const data = JSON.parse(text);
    if (!data || data.app !== 'g4f-profile' || typeof data.profile !== 'object') {
        throw new Error('Not a g4f profile export');
    }
    return sanitizeProfile(data.profile);
}

export function exportJson(profile) {
    return JSON.stringify({ app: 'g4f-profile', version: 1, profile: sanitizeProfile(profile) }, null, 2);
}

// ------------------------------------------------------------------
// State
// ------------------------------------------------------------------
let profile = sanitizeProfile(null);
const els = {};
let open = false;

function loadProfile() {
    try { profile = sanitizeProfile(JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null')); }
    catch (e) { profile = sanitizeProfile(null); }
}

function saveProfile() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(profile)); } catch (e) { /* full/blocked */ }
}

function record(kind) {
    profile.events.push({ t: Date.now(), k: kind });
    if (profile.events.length > MAX_EVENTS) profile.events = profile.events.slice(-MAX_EVENTS);
    saveProfile();
}

// One visit per calendar day, recorded when the addon loads.
function recordVisit() {
    const today = new Date().toDateString();
    if (!profile.events.some((e) => e.k === 'visit' && new Date(e.t).toDateString() === today)) {
        record('visit');
    }
}

// ------------------------------------------------------------------
// Applying appearance (own style tag, fully removed on unload)
// ------------------------------------------------------------------
function applyAppearance() {
    let style = document.getElementById('profile-css');
    if (!style) {
        style = document.createElement('style');
        style.id = 'profile-css';
        document.head.append(style);
    }
    style.textContent = `
:root{--accent:${profile.accent};--accent-hover:${profile.accent}}
body{font-size:${Math.round(profile.fontScale * 100)}%}
body.g4f-profile-compact .message,body.g4f-profile-compact .conversation{padding-top:4px;padding-bottom:4px}
${profile.reduceMotion ? '*{animation-duration:0.01ms!important;transition-duration:0.01ms!important;scroll-behavior:auto!important}' : ''}
#profile-panel{position:fixed;inset:auto 16px 16px auto;width:min(430px,calc(100vw - 24px));max-height:min(82vh,760px);overflow:auto;z-index:9500;background:var(--colour-1,#171717);color:var(--colour-3,#eee);border:1px solid var(--blur-border,#333);border-radius:18px;box-shadow:0 18px 60px rgba(0,0,0,.45);padding:18px;display:none;font:inherit}
#profile-panel.open{display:block}
#profile-panel h2{margin:0;font-size:18px}#profile-panel h3{margin:18px 0 8px;font-size:13px;text-transform:uppercase;letter-spacing:.06em;opacity:.75}
#profile-panel .pf-head{display:flex;gap:14px;align-items:center}
#profile-panel .pf-avatar{width:58px;height:58px;border-radius:50%;display:grid;place-items:center;font-size:28px;background:var(--accent);color:#fff;flex:none}
#profile-panel .pf-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}
#profile-panel input[type=text],#profile-panel textarea{width:100%;box-sizing:border-box;background:rgba(127,127,127,.12);color:inherit;border:1px solid var(--blur-border,#333);border-radius:10px;padding:9px 11px;font:inherit}
#profile-panel button{border:1px solid var(--blur-border,#333);background:rgba(127,127,127,.12);color:inherit;border-radius:999px;padding:7px 13px;cursor:pointer;font:inherit}
#profile-panel button[aria-pressed=true]{background:var(--accent);color:#fff;border-color:transparent}
#profile-panel .pf-swatch{width:30px;height:30px;border-radius:50%;padding:0;border:2px solid transparent}
#profile-panel .pf-swatch[aria-pressed=true]{border-color:#fff;outline:2px solid var(--accent)}
#profile-panel .pf-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
#profile-panel .pf-stat{background:rgba(127,127,127,.1);border-radius:12px;padding:10px;text-align:center}
#profile-panel .pf-stat b{display:block;font-size:20px}
#profile-panel .pf-note{font-size:12px;opacity:.7}
@media (max-width:560px){#profile-panel{inset:auto 8px 8px 8px;width:auto}}`;
    document.body.classList.toggle('g4f-profile-compact', profile.density === 'compact');
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

function setStatus(text) { if (els.status) els.status.textContent = text; }

// ------------------------------------------------------------------
// Panel
// ------------------------------------------------------------------
function buildPanel() {
    if (els.panel) return;
    const panel = el('section');
    panel.id = 'profile-panel';
    panel.setAttribute('aria-label', 'Profile, themes and stats');

    const head = el('div', 'pf-head');
    els.avatar = el('div', 'pf-avatar');
    const headText = el('div');
    els.title = el('h2');
    els.subtitle = el('div', 'pf-note');
    headText.append(els.title, els.subtitle);
    const close = el('button', null, '✕');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close profile');
    close.style.marginLeft = 'auto';
    close.addEventListener('click', () => togglePanel(false));
    head.append(els.avatar, headText, close);
    panel.append(head);

    // Profile fields
    panel.append(el('h3', null, 'Profile'));
    els.name = el('input');
    els.name.type = 'text';
    els.name.maxLength = 40;
    els.name.placeholder = 'Display name';
    els.name.setAttribute('aria-label', 'Display name');
    els.bio = el('textarea');
    els.bio.maxLength = 160;
    els.bio.rows = 2;
    els.bio.placeholder = 'Short bio (only stored on this device)';
    els.bio.setAttribute('aria-label', 'Bio');
    const avatarRow = el('div', 'pf-row');
    avatarRow.setAttribute('role', 'group');
    avatarRow.setAttribute('aria-label', 'Avatar');
    els.avatarBtns = AVATARS.map((emoji) => {
        const b = el('button', null, emoji);
        b.type = 'button';
        b.addEventListener('click', () => {
            profile.avatar = profile.avatar === emoji ? '' : emoji;
            saveProfile(); render();
        });
        avatarRow.append(b);
        return [emoji, b];
    });
    const save = el('button', null, 'Save profile');
    save.type = 'button';
    save.addEventListener('click', () => {
        profile.name = els.name.value.trim().slice(0, 40);
        profile.bio = els.bio.value.trim().slice(0, 160);
        record('profile-save');
        render();
        setStatus('Saved locally on this device.');
    });
    panel.append(els.name, els.bio, avatarRow, save);

    // Themes
    panel.append(el('h3', null, 'Theme'));
    els.themeRow = el('div', 'pf-row');
    const accentRow = el('div', 'pf-row');
    accentRow.setAttribute('role', 'group');
    accentRow.setAttribute('aria-label', 'Accent colour');
    els.accentBtns = ACCENTS.map((color) => {
        const b = el('button', 'pf-swatch');
        b.type = 'button';
        b.style.background = color;
        b.setAttribute('aria-label', `Accent ${color}`);
        b.addEventListener('click', () => {
            profile.accent = color;
            record('theme');
            applyAppearance(); render();
        });
        accentRow.append(b);
        return [color, b];
    });
    const densityRow = el('div', 'pf-row');
    els.densityBtns = [['comfortable', 'Comfortable'], ['compact', 'Compact']].map(([value, label]) => {
        const b = el('button', null, label);
        b.type = 'button';
        b.addEventListener('click', () => {
            profile.density = value;
            saveProfile(); applyAppearance(); render();
        });
        densityRow.append(b);
        return [value, b];
    });
    const fontRow = el('div', 'pf-row');
    fontRow.append(el('label', null, 'Text size'));
    els.font = el('input');
    els.font.type = 'range';
    els.font.min = '0.85';
    els.font.max = '1.3';
    els.font.step = '0.05';
    els.font.setAttribute('aria-label', 'Text size');
    els.font.addEventListener('input', () => {
        profile.fontScale = Number(els.font.value) || 1;
        saveProfile(); applyAppearance();
    });
    const motionLabel = el('label');
    els.motion = el('input');
    els.motion.type = 'checkbox';
    els.motion.addEventListener('change', () => {
        profile.reduceMotion = els.motion.checked;
        saveProfile(); applyAppearance();
    });
    motionLabel.append(els.motion, document.createTextNode(' Reduce motion'));
    fontRow.append(els.font, motionLabel);
    panel.append(els.themeRow, accentRow, densityRow, fontRow);

    // Stats (local only, computed live)
    panel.append(el('h3', null, 'Your stats (this device)'));
    els.stats = el('div', 'pf-stats');
    panel.append(els.stats, el('p', 'pf-note',
        'Counted locally in your browser. Nothing is uploaded or shared.'));

    // Export / import / reset
    const ioRow = el('div', 'pf-row');
    const exportBtn = el('button', null, 'Export JSON');
    exportBtn.type = 'button';
    exportBtn.addEventListener('click', () => {
        const blob = new Blob([exportJson(profile)], { type: 'application/json' });
        const a = el('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'g4f-profile.json';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
    const importBtn = el('button', null, 'Import JSON');
    importBtn.type = 'button';
    const file = el('input');
    file.type = 'file';
    file.accept = 'application/json';
    file.hidden = true;
    importBtn.addEventListener('click', () => file.click());
    file.addEventListener('change', async () => {
        try {
            profile = parseImport(await file.files[0].text());
            saveProfile(); applyAppearance(); render();
            setStatus('Profile imported.');
        } catch (e) { setStatus(`Import failed: ${e.message}`); }
        file.value = '';
    });
    const resetBtn = el('button', null, 'Reset');
    resetBtn.type = 'button';
    resetBtn.addEventListener('click', () => {
        profile = sanitizeProfile(null);
        record('visit');
        applyAppearance(); render();
        setStatus('Profile reset.');
    });
    ioRow.append(exportBtn, importBtn, resetBtn, file);
    els.status = el('p', 'pf-note');
    els.status.setAttribute('role', 'status');
    panel.append(ioRow, els.status);

    document.body.append(panel);
    els.panel = panel;
}

function renderThemes() {
    els.themeRow.textContent = '';
    const presets = window.ThemeManager?.getPresets?.() || {};
    const keys = Object.keys(presets).slice(0, 8);
    if (!keys.length) {
        els.themeRow.append(el('span', 'pf-note', 'Theme presets unavailable (theme manager off).'));
        return;
    }
    const current = window.ThemeManager.getCurrentTheme?.();
    for (const key of keys) {
        const b = el('button', null, presets[key].name || key);
        b.type = 'button';
        b.setAttribute('aria-pressed', String(key === current));
        b.addEventListener('click', () => {
            if (window.ThemeManager.setPreset(key)) {
                profile.theme = key;
                record('theme');
                applyAppearance(); render();
            }
        });
        els.themeRow.append(b);
    }
}

async function renderStats() {
    const stats = computeStats(profile.events);
    const conversations = document.querySelectorAll('#box_conversations > *').length;
    let storage = '—';
    try {
        const est = await navigator.storage?.estimate?.();
        if (est?.usage != null) storage = `${(est.usage / 1048576).toFixed(1)} MB`;
    } catch (e) { /* estimate unavailable */ }
    const cards = [
        [stats.streak, 'day streak'],
        [stats.visitDays, 'visit days'],
        [conversations, 'conversations'],
        [stats.counts['theme'] || 0, 'theme picks'],
        [stats.counts['profile-save'] || 0, 'profile saves'],
        [storage, 'site storage'],
    ];
    els.stats.textContent = '';
    for (const [value, label] of cards) {
        const card = el('div', 'pf-stat');
        card.append(el('b', null, String(value)), el('span', 'pf-note', label));
        els.stats.append(card);
    }
}

function render() {
    if (!els.panel) return;
    els.avatar.textContent = profile.avatar || initials(profile.name);
    els.title.textContent = profile.name || 'Your profile';
    els.subtitle.textContent = profile.bio || 'Local profile — only on this device';
    if (document.activeElement !== els.name) els.name.value = profile.name;
    if (document.activeElement !== els.bio) els.bio.value = profile.bio;
    for (const [emoji, b] of els.avatarBtns) b.setAttribute('aria-pressed', String(emoji === profile.avatar));
    for (const [color, b] of els.accentBtns) b.setAttribute('aria-pressed', String(color === profile.accent));
    for (const [value, b] of els.densityBtns) b.setAttribute('aria-pressed', String(value === profile.density));
    els.font.value = String(profile.fontScale);
    els.motion.checked = profile.reduceMotion;
    renderThemes();
    renderStats();
}

function togglePanel(force) {
    buildPanel();
    open = force != null ? force : !open;
    els.panel.classList.toggle('open', open);
    if (open) render();
}

function load() {
    loadProfile();
    recordVisit();
    applyAppearance();
    // Hidden by default: nothing is injected until the user enables this
    // addon in the Addon Manager; then only a sidebar entry appears.
    if (window.ChatAddonHost?.sidebar) {
        window.ChatAddonHost.sidebar.register({
            id: 'profile-btn',
            title: 'Profile',
            label: 'Profile',
            ariaLabel: 'Open profile, themes and stats',
            icon: 'fa-solid fa-circle-user',
            order: 95,
            onClick: () => togglePanel(),
        });
    } else {
        const btn = el('button', null, '👤 Profile');
        btn.id = 'profile-btn';
        btn.type = 'button';
        btn.style.cssText = 'position:fixed;bottom:16px;left:16px;z-index:9400;border-radius:999px;padding:8px 14px;cursor:pointer';
        btn.addEventListener('click', () => togglePanel());
        document.body.append(btn);
    }
}

function unload() {
    window.ChatAddonHost?.sidebar?.unregister?.('profile-btn');
    document.getElementById('profile-panel')?.remove();
    document.getElementById('profile-css')?.remove();
    document.getElementById('profile-btn')?.remove();
    document.body.classList.remove('g4f-profile-compact');
    open = false;
    for (const key of Object.keys(els)) delete els[key];
}

if (typeof window !== 'undefined' && window.ChatAddons) {
    window.ChatAddons.register({
        id: PROFILE_ID,
        name: 'Profile, Themes & Stats',
        version: '1.0.0',
        description: 'Hidden until enabled: local profile (name/avatar/bio), quick themes, accent, density, text size and private on-device stats.',
        author: 'g4f',
        builtin: true,
        defaultEnabled: false,
        permissions: ['ui:sidebar', 'storage:local'],
        load,
        unload,
    });
}

export default { sanitizeProfile, initials, computeStats, parseImport, exportJson, toggleProfile: togglePanel };
