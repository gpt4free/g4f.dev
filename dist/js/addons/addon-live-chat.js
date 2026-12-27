/* ================================================================== *
 * Addon: Live Chat (opt-in, hidden until enabled in Addon Manager)   *
 *                                                                    *
 * Live voice conversation with one or more bots that can also talk  *
 * to each other. Speech input is local-first: Whisper via           *
 * transformers.js (WebGPU, WASM fallback) runs on-device; the       *
 * browser Web Speech API is the low-latency alternative/fallback.   *
 * Bot replies stream through framework.backendFetch, i.e. over the  *
 * backend WebSocket when it is up, plain HTTP otherwise.            *
 * ================================================================== */

const LIVE_CHAT_ID = 'builtin:live-chat';
const STORAGE_KEY = 'g4f.liveChat.v1';
const MAX_BOTS = 4;
const WHISPER_MODEL = 'onnx-community/whisper-tiny';
const TRANSFORMERS_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers';

const DEFAULT_BOTS = [
    { name: 'Ada', provider: '', model: 'auto', persona: 'Curious, warm and concise. Ask good follow-up questions.', pitch: 1.15, rate: 1.0, enabled: true },
    { name: 'Ben', provider: '', model: 'auto', persona: 'Dry humour, practical, challenges weak arguments politely.', pitch: 0.8, rate: 0.98, enabled: true },
];

// ------------------------------------------------------------------
// Pure helpers (unit-tested in scripts/live-chat.test.mjs)
// ------------------------------------------------------------------

// Map the shared transcript to one bot's chat messages: its own past
// turns are assistant turns, everyone else is a named user turn.
export function buildBotMessages(bot, transcript, topic = '') {
    const messages = [{
        role: 'system',
        content: [
            `You are ${bot.name}, taking part in a live spoken group conversation.`,
            bot.persona || '',
            'Reply only as yourself, in 1-3 short spoken sentences. Do not prefix your name.',
            'React to what the others said; do not repeat them.',
            topic ? `Topic: ${topic}` : '',
        ].filter(Boolean).join(' '),
    }];
    for (const turn of transcript) {
        if (!turn.content) continue;
        if (turn.speaker === bot.name) {
            messages.push({ role: 'assistant', content: turn.content });
        } else {
            messages.push({ role: 'user', content: `${turn.speaker}: ${turn.content}` });
        }
    }
    if (messages.length === 1) {
        messages.push({ role: 'user', content: topic ? `Start the conversation about: ${topic}` : 'Start the conversation.' });
    }
    return messages;
}

// Extract spoken text from one backend SSE event payload.
export function sseContent(data) {
    if (!data || typeof data !== 'object') return '';
    if (data.type === 'content' && typeof data.content === 'string') return data.content;
    if (data.type === 'error') throw new Error(data.message || data.error || 'Live chat request failed');
    return '';
}

export function clampBots(bots) {
    const list = Array.isArray(bots) && bots.length ? bots : DEFAULT_BOTS;
    return list.slice(0, MAX_BOTS).map((bot, i) => ({
        name: String(bot.name || `Bot ${i + 1}`).slice(0, 24),
        provider: String(bot.provider || ''),
        model: String(bot.model || 'auto'),
        persona: String(bot.persona || ''),
        pitch: Math.min(2, Math.max(0.5, Number(bot.pitch) || 1)),
        rate: Math.min(1.6, Math.max(0.6, Number(bot.rate) || 1)),
        enabled: bot.enabled !== false,
    }));
}

// ------------------------------------------------------------------
// State
// ------------------------------------------------------------------
const state = {
    open: false,
    running: false,       // bots talking / responding
    listening: false,
    transcript: [],       // {speaker, content}
    bots: clampBots(null),
    topic: '',
    rounds: 3,
    sttEngine: 'auto',    // auto | whisper | browser
    autoSend: true,
    speakReplies: true,
    abort: null,
    recognition: null,
    recorder: null,
    whisper: null,        // lazy transformers pipeline
    els: {},
};

function loadSettings() {
    try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
        if (!saved) return;
        state.bots = clampBots(saved.bots);
        state.topic = String(saved.topic || '');
        state.rounds = Math.min(10, Math.max(1, Number(saved.rounds) || 3));
        state.sttEngine = ['auto', 'whisper', 'browser'].includes(saved.sttEngine) ? saved.sttEngine : 'auto';
        state.autoSend = saved.autoSend !== false;
        state.speakReplies = saved.speakReplies !== false;
    } catch (e) { /* fresh defaults */ }
}

function saveSettings() {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({
            bots: state.bots, topic: state.topic, rounds: state.rounds,
            sttEngine: state.sttEngine, autoSend: state.autoSend,
            speakReplies: state.speakReplies,
        }));
    } catch (e) { /* storage unavailable */ }
}

// ------------------------------------------------------------------
// Bot replies over the backend WebSocket (framework.backendFetch)
// ------------------------------------------------------------------
async function botReply(bot, onToken) {
    const backendUrl = window.framework?.backendUrl || '';
    const provider = bot.provider
        || document.getElementById('provider')?.value
        || 'AnyProvider';
    const body = {
        id: `live-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        provider,
        model: bot.model || 'auto',
        messages: buildBotMessages(bot, state.transcript, state.topic),
        action: 'next',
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
        throw new Error(`Live chat backend unavailable (HTTP ${response.status})`);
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
            const chunk = sseContent(data);
            if (chunk) { text += chunk; onToken?.(text); }
        }
    }
    return text.trim();
}

function speak(bot, text) {
    if (!state.speakReplies || !('speechSynthesis' in window) || !text) return Promise.resolve();
    return new Promise((resolve) => {
        const utterance = new SpeechSynthesisUtterance(text.replace(/[*_`#>]/g, ''));
        utterance.pitch = bot.pitch;
        utterance.rate = bot.rate;
        const voices = window.speechSynthesis.getVoices();
        const index = state.bots.indexOf(bot);
        if (voices.length) utterance.voice = voices[(index * 3) % voices.length];
        const timer = setTimeout(resolve, Math.min(30000, 3000 + text.length * 90));
        utterance.onend = utterance.onerror = () => { clearTimeout(timer); resolve(); };
        window.speechSynthesis.speak(utterance);
    });
}

async function runTurns(rounds) {
    if (state.running) return;
    const bots = state.bots.filter((b) => b.enabled);
    if (!bots.length) { setStatus('Enable at least one bot.'); return; }
    state.running = true;
    renderControls();
    try {
        for (let round = 0; round < rounds && state.running; round++) {
            for (const bot of bots) {
                if (!state.running) break;
                setStatus(`${bot.name} is thinking…`);
                const bubble = addBubble(bot.name, '…');
                try {
                    const text = await botReply(bot, (partial) => { bubble.textContent = partial; scrollLog(); });
                    if (!text) { bubble.textContent = '(no reply)'; continue; }
                    bubble.textContent = text;
                    state.transcript.push({ speaker: bot.name, content: text });
                    setStatus(`${bot.name} is speaking…`);
                    await speak(bot, text);
                } catch (e) {
                    if (e?.name === 'AbortError') { bubble.textContent = '(stopped)'; }
                    else { bubble.textContent = `Error: ${e.message || e}`; }
                    if (!state.running) break;
                }
                scrollLog();
            }
        }
    } finally {
        state.running = false;
        setStatus(state.listening ? 'Listening…' : 'Ready.');
        renderControls();
    }
}

function stopAll() {
    state.running = false;
    state.abort?.abort();
    window.speechSynthesis?.cancel();
    stopListening();
    renderControls();
}

// ------------------------------------------------------------------
// Speech input: Whisper (local, WebGPU/WASM) + Web Speech fallback
// ------------------------------------------------------------------
async function whisperPipeline() {
    if (state.whisper) return state.whisper;
    setStatus('Loading local Whisper model (first use downloads it)…');
    const { pipeline, env } = await import(TRANSFORMERS_CDN);
    if (env) env.allowLocalModels = false;
    const device = navigator.gpu ? 'webgpu' : 'wasm';
    state.whisper = await pipeline('automatic-speech-recognition', WHISPER_MODEL, {
        device,
        dtype: device === 'webgpu' ? 'fp32' : 'q8',
        progress_callback: (p) => {
            if (p?.status === 'progress' && p.file) {
                setStatus(`Downloading Whisper ${p.file}: ${Math.round(p.progress || 0)}%`);
            }
        },
    });
    return state.whisper;
}

async function transcribeBlob(blob) {
    const transcribe = await whisperPipeline();
    const audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
    try {
        const decoded = await audioCtx.decodeAudioData(await blob.arrayBuffer());
        const channel = decoded.getChannelData(0);
        const result = await transcribe(channel, { chunk_length_s: 30, stride_length_s: 5 });
        return String(result?.text || '').trim();
    } finally {
        audioCtx.close().catch(() => {});
    }
}

async function startWhisperRecording() {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const chunks = [];
    const recorder = new MediaRecorder(stream);
    state.recorder = recorder;
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        state.listening = false;
        renderControls();
        try {
            setStatus('Transcribing locally with Whisper…');
            const text = await transcribeBlob(new Blob(chunks, { type: recorder.mimeType }));
            if (text) handleSpeechText(text);
            else setStatus('No speech recognized.');
        } catch (e) {
            setStatus(`Whisper failed (${e.message || e}); falling back to browser speech.`);
            startBrowserRecognition();
        }
    };
    recorder.start();
    state.listening = true;
    setStatus('Recording… tap mic again to transcribe locally.');
    renderControls();
}

function startBrowserRecognition() {
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
        setStatus('No speech recognition in this browser; use Whisper (local).');
        return false;
    }
    const recognition = new Recognition();
    state.recognition = recognition;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = document.getElementById('recognition-language')?.value || navigator.language || '';
    recognition.onresult = (event) => {
        let interim = '';
        for (const result of event.results) {
            if (result.isFinal) handleSpeechText(result[0].transcript.trim());
            else interim += result[0].transcript;
        }
        if (interim) setStatus(`Listening: ${interim}`);
    };
    recognition.onerror = (e) => {
        if (e.error !== 'aborted' && e.error !== 'no-speech') {
            setStatus(`Browser speech error: ${e.error}. Try Whisper (local).`);
        }
    };
    recognition.onend = () => {
        if (state.listening && state.recognition === recognition) {
            try { recognition.start(); } catch (e) { state.listening = false; renderControls(); }
        }
    };
    recognition.start();
    state.listening = true;
    setStatus('Listening… speak now.');
    renderControls();
    return true;
}

async function startListening() {
    window.speechSynthesis?.cancel(); // barge-in
    const engine = state.sttEngine;
    const hasBrowser = !!(window.SpeechRecognition || window.webkitSpeechRecognition);
    try {
        if (engine === 'browser' || (engine === 'auto' && hasBrowser)) {
            if (startBrowserRecognition()) return;
        }
        await startWhisperRecording();
    } catch (e) {
        setStatus(`Microphone unavailable: ${e.message || e}`);
        state.listening = false;
        renderControls();
    }
}

function stopListening() {
    state.listening = false;
    try { state.recognition?.stop(); } catch (e) { /* already stopped */ }
    state.recognition = null;
    if (state.recorder?.state === 'recording') state.recorder.stop();
    state.recorder = null;
    renderControls();
}

function handleSpeechText(text) {
    if (!text) return;
    state.transcript.push({ speaker: 'You', content: text });
    addBubble('You', text);
    if (state.autoSend) runTurns(1);
}

// ------------------------------------------------------------------
// UI (only exists while the addon is enabled)
// ------------------------------------------------------------------
const CSS = `
#live-chat-panel{position:fixed;right:12px;bottom:12px;z-index:9500;width:min(430px,94vw);max-height:88vh;display:none;flex-direction:column;background:var(--background,#17171c);color:var(--text,#eee);border:1px solid var(--border,#333);border-radius:14px;box-shadow:0 18px 50px rgba(0,0,0,.5);overflow:hidden}
#live-chat-panel.open{display:flex}
#live-chat-panel header{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--border,#333)}
#live-chat-panel header strong{flex:1}
#live-chat-panel .lc-body{overflow-y:auto;padding:10px 14px;display:flex;flex-direction:column;gap:8px}
#live-chat-panel .lc-log{display:flex;flex-direction:column;gap:6px;min-height:90px}
#live-chat-panel .lc-bubble{border:1px solid var(--border,#333);border-radius:10px;padding:7px 10px;font-size:14px;white-space:pre-wrap}
#live-chat-panel .lc-bubble b{display:block;font-size:11px;opacity:.65;text-transform:uppercase;letter-spacing:.05em}
#live-chat-panel .lc-bot{display:grid;grid-template-columns:auto 1fr 1fr auto;gap:6px;align-items:center}
#live-chat-panel input,#live-chat-panel select,#live-chat-panel textarea{background:rgba(255,255,255,.05);color:inherit;border:1px solid var(--border,#333);border-radius:8px;padding:6px 8px;font:inherit;font-size:13px;min-width:0}
#live-chat-panel .lc-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
#live-chat-panel button{border:1px solid var(--border,#333);background:rgba(255,255,255,.06);color:inherit;border-radius:999px;padding:7px 13px;cursor:pointer;font:inherit;font-size:13px}
#live-chat-panel button[aria-pressed="true"]{background:var(--accent,#4a9eff);color:#fff}
#live-chat-panel .lc-status{font-size:12px;opacity:.75}
#live-chat-panel label{font-size:12px;display:flex;gap:5px;align-items:center}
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

function scrollLog() {
    const log = state.els.log;
    if (log) log.scrollTop = log.scrollHeight;
}

function addBubble(speaker, text) {
    const bubble = el('div', 'lc-bubble');
    bubble.append(el('b', null, speaker));
    const body = el('span', null, text);
    bubble.append(body);
    state.els.log?.append(bubble);
    scrollLog();
    return body;
}

function renderControls() {
    const { mic, talk, stop } = state.els;
    if (mic) {
        mic.setAttribute('aria-pressed', String(state.listening));
        mic.textContent = state.listening ? '⏹ Mic' : '🎤 Speak';
    }
    if (talk) talk.disabled = state.running;
    if (stop) stop.disabled = !state.running && !state.listening;
}

function renderBots() {
    const wrap = state.els.bots;
    if (!wrap) return;
    wrap.textContent = '';
    const providers = Array.isArray(window.providers) ? window.providers : [];
    state.bots.forEach((bot, i) => {
        const row = el('div', 'lc-bot');
        const enabled = el('input');
        enabled.type = 'checkbox';
        enabled.checked = bot.enabled;
        enabled.title = 'Bot takes part';
        enabled.addEventListener('change', () => { bot.enabled = enabled.checked; saveSettings(); });
        const name = el('input');
        name.value = bot.name;
        name.setAttribute('aria-label', 'Bot name');
        name.addEventListener('change', () => { bot.name = name.value.trim() || bot.name; saveSettings(); });
        const provider = el('select');
        provider.setAttribute('aria-label', 'Bot provider');
        const auto = el('option', null, 'Auto provider');
        auto.value = '';
        provider.append(auto);
        for (const p of providers) {
            const option = el('option', null, p.label || p.name);
            option.value = p.name;
            provider.append(option);
        }
        provider.value = bot.provider;
        provider.addEventListener('change', () => { bot.provider = provider.value; saveSettings(); });
        const remove = el('button', null, '✕');
        remove.type = 'button';
        remove.title = 'Remove bot';
        remove.disabled = state.bots.length <= 1;
        remove.addEventListener('click', () => { state.bots.splice(i, 1); saveSettings(); renderBots(); });
        const persona = el('input');
        persona.value = bot.persona;
        persona.placeholder = 'Persona…';
        persona.setAttribute('aria-label', 'Bot persona');
        persona.style.gridColumn = '2 / 5';
        persona.addEventListener('change', () => { bot.persona = persona.value; saveSettings(); });
        row.append(enabled, name, provider, remove, persona);
        wrap.append(row);
    });
}

function buildPanel() {
    if (document.getElementById('live-chat-panel')) return;
    const style = el('style');
    style.id = 'live-chat-css';
    style.textContent = CSS;
    document.head.append(style);

    const panel = el('section');
    panel.id = 'live-chat-panel';
    panel.setAttribute('aria-label', 'Live chat with bots');
    const header = el('header');
    header.append(el('strong', null, '🎙 Live chat'));
    const close = el('button', null, '✕');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close live chat');
    close.addEventListener('click', () => togglePanel(false));
    header.append(close);

    const body = el('div', 'lc-body');
    const bots = el('div');
    bots.style.display = 'flex';
    bots.style.flexDirection = 'column';
    bots.style.gap = '8px';
    const addBot = el('button', null, '+ Add bot');
    addBot.type = 'button';
    addBot.addEventListener('click', () => {
        if (state.bots.length >= MAX_BOTS) { setStatus(`Max ${MAX_BOTS} bots.`); return; }
        const names = ['Cleo', 'Dario', 'Mina', 'Otto'];
        state.bots.push({
            name: names[state.bots.length % names.length], provider: '', model: 'auto',
            persona: '', pitch: 0.9 + state.bots.length * 0.15, rate: 1, enabled: true,
        });
        saveSettings();
        renderBots();
    });

    const topic = el('input');
    topic.placeholder = 'Topic for the bots…';
    topic.value = state.topic;
    topic.addEventListener('change', () => { state.topic = topic.value; saveSettings(); });

    const controls = el('div', 'lc-row');
    const mic = el('button', null, '🎤 Speak');
    mic.type = 'button';
    mic.setAttribute('aria-pressed', 'false');
    mic.addEventListener('click', () => (state.listening ? stopListening() : startListening()));
    const talk = el('button', null, '▶ Bots talk');
    talk.type = 'button';
    talk.addEventListener('click', () => {
        if (state.topic && !state.transcript.length) {
            state.transcript.push({ speaker: 'You', content: `Let's talk about: ${state.topic}` });
            addBubble('You', `Let's talk about: ${state.topic}`);
        }
        runTurns(state.rounds);
    });
    const stop = el('button', null, '⏹ Stop');
    stop.type = 'button';
    stop.addEventListener('click', stopAll);
    const clear = el('button', null, 'Clear');
    clear.type = 'button';
    clear.addEventListener('click', () => { state.transcript = []; state.els.log.textContent = ''; });
    controls.append(mic, talk, stop, clear, addBot);

    const options = el('div', 'lc-row');
    const engineLabel = el('label', null, 'Speech:');
    const engine = el('select');
    for (const [value, label] of [['auto', 'Auto'], ['whisper', 'Whisper (local)'], ['browser', 'Browser']]) {
        const option = el('option', null, label);
        option.value = value;
        engine.append(option);
    }
    engine.value = state.sttEngine;
    engine.addEventListener('change', () => { state.sttEngine = engine.value; saveSettings(); });
    engineLabel.append(engine);
    const roundsLabel = el('label', null, 'Rounds:');
    const rounds = el('input');
    rounds.type = 'number';
    rounds.min = '1';
    rounds.max = '10';
    rounds.value = String(state.rounds);
    rounds.style.width = '52px';
    rounds.addEventListener('change', () => {
        state.rounds = Math.min(10, Math.max(1, Number(rounds.value) || 3));
        saveSettings();
    });
    roundsLabel.append(rounds);
    const speakLabel = el('label');
    const speakToggle = el('input');
    speakToggle.type = 'checkbox';
    speakToggle.checked = state.speakReplies;
    speakToggle.addEventListener('change', () => {
        state.speakReplies = speakToggle.checked;
        if (!speakToggle.checked) window.speechSynthesis?.cancel();
        saveSettings();
    });
    speakLabel.append(speakToggle, document.createTextNode('Speak replies'));
    const autoLabel = el('label');
    const autoToggle = el('input');
    autoToggle.type = 'checkbox';
    autoToggle.checked = state.autoSend;
    autoToggle.addEventListener('change', () => { state.autoSend = autoToggle.checked; saveSettings(); });
    autoLabel.append(autoToggle, document.createTextNode('Bots answer speech'));
    options.append(engineLabel, roundsLabel, speakLabel, autoLabel);

    const status = el('div', 'lc-status', 'Ready. Whisper runs locally on your device; browser speech may use your browser vendor service.');
    status.setAttribute('role', 'status');
    const log = el('div', 'lc-log');
    log.setAttribute('aria-live', 'polite');

    body.append(bots, topic, controls, options, status, log);
    panel.append(header, body);
    document.body.append(panel);
    state.els = { panel, bots, log, status, mic, talk, stop };
    renderBots();
    renderControls();
}

function togglePanel(force) {
    buildPanel();
    state.open = force != null ? force : !state.open;
    state.els.panel.classList.toggle('open', state.open);
    if (!state.open) stopAll();
}

function load() {
    loadSettings();
    // Hidden by default: nothing is injected until the user enables this
    // addon in the Addon Manager; then only a sidebar entry appears.
    if (window.ChatAddonHost?.sidebar) {
        window.ChatAddonHost.sidebar.register({
            id: 'live-chat-btn',
            title: 'Live chat',
            label: 'Live chat',
            ariaLabel: 'Open live chat with bots',
            icon: 'fa-solid fa-microphone-lines',
            order: 90,
            onClick: () => togglePanel(),
        });
    } else {
        buildPanel();
        const btn = el('button', null, '🎙 Live chat');
        btn.id = 'live-chat-btn';
        btn.type = 'button';
        btn.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:9400;border-radius:999px;padding:8px 14px;cursor:pointer';
        btn.addEventListener('click', () => togglePanel());
        document.body.append(btn);
        state.els.fallbackBtn = btn;
    }
}

function unload() {
    stopAll();
    window.ChatAddonHost?.sidebar?.unregister?.('live-chat-btn');
    document.getElementById('live-chat-panel')?.remove();
    document.getElementById('live-chat-css')?.remove();
    document.getElementById('live-chat-btn')?.remove();
    state.open = false;
    state.els = {};
}

if (typeof window !== 'undefined' && window.ChatAddons) {
    window.ChatAddons.register({
        id: LIVE_CHAT_ID,
        name: 'Live Chat (voice, multi-bot)',
        version: '1.0.0',
        description: 'Hidden until enabled: live voice chat with local speech-to-text (Whisper WebGPU / browser speech); multiple bots can talk together.',
        author: 'g4f',
        builtin: true,
        defaultEnabled: false,
        permissions: ['ui:sidebar', 'net:fetch', 'storage:local'],
        load,
        unload,
    });
}

export default { buildBotMessages, sseContent, clampBots, toggleLiveChat: togglePanel };
