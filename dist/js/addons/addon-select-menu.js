/* ================================================================== *
 * Addon: Hover Select Menus
 *
 * Replaces the native provider/model <select> dropdowns with custom
 * menus that open on hover (mouse) or tap (touch), include a search
 * filter, group options by
 * <optgroup>, and display the current selection as text.  The native
 * <select> stays in the DOM as source of truth.
 *
 * Close triggers: mouseout, focus loss, item selection, Escape,
 * outside click, scroll, window blur.
 * ================================================================== */

(function () {
    'use strict';

    const CSS_ID   = 'g4f-sm-css';
    const CLS      = 'g4f-sm';
    const CLS_OPEN = 'g4f-sm--open';
    const DELAY    = 200;   // ms before mouseout closes

    // Dedup: the page may load this module twice (direct tag + v2.js import).
    const G = window.__g4fSM || (window.__g4fSM = { ready: false, items: [] });

    // ── CSS ──────────────────────────────────────────────────────────
    const CSS = `
/* Host wrapper */
.${CLS}{ position:relative; display:inline-flex; min-width:0; vertical-align:middle }
.${CLS} > select{ position:absolute; opacity:0; pointer-events:none; width:100%; height:100% }

/* Trigger button (shows selected value) */
.${CLS}-btn{
  display:inline-flex; align-items:center; gap:4px;
  box-sizing:border-box; width:100%; min-width:120px; max-width:min(340px, 60vw);
  padding:8px 10px 8px 12px;
  border:1px solid var(--blur-border, rgba(255,255,255,.12));
  border-radius:var(--border-radius-1, 8px);
  background:var(--colour-1, #111113);
  color:var(--colour-3, #e0e0e0);
  font:inherit; font-size:13px; cursor:pointer;
  transition:border-color .15s, box-shadow .15s;
  overflow:hidden; white-space:nowrap; text-overflow:ellipsis;
}
.${CLS}-btn:focus-visible{ outline:2px solid var(--accent, #ff5a1f); outline-offset:2px }
.${CLS}--open .${CLS}-btn{
  border-color:var(--accent, #ff5a1f);
  box-shadow:0 0 0 2px var(--accent-glow, rgba(255, 90, 31,.25));
}
.${CLS}-btn-text{ flex:1 1 auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; text-align:left }
.${CLS}-btn-caret{ flex:0 0 auto; font-size:10px; opacity:.5 }

/* Dropdown panel */
.${CLS}-panel{
  position:fixed; z-index:10050;
  display:flex; flex-direction:column;
  min-width:220px; max-width:min(900px, calc(100vw - 16px));
  background:var(--colour-1, #111113);
  color:var(--colour-3, #e0e0e0);
  border:1px solid var(--blur-border, rgba(255,255,255,.12));
  border-radius:var(--border-radius-2, 12px);
  box-shadow:0 16px 48px rgba(0,0,0,.5);
  overflow:hidden;
}
/* The author "display:flex" above outranks the UA "[hidden]{display:none}",
   so an explicit rule is required for close() to actually hide the panel. */
.${CLS}-panel[hidden]{ display:none !important }
.${CLS}-search{
  flex:0 0 auto; padding:6px;
  border-bottom:1px solid var(--blur-border, rgba(255,255,255,.12));
}
.${CLS}-search input{
  width:100%; box-sizing:border-box;
  padding:7px 10px;
  border:1px solid var(--blur-border, rgba(255,255,255,.12));
  border-radius:var(--border-radius-1, 8px);
  background:var(--input-bg, var(--colour-5, #1b1b1e));
  color:inherit; font:inherit; font-size:13px; outline:none;
}
.${CLS}-search input:focus{
  border-color:var(--accent, #ff5a1f);
  box-shadow:0 0 0 2px var(--accent-glow, rgba(255, 90, 31,.25));
}
.${CLS}-list{
  flex:1 1 auto; overflow-y:auto; overscroll-behavior:contain;
  padding:4px; max-height:320px;
}
.${CLS}-group{
  padding:7px 10px 3px; font-size:10px; font-weight:700;
  letter-spacing:.08em; text-transform:uppercase;
  color:var(--colour-4, rgba(255,255,255,.45));
}
.${CLS}-row{
  display:flex; align-items:center; gap:6px;
  width:100%; box-sizing:border-box;
  padding:7px 10px; border:0;
  border-radius:var(--border-radius-1, 8px);
  background:transparent; color:inherit;
  font:inherit; font-size:13px; text-align:left; cursor:pointer;
}
.${CLS}-row:hover, .${CLS}-row.active{ background:var(--button-hover, rgba(255,255,255,.06)) }
.${CLS}-row.selected{ color:var(--accent, #ff5a1f) }
.${CLS}-row.selected::after{ content:"✓"; flex:0 0 auto; font-size:11px }
.${CLS}-row.disabled{ opacity:.45 }
.${CLS}-row.disabled:not(.clickable){ cursor:default }
.${CLS}-row.disabled.clickable{ cursor:pointer }
.${CLS}-row-badge{ flex:0 0 auto; font-size:10px; font-weight:700; letter-spacing:.04em; text-transform:uppercase; padding:1px 6px; border:1px solid currentColor; border-radius:999px }
.${CLS}-row-text{ flex:1 1 auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.${CLS}-row-text:hover{ flex:1 1 auto; }
.${CLS}-empty{
  padding:14px 10px; text-align:center;
  color:var(--colour-4, rgba(255,255,255,.45)); font-size:13px;
}
.${CLS}-hint{
  padding:8px 10px 2px; font-size:11px; font-style:italic;
  color:var(--colour-4, rgba(255,255,255,.35));
}
.${CLS}-tip{
  position:fixed; z-index:10051;
  max-width:min(720px, calc(100vw - 16px));
  padding:6px 10px;
  background:var(--colour-1, #111113);
  color:var(--colour-3, #e0e0e0);
  border:1px solid var(--blur-border, rgba(255,255,255,.12));
  border-radius:8px;
  box-shadow:0 8px 24px rgba(0,0,0,.5);
  font-size:12px; line-height:1.35;
  overflow-wrap:anywhere;
  pointer-events:none;
}
.${CLS}-tip[hidden]{ display:none !important }
@media (pointer:coarse){
  .${CLS}-btn{ touch-action:manipulation; -webkit-tap-highlight-color:transparent }
  .${CLS}-row{ padding:11px 10px; touch-action:manipulation; -webkit-tap-highlight-color:transparent }
  .${CLS}-search input{ font-size:16px }
  .${CLS}-list{ max-height:min(320px, 50dvh) }
}
`;

    function t(s) { try { return window.framework?.translate?.(s) || s; } catch { return s; } }
    function label(o) { return (o.label || o.textContent || o.value || '').replace(/\s+/g,' ').trim(); }

    // ── Hover tooltip (shows the full, untruncated option name) ────────
    let tipEl = null;
    function getTip() {
        if (!tipEl) {
            tipEl = document.createElement('div');
            tipEl.className = `${CLS}-tip`;
            tipEl.hidden = true;
            document.body.appendChild(tipEl);
        }
        return tipEl;
    }
    function hideTip() { if (tipEl) tipEl.hidden = true; }
    function showTip(text, rect) {
        const el = getTip();
        el.textContent = text;
        el.hidden = false;
        const m = 8, vw = window.innerWidth, vh = window.innerHeight;
        const w = Math.min(el.offsetWidth, vw - m * 2);
        let left = Math.min(rect.left, vw - m - w);
        if (left < m) left = m;
        el.style.left = left + 'px';
        const below = vh - rect.bottom - m;
        const above = rect.top - m;
        if (below < el.offsetHeight + 8 && above > below) {
            el.style.top = 'auto';
            el.style.bottom = (vh - rect.top + 6) + 'px';
        } else {
            el.style.bottom = 'auto';
            el.style.top = (rect.bottom + 6) + 'px';
        }
    }

    function injectCSS() {
        if (document.getElementById(CSS_ID)) return;
        const el = document.createElement('style');
        el.id = CSS_ID; el.textContent = CSS;
        document.head.appendChild(el);
    }

    // ── Single menu instance ─────────────────────────────────────────
    function create(select, kind) {
        if (!select || select.dataset.g4fSM) return null;
        select.dataset.g4fSM = '1';

        // Wrap
        const wrap = document.createElement('span');
        wrap.className = `${CLS} ${CLS}-${kind}`;
        select.parentNode.insertBefore(wrap, select);
        wrap.appendChild(select);

        // Trigger button
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `${CLS}-btn`;
        btn.setAttribute('aria-haspopup', 'listbox');
        btn.setAttribute('aria-expanded', 'false');
        const btnText = document.createElement('span');
        btnText.className = `${CLS}-btn-text`;
        const btnCaret = document.createElement('span');
        btnCaret.className = `${CLS}-btn-caret`;
        btnCaret.textContent = '▾';
        btn.append(btnText, btnCaret);
        wrap.appendChild(btn);

        // Panel
        const panel = document.createElement('div');
        panel.className = `${CLS}-panel`;
        panel.hidden = true;
        panel.setAttribute('role', 'listbox');
        const searchWrap = document.createElement('div');
        searchWrap.className = `${CLS}-search`;
        const input = document.createElement('input');
        input.type = 'search'; input.autocomplete = 'off';
        input.placeholder = kind === 'model' ? t('Search models…') : t('Search providers…');
        input.setAttribute('aria-label', input.placeholder);
        searchWrap.appendChild(input);
        const list = document.createElement('div');
        list.className = `${CLS}-list`;
        panel.append(searchWrap, list);
        document.body.appendChild(panel);

        let isOpen = false, timer = null, activeIdx = -1, tipRow = null;
        let prevFocus = null; // element focused before the search input took focus
        const savedTab = select.getAttribute('tabindex');
        select.setAttribute('tabindex', '-1');

        // ── Helpers ──
        function selOpt() { return select.options[select.selectedIndex] || null; }

        function syncLabel() {
            const o = selOpt();
            const kindLabel = kind === 'model' ? t('Model') : t('Provider');
            const txt = o ? label(o) : kindLabel;
            btnText.textContent = txt;
            btn.title = txt;
            btn.setAttribute('aria-label', txt === kindLabel ? txt : kindLabel + ': ' + txt);
        }

        function match(opt, q) {
            if (!q) return true;
            return (label(opt) + ' ' + opt.value).toLowerCase().includes(q);
        }

        function buildRows() {
            hideTip();
            tipRow = null;
            const q = input.value.trim().toLowerCase();
            const frag = document.createDocumentFragment();
            let n = 0;
            for (const child of select.children) {
                if (child.tagName === 'OPTGROUP') {
                    const opts = [...child.children].filter(o => o.tagName === 'OPTION' && !o.hidden && match(o, q));
                    if (!opts.length) continue;
                    const g = document.createElement('div');
                    g.className = `${CLS}-group`;
                    g.textContent = child.label;
                    frag.appendChild(g);
                    for (const o of opts) { frag.appendChild(makeRow(o)); n++; }
                } else if (child.tagName === 'OPTION' && !child.hidden && match(child, q)) {
                    frag.appendChild(makeRow(child)); n++;
                }
            }
            list.replaceChildren();
            if (n === 0) {
                const empty = document.createElement('div');
                empty.className = `${CLS}-empty`;
                empty.textContent = t('No results');
                list.appendChild(empty);
            } else {
                list.appendChild(frag);
                if (select.options.length <= 1) {
                    const hint = document.createElement('div');
                    hint.className = `${CLS}-hint`;
                    hint.textContent = kind === 'provider'
                        ? t('Loading providers…')
                        : (document.getElementById('provider')?.options.length > 1 ? t('Loading models…') : t('Select a provider first'));
                    list.appendChild(hint);
                }
            }
            activeIdx = -1;
        }

        function makeRow(opt) {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = `${CLS}-row`;
            row.dataset.idx = String(opt.index);
            // Disabled providers stay visible (greyed + badge) and remain
            // clickable/selectable; disabled model rows (info entries)
            // stay inert.
            const groupDisabled = opt.parentElement?.tagName === 'OPTGROUP' && opt.parentElement.disabled;
            const isDisabled = opt.disabled || groupDisabled;
            const clickable = kind === 'provider';
            if (isDisabled) row.classList.add('disabled');
            if (isDisabled && clickable) row.classList.add('clickable');
            if (opt.selected) row.classList.add('selected');
            if (isDisabled) row.setAttribute('aria-disabled', 'true');
            const name = label(opt);
            const txt = document.createElement('span');
            txt.className = `${CLS}-row-text`;
            txt.textContent = name;
            row.appendChild(txt);
            if (isDisabled && clickable) {
                const badge = document.createElement('span');
                badge.className = `${CLS}-row-badge`;
                badge.textContent = t('disabled');
                row.appendChild(badge);
            }
            return row;
        }

        function rows() { return [...list.querySelectorAll(`.${CLS}-row:not(.disabled), .${CLS}-row.clickable`)]; }

        function highlight(idx) {
            const all = rows();
            if (!all.length) return;
            all.forEach(r => r.classList.remove('active'));
            activeIdx = Math.max(0, Math.min(idx, all.length - 1));
            all[activeIdx].classList.add('active');
            all[activeIdx].scrollIntoView({ block: 'nearest' });
        }

        function pos() {
            const r = btn.getBoundingClientRect();
            const vw = window.innerWidth, vh = window.innerHeight, m = 8;
            // Reset to auto so scrollWidth reports the natural content width;
            // otherwise the previously applied inline width sticks and the
            // panel never grows to fit longer model names.
            panel.style.width = 'auto';
            const maxW = Math.min(900, vw - m * 2);
            const w = Math.min(Math.max(panel.scrollWidth || 240, 240), maxW);
            let left = r.left;
            if (left + w > vw - m) left = vw - m - w;
            if (left < m) left = m;
            const below = vh - r.bottom - m, above = r.top - m;
            const up = below < 220 && above > below;
            const mh = Math.max(140, Math.min(360, (up ? above : below) - 8));
            panel.style.width = w + 'px';
            panel.style.maxHeight = mh + 'px';
            panel.style.left = left + 'px';
            if (up) { panel.style.top = 'auto'; panel.style.bottom = (vh - r.top + 4) + 'px'; }
            else    { panel.style.bottom = 'auto'; panel.style.top = (r.bottom + 4) + 'px'; }
        }

        // ── Open / Close ──
        function open(opts) {
            if (isOpen) return;
            clearTimeout(timer);
            isOpen = true;
            buildRows();
            panel.hidden = false;
            wrap.classList.add(CLS_OPEN);
            btn.setAttribute('aria-expanded', 'true');
            pos();
            list.querySelector(`.${CLS}-row.selected`)?.scrollIntoView({ block: 'nearest' });
            // Focus the search field whenever the menu opens (hover included),
            // except on touch devices where it would pop up the keyboard.
            if (!window.matchMedia('(pointer:coarse)').matches) {
                const active = document.activeElement;
                prevFocus = active && active !== document.body && active !== btn ? active : null;
                input.focus({ preventScroll: true });
            }
        }

        function close() {
            hideTip();
            if (!isOpen) return;
            clearTimeout(timer);
            isOpen = false;
            panel.hidden = true;
            wrap.classList.remove(CLS_OPEN);
            btn.setAttribute('aria-expanded', 'false');
            input.value = '';
            activeIdx = -1;
            syncLabel();
            // Hand focus back (e.g. to the chat input) instead of leaving it
            // on the now hidden search field. Callers that focus something
            // themselves (pick, Escape) run after this and win.
            if (document.activeElement === input) {
                const back = prevFocus && prevFocus.isConnected ? prevFocus : null;
                if (back) back.focus({ preventScroll: true }); else input.blur();
            }
            prevFocus = null;
        }

        function delayClose() { clearTimeout(timer); timer = setTimeout(close, DELAY); }
        function cancelClose() { clearTimeout(timer); }

        function pick(row) {
            if (!row || (row.classList.contains('disabled') && !row.classList.contains('clickable'))) return;
            const opt = select.options[+row.dataset.idx];
            if (!opt) return;
            const groupDisabled = opt.parentElement?.tagName === 'OPTGROUP' && opt.parentElement.disabled;
            if ((opt.disabled || groupDisabled) && kind !== 'provider') return;
            select.selectedIndex = opt.index;
            select.dispatchEvent(new Event('input', { bubbles: true }));
            select.dispatchEvent(new Event('change', { bubbles: true }));
            close();
            btn.focus({ preventScroll: true });
        }

        // ── Events ──

        // Hover open/close (mouse only)
        btn.addEventListener('pointerenter', e => {
            if (e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
            cancelClose(); open();
        });
        wrap.addEventListener('pointerleave', e => {
            if (e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
            delayClose();
        });
        panel.addEventListener('pointerenter', e => {
            if (e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
            cancelClose();
        });
        panel.addEventListener('pointerleave', e => {
            if (e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
            delayClose();
        });

        // Click toggle
        btn.addEventListener('click', e => { e.preventDefault(); isOpen ? close() : open({ focus: true }); });

        // Keyboard on trigger
        btn.addEventListener('keydown', e => {
            if (['Enter',' ','ArrowDown','ArrowUp'].includes(e.key)) { e.preventDefault(); open({ focus: true }); }
            else if (e.key === 'Escape') { e.preventDefault(); close(); }
        });

        // Filter input
        input.addEventListener('input', () => { buildRows(); if (isOpen) pos(); });
        input.addEventListener('keydown', e => {
            if (e.key === 'Escape') { e.preventDefault(); close(); btn.focus({ preventScroll: true }); }
            else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault(); highlight(activeIdx + (e.key === 'ArrowDown' ? 1 : -1));
            } else if (e.key === 'Enter') {
                e.preventDefault(); const r = rows(); pick(r[activeIdx] || r[0]);
            }
        });

        // List interaction
        list.addEventListener('pointerover', e => {
            if (e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
            const row = e.target.closest(`.${CLS}-row`);
            if (row === tipRow) return;
            tipRow = row;
            if (!row) { hideTip(); return; }
            // Reveal the full name when it is visually truncated (ellipsis).
            const text = row.querySelector(`.${CLS}-row-text`);
            if (text && text.scrollWidth > text.clientWidth + 1) {
                showTip(text.textContent, row.getBoundingClientRect());
            } else {
                hideTip();
            }
            if (row.classList.contains('disabled') && !row.classList.contains('clickable')) return;
            const all = rows(), i = all.indexOf(row);
            if (i !== activeIdx) highlight(i);
        });
        list.addEventListener('pointerleave', () => { tipRow = null; hideTip(); });
        list.addEventListener('scroll', hideTip, { passive: true });
        list.addEventListener('click', e => {
            const row = e.target.closest(`.${CLS}-row`);
            if (row) pick(row);
        });

        // Close on outside click
        function onDown(e) { if (!isOpen) return; if (!wrap.contains(e.target) && !panel.contains(e.target)) close(); }
        // Close on scroll
        function onScroll(e) { if (!isOpen) return; if (!panel.contains(e.target)) close(); }
        // Close on Escape (global)
        function onKey(e) { if (isOpen && e.key === 'Escape') { e.preventDefault(); close(); btn.focus({ preventScroll: true }); } }
        // Close on focus moving away
        function onFocusIn(e) { if (!isOpen) return; if (!wrap.contains(e.target) && !panel.contains(e.target)) close(); }
        // Close on window blur
        function onBlur() { close(); }

        function onResize() { if (isOpen) pos(); }
        window.addEventListener('resize', onResize);
        document.addEventListener('pointerdown', onDown, true);
        document.addEventListener('scroll', onScroll, true);
        document.addEventListener('keydown', onKey, true);
        document.addEventListener('focusin', onFocusIn, true);
        window.addEventListener('blur', onBlur);

        // Mirror native select changes
        select.addEventListener('change', syncLabel);
        select.addEventListener('input', syncLabel);

        // Watch for option list mutations (addons fill models asynchronously)
        let mutTimer = null;
        const obs = new MutationObserver(() => {
            clearTimeout(mutTimer);
            mutTimer = setTimeout(() => { syncLabel(); if (isOpen) { buildRows(); pos(); } }, 30);
        });
        obs.observe(select, { childList: true, subtree: true, attributes: true,
            attributeFilter: ['label','disabled','selected','value','hidden'] });

        syncLabel();

        // Auto-open if pointer already hovering when addon loads
        requestAnimationFrame(() => {
            try { if (G.ready && !window.matchMedia('(pointer:coarse)').matches && btn.matches(':hover')) open(); } catch {}
        });

        const inst = {
            close,
            destroy() {
                close();
                clearTimeout(mutTimer); obs.disconnect();
                document.removeEventListener('pointerdown', onDown, true);
                document.removeEventListener('scroll', onScroll, true);
                document.removeEventListener('keydown', onKey, true);
                document.removeEventListener('focusin', onFocusIn, true);
                window.removeEventListener('blur', onBlur);
                window.removeEventListener('resize', onResize);
                panel.remove();
                if (wrap.parentNode) wrap.parentNode.insertBefore(select, wrap);
                wrap.remove();
                select.removeAttribute('tabindex');
                if (savedTab !== null) select.setAttribute('tabindex', savedTab);
                delete select.dataset.g4fSM;
            },
        };
        G.items.push(inst);
        return inst;
    }

    // ── Init / Teardown ──────────────────────────────────────────────
    function init() {
        // Touch included: the native <select> cannot pick disabled
        // providers, so the custom menu (greyed + badge, still
        // clickable) must run there too. Hover handlers are gated to
        // mouse/pen; on touch the trigger click toggles the panel and
        // an outside tap closes it.
        if (G.ready) return;
        G.ready = true;
        injectCSS();
        create(document.getElementById('model'), 'model');
        create(document.getElementById('provider'), 'provider');
    }

    function teardown() {
        if (!G.ready) return;
        G.ready = false;
        while (G.items.length) {
            try { G.items.pop().destroy(); } catch (e) { console.warn('[select-menu]', e); }
        }
        hideTip();
        tipEl?.remove();
        tipEl = null;
        document.getElementById(CSS_ID)?.remove();
    }

    // ── Addon registration ───────────────────────────────────────────
    const desc = {
        id: 'builtin:select-menu',
        name: 'Hover Select Menus',
        version: '2.0.0',
        description: 'Provider and model menus that open on hover or tap with search filter and selected-value display.',
        author: 'g4f',
        builtin: true,
        permissions: ['dom:read', 'dom:write'],
        load() { init(); },
        unload() { teardown(); },
    };

    let attempts = 0;
    function reg() {
        if (!window.ChatAddons?.register) {
            if (attempts++ < 200) setTimeout(reg, 50);
            return;
        }
        if (!window.ChatAddons.get?.(desc.id)) window.ChatAddons.register(desc);
        const go = () => {
            const a = window.ChatAddons.get?.(desc.id);
            if (!a?._active) Promise.resolve(window.ChatAddons.enable(desc.id)).catch(() => {});
        };
        if (typeof window.ChatAddons.boot === 'function') {
            Promise.resolve(window.ChatAddons.boot()).then(go, go);
        } else { go(); }
    }

    init();
    reg();

    window.SelectMenu = { init, teardown };
})();

export default {};
