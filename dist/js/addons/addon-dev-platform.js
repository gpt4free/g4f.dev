/* ================================================================== *
 * Addon: Developer Platform (opt-in, hidden until enabled)          *
 *                                                                    *
 * g4f as an open-source developer platform, not just a chat: an     *
 * interactive dashboard that visualises a project (file tree, code  *
 * editor, live preview, activity log) instead of only printing      *
 * text. Voice (or typed) commands are translated into tool calls:   *
 * "baue eine Landingpage für ein Café" / "build a landing page"     *
 * becomes create_landing_page, which asks the backend (model        *
 * "auto", over the backend WebSocket when up) to generate the       *
 * files and drops them into the project. Local tools (create/open/  *
 * preview/download files) run instantly on-device; generated code   *
 * is previewed in a sandboxed iframe and never executed in-page.    *
 * ================================================================== */

const DEV_ID = 'builtin:dev-platform';
const STORAGE_KEY = 'g4f.devPlatform.v1';

// ------------------------------------------------------------------
// Pure helpers (unit-tested in scripts/dev-platform.test.mjs)
// ------------------------------------------------------------------

export function slugify(text) {
    return String(text || 'project')
        .toLowerCase()
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .replace(/ß/g, 'ss')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'project';
}

export function safePath(path) {
    const clean = String(path || '')
        .replace(/\\/g, '/')
        .split('/')
        .filter((part) => part && part !== '.' && part !== '..')
        .join('/');
    return clean.slice(0, 120) || 'index.html';
}

const LANG_EXT = {
    html: 'html', css: 'css', javascript: 'js', js: 'js', typescript: 'ts',
    ts: 'ts', python: 'py', py: 'py', json: 'json', markdown: 'md', md: 'md',
    text: 'txt', txt: 'txt', svg: 'svg', xml: 'xml', sh: 'sh', bash: 'sh',
};

// Split a model reply into files: ```html index.html fences, or a
// `### path/to/file.ext` heading before a fence. Bare fences get a
// generated name from their language.
export function parseCodeBlocks(text) {
    const files = [];
    const used = new Set();
    const fence = /```([a-zA-Z0-9_+-]*)(?:[ \t]+([^\n`]+))?\n([\s\S]*?)```/g;
    let match;
    let index = 0;
    while ((match = fence.exec(String(text || ''))) !== null) {
        index += 1;
        const lang = (match[1] || '').toLowerCase();
        // "index.html", title="index.html" or file: index.html
        let name = (match[2] || '').trim()
            .replace(/^\{?(?:title|file(?:name)?|path)\s*[=:]\s*/i, '')
            .replace(/^["']|["'}]+$/g, '');
        if (!name) {
            const before = String(text).slice(Math.max(0, match.index - 120), match.index);
            const heading = before.match(/(?:^|\n)#{1,4}\s+`?([\w./-]+\.[a-zA-Z0-9]+)`?\s*$/);
            if (heading) name = heading[1];
        }
        if (!name) name = index === 1 && (lang === 'html' || !lang)
            ? 'index.html'
            : `file-${index}.${LANG_EXT[lang] || 'txt'}`;
        name = safePath(name);
        if (used.has(name)) {
            const dot = name.lastIndexOf('.');
            name = dot > 0 ? `${name.slice(0, dot)}-${index}${name.slice(dot)}` : `${name}-${index}`;
        }
        used.add(name);
        files.push({ path: name, content: match[3].replace(/\n$/, '') });
    }
    return files;
}

// Voice / typed command -> tool call. German + English, deliberately
// small and predictable: unknown commands become generate_code so the
// backend model can still act on them.
export function parseVoiceCommand(raw) {
    const text = String(raw || '').trim();
    if (!text) return { tool: 'help', args: {} };

    // File names keep their case, and are no part of the command: "new file
    // show.html" shows nothing, and "create file app.js" builds no app.
    const fileMatch = text.match(/(?<![\w./-])([\w./-]+\.(?:html|css|jsx?|tsx?|py|json|md|txt|svg))(?![\w-])/i);
    const lower = (fileMatch ? text.replace(fileMatch[1], ' ') : text).toLowerCase();
    // "add a reset button" is a coding request, "reset" is a command.
    const coding = /\b(add|build|change|code|create|fix|generate|implement|improve|make|put|style|update|use|write|baue?|erstelle?|generiere?|mach|nutze|schreibe?)\b|(?:füge?|ändere)\b/.test(lower);

    if (/^(hilfe|help|was kannst du|what can you do)\b/.test(lower)) {
        return { tool: 'help', args: {} };
    }
    const create = lower.match(/\b(?:neue datei|new file|datei erstellen|create (?:a )?(?:new )?file)\b(.*)/);
    const named = create?.[1].trim() && text.match(/\b(?:datei|file)\s+(?:named\s+|called\s+)?([\w./-]+)$/i);
    // Not for "create a file upload form".
    if (create && (fileMatch || named || !create[1].trim())) {
        return { tool: 'create_file', args: { path: safePath(fileMatch?.[1] || named?.[1] || 'untitled.txt') } };
    }
    if (/\b(landing ?page|landingpage|webseite|website|homepage|web ?app|app)\b/.test(lower)
        && /\b(baue?|erstelle?|mach|generiere?|build|create|make|generate)\b/.test(lower)) {
        const topic = text
            .replace(/.*?\b(?:für|fuer|for)\b\s*/i, '')
            .replace(/^(baue?|erstelle?|mach|build|create|make)\b.*$/i, '')
            .trim();
        return { tool: 'create_landing_page', args: { topic: topic || text, prompt: text } };
    }
    if (coding) return { tool: 'generate_code', args: { prompt: text } };
    if (fileMatch && /^\s*(?:(?:bitte|please)\s+)?(öffne|offne|open|zeige|show)\b/.test(lower)) {
        return { tool: 'open_file', args: { path: safePath(fileMatch[1]) } };
    }
    if (fileMatch && /^\s*(?:(?:bitte|please)\s+)?(lösche|losche|delete|remove)\b(?!.*\b(?:from|aus|in)\b)/.test(lower)) {
        return { tool: 'delete_file', args: { path: safePath(fileMatch[1]) } };
    }
    if (/\b(vorschau|preview|anzeigen|show|run|ausführen|starten)\b/.test(lower)
        && !/\b(datei|file)\b/.test(lower)) {
        return { tool: 'run_preview', args: {} };
    }
    if (/\b(dateien|files|liste|list|projekt anzeigen)\b/.test(lower)) {
        return { tool: 'list_files', args: {} };
    }
    if (/\b(herunterladen|download|export)\b/.test(lower)) {
        return { tool: 'download_project', args: {} };
    }
    if (/\b(leeren|clear|zurücksetzen|reset)\b/.test(lower)) {
        return { tool: 'clear_project', args: {} };
    }
    if (/\b(speichern|save)\b/.test(lower)) {
        return { tool: 'save_file', args: {} };
    }
    // Anything else is a coding request for the backend model.
    return { tool: 'generate_code', args: { prompt: text } };
}

export function starterProject(topic = 'My Project') {
    const title = String(topic || 'My Project').slice(0, 80);
    return {
        name: slugify(title),
        files: {
            'index.html': `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${title}</title>\n<link rel="stylesheet" href="style.css">\n</head>\n<body>\n<main>\n<h1>${title}</h1>\n<p>Say or type: “build a landing page for …” and the platform generates it here.</p>\n<button id="cta">Get started</button>\n</main>\n<script src="app.js"></script>\n</body>\n</html>`,
            'style.css': 'body{font-family:system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#0f1115;color:#f2f4f8}\nmain{text-align:center;padding:2rem}\nbutton{background:#ff7a1a;border:0;color:#fff;padding:.8rem 1.6rem;border-radius:999px;font-size:1rem;cursor:pointer}',
            'app.js': "document.getElementById('cta')?.addEventListener('click', () => {\n  document.querySelector('p').textContent = 'Built with the g4f developer platform.';\n});",
            'README.md': `# ${title}\n\nGenerated in the g4f developer platform dashboard.\nVoice commands become tool calls; files live in your browser until you download them.\n`,
        },
        active: 'index.html',
    };
}

// Apply a local tool call to a project. Pure: returns {project, log}
// with a new files object; generate_code/create_landing_page are
// handled by the caller (backend) and only logged here.
export function applyToolCall(project, call) {
    const files = { ...project.files };
    let active = project.active;
    let log = '';
    const path = call.args?.path ? safePath(call.args.path) : '';
    switch (call.tool) {
        case 'create_file':
            if (!(path in files)) files[path] = '';
            active = path;
            log = `Created ${path}`;
            break;
        case 'open_file':
            if (path in files) { active = path; log = `Opened ${path}`; }
            else log = `No such file: ${path}`;
            break;
        case 'delete_file':
            if (!(path in files)) { log = `No such file: ${path}`; break; }
            delete files[path];
            if (active === path) active = Object.keys(files)[0] || 'index.html';
            if (!Object.keys(files).length) files['index.html'] = '';
            log = `Deleted ${path}`;
            break;
        case 'list_files':
            log = `Files: ${Object.keys(files).sort().join(', ')}`;
            break;
        case 'clear_project': {
            const fresh = starterProject(project.name);
            return { project: fresh, log: 'Project reset to starter template' };
        }
        case 'save_file':
            log = `Saved ${active}`;
            break;
        case 'run_preview':
            log = 'Preview refreshed';
            break;
        case 'download_project':
            log = 'Project download prepared';
            break;
        case 'help':
            log = 'Try: “build a landing page for a café”, “open style.css”, “new file notes.md”, “preview”, “download”.';
            break;
        default:
            log = `Tool call: ${call.tool}`;
    }
    return { project: { ...project, files, active }, log };
}

export function mergeGeneratedFiles(project, generated) {
    const files = { ...project.files };
    for (const file of generated) files[safePath(file.path)] = file.content;
    const active = generated.find((f) => f.path.endsWith('.html'))?.path
        || generated[0]?.path || project.active;
    return { ...project, files, active: safePath(active) };
}

// ------------------------------------------------------------------
// State
// ------------------------------------------------------------------
const state = {
    open: false,
    busy: false,
    listening: false,
    project: starterProject(),
    log: [],
    recognition: null,
    abort: null,
    els: {},
};

function loadProject() {
    try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
        if (saved?.files && Object.keys(saved.files).length) {
            state.project = {
                name: slugify(saved.name),
                files: Object.fromEntries(
                    Object.entries(saved.files).map(([p, c]) => [safePath(p), String(c)])),
                active: safePath(saved.active || 'index.html'),
            };
            if (!(state.project.active in state.project.files)) {
                state.project.active = Object.keys(state.project.files)[0];
            }
        }
    } catch (e) { /* starter project */ }
}

function saveProject() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state.project)); } catch (e) { /* full */ }
}

// ------------------------------------------------------------------
// Backend generation (model "auto", websocket when up)
// ------------------------------------------------------------------
async function generateFiles(prompt) {
    const backendUrl = window.framework?.backendUrl || '';
    const provider = document.getElementById('provider')?.value || 'AnyProvider';
    const existing = Object.keys(state.project.files).join(', ');
    const body = {
        id: `dev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        provider,
        model: 'auto',
        action: 'next',
        messages: [
            {
                role: 'system',
                content: 'You are the coding agent of the g4f developer platform. '
                    + 'Reply ONLY with complete files as fenced code blocks whose info string is '
                    + '"language path", e.g. ```html index.html. No prose outside the fences. '
                    + 'Prefer a self-contained index.html (inline CSS/JS) unless asked otherwise. '
                    + `Existing project files: ${existing}.`,
            },
            { role: 'user', content: prompt },
        ],
    };
    const overSocket = !!(await window.framework?.backendSocket?.connect?.().catch(() => false));
    const headers = {
        accept: 'text/event-stream',
        'content-type': 'application/json',
        ...(overSocket ? {} : await (window.framework?.getHeaders?.() || {})),
    };
    state.abort = new AbortController();
    const fetchFn = window.framework?.backendFetch
        ? (url, opts) => window.framework.backendFetch(url, opts, fetch)
        : fetch;
    const response = await fetchFn(`${backendUrl}/backend-api/v2/conversation`, {
        method: 'POST', headers, body: JSON.stringify(body), signal: state.abort.signal,
    });
    if (!response.ok || !response.body) {
        throw new Error(`Backend unavailable (HTTP ${response.status})`);
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    let text = '';
    for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
            const payload = line.startsWith('data:') ? line.slice(5).trim() : line.trim();
            if (!payload || payload === '[DONE]') continue;
            let data;
            try { data = JSON.parse(payload); } catch (e) { continue; }
            if (data.type === 'error') throw new Error(data.message || data.error || 'Generation failed');
            if (data.type === 'content' && typeof data.content === 'string') {
                text += data.content;
                setStatus(`Generating… ${text.length} chars`);
            }
        }
    }
    const files = parseCodeBlocks(text);
    if (!files.length) throw new Error('Model returned no code files');
    return files;
}

async function runCommand(raw) {
    const call = parseVoiceCommand(raw);
    addLog(`🎙 “${raw}” → ${call.tool}(${JSON.stringify(call.args)})`);
    if (call.tool === 'create_landing_page' || call.tool === 'generate_code') {
        if (state.busy) { addLog('Still generating, please wait.'); return; }
        state.busy = true;
        renderControls();
        setStatus('Asking the backend model (auto)…');
        try {
            const prompt = call.tool === 'create_landing_page'
                ? `Build a modern, polished landing page for: ${call.args.topic}. `
                    + 'Hero, features, pricing or menu, testimonials and footer. '
                    + 'One self-contained index.html with inline CSS/JS, responsive, no external assets.'
                : call.args.prompt;
            const generated = await generateFiles(prompt);
            state.project = mergeGeneratedFiles(state.project, generated);
            if (call.tool === 'create_landing_page') {
                state.project.name = slugify(call.args.topic);
            }
            saveProject();
            addLog(`Generated ${generated.map((f) => f.path).join(', ')}`);
            setStatus('Done. Preview updated.');
        } catch (e) {
            if (e?.name !== 'AbortError') {
                addLog(`Generation failed: ${e.message || e}. Starter template kept.`);
                setStatus('Generation failed — see log.');
            }
        } finally {
            state.busy = false;
            renderAll();
        }
        return;
    }
    if (call.tool === 'clear_project' && !confirm('Replace all files of this project with the starter template?')) return;
    if (call.tool === 'download_project') downloadProject();
    const result = applyToolCall(state.project, call);
    state.project = result.project;
    saveProject();
    addLog(result.log);
    renderAll();
}

function downloadProject() {
    // One JSON bundle + the active file, no zip dependency.
    const bundle = new Blob(
        [JSON.stringify({ name: state.project.name, files: state.project.files }, null, 2)],
        { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(bundle);
    link.download = `${state.project.name}.g4f-project.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
}

// ------------------------------------------------------------------
// Voice input (Web Speech; typed commands always work)
// ------------------------------------------------------------------
function startListening() {
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
        setStatus('No speech recognition in this browser — type the command instead.');
        return;
    }
    const recognition = new Recognition();
    state.recognition = recognition;
    recognition.lang = document.getElementById('recognition-language')?.value || navigator.language || '';
    recognition.interimResults = true;
    recognition.onresult = (event) => {
        let interim = '';
        for (const result of event.results) {
            if (result.isFinal) {
                state.els.command.value = result[0].transcript.trim();
                runCommand(result[0].transcript.trim());
            } else interim += result[0].transcript;
        }
        if (interim) setStatus(`Listening: ${interim}`);
    };
    recognition.onerror = (e) => {
        if (e.error !== 'aborted' && e.error !== 'no-speech') {
            setStatus(`Speech error: ${e.error}. Type the command instead.`);
        }
    };
    recognition.onend = () => { state.listening = false; renderControls(); };
    recognition.start();
    state.listening = true;
    setStatus('Listening… say “build a landing page for …”');
    renderControls();
}

function stopListening() {
    try { state.recognition?.stop(); } catch (e) { /* stopped */ }
    state.recognition = null;
    state.listening = false;
    renderControls();
}

// ------------------------------------------------------------------
// UI (only exists while the addon is enabled)
// ------------------------------------------------------------------
const CSS = `
#dev-platform-panel{position:fixed;inset:3vh 3vw;z-index:9500;display:none;flex-direction:column;background:var(--background,#121218);color:var(--text,#eee);border:1px solid var(--border,#333);border-radius:16px;box-shadow:0 24px 70px rgba(0,0,0,.55);overflow:hidden;font-size:14px}
#dev-platform-panel.open{display:flex}
#dev-platform-panel header{display:flex;align-items:center;gap:10px;padding:12px 16px;border-bottom:1px solid var(--border,#333)}
#dev-platform-panel header strong{font-size:16px}
#dev-platform-panel header .dp-sub{opacity:.65;font-size:12px;flex:1}
#dev-platform-panel .dp-main{flex:1;display:grid;grid-template-columns:190px 1fr 1fr;min-height:0}
#dev-platform-panel .dp-files{border-right:1px solid var(--border,#333);padding:10px;overflow-y:auto;display:flex;flex-direction:column;gap:4px}
#dev-platform-panel .dp-files button{text-align:left;background:none;border:0;color:inherit;padding:6px 9px;border-radius:8px;cursor:pointer;font:inherit;font-family:ui-monospace,monospace;font-size:12.5px;word-break:break-all}
#dev-platform-panel .dp-files button.active{background:rgba(255,122,26,.18)}
#dev-platform-panel .dp-editor{display:flex;flex-direction:column;min-width:0;border-right:1px solid var(--border,#333)}
#dev-platform-panel .dp-editor textarea{flex:1;background:rgba(255,255,255,.03);color:inherit;border:0;padding:12px;font-family:ui-monospace,SFMono-Regular,monospace;font-size:12.5px;line-height:1.5;resize:none;outline:none;tab-size:2}
#dev-platform-panel .dp-preview{display:flex;flex-direction:column;min-width:0;background:#fff}
#dev-platform-panel .dp-preview iframe{flex:1;border:0;width:100%}
#dev-platform-panel .dp-bar{display:flex;gap:8px;align-items:center;padding:10px 14px;border-top:1px solid var(--border,#333);flex-wrap:wrap}
#dev-platform-panel .dp-bar input{flex:1;min-width:180px;background:rgba(255,255,255,.05);color:inherit;border:1px solid var(--border,#333);border-radius:999px;padding:9px 14px;font:inherit}
#dev-platform-panel button.dp-btn{border:1px solid var(--border,#333);background:rgba(255,255,255,.06);color:inherit;border-radius:999px;padding:8px 14px;cursor:pointer;font:inherit}
#dev-platform-panel button.dp-btn[aria-pressed="true"]{background:var(--accent,#ff7a1a);color:#fff}
#dev-platform-panel .dp-log{max-height:110px;overflow-y:auto;padding:8px 14px;border-top:1px solid var(--border,#333);font-family:ui-monospace,monospace;font-size:12px;white-space:pre-wrap;opacity:.9}
#dev-platform-panel .dp-status{font-size:12px;opacity:.75}
@media (max-width:820px){#dev-platform-panel{inset:0;border-radius:0}#dev-platform-panel .dp-main{grid-template-columns:120px 1fr;grid-template-rows:1fr 1fr}#dev-platform-panel .dp-preview{grid-column:1/3}}
`;

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

function setStatus(text) {
    if (state.els.status) state.els.status.textContent = text;
}

function addLog(line) {
    state.log.push(line);
    if (state.log.length > 80) state.log.shift();
    if (state.els.log) {
        state.els.log.textContent = state.log.join('\n');
        state.els.log.scrollTop = state.els.log.scrollHeight;
    }
}

export function previewHtml({ files, active } = state.project) {
    const htmlPath = active.endsWith('.html') ? active
        : (Object.keys(files).find((p) => p.endsWith('.html')) || 'index.html');
    let html = files[htmlPath] || '<p>No HTML file yet.</p>';
    // Inline sibling css/js so the sandboxed preview is self-contained.
    for (const [path, content] of Object.entries(files)) {
        const name = `(?:\\./|/)?${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`;
        if (path.endsWith('.css')) {
            html = html.replace(new RegExp(`<link[^>]*href=["']${name}["'][^>]*>`, 'g'),
                () => `<style>${content.replace(/<\/style/gi, '<\\/style')}</style>`);
        }
        if (path.endsWith('.js')) {
            // As an address, so that "defer" and type="module" still count.
            html = html.replace(new RegExp(`(<script[^>]*src=)["']${name}["']([^>]*>\\s*</script>)`, 'g'),
                (_, start, end) => `${start}"data:text/javascript;charset=utf-8,${encodeURIComponent(content)}"${end}`);
        }
    }
    return html;
}

function renderFiles() {
    const wrap = state.els.files;
    if (!wrap) return;
    wrap.textContent = '';
    wrap.append(el('div', 'dp-status', `📁 ${state.project.name}`));
    for (const path of Object.keys(state.project.files).sort()) {
        const btn = el('button', path === state.project.active ? 'active' : '', path);
        btn.type = 'button';
        btn.addEventListener('click', () => {
            state.project.active = path;
            saveProject();
            renderAll();
        });
        wrap.append(btn);
    }
    const add = el('button', '', '+ new file');
    add.type = 'button';
    add.addEventListener('click', () => {
        const name = prompt('File name', 'notes.md');
        if (name) runCommand(`new file ${name}`);
    });
    wrap.append(add);
}

function renderEditor() {
    const { editor, fileLabel } = state.els;
    if (!editor) return;
    const content = state.project.files[state.project.active] ?? '';
    if (editor.value !== content) editor.value = content;
    if (fileLabel) {
        fileLabel.textContent = `${state.project.active} · ${content.length} chars · `
            + `${content.split('\n').length} lines`;
    }
}

function renderPreview() {
    if (state.els.preview) state.els.preview.srcdoc = previewHtml();
}

function renderControls() {
    const { mic, run } = state.els;
    if (mic) {
        mic.setAttribute('aria-pressed', String(state.listening));
        mic.textContent = state.listening ? '⏹ Listening' : '🎤 Voice';
    }
    if (run) run.disabled = state.busy;
}

function renderAll() {
    renderFiles();
    renderEditor();
    renderPreview();
    renderControls();
    if (state.els.log) state.els.log.textContent = state.log.join('\n');
}

function buildPanel() {
    if (document.getElementById('dev-platform-panel')) return;
    const style = el('style');
    style.id = 'dev-platform-css';
    style.textContent = CSS;
    document.head.append(style);

    const panel = el('section');
    panel.id = 'dev-platform-panel';
    panel.setAttribute('aria-label', 'g4f developer platform dashboard');
    const header = el('header');
    header.append(el('strong', null, '🛠 Developer Platform'));
    header.append(el('span', 'dp-sub',
        'Open-source dev platform: voice → tool calls → generated files, previewed live.'));
    const status = el('span', 'dp-status', 'Ready.');
    status.setAttribute('role', 'status');
    const close = el('button', 'dp-btn', '✕');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close developer platform');
    close.addEventListener('click', () => togglePanel(false));
    header.append(status, close);

    const main = el('div', 'dp-main');
    const files = el('nav', 'dp-files');
    files.setAttribute('aria-label', 'Project files');
    const editorWrap = el('div', 'dp-editor');
    const fileLabel = el('div', 'dp-status');
    fileLabel.style.padding = '8px 12px';
    const editor = el('textarea');
    editor.setAttribute('aria-label', 'Code editor');
    editor.spellcheck = false;
    editor.addEventListener('input', () => {
        state.project.files[state.project.active] = editor.value;
        saveProject();
        renderEditor();
    });
    editor.addEventListener('keydown', (e) => {
        if (e.key === 'Tab') {
            e.preventDefault();
            editor.setRangeText('  ', editor.selectionStart, editor.selectionEnd, 'end');
            editor.dispatchEvent(new Event('input'));
        }
    });
    editorWrap.append(fileLabel, editor);
    const previewWrap = el('div', 'dp-preview');
    const preview = el('iframe');
    preview.title = 'Live preview (sandboxed)';
    preview.setAttribute('sandbox', 'allow-scripts');
    previewWrap.append(preview);
    main.append(files, editorWrap, previewWrap);

    const bar = el('div', 'dp-bar');
    const mic = el('button', 'dp-btn', '🎤 Voice');
    mic.type = 'button';
    mic.setAttribute('aria-pressed', 'false');
    mic.addEventListener('click', () => (state.listening ? stopListening() : startListening()));
    const command = el('input');
    command.placeholder = 'Say or type: “build a landing page for a café” · “open style.css” · “preview”';
    command.setAttribute('aria-label', 'Voice or typed command');
    command.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && command.value.trim()) {
            runCommand(command.value.trim());
            command.value = '';
        }
    });
    const run = el('button', 'dp-btn', '▶ Run command');
    run.type = 'button';
    run.addEventListener('click', () => {
        if (command.value.trim()) { runCommand(command.value.trim()); command.value = ''; }
    });
    const previewBtn = el('button', 'dp-btn', '👁 Preview');
    previewBtn.type = 'button';
    previewBtn.addEventListener('click', () => runCommand('preview'));
    const download = el('button', 'dp-btn', '⬇ Download');
    download.type = 'button';
    download.addEventListener('click', () => runCommand('download'));
    bar.append(mic, command, run, previewBtn, download);

    const log = el('div', 'dp-log');
    log.setAttribute('aria-live', 'polite');

    panel.append(header, main, bar, log);
    document.body.append(panel);
    state.els = { panel, files, editor, fileLabel, preview, status, log, mic, run, command };
    if (!state.log.length) {
        addLog('Developer platform ready. Enable voice or type a command; '
            + 'generated code runs only in the sandboxed preview.');
    }
    renderAll();
}

function togglePanel(force) {
    buildPanel();
    state.open = force != null ? force : !state.open;
    state.els.panel.classList.toggle('open', state.open);
    if (!state.open) {
        stopListening();
        state.abort?.abort();
    }
}

function load() {
    loadProject();
    // Hidden by default: nothing is injected until the user enables
    // this addon in the Addon Manager; then only a sidebar entry.
    if (window.ChatAddonHost?.sidebar) {
        window.ChatAddonHost.sidebar.register({
            id: 'dev-platform-btn',
            title: 'Developer Platform',
            label: 'Dev Platform',
            ariaLabel: 'Open developer platform dashboard',
            icon: 'fa-solid fa-code',
            order: 91,
            onClick: () => togglePanel(),
        });
    } else {
        buildPanel();
        const btn = el('button', null, '🛠 Dev Platform');
        btn.id = 'dev-platform-btn';
        btn.type = 'button';
        btn.style.cssText = 'position:fixed;bottom:64px;right:16px;z-index:9400;border-radius:999px;padding:8px 14px;cursor:pointer';
        btn.addEventListener('click', () => togglePanel());
        document.body.append(btn);
        state.els.fallbackBtn = btn;
    }
}

function unload() {
    stopListening();
    state.abort?.abort();
    window.ChatAddonHost?.sidebar?.unregister?.('dev-platform-btn');
    document.getElementById('dev-platform-panel')?.remove();
    document.getElementById('dev-platform-css')?.remove();
    document.getElementById('dev-platform-btn')?.remove();
    state.open = false;
    state.els = {};
}

if (typeof window !== 'undefined' && window.ChatAddons) {
    window.ChatAddons.register({
        id: DEV_ID,
        name: 'Developer Platform (dashboard, voice tools)',
        version: '1.0.0',
        description: 'Hidden until enabled: project dashboard with file tree, code editor and sandboxed live preview; voice/typed commands become tool calls (e.g. “build a landing page”) executed via the backend model "auto".',
        author: 'g4f',
        builtin: true,
        defaultEnabled: false,
        permissions: ['ui:sidebar', 'net:fetch', 'storage:local'],
        load,
        unload,
    });
}

export default {
    parseVoiceCommand, parseCodeBlocks, applyToolCall,
    mergeGeneratedFiles, starterProject, slugify, safePath,
    toggleDevPlatform: togglePanel,
};
