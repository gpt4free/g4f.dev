/* G4F app front-end. Talks to the Rust core through Tauri commands; when opened
   in a normal browser (development) it falls back to fetch + localStorage. */
(function () {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const md = window.G4FMarkdown;
  const tauri = window.__TAURI__;

  // ---------------------------------------------------------------- backend
  const backend = tauri
    ? {
        invoke: (cmd, args) => tauri.core.invoke(cmd, args),
        loadSettings: () => tauri.core.invoke("load_settings"),
        saveSettings: (settings) => tauri.core.invoke("save_settings", { settings }),
        loadChats: () => tauri.core.invoke("load_conversations"),
        saveChats: (data) => tauri.core.invoke("save_conversations", { data }),
        models: (settings) => tauri.core.invoke("list_models", { settings }),
        providers: (settings) => tauri.core.invoke("list_providers", { settings }),
        check: (settings) => tauri.core.invoke("check_server", { settings }),
        chat(id, settings, messages, onEvent) {
          let unlisten = null;
          const ready = tauri.event.listen("chat-event", (e) => {
            if (e.payload.request_id !== id) return;
            onEvent(e.payload);
            if (e.payload.kind === "done" && unlisten) unlisten();
          }).then((u) => (unlisten = u));
          return ready.then(() => tauri.core.invoke("start_chat", { requestId: id, settings, messages }));
        },
        cancel: (id) => tauri.core.invoke("cancel_chat", { requestId: id }),
      }
    : browserBackend();

  function browserBackend() {
    const ctrls = {};
    const base = (s) => (s.server_url || location.origin).replace(/\/+$/, "");
    const headers = (s) => Object.assign({ "content-type": "application/json" }, s.api_key ? { authorization: "Bearer " + s.api_key } : {});
    return {
      loadSettings: async () => JSON.parse(localStorage.getItem("g4f.settings") || "null"),
      saveSettings: async (s) => localStorage.setItem("g4f.settings", JSON.stringify(s)),
      loadChats: async () => JSON.parse(localStorage.getItem("g4f.chats") || "null"),
      saveChats: async (d) => localStorage.setItem("g4f.chats", JSON.stringify(d)),
      models: async (s) => {
        await ensureFreshToken(s);
        const provider = (s.provider || "").trim();
        const path = provider ? "/api/" + encodeURIComponent(provider) + "/models" : "/v1/models";
        const r = await fetch(base(s) + path, { headers: headers(s) });
        if (!r.ok) throw new Error("HTTP " + r.status);
        const json = await r.json();
        const data = Array.isArray(json) ? json : json.data || json.models || [];
        const ids = [], prices = {};
        for (const m of data) {
          const id = m && (m.id || m.model_name || m.name);
          if (!id) continue;
          ids.push(id);
          const price = modelPrice(m);
          if (price) prices[id] = price;
        }
        return { ids, prices };
      },
      providers: async (s) => {
        const r = await fetch(base(s) + "/v1/providers", { headers: headers(s) });
        if (!r.ok) throw new Error("HTTP " + r.status);
        const list = await r.json();
        if (!Array.isArray(list)) throw new Error("providers: not a list");
        return list;
      },
      check: async (s) => { const r = await fetch(base(s) + "/v1/models", { headers: headers(s) }); if (!r.ok) throw new Error("HTTP " + r.status); return { ok: true }; },
      async chat(id, s, messages, onEvent) {
        const ctrl = (ctrls[id] = new AbortController());
        try {
          await ensureFreshToken(s);
          const body = { messages, stream: true, model: s.model || undefined, provider: s.provider || undefined };
          if (s.reasoning_effort) body.reasoning_effort = s.reasoning_effort;
          if (s.web_search) body.web_search = true;
          if (s.store_request) body.store_request = true;
          if (s.download_media) body.download_media = true;
          if (s.automatic_orientation) body.automatic_orientation = true;
          if (Array.isArray(s.mcp_tools) && s.mcp_tools.length) { body.tools = s.mcp_tools; body.tool_choice = "auto"; }
          const r = await fetch(base(s) + "/v1/chat/completions", { method: "POST", headers: headers(s), body: JSON.stringify(body), signal: ctrl.signal });
          if (!r.ok) { const t = await r.text(); let m = t; try { m = JSON.parse(t).error.message; } catch (_) {} throw new Error(m); }
          const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = "";
          for (;;) {
            const { value, done } = await reader.read(); if (done) break;
            buf += dec.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf("\n\n")) >= 0) {
              const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
              const data = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
              if (!data || data === "[DONE]") continue;
              const j = JSON.parse(data);
              if (j.error) throw new Error(j.error.message);
              if (j.provider || j.model) onEvent({ kind: "provider", provider: j.provider, model: j.model });
              const d = (j.choices && j.choices[0] && j.choices[0].delta) || {};
              if (d.reasoning) onEvent({ kind: "reasoning", text: d.reasoning });
              if (d.content) onEvent({ kind: "content", text: d.content });
            }
          }
        } catch (e) { if (e.name !== "AbortError") onEvent({ kind: "error", text: String(e.message || e) }); }
        onEvent({ kind: "done" });
      },
      cancel: async (id) => ctrls[id] && ctrls[id].abort(),
    };
  }

  // ------------------------------------------------------------------ state
  const HOSTED = /(^|\.)g4f\.dev$/.test(location.hostname);
  const DEFAULT_SERVER = window.__TAURI__ ? "http://127.0.0.1:1337"
    : HOSTED ? "https://g4f.space" : location.origin;
  const DEFAULTS = { server_url: DEFAULT_SERVER, api_key: "", model: "", provider: "", theme: "system", show_reasoning: true, tts: false,
    // Feature parity with chat/index.html (settings tabs / chat tools).
    render_markdown: true, simulate_typing: true, ai_features: false, reasoning_effort: "",
    disable_history: false, count_tokens: true, download_media: true, store_request: false,
    automatic_orientation: true, input_max_height: 200, recognition_language: "", voice: "",
    hide_system_prompt: false, global_prompt: "", system_prompt: "", web_search: false,
    coding_mode: false, log_routing: false, report_error: true, debug_mode: false,
    provider_api_keys: {}, disabled_providers: [], custom_api_base: "", custom_api_key: "",
    mcp_servers: [], mcp_tools: [], secret_sync: false, storage_mode: "local" };
  let settings = Object.assign({}, DEFAULTS);
  let chats = [];
  let activeId = null;
  let running = null; // { requestId, chatId, msg }
  let models = [];
  let modelPrices = {}; // id -> { input, output, currency } per 1M tokens | { free } | { variable }
  let modelsKey = null;
  let modelsRequest = 0;
  let pendingFiles = []; // {id,name,type,dataUrl,text,size}

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const active = () => chats.find((c) => c.id === activeId);

  let saveTimer = null;
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => backend.saveChats({ chats: chats.filter((c) => !c.private), activeId: (active() && active().private) ? null : activeId }).catch(() => {}), 300);
  }

  // ------------------------------------------------------------- attachments
  const MAX_FILE_BYTES = 2 * 1024 * 1024;
  const MAX_TEXT_CHARS = 12000;
  function fileId() { return uid(); }
  function readFileAsDataURL(file) { return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); }); }
  function readFileAsText(file) { return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result || "")); r.onerror = rej; r.readAsText(file); }); }
  async function addFiles(fileList) {
    const files = Array.from(fileList || []);
    for (const file of files) {
      if (file.size > MAX_FILE_BYTES) { toast(file.name + " is too large (2 MB max)"); continue; }
      const item = { id: fileId(), name: file.name, type: file.type || "application/octet-stream", size: file.size };
      if (file.type.startsWith("image/")) {
        item.dataUrl = await readFileAsDataURL(file);
        item.kind = "image";
      } else {
        const text = await readFileAsText(file);
        item.text = text.slice(0, MAX_TEXT_CHARS);
        item.kind = "text";
        if (text.length > MAX_TEXT_CHARS) item.truncated = true;
      }
      pendingFiles.push(item);
    }
    renderAttachments();
  }
  function removeAttachment(id) { pendingFiles = pendingFiles.filter((f) => f.id !== id); renderAttachments(); }
  function renderAttachments() {
    const wrap = $("#attachments");
    wrap.innerHTML = "";
    wrap.classList.toggle("has-files", pendingFiles.length > 0);
    pendingFiles.forEach((f) => {
      const chip = document.createElement("div");
      chip.className = "attach-chip";
      if (f.kind === "image") {
        chip.innerHTML = '<img class="attach-thumb" alt=""><span class="attach-name"></span><button type="button" class="attach-remove" aria-label="Remove">×</button>';
        chip.querySelector("img").src = f.dataUrl;
      } else {
        chip.innerHTML = '<span class="attach-file-icon">📄</span><span class="attach-name"></span><button type="button" class="attach-remove" aria-label="Remove">×</button>';
      }
      chip.querySelector(".attach-name").textContent = f.name;
      chip.querySelector(".attach-remove").addEventListener("click", () => removeAttachment(f.id));
      wrap.appendChild(chip);
    });
    updateSendState();
  }
  function buildUserContent(text) {
    if (!pendingFiles.length) return text;
    const parts = [];
    const textParts = [];
    if (text) textParts.push(text);
    pendingFiles.filter((f) => f.kind === "text").forEach((f) => {
      textParts.push("```" + (f.name.split('.').pop() || '') + " " + f.name + "\n" + f.text + (f.truncated ? "\n...[truncated]" : "") + "\n```");
    });
    const fullText = textParts.join("\n\n").trim();
    if (fullText) parts.push({ type: "text", text: fullText });
    pendingFiles.filter((f) => f.kind === "image").forEach((f) => {
      parts.push({ type: "image_url", image_url: { url: f.dataUrl } });
    });
    // If only images and no text, add a small prompt for compatibility
    if (!fullText && parts.length) parts.unshift({ type: "text", text: "Please look at the attached image(s)." });
    return parts.length === 1 && parts[0].type === "text" ? parts[0].text : parts;
  }
  function messageText(content) {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map((p) => p.type === "text" ? p.text : (p.type === "image_url" ? "[image]" : "")).filter(Boolean).join("\n");
    return "";
  }

  // --------------------------------------------------------------- elements
  const el = {
    app: $("#app"), messages: $("#messages"), empty: $("#empty"), input: $("#input"), send: $("#send"),
    composer: $("#composer"), chatList: $("#chat-list"), modelLabel: $("#model-label"), dot: $("#status-dot"),
    scrollDown: $("#scroll-down"), hint: $("#provider-hint"), toast: $("#toast"),
  };

  function toast(text) {
    el.toast.textContent = text;
    el.toast.classList.add("show");
    clearTimeout(toast.t);
    toast.t = setTimeout(() => el.toast.classList.remove("show"), 1800);
  }

  function vibrate(ms) { try { navigator.vibrate && navigator.vibrate(ms); } catch (_) {} }

  function applyTheme() {
    document.documentElement.dataset.theme = settings.theme || "system";
    document.querySelectorAll("#theme button").forEach((b) => b.classList.toggle("active", b.dataset.theme === settings.theme));
  }

  // ------------------------------------------------------------ chat list
  function groupLabel(ts) {
    const d = new Date(ts), now = new Date();
    const days = Math.floor((new Date(now.toDateString()) - new Date(d.toDateString())) / 864e5);
    return days <= 0 ? "Today" : days === 1 ? "Yesterday" : days < 7 ? "Previous 7 days" : "Older";
  }

  function renderChatList() {
    const q = $("#chat-search").value.trim().toLowerCase();
    const list = chats.filter((c) => !q || c.title.toLowerCase().includes(q) || c.messages.some((m) => messageText(m.content).toLowerCase().includes(q)))
      .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updated - a.updated);
    el.chatList.innerHTML = "";
    let group = null;
    list.forEach((c, i) => {
      const g = groupLabel(c.updated);
      if (g !== group) {
        group = g;
        const h = document.createElement("div");
        h.className = "chat-group"; h.textContent = g;
        el.chatList.appendChild(h);
      }
      const b = document.createElement("button");
      b.className = "chat-item" + (c.id === activeId ? " active" : "");
      b.style.animationDelay = Math.min(i * 25, 300) + "ms";
      b.innerHTML = '<span class="title"></span><span class="del" title="Delete" role="button" aria-label="Delete chat"><svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></span>';
      b.querySelector(".title").textContent = (c.pinned ? "📌 " : "") + (c.private ? "🕶 " : "") + (c.title || "New chat");
      b.addEventListener("click", (e) => {
        if (e.target.closest(".del")) { deleteChat(c.id); return; }
        openChat(c.id); closeDrawer();
      });
      el.chatList.appendChild(b);
    });
  }

  function deleteChat(id) {
    if (running && running.chatId === id) stop();
    chats = chats.filter((c) => c.id !== id);
    if (activeId === id) activeId = chats.length ? chats.sort((a, b) => b.updated - a.updated)[0].id : null;
    persist(); renderChatList(); renderMessages();
    toast("Chat deleted");
  }

  function newChat() {
    if (running) stop();
    const cur = active();
    if (cur && !cur.messages.length) { closeDrawer(); el.input.focus(); return; }
    activeId = null;
    renderChatList(); renderMessages(); closeDrawer();
    el.input.focus();
  }

  function openChat(id) { activeId = id; persist(); renderChatList(); renderMessages(); }

  // --------------------------------------------------------------- messages
  const ICONS = {
    copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
    retry: '<svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 0 1 15.5-6.3L21 8M21 3v5h-5M21 12a9 9 0 0 1-15.5 6.3L3 16M3 21v-5h5"/></svg>',
    chevron: '<svg viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>',
  };

  function messageNode(m, isLast) {
    const wrap = document.createElement("div");
    wrap.className = "msg " + m.role + (isLast ? " last" : "");
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    wrap.appendChild(bubble);
    if (m.role === "user") {
      if (Array.isArray(m.content)) {
        const imgs = m.content.filter((p) => p.type === "image_url");
        const txt = m.content.filter((p) => p.type === "text").map((p) => p.text).join("\n");
        if (imgs.length) {
          const gal = document.createElement("div");
          gal.className = "msg-images";
          imgs.forEach((p) => { const img = document.createElement("img"); img.src = p.image_url.url; img.alt = "attachment"; img.loading = "lazy"; img.className = "msg-image"; gal.appendChild(img); });
          bubble.appendChild(gal);
        }
        if (txt) { const t = document.createElement("div"); t.className = "msg-text"; t.textContent = txt; bubble.appendChild(t); }
      } else {
        bubble.textContent = m.content;
      }
      const meta = document.createElement("div");
      meta.className = "meta user-meta";
      meta.innerHTML = '<span class="actions"><button data-a="edit" title="Edit message">✎</button><button data-a="copy" title="Copy">⧉</button></span>';
      wrap.appendChild(meta);
      return wrap;
    }
    const meta = document.createElement("div");
    meta.className = "meta";
    wrap.appendChild(meta);
    updateAssistant(wrap, m);
    return wrap;
  }

  function updateAssistant(wrap, m) {
    const bubble = wrap.querySelector(".bubble");
    const streaming = !!m.streaming;
    wrap.classList.toggle("streaming", streaming && !!m.content);
    let html = "";
    if (m.reasoning && settings.show_reasoning) {
      const thinking = streaming && !m.content;
      html += '<details class="reasoning' + (thinking ? " thinking" : "") + '"' + (thinking ? " open" : "") + ">" +
        "<summary>" + ICONS.chevron + '<span class="label">' + (thinking ? "Thinking..." : "Thought process") + "</span></summary>" +
        '<div class="body">' + md.escape(m.reasoning) + "</div></details>";
    }
    if (m.content) {
      const base = md.escape((settings.server_url || location.origin).replace(/\/+$/, ""));
      html += settings.render_markdown === false ? '<div class="g4f-plain">' + md.escape(m.content) + "</div>" : '<div class="g4f-md">' + md.render(m.content)
        .replaceAll('src="/media/', 'src="' + base + '/media/')
        .replaceAll('src="/thumbnail/', 'src="' + base + '/thumbnail/')
        .replaceAll('href="/media/', 'href="' + base + '/media/') + "</div>";
    }
    else if (streaming) html += '<div class="typing"><i></i><i></i><i></i></div>';
    if (m.error) html += '<div class="error-box">' + md.escape(m.error) + "</div>";
    // Keep the reasoning panel's open state while streaming.
    const prev = bubble.querySelector("details.reasoning");
    const wasOpen = prev && prev.open;
    bubble.innerHTML = html;
    const det = bubble.querySelector("details.reasoning");
    if (det && prev && !streaming) det.open = wasOpen;
    const rb = bubble.querySelector(".reasoning .body");
    if (rb) rb.scrollTop = rb.scrollHeight;

    const meta = wrap.querySelector(".meta");
    meta.innerHTML = "";
    if (m.provider) {
      const tag = document.createElement("span");
      tag.className = "provider-tag";
      tag.textContent = m.provider + (m.model ? " · " + m.model : "");
      meta.appendChild(tag);
    }
    if (!streaming) {
      const actions = document.createElement("span");
      actions.className = "actions";
      actions.innerHTML = '<button data-a="copy" title="Copy">' + ICONS.copy + '</button><button data-a="retry" title="Regenerate">' + ICONS.retry + '</button><button data-a="speak" title="Read aloud">🔊</button><button data-a="download" title="Download message">⬇</button>';
      meta.appendChild(actions);
    }
  }

  function renderMessages() {
    const chat = active();
    el.messages.querySelectorAll(".msg").forEach((n) => n.remove());
    const msgs = chat ? chat.messages : [];
    el.empty.style.display = msgs.length ? "none" : "";
    msgs.forEach((m, i) => {
      const node = messageNode(m, i === msgs.length - 1);
      node.style.animation = "none"; // no entrance animation on bulk render
      node.dataset.index = i;
      el.messages.appendChild(node);
    });
    scrollToBottom(false);
  }

  function nearBottom() { const s = el.messages; return s.scrollHeight - s.scrollTop - s.clientHeight < 120; }
  function scrollToBottom(smooth) {
    const s = el.messages;
    s.style.scrollBehavior = smooth ? "smooth" : "auto";
    s.scrollTop = s.scrollHeight;
    s.style.scrollBehavior = "";
  }
  el.messages.addEventListener("scroll", () => el.scrollDown.classList.toggle("show", !nearBottom()), { passive: true });
  el.scrollDown.addEventListener("click", () => scrollToBottom(true));

  el.messages.addEventListener("click", (e) => {
    const copyCode = e.target.closest(".g4f-copy-code");
    if (copyCode) {
      vibrate(8);
      return;
    }
    const btn = e.target.closest(".meta button");
    if (!btn) return;
    const idx = +btn.closest(".msg").dataset.index;
    const chat = active();
    if (!chat) return;
    if (btn.dataset.a === "copy") { navigator.clipboard.writeText(chat.messages[idx].content || ""); toast("Copied"); vibrate(8); }
    if (btn.dataset.a === "retry" && !running) { chat.messages = chat.messages.slice(0, idx); renderMessages(); generate(); }
    if (window.G4FRustFeatures) window.G4FRustFeatures.messageAction(btn.dataset.a, chat, idx);
  });

  // ------------------------------------------------------------- sending
  function setBusy(busy) {
    el.send.classList.toggle("busy", busy);
    el.send.setAttribute("aria-label", busy ? "Stop" : "Send");
    updateSendState();
  }
  function updateSendState() { el.send.disabled = !running && !el.input.value.trim() && pendingFiles.length === 0; }

  function autosize() {
    el.input.style.height = "auto";
    el.input.style.height = Math.min(el.input.scrollHeight, settings.input_max_height || 200) + "px";
    updateSendState();
  }

  function send(text) {
    text = (text || "").trim();
    if ((!text && !pendingFiles.length) || running) return;
    let chat = active();
    const displayText = text || (pendingFiles.length ? "Sent " + pendingFiles.length + " attachment(s)" : "");
    if (!chat) {
      chat = { id: uid(), title: displayText.slice(0, 48), created: Date.now(), updated: Date.now(), messages: [] };
      chats.push(chat);
      activeId = chat.id;
    }
    const content = buildUserContent(text);
    chat.messages.push({ role: "user", content: content });
    chat.updated = Date.now();
    el.input.value = ""; autosize();
    pendingFiles = []; renderAttachments();
    el.empty.style.display = "none";
    const node = messageNode(chat.messages[chat.messages.length - 1], false);
    node.dataset.index = chat.messages.length - 1;
    el.messages.appendChild(node);
    renderChatList();
    vibrate(10);
    generate();
  }

  // Parity with chat/index.html: generation errors are posted to the
  // backend log (api("log", ...) in addon-messages.js, gated there by the
  // #reportError checkbox) unless the Report Errors setting is off. Only
  // the error text and provider/model go out — never message content.
  // Fire-and-forget: a missing backend must not surface as a second error.
  function reportError(message, provider, model) {
    try {
      const base = (settings.server_url || location.origin).replace(/\/+$/, "");
      const send = (window.framework && window.framework.backendFetch) || fetch;
      send(base + "/backend-api/v2/log", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "error", message: String(message), provider: provider || settings.provider || null, model: model || settings.model || null }),
      }).catch(() => {});
    } catch (_) { /* reporting must never break the chat */ }
  }

  function generate() {
    const chat = active();
    if (!chat) return;
    let history = chat.messages.filter((m) => !m.error || m.content).map((m) => ({ role: m.role, content: m.content || "" }));
    if (settings.disable_history) history = history.filter((m) => m.role === "user").slice(-1);
    const sys = [settings.global_prompt, settings.system_prompt, chat.system_prompt,
      settings.coding_mode ? "Coding mode: answer code-first, provide complete files and tests where relevant." : ""]
      .map((t) => (t || "").trim()).filter(Boolean).join("\n\n");
    if (sys) history = [{ role: "system", content: sys }].concat(history);
    const msg = { role: "assistant", content: "", reasoning: "", streaming: true };
    chat.messages.push(msg);
    el.messages.querySelectorAll(".msg.last").forEach((n) => n.classList.remove("last"));
    const node = messageNode(msg, true);
    node.dataset.index = chat.messages.length - 1;
    el.messages.appendChild(node);
    scrollToBottom(true);
    const requestId = uid();
    running = { requestId, chatId: chat.id, msg, node };
    setBusy(true);
    let frame = 0;
    const paint = () => {
      frame = 0;
      const stick = nearBottom();
      updateAssistant(node, msg);
      if (stick) scrollToBottom(false);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(paint); };
    const effective = Object.assign({}, settings);
    if (settings.provider === "Custom" && settings.custom_api_base) {
      effective.server_url = settings.custom_api_base.replace(/\/v1\/?$/, "");
      if (settings.custom_api_key) effective.api_key = settings.custom_api_key;
    } else if (settings.provider && settings.provider_api_keys && settings.provider_api_keys[settings.provider]) {
      effective.api_key = settings.provider_api_keys[settings.provider];
    }
    if (settings.log_routing) effective.server_url = location.origin;
    backend.chat(requestId, effective, history, (ev) => {
      if (!running || running.requestId !== requestId) return;
      if (ev.kind === "content") msg.content += ev.text;
      else if (ev.kind === "reasoning") msg.reasoning += ev.text;
      else if (ev.kind === "provider") { if (ev.provider) msg.provider = ev.provider; if (ev.model) msg.model = ev.model; el.hint.textContent = msg.provider ? "via " + msg.provider : ""; }
      else if (ev.kind === "error") { msg.error = ev.text; el.dot.className = "dot err"; vibrate([20, 40, 20]); }
      else if (ev.kind === "done") { finish(); return; }
      schedule();
    }).catch((e) => { msg.error = String(e && e.message ? e.message : e); finish(); });

    function finish() {
      if (!running || running.requestId !== requestId) return;
      if (msg.error && msg.error !== "Stopped." && settings.report_error) reportError(msg.error, msg.provider, effective.model);
      if (frame) cancelAnimationFrame(frame);
      msg.streaming = false;
      if (!msg.content && !msg.error) msg.error = "No response received.";
      if (!msg.error) el.dot.className = "dot ok";
      running = null;
      chat.updated = Date.now();
      paint();
      setBusy(false);
      persist();
      renderChatList();
      if (!msg.error && settings.tts && msg.content) speakText(msg.content);
      document.dispatchEvent(new CustomEvent("g4f:chat-done", { detail: { chat, msg } }));
    }
    running.finish = finish;
  }

  function stop() {
    if (!running) return;
    const r = running;
    backend.cancel(r.requestId).catch(() => {});
    r.msg.streaming = false;
    if (!r.msg.content && !r.msg.error) r.msg.error = "Stopped.";
    r.finish && r.finish();
  }

  el.composer.addEventListener("submit", (e) => { e.preventDefault(); running ? stop() : send(el.input.value); });
  el.input.addEventListener("input", autosize);
  el.input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && window.matchMedia("(pointer: fine)").matches) {
      e.preventDefault(); running ? null : send(el.input.value);
    }
  });
  document.querySelectorAll("#suggestions button").forEach((b) => b.addEventListener("click", () => send(b.dataset.prompt)));

  // --------------------------------------------------------------- drawer
  const openDrawer = () => el.app.classList.add("drawer-open");
  const closeDrawer = () => el.app.classList.remove("drawer-open");
  $("#toggle-drawer").addEventListener("click", openDrawer);
  $("#scrim").addEventListener("click", closeDrawer);
  $("#new-chat").addEventListener("click", newChat);
  $("#chat-search").addEventListener("input", renderChatList);
  // Swipe from the left edge to open, swipe left to close.
  let touch = null;
  document.addEventListener("touchstart", (e) => { const t = e.touches[0]; touch = { x: t.clientX, y: t.clientY, open: el.app.classList.contains("drawer-open") }; }, { passive: true });
  document.addEventListener("touchend", (e) => {
    if (!touch) return;
    const t = e.changedTouches[0], dx = t.clientX - touch.x, dy = Math.abs(t.clientY - touch.y);
    if (!touch.open && touch.x < 28 && dx > 60 && dy < 50) openDrawer();
    if (touch.open && dx < -60 && dy < 50) closeDrawer();
    touch = null;
  }, { passive: true });

  // --------------------------------------------------------------- sheets
  function openSheet(sheet) { sheet.classList.add("open"); }
  function closeSheet(sheet) { sheet.classList.remove("open"); sheet.querySelector(".sheet-panel").style.transform = ""; }
  document.querySelectorAll(".sheet").forEach((sheet) => {
    const panel = sheet.querySelector(".sheet-panel");
    sheet.addEventListener("click", (e) => { if (e.target === sheet) closeSheet(sheet); });
    // drag to dismiss
    let start = null;
    panel.addEventListener("pointerdown", (e) => {
      if (panel.scrollTop > 0 || e.target.closest("input,select,button,.list")) return;
      start = e.clientY; sheet.classList.add("dragging"); panel.setPointerCapture(e.pointerId);
    });
    panel.addEventListener("pointermove", (e) => { if (start !== null) panel.style.transform = "translateY(" + Math.max(0, e.clientY - start) + "px)"; });
    const end = (e) => {
      if (start === null) return;
      const dy = e.clientY - start; start = null; sheet.classList.remove("dragging");
      if (dy > 110) closeSheet(sheet); else panel.style.transform = "";
    };
    panel.addEventListener("pointerup", end);
    panel.addEventListener("pointercancel", end);
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { document.querySelectorAll(".sheet.open").forEach(closeSheet); closeDrawer(); } });

  // model picker
  // ---- model pricing, normalized to amounts per 1M tokens
  //   OpenRouter / Kilo: pricing.prompt|completion (USD per token, "-1" = variable)
  //   Hugging Face:      providers[].pricing.input|output (USD per 1M, cheapest live provider)
  //   DeepInfra:         metadata.pricing.input_tokens|output_tokens (USD per 1M)
  //                      or pricing.cents_per_input_token|cents_per_output_token (/models/list)
  //   Pollinations:      pricing.promptTextTokens|completionTextTokens (pollen per token)
  const num = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));
  function modelPrice(m) {
    const p = m.pricing || (m.metadata && m.metadata.pricing) || null;
    const free = m.isFree === true || m.is_free === true || /(:|\/)free$/.test(m.id || "");
    let input = NaN, output = NaN, currency = "USD", via = null;
    if (p) {
      if (!isNaN(num(p.prompt)) || !isNaN(num(p.completion))) {
        if (num(p.prompt) < 0 || num(p.completion) < 0) return free ? { free: true } : { variable: true };
        input = num(p.prompt) * 1e6; output = num(p.completion) * 1e6;
      } else if (!isNaN(num(p.input_tokens)) || !isNaN(num(p.output_tokens))) {
        input = num(p.input_tokens); output = num(p.output_tokens);
      } else if (!isNaN(num(p.cents_per_input_token)) || !isNaN(num(p.cents_per_output_token))) {
        input = num(p.cents_per_input_token) * 1e4; output = num(p.cents_per_output_token) * 1e4;
      } else if (!isNaN(num(p.promptTextTokens)) || !isNaN(num(p.completionTextTokens))) {
        input = num(p.promptTextTokens) * 1e6; output = num(p.completionTextTokens) * 1e6;
        if (p.currency && p.currency.toLowerCase() !== "usd") currency = p.currency;
      } else if (!isNaN(num(p.input)) || !isNaN(num(p.output))) {
        input = num(p.input); output = num(p.output);
      }
    } else if (Array.isArray(m.providers)) {
      let best = null;
      for (const pr of m.providers) {
        if (pr.status && pr.status !== "live") continue;
        if (pr.is_free) return { free: true, via: pr.provider_name || pr.provider };
        const q = pr.pricing;
        if (!q || isNaN(num(q.input))) continue;
        const cost = num(q.input) + (isNaN(num(q.output)) ? 0 : num(q.output));
        if (!best || cost < best.cost) best = { cost, input: num(q.input), output: num(q.output), via: pr.provider_name || pr.provider };
      }
      if (best) { input = best.input; output = best.output; via = best.via; }
    }
    if (isNaN(input) && isNaN(output)) return free ? { free: true } : null;
    if ((input || 0) === 0 && (output || 0) === 0) return { free: true };
    return { input, output, currency, via };
  }
  function formatAmount(v, currency) {
    if (isNaN(v)) return "?";
    const n = v === 0 ? "0" : v < 0.01 ? v.toPrecision(2) : v < 100 ? v.toFixed(2) : v.toFixed(0);
    return currency && currency !== "USD" ? n + " " + currency : "$" + n;
  }
  function formatPrice(p) {
    if (p.free) return "free";
    if (p.variable) return "varies";
    const unit = p.currency !== "USD" ? " " + p.currency : "";
    const f = (v) => formatAmount(v, "USD").replace(/^\$/, unit ? "" : "$");
    return (isNaN(p.output) ? f(p.input) : f(p.input) + " / " + f(p.output)) + unit;
  }

  function renderModels() {
    const q = $("#model-search").value.trim().toLowerCase();
    const list = $("#model-list");
    list.innerHTML = "";
    const all = [""].concat(models.filter((m) => m && m !== "auto")).filter((m) => !q || m.toLowerCase().includes(q)).slice(0, 300);
    all.forEach((m, i) => {
      const b = document.createElement("button");
      b.className = m === (settings.model || "") ? "selected" : "";
      b.style.animationDelay = Math.min(i * 12, 240) + "ms";
      b.innerHTML = "<span></span>";
      b.firstChild.textContent = m ? modelLabel(m) : "Auto - best available model";
      if (m) b.title = m;
      const price = m && modelPrices[m];
      if (price) {
        const tag = document.createElement("span");
        tag.className = "price" + (price.free ? " free" : "");
        tag.textContent = formatPrice(price);
        tag.title = price.free ? "Free" : price.variable ? "Price depends on the routed model"
          : "Per 1M tokens: " + formatAmount(price.input, price.currency) + " input" + (isNaN(price.output) ? "" : ", " + formatAmount(price.output, price.currency) + " output")
            + (price.via ? " (cheapest: " + price.via + ")" : "");
        b.appendChild(tag);
      }
      b.addEventListener("click", () => {
        settings.model = m; updateModelLabel(); backend.saveSettings(settings).catch(() => {});
        closeSheet($("#model-sheet")); vibrate(8);
      });
      list.appendChild(b);
    });
    if (!all.length) list.innerHTML = '<p class="muted small">No models found.</p>';
    else if (Object.keys(modelPrices).length) list.insertAdjacentHTML("afterbegin", '<p class="muted small price-note">Prices per 1M tokens: input / output</p>');
  }
  // Display only: drop "models/" (Gemini) and "@cf/" (Cloudflare) namespaces;
  // keep in sync with cleanModelLabel() in /dist/js/model.js.
  function modelLabel(id) { return String(id || "").replace(/(^|[\s:(·/])(?:models\/|@cf\/|cf@\/)/gi, "$1"); }
  function updateModelLabel() { el.modelLabel.textContent = settings.model ? modelLabel(settings.model) : "auto"; }
  const modelKey = (s) => (s.server_url || "") + "\u0000" + (s.provider || "");
  $("#model-chip").addEventListener("click", async () => {
    openSheet($("#model-sheet")); renderModels();
    if (modelsKey !== modelKey(settings)) {
      await refreshModels();
      renderModels();
    }
  });
  $("#model-search").addEventListener("input", renderModels);

  async function refreshModels(force, source) {
    const snapshot = Object.assign({}, source || settings);
    const key = modelKey(snapshot);
    if (!force && key === modelsKey) return models;
    const request = ++modelsRequest;
    try {
      const res = await backend.models(snapshot);
      if (request !== modelsRequest) return models;
      models = Array.isArray(res) ? res : res.ids;
      modelPrices = (res && res.prices) || {};
      modelsKey = key;
      el.dot.className = "dot ok";
    } catch (e) {
      if (request !== modelsRequest) return models;
      models = [];
      modelPrices = {};
      modelsKey = null;
      el.dot.className = "dot err";
    }
    return models;
  }

  // settings
  function fillSettings() {
    $("#server-url").value = settings.server_url || "";
    $("#api-key").value = settings.api_key || "";
    $("#show-reasoning").checked = settings.show_reasoning !== false;
    const tts = $("#tts"); if (tts) tts.checked = !!settings.tts;
    applyTheme();
  }
  // Static provider catalog (providers.json) for servers without
  // /v1/providers (e.g. g4f.space answers 530 there): the picker and the
  // settings select must not collapse to Auto-only.
  async function fallbackProviders() {
    const providers = await loadProviderIndex();
    return Object.keys(providers).filter((k) => k !== "default")
      .map((k) => ({ id: k, label: providers[k].label || k }));
  }
  async function loadProviders() {
    const sel = $("#provider");
    let list = [];
    try { list = await backend.providers(readForm()); } catch (_) {}
    if (!list.length) { try { list = await fallbackProviders(); } catch (_) {} }
    sel.innerHTML = '<option value="">Auto (AnyProvider)</option>'
      + list.map((p) => '<option value="' + md.escape(p.id) + '">' + md.escape(p.label || p.id) + "</option>").join("")
      + '<option value="Custom">Custom provider</option>';
    sel.value = settings.provider || "";
  }
  function readForm() {
    return Object.assign({}, settings, {
      server_url: $("#server-url").value.trim() || DEFAULTS.server_url,
      api_key: $("#api-key").value.trim(),
      provider: $("#provider").value,
      show_reasoning: $("#show-reasoning").checked,
      tts: !!($("#tts") && $("#tts").checked),
    });
  }
  // ------------------------------------------- provider detection + OAuth
  // Providers whose keys can be issued by the central G4F OAuth server
  // (client id "g4f-web-<name>", same list as the members login links).
  const OAUTH_PROVIDERS = ["pollinations", "huggingface", "airforce"];
  // Fallback host map when providers.json is unavailable (e.g. desktop app).
  const KNOWN_HOSTS = {
    "openrouter.ai": "openrouter", "api.groq.com": "groq", "generativelanguage.googleapis.com": "gemini",
    "router.huggingface.co": "huggingface", "api-inference.huggingface.co": "huggingface",
    "integrate.api.nvidia.com": "nvidia", "api.airforce": "airforce", "text.pollinations.ai": "pollinations",
    "gen.pollinations.ai": "pollinations", "api.openai.com": "openai", "api.anthropic.com": "anthropic",
    "api.deepseek.com": "deepseek", "api.mistral.ai": "mistral", "api.together.xyz": "together",
  };
  let providerIndex = null;
  function loadProviderIndex() {
    if (!providerIndex) {
      providerIndex = fetch("/dist/js/providers.json")
        .then((r) => (r.ok ? r.json() : {}))
        .then((j) => j.providers || {})
        .catch(() => ({}));
    }
    return providerIndex;
  }
  const trimUrl = (u) => String(u || "").replace(/\/+$/, "").toLowerCase();
  // Returns { name, oauth, hosted } for a server URL, or null when unknown.
  async function detectProvider(raw) {
    let url;
    try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : "https://" + raw); } catch (_) { return null; }
    const host = url.hostname.toLowerCase();
    const path = url.pathname.replace(/\/+$/, "");
    const full = trimUrl(url.origin + path);
    const hosted = /(^|\.)g4f\.(space|dev)$/.test(host);
    const providers = await loadProviderIndex();
    let name = null;
    // 1. Exact/prefix match against the known provider endpoints.
    for (const [key, p] of Object.entries(providers)) {
      if (key === "default") continue;
      const urls = [p.baseUrl, p.backupUrl, p.workerUrl].filter(Boolean).map(trimUrl);
      if (urls.some((u) => full === u || full.startsWith(u + "/"))) { name = key; break; }
    }
    // 2. g4f.space routes: /api/<name>, /custom/<server id>, <name>.g4f.space
    if (!name && hosted) {
      let m;
      if ((m = path.match(/^\/api\/([^/]+)/i))) name = decodeURIComponent(m[1]).replace(/^api\./, "").toLowerCase();
      else if ((m = path.match(/^\/custom\/([^/]+)/i))) {
        const id = m[1];
        name = (Object.entries(providers).find(([, p]) => p.id === id) || [id])[0];
      } else if ((m = host.match(/^([a-z0-9-]+)\.g4f\.space$/)) && !["www", "auth", "api"].includes(m[1])) name = m[1];
      else name = "g4f";
    }
    // 3. Well-known upstream hosts.
    if (!name) name = KNOWN_HOSTS[host] || KNOWN_HOSTS[host.replace(/^www\./, "")] || null;
    if (!name && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(host)) name = "g4f (local)";
    if (!name) return null;
    const oauthName = name.replace(/\.swarm$/, "");
    return { name, hosted, oauth: OAUTH_PROVIDERS.includes(oauthName) ? oauthName : (hosted ? "" : null) };
  }
  // ---- OAuth sign-in for the server URL's provider
  // Discovery and the sign-in flows live in /dist/js/provider-oauth.js
  // (shared with the main chat); this adds the settings UI around them.
  const PO = () => window.G4FProviderOAuth || null;
  const discoverWellKnown = (raw) => (PO() ? PO().discover(raw) : Promise.resolve(null));
  // The rust chat appends /v1/... itself.
  const chatBase = (apiBase) => (apiBase ? apiBase.replace(/\/v1\/?$/, "") : null);

  let detectSeq = 0;
  async function updateDetectedProvider() {
    const seq = ++detectSeq;
    const raw = $("#server-url").value.trim() || DEFAULTS.server_url;
    const box = $("#detected-provider"), btn = $("#oauth-login"), label = $("#detected-provider-name");
    const [info, wk] = await Promise.all([detectProvider(raw), discoverWellKnown(raw)]);
    if (seq !== detectSeq) return;
    box.hidden = !info && !wk;
    if (box.hidden) return;
    btn.dataset.mode = "";
    btn.hidden = true;
    label.textContent = wk ? wk.name + " · " + new URL(wk.issuer).host : info.name;
    label.title = !wk ? "" : wk.login === "openrouter" ? "OpenRouter PKCE key flow"
      : "OAuth metadata from " + wk.issuer + "/.well-known" + (wk.login ? "" : " (no client registration offered)");
    if (window.__TAURI__) return;
    if (wk && PO().canSignIn(wk)) {
      const signedIn = settings.oauth && settings.oauth.issuer === wk.issuer && settings.api_key;
      btn.hidden = false;
      btn.dataset.mode = "wellknown";
      btn.textContent = (signedIn ? "Re-sign in with " : "Sign in with ") + wk.name;
    } else if (info && info.oauth !== null && window.G4FOAuth) {
      // oauth: "<provider>" -> G4F-issued provider key, "" -> plain G4F login
      btn.hidden = false;
      btn.dataset.mode = "g4f";
      btn.dataset.provider = info.oauth || "";
      btn.textContent = info.oauth ? "Sign in for " + info.oauth : "Sign in with G4F";
    }
  }
  let detectTimer = null;
  $("#server-url").addEventListener("input", () => { clearTimeout(detectTimer); detectTimer = setTimeout(updateDetectedProvider, 400); });

  // Refresh a short-lived OAuth token (e.g. Kilo) shortly before it expires.
  let refreshing = null;
  async function ensureFreshToken(s) {
    const o = settings.oauth;
    if (!o || !o.refresh_token || !o.expires_at || Date.now() < o.expires_at - 60000 || !PO()) return;
    if (s && s.api_key && s.api_key !== settings.api_key) return; // a different key is in use
    refreshing = refreshing || (async () => {
      try {
        const res = await PO().refresh(o);
        settings.api_key = res.token;
        settings.oauth = res.oauth;
        await backend.saveSettings(settings).catch(() => {});
      } catch (e) { toast("Session expired, please sign in again"); settings.oauth = { issuer: o.issuer }; }
      finally { refreshing = null; }
    })();
    await refreshing;
    if (s) s.api_key = settings.api_key;
  }

  $("#oauth-login").addEventListener("click", async () => {
    const btn = $("#oauth-login");
    const form = readForm();
    try {
      if (btn.dataset.mode === "wellknown") {
        if (!PO()) return toast("Provider sign-in not loaded");
        return await PO().signIn(form.server_url, { app: "rust", server_url: form.server_url });
      }
      if (!window.G4FOAuth) return toast("OAuth client not loaded");
      const provider = btn.dataset.provider || null;
      await window.G4FOAuth.authorize(location.origin + location.pathname, { server_url: form.server_url, provider }, provider);
    } catch (e) { toast("Sign-in failed: " + (e && e.message ? e.message : e)); }
  });
  // Complete an OAuth redirect: provider sign-in first (provider-oauth.js has
  // already taken its code off the URL), then the G4F members login.
  async function handleOAuthCallback() {
    try {
      const result = PO() ? await PO().callback : null;
      if (result) {
        settings.api_key = result.token;
        settings.server_url = chatBase(result.apiBase) || (result.context && result.context.server_url) || settings.server_url;
        settings.oauth = result.oauth;
        await backend.saveSettings(settings).catch(() => {});
        toast("Signed in with " + result.name);
        return;
      }
    } catch (e) { toast("Sign-in failed: " + String(e && e.message ? e.message : e)); return; }
    const query = new URLSearchParams(location.search);
    if (!query.get("code") && !query.get("error")) return;
    try {
      if (query.get("error")) throw new Error(query.get("error_description") || query.get("error"));
      if (!window.G4FOAuth) return;
      const result = await window.G4FOAuth.handleCallback(location.origin + location.pathname);
      if (!result || !result.token) return;
      const data = result.stateData || {};
      settings.api_key = result.token;
      settings.oauth = null;
      if (data.server_url) settings.server_url = data.server_url;
      await backend.saveSettings(settings).catch(() => {});
      toast(data.provider ? "Signed in for " + data.provider : "Signed in");
    } catch (e) { toast("Sign-in failed: " + String(e && e.message ? e.message : e)); }
    finally {
      ["code", "state", "error", "error_description", "iss"].forEach((k) => query.delete(k));
      history.replaceState({}, document.title, location.pathname + (query.toString() ? "?" + query : "") + location.hash);
    }
  }

  const openSettings = () => { fillSettings(); openSheet($("#settings-sheet")); closeDrawer(); loadProviders(); updateDetectedProvider(); };
  $("#open-settings").addEventListener("click", openSettings);
  $("#open-settings-2").addEventListener("click", openSettings);
  document.querySelectorAll("#theme button").forEach((b) => b.addEventListener("click", () => { settings.theme = b.dataset.theme; applyTheme(); }));
  $("#provider").addEventListener("change", async () => {
    await refreshModels(true, readForm());
    renderModels();
  });
  $("#test-server").addEventListener("click", async () => {
    const status = $("#server-status");
    status.textContent = "Connecting...";
    try { await backend.check(readForm()); status.textContent = "Connected ✓"; el.dot.className = "dot ok"; loadProviders(); }
    catch (e) { status.textContent = "Failed: " + (e && e.message ? e.message : e); el.dot.className = "dot err"; }
  });
  // ---- provider health + fallback explanation (newer gpt4free servers)
  // GET /v1/providers/health and /v1/models/{model}/fallback on the
  // configured server explain which provider is tried first and why.
  // Older servers and hosted providers do not expose them (404, a proxy
  // error, or a failed fetch): that is a note in the panel, never an
  // error state for the chat itself. Server text is rendered through
  // textContent only, so a hostile/buggy server cannot inject markup.
  const healthPct = (v) => (typeof v === "number" && isFinite(v) ? Math.round(v * 100) + "%" : null);
  function healthMeta(row) {
    const parts = [];
    const h = (row && row.health) || row || {};
    if (typeof h.score === "number") parts.push("score " + h.score.toFixed(2));
    const ok = healthPct(h.success_rate);
    if (ok) parts.push(ok + " success");
    if (typeof h.latency_ms === "number") parts.push(Math.round(h.latency_ms) + " ms");
    if (h.attempts) parts.push(h.attempts + " attempt" + (h.attempts === 1 ? "" : "s"));
    const breaker = row && row.circuit_breaker;
    if (breaker && breaker.available === false)
      parts.push("cooling down" + (breaker.cooldown_remaining_s ? " " + Math.round(breaker.cooldown_remaining_s) + "s" : ""));
    return parts.join(" · ");
  }
  function healthEl(tag, text, cls) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    node.textContent = text;
    return node;
  }
  function renderProviderHealth(panel, fallback, health) {
    panel.textContent = "";
    if (!fallback && !health) {
      panel.appendChild(healthEl("p", "This server does not expose provider health or fallback info yet (it needs a newer gpt4free). Chat works as before.", "muted"));
      return;
    }
    if (fallback) {
      panel.appendChild(healthEl("h3", "Fallback for " + (fallback.resolved_model || fallback.model || "auto")));
      if (fallback.summary) panel.appendChild(healthEl("p", fallback.summary));
      const chain = Array.isArray(fallback.chain) ? fallback.chain : [];
      if (chain.length) {
        const list = document.createElement("ol");
        chain.forEach((entry) => {
          const li = document.createElement("li");
          const title = (entry.provider || "?") + (entry.status ? " (" + entry.status + ")" : "")
            + (entry.provider_model ? " · " + entry.provider_model : "");
          li.appendChild(healthEl("strong", title));
          const reasons = (Array.isArray(entry.reasons) ? entry.reasons : []).filter(Boolean).join("; ");
          if (reasons) li.appendChild(healthEl("div", reasons));
          const meta = healthMeta(entry);
          if (meta) li.appendChild(healthEl("div", meta, "health-meta"));
          list.appendChild(li);
        });
        panel.appendChild(list);
      }
      const skipped = Array.isArray(fallback.skipped) ? fallback.skipped : [];
      if (skipped.length) {
        panel.appendChild(healthEl("h3", "Skipped"));
        const list = document.createElement("ul");
        skipped.slice(0, 20).forEach((entry) => {
          const reasons = (Array.isArray(entry.reasons) ? entry.reasons : []).filter(Boolean).join("; ");
          list.appendChild(healthEl("li", (entry.provider || "?") + (reasons ? " — " + reasons : "")));
        });
        panel.appendChild(list);
      }
      if (fallback.discovery) panel.appendChild(healthEl("p", fallback.discovery, "muted small"));
    } else {
      panel.appendChild(healthEl("p", "Fallback explanation is not available on this server.", "muted"));
    }
    if (health) {
      panel.appendChild(healthEl("h3", "Provider health on this server"));
      const rows = Array.isArray(health.data) ? health.data : [];
      if (!rows.length) {
        panel.appendChild(healthEl("p", "No measured provider traffic yet on this server — health appears after requests have run.", "muted"));
      } else {
        const list = document.createElement("ul");
        rows.slice(0, 10).forEach((row) => {
          const li = document.createElement("li");
          li.appendChild(healthEl("strong", row.provider || "?"));
          const meta = healthMeta(row);
          if (meta) li.appendChild(healthEl("div", meta, "health-meta"));
          list.appendChild(li);
        });
        panel.appendChild(list);
      }
    } else {
      panel.appendChild(healthEl("p", "Provider health is not available on this server.", "muted"));
    }
  }
  async function fetchHealthJson(url, form) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const r = await fetch(url, {
        headers: form.api_key ? { authorization: "Bearer " + form.api_key } : {},
        signal: ctrl.signal,
      });
      const json = await r.json().catch(() => null);
      // The fallback route answers 404 with a usable explanation body
      // (found: false) for unknown models; only a body without the
      // expected shape means the endpoint is absent.
      return json && typeof json === "object" ? json : null;
    } catch (_) { return null; }
    finally { clearTimeout(timer); }
  }
  async function loadProviderHealth() {
    const panel = $("#provider-health-panel");
    const form = readForm();
    const base = (form.server_url || DEFAULTS.server_url).replace(/\/+$/, "");
    const model = settings.model || "auto";
    // Model ids may contain slashes (route is /v1/models/{model:path}/fallback):
    // encode each segment, keep the slashes.
    const modelPath = model.split("/").map(encodeURIComponent).join("/");
    const query = new URLSearchParams();
    if (Array.isArray(settings.mcp_tools) && settings.mcp_tools.length) query.set("tools", "true");
    if (Array.isArray(settings.disabled_providers) && settings.disabled_providers.length)
      query.set("ignored", settings.disabled_providers.join(","));
    const suffix = query.toString() ? "?" + query.toString() : "";
    panel.hidden = false;
    panel.textContent = "Loading provider health…";
    const [fallback, health] = await Promise.all([
      fetchHealthJson(base + "/v1/models/" + modelPath + "/fallback" + suffix, form),
      fetchHealthJson(base + "/v1/providers/health", form),
    ]);
    renderProviderHealth(panel,
      fallback && (Array.isArray(fallback.chain) || fallback.object === "fallback_chain") ? fallback : null,
      health && Array.isArray(health.data) ? health : null);
  }
  $("#provider-health-btn").addEventListener("click", loadProviderHealth);
  $("#save-settings").addEventListener("click", async () => {
    const before = { server_url: settings.server_url, provider: settings.provider };
    settings = readForm();
    await backend.saveSettings(settings).catch(() => {});
    closeSheet($("#settings-sheet"));
    renderMessages();
    toast("Saved");
    if (before.server_url !== settings.server_url || before.provider !== settings.provider) {
      const list = await refreshModels(true);
      if (settings.model && list.length && !list.includes(settings.model)) {
        settings.model = "";
        updateModelLabel();
        await backend.saveSettings(settings).catch(() => {});
      }
      renderModels();
    }
  });

  // ------------------------------------------------------------ attachments/voice
  $("#attach").addEventListener("click", () => $("#file-input").click());
  $("#file-input").addEventListener("change", async (e) => { await addFiles(e.target.files); e.target.value = ""; el.input.focus(); });

  // drag & drop
  document.addEventListener("dragover", (e) => { if (e.dataTransfer && e.dataTransfer.types.includes("Files")) e.preventDefault(); });
  document.addEventListener("drop", async (e) => {
    if (!e.dataTransfer || !e.dataTransfer.files.length) return;
    e.preventDefault();
    await addFiles(e.dataTransfer.files);
  });
  // paste images
  el.input.addEventListener("paste", async (e) => {
    const items = Array.from((e.clipboardData || {}).items || []);
    const files = items.filter((it) => it.type.startsWith("image/")).map((it) => it.getAsFile()).filter(Boolean);
    if (files.length) { e.preventDefault(); await addFiles(files); }
  });

  // voice input (Web Speech API)
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  let recognition = null;
  let listening = false;
  function setListening(on) {
    listening = on;
    $("#mic").classList.toggle("listening", on);
    $("#mic").setAttribute("aria-label", on ? "Stop voice input" : "Voice input");
  }
  if (SpeechRecognition) {
    recognition = new SpeechRecognition();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = settings.recognition_language || navigator.language || "en-US";
    let baseText = "";
    recognition.onresult = (e) => {
      let interim = "";
      let final = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) final += t; else interim += t;
      }
      if (final) baseText = (baseText + " " + final).trim();
      el.input.value = (baseText + (interim ? " " + interim : "")).trim();
      autosize();
    };
    recognition.onerror = (e) => { if (e.error !== "aborted" && e.error !== "no-speech") toast("Voice input: " + e.error); setListening(false); };
    recognition.onend = () => { if (listening) { try { recognition.start(); return; } catch (_) {} } setListening(false); };
    $("#mic").addEventListener("click", () => {
      if (listening) { setListening(false); try { recognition.stop(); } catch (_) {} return; }
      baseText = el.input.value.trim();
      try { recognition.start(); setListening(true); } catch (e) { toast("Voice input unavailable"); }
    });
  } else {
    $("#mic").addEventListener("click", () => toast("Voice input not supported in this browser"));
  }

  // text-to-speech for assistant replies
  function speakText(text) {
    if (!("speechSynthesis" in window) || !text) return;
    try {
      window.speechSynthesis.cancel();
      const plain = text.replace(/```[\s\S]*?```/g, " code block ").replace(/[#*`_~>\[\]()] /g, " ").replace(/\s+/g, " ").trim().slice(0, 4000);
      if (!plain) return;
      const u = new SpeechSynthesisUtterance(plain);
      u.lang = settings.recognition_language || navigator.language || "en-US";
      const v = window.speechSynthesis.getVoices().find((x) => x.name === settings.voice);
      if (v) u.voice = v;
      window.speechSynthesis.speak(u);
    } catch (_) {}
  }

  // ------------------------------------------------- feature-parity API
  window.G4FRust = {
    get settings() { return settings; },
    get chats() { return chats; },
    get activeId() { return activeId; },
    get running() { return !!running; },
    active, toast, vibrate, persist, renderChatList, renderMessages, newChat, openChat,
    deleteChat, send, generate, stop, addFiles, speakText, refreshModels, loadProviders, fallbackProviders, loadProviderHealth,
    models: () => models, modelPrices: () => modelPrices,
    async saveSettings(patch) {
      settings = Object.assign({}, settings, patch || {});
      await backend.saveSettings(settings).catch(() => {});
      applyTheme(); updateModelLabel(); renderMessages();
      return settings;
    },
    setChats(next, nextActive) {
      chats = Array.isArray(next) ? next : [];
      activeId = chats.some((c) => c.id === nextActive) ? nextActive : (chats[0] ? chats[0].id : null);
      persist(); renderChatList(); renderMessages();
    },
    newPrivateChat() {
      if (running) stop();
      const chat = { id: uid(), title: "Private chat", created: Date.now(), updated: Date.now(), messages: [], private: true };
      chats.push(chat); activeId = chat.id;
      renderChatList(); renderMessages(); closeDrawer(); el.input.focus();
    },
    addMessage(role, content) {
      let chat = active();
      if (!chat) { chat = { id: uid(), title: String(content).slice(0, 48), created: Date.now(), updated: Date.now(), messages: [] }; chats.push(chat); activeId = chat.id; }
      chat.messages.push({ role, content }); chat.updated = Date.now();
      persist(); renderChatList(); renderMessages();
    },
    backend,
  };

  // ----------------------------------------------------------------- init
  (async function init() {
    try { settings = Object.assign({}, DEFAULTS, (await backend.loadSettings()) || {}); } catch (_) {}
    if (HOSTED && (!settings.server_url || settings.server_url.replace(/\/+$/, "") === location.origin))
      settings.server_url = DEFAULT_SERVER;
    // oauth-client.js is deferred: wait until it has run before the callback.
    if (document.readyState === "loading") await new Promise((r) => document.addEventListener("DOMContentLoaded", r, { once: true }));
    await handleOAuthCallback();
    try {
      const data = (await backend.loadChats()) || {};
      chats = Array.isArray(data.chats) ? data.chats : [];
      chats.forEach((c) => c.messages.forEach((m) => (m.streaming = false)));
      activeId = chats.some((c) => c.id === data.activeId) ? data.activeId : null;
    } catch (_) {}
    applyTheme(); updateModelLabel(); renderChatList(); renderMessages(); autosize();
    refreshModels();
  })();
})();
