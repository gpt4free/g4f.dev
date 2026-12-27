/* Feature parity layer for chat/rust.html: ports the user-facing features of
   chat/index.html (settings tabs, chat tools, providers, MCP, cloud/secret
   sync, tier/cake/Discord, consent, transfer, log, extension bridge, ...)
   onto the lean rust UI, keeping its architecture (app.js state via
   window.G4FRust, bottom sheets, drawer). Framework-bound addons from
   index.html are re-implemented here against the same endpoints/settings
   instead of loading framework.js/v2.js, which would fight the rust UI. */
(function () {
  "use strict";
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const R = () => window.G4FRust;
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const ready = (fn) => {
    if (R()) fn();
    else document.addEventListener("DOMContentLoaded", () => setTimeout(fn, 0));
  };

// ------------------------------------------- backend WebSocket transport
  // Parity with index.html (framework.js backendSocket + mcp-client.js
  // _transportFetch, incl. upstream d664719): same-origin /backend-api/*
  // and /mcp requests go over one WebSocket (/backend-api/v2/ws, server:
  // g4f/api/backend_ws.py); login/credit headers go once in a hello.
  // ws(s):// MCP server URLs are handled by the shared mcp-client.js.
  // Optional: off with localStorage backend_ws = "false"; a server without
  // the route, or a socket that drops, falls back to HTTP.
  const BACKEND_WS_PATH = "/backend-api/v2/ws";
  const BACKEND_WS_EXTRA_PATHS = new Set(["/mcp"]);
  const BACKEND_WS_RETRY_MS = 60000;
  const BACKEND_WS_MAX_PARALLEL = 8;
  const backendUrl = () => ((R() && R().settings && R().settings.server_url) || location.origin).replace(/\/+$/, "");
  const noPublicKey = new Set();
  async function helloHeaders() {
    const headers = {};
    const user = localStorage.getItem("user") || (currentUser() || {}).username;
    if (user) headers["x-user"] = user;
    const token = localStorage.getItem("g4f_session") || (R() && R().settings && R().settings.api_key);
    if (token) headers.authorization = "Bearer " + token;
    const base = backendUrl();
    if (window.JSEncrypt && !noPublicKey.has(base)) {
      try {
        const r = await fetch(base + "/backend-api/v2/public-key");
        if (r.status === 404) noPublicKey.add(base);
        else if (r.ok) {
          const key = await r.json();
          const enc = new window.JSEncrypt();
          enc.setPublicKey(key.public_key);
          const secret = enc.encrypt(key.data);
          if (secret) headers["x-secret"] = secret;
        }
      } catch (e) { console.debug("backend ws: no x-secret", e); }
    }
    return headers;
  }
  const backendSocket = (() => {
    let socket = null, socketBase = null, connecting = null, failedUntil = 0, seq = 0, hello = null;
    const pending = new Map(), slotWaiters = [];
    const inflight = (ws) => [...pending.values()].filter((e) => e.ws === ws).length;
    async function acquireSlot(ws) {
      while (inflight(ws) >= BACKEND_WS_MAX_PARALLEL && ws.readyState === WebSocket.OPEN)
        await new Promise((resolve) => slotWaiters.push(resolve));
    }
    function release(id) { pending.delete(id); for (const wake of slotWaiters.splice(0)) wake(); }
    const enabled = () => typeof WebSocket !== "undefined"
      && localStorage.getItem("backend_ws") !== "false" && !window.pywebview && !window.__TAURI__;
    const baseOf = (url) => { try { return new URL(url || location.href).origin; } catch (_) { return null; } };
    const socketUrl = (base) => {
      const url = new URL(BACKEND_WS_PATH, base);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      return url.href;
    };
    function failAll(ws, message, retryable) {
      for (const entry of [...pending.values()]) {
        if (entry.ws !== ws) continue;
        const error = new TypeError(message);
        if (retryable && !entry.started) error.retry = true;
        entry.fail(error);
      }
    }
    function retire() {
      const ws = socket; socket = null; hello = null;
      if (ws && ![...pending.values()].some((e) => e.ws === ws)) ws.close();
      return ws;
    }
    function onMessage(event) {
      let message;
      try { message = JSON.parse(event.data); } catch (_) { return; }
      if (message.type === "hello") {
        hello = message;
        window.dispatchEvent(new CustomEvent("g4f:backend-hello", { detail: message }));
        return;
      }
      const entry = pending.get(message.id);
      if (entry) entry.handle(message);
    }
    function connect(base) {
      if (socket && socketBase === base && socket.readyState === WebSocket.OPEN && hello)
        return Promise.resolve(socket);
      if (connecting && socketBase === base) return connecting;
      if (Date.now() < failedUntil && socketBase === base) return Promise.resolve(null);
      retire();
      socketBase = base;
      connecting = (async () => {
        const headers = await helloHeaders();
        return await new Promise((resolve) => {
          let ws;
          try { ws = new WebSocket(socketUrl(base)); } catch (_) { resolve(null); return; }
          const timer = setTimeout(() => ws.close(), 10000);
          const settle = (v) => { clearTimeout(timer); resolve(v); };
          let opened = false;
          ws.onopen = () => ws.send(JSON.stringify({ type: "hello", headers }));
          ws.onmessage = (event) => {
            if (opened) { onMessage(event); return; }
            let message = null;
            try { message = JSON.parse(event.data); } catch (_) { /* not json */ }
            if (!message || message.type !== "hello") {
              console.warn("backend ws refused:", (message && message.message) || event.data);
              ws.close();
              return;
            }
            opened = true;
            socket = ws;
            onMessage(event);
            settle(ws);
          };
          ws.onclose = (event) => {
            if (socket === ws) { socket = null; hello = null; }
            failAll(ws, "Backend WebSocket closed", event.code === 4000);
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
      const request = new Request(url, { method: options.method || "POST", body });
      const bytes = new Uint8Array(await request.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000)
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      const headers = {};
      const type = request.headers.get("content-type");
      if (type) headers["content-type"] = type;
      return { body_b64: btoa(binary), headers };
    }
    async function request(url, options) {
      try { return await requestOnce(url, options || {}); }
      catch (error) {
        if (!error || !error.retry) throw error;
        retire();
        return await requestOnce(url, options || {});
      }
    }
    async function requestOnce(url, options) {
      if (!enabled()) return null;
      let target;
      try { target = new URL(url, location.href); } catch (_) { return null; }
      const base = baseOf(backendUrl());
      if (!base || target.origin !== base
        || (!target.pathname.startsWith("/backend-api/") && !BACKEND_WS_EXTRA_PATHS.has(target.pathname))
        || target.pathname === BACKEND_WS_PATH) return null;
      const ws = await connect(base);
      if (!ws) return null;
      await acquireSlot(ws);
      if (ws.readyState !== WebSocket.OPEN) return null;
      const encoded = await encodeBody(target.href, options);
      const headers = Object.assign({}, encoded.headers);
      for (const [k, v] of new Headers(options.headers || {})) headers[k] = v;
      const id = String(++seq);
      const signal = options.signal;
      if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
      return await new Promise((resolve, reject) => {
        let controller = null, started = false;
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
                status: status < 200 ? 502 : status, headers: message.headers || {},
              }));
            } else if (message.type === "data") {
              const chunk = "data" in message ? encoder.encode(message.data)
                : Uint8Array.from(atob(message.data_b64), (c) => c.charCodeAt(0));
              try { controller.enqueue(chunk); } catch (_) { /* cancelled */ }
            } else if (message.type === "end") {
              release(id);
              if (ws !== socket && ![...pending.values()].some((e) => e.ws === ws)) ws.close();
              try { controller.close(); } catch (_) { /* closed */ }
            } else if (message.type === "error") {
              const error = new Error(message.message || "Backend WebSocket request failed");
              if (message.retry && !started) error.retry = true;
              entry.fail(error);
            }
          },
          fail(error) {
            release(id);
            if (ws !== socket && ![...pending.values()].some((e) => e.ws === ws)) ws.close();
            if (started) { try { controller.error(error); } catch (_) { /* closed */ } }
            else reject(error);
          },
        };
        pending.set(id, entry);
        if (signal) signal.addEventListener("abort", () => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "cancel", id }));
          entry.fail(new DOMException("Aborted", "AbortError"));
        }, { once: true });
        ws.send(JSON.stringify(Object.assign({
          type: "request", id,
          method: (options.method || "GET").toUpperCase(),
          path: target.pathname + target.search, headers,
        }, encoded.body_b64 !== undefined ? { body_b64: encoded.body_b64 }
          : encoded.body !== undefined ? { body: encoded.body } : {})));
      });
    }
    async function refresh() {
      if (socket && socket.readyState === WebSocket.OPEN)
        socket.send(JSON.stringify({ type: "hello", headers: await helloHeaders() }));
    }
    window.addEventListener("storage", (event) => {
      if (["g4f_session", "user", "g4f_user"].includes(event.key)) refresh();
    });
    return {
      request, refresh, enabled,
      isOpen: () => !!(socket && hello && socket.readyState === WebSocket.OPEN && socketBase === baseOf(backendUrl())),
      connect: () => enabled() ? connect(baseOf(backendUrl())) : Promise.resolve(null),
      get version() { return (hello && hello.version) || null; },
      close() { if (socket) socket.close(); },
    };
  })();
  async function backendFetch(url, options, fallbackFetch) {
    try {
      const response = await backendSocket.request(url, options || {});
      if (response) return response;
    } catch (error) {
      if (error && error.name === "AbortError") throw error;
      console.debug("backend ws: falling back to HTTP", error);
    }
    return (fallbackFetch || fetch)(url, options);
  }
  // mcp-client.js _transportFetch looks for window.framework.backendFetch.
  window.framework = window.framework || {};
  Object.defineProperty(window.framework, "backendUrl", { get: backendUrl, configurable: true });
  window.framework.backendSocket = backendSocket;
  window.framework.backendFetch = backendFetch;
  // ------------------------------------------------------------ i18n
  // framework.js (which owns translations on index.html) is not loaded
  // here, so the Translate UI button and any selected language package
  // were dead. Minimal parity: same localStorage keys the language
  // selection page writes (selectedTranslationLanguage +
  // globalTranslations), same challenge-worker endpoint as fallback, and
  // only [data-translate="true"] subtrees are touched — user/model
  // messages are never rewritten.
  const TRANSLATIONS_URL = "https://g4f.space/challenge/translations";
  const selectedLanguage = () => {
    try { return localStorage.getItem("selectedTranslationLanguage"); } catch (_) { return null; }
  };
  const storedTranslations = (base) => {
    try {
      const store = JSON.parse(localStorage.getItem("globalTranslations") || "{}");
      return (store[base] && store[base].translations) || null;
    } catch (_) { return null; }
  };
  window.framework.translations = (() => {
    const base = (selectedLanguage() || "").split(/[-_]/)[0].toLowerCase();
    return (base && storedTranslations(base)) || {};
  })();
  window.framework.translate = (text) => {
    const key = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
    return (key && window.framework.translations[key]) || text;
  };
  window.framework.translateMarked = (root) => {
    const translations = window.framework.translations;
    if (!translations || !Object.keys(translations).length) return 0;
    const scope = root || document;
    const marked = $$('[data-translate="true"]', scope);
    if (scope.nodeType === 1 && scope.matches('[data-translate="true"]')) marked.unshift(scope);
    for (const element of marked) {
      if (element.closest(".notranslate")) continue;
      for (const node of [element, ...$$("*", element)]) {
        if (node.classList && node.classList.contains("notranslate")) continue;
        for (const child of node.childNodes) {
          if (child.nodeType === Node.TEXT_NODE && /[A-Za-z]/.test(child.textContent)) {
            const translated = window.framework.translate(child.textContent);
            if (translated !== child.textContent) {
              const lead = /^\s/.test(child.textContent) ? " " : "";
              const trail = /\s$/.test(child.textContent) ? " " : "";
              child.textContent = lead + translated.trim() + trail;
            }
          }
        }
        for (const attr of ["title", "placeholder", "aria-label", "data-prompt"]) {
          const value = node.getAttribute && node.getAttribute(attr);
          if (value) node.setAttribute(attr, window.framework.translate(value));
        }
      }
    }
    return marked.length;
  };
  window.framework.translateAll = async () => {
    const language = selectedLanguage() || navigator.language || "en";
    const base = language.split(/[-_]/)[0].toLowerCase();
    if (!base || base === "en") return false;
    let translations = storedTranslations(base);
    if (!translations || !Object.keys(translations).length) {
      try {
        const response = await fetch(TRANSLATIONS_URL + "?lang=" + encodeURIComponent(base));
        if (!response.ok) return false;
        const data = await response.json();
        translations = data.translations || {};
        const store = JSON.parse(localStorage.getItem("globalTranslations") || "{}");
        store[base] = { language: base, count: data.count || Object.keys(translations).length, translations };
        localStorage.setItem("globalTranslations", JSON.stringify(store));
      } catch (_) { return false; }
    }
    if (!Object.keys(translations).length) return false;
    window.framework.translations = translations;
    window.framework.translateMarked(document);
    return translations;
  };
  if (typeof window.framework.getRoutedUrl !== "function") {
    window.framework.getRoutedUrl = (url) =>
      (R() && R().settings.log_routing) ? backendUrl() + "/api/" + url : url;
  }

  // ------------------------------------------------------------ log capture
  const logLines = [];
  ["log", "warn", "error"].forEach((k) => {
    const orig = console[k].bind(console);
    console[k] = (...args) => {
      logLines.push("[" + k + "] " + args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === "object" ? JSON.stringify(a) : String(a))).join(" "));
      if (logLines.length > 500) logLines.shift();
      const el = $("#log-content");
      if (el) el.textContent = logLines.join("\n");
      orig(...args);
    };
  });
  window.hideLog = () => $("#log-sheet").classList.remove("open");
  function showLog() {
    $("#log-content").textContent = logLines.join("\n") || "(no log entries yet)";
    $("#log-sheet").classList.add("open");
  }

  // ------------------------------------------------------------ consent
  function initConsent() {
    const overlay = $("#ai-consent-overlay");
    if (localStorage.getItem("aiConsentAccepted") === "true") return;
    overlay.hidden = false;
    $("#ai-consent-accept").addEventListener("click", () => {
      localStorage.setItem("aiConsentAccepted", "true");
      overlay.hidden = true;
      const input = $("#input");
      if (input) input.focus();
    }, { once: true });
  }

  // ------------------------------------------------- tier / cake / discord
  function currentUser() {
    try { return JSON.parse(localStorage.getItem("g4f_user") || "null"); } catch (_) { return null; }
  }
  function renderTier() {
    const user = currentUser();
    const name = user && (user.username || user.name || user.email);
    $("#user-tier-text").textContent = name || "Guest";
    $("#sidebar-login-btn").hidden = !!name;
    $("#sidebar-logout-btn").hidden = !name;
    $("#tier-limits-row").hidden = !name;
    const banner = $("#discord-upgrade-banner");
    if (banner) banner.hidden = !name || !!(user && user.discord);
    if (user) {
      if (user.max_tokens != null) $("#max-tokens-text").textContent = "🪙 " + (user.tokens_remaining != null ? user.tokens_remaining + "/" : "") + user.max_tokens;
      if (user.max_requests != null) $("#max-requests-text").textContent = "📋 " + (user.requests_remaining != null ? user.requests_remaining + "/" : "") + user.max_requests;
    }
    renderCake();
  }
  function renderCake() {
    const el = $("#cake-credits-text");
    if (!el) return;
    try {
      const st = window.G4FCakeBaker && window.G4FCakeBaker.status && window.G4FCakeBaker.status();
      if (st) {
        const credits = st.session && st.session.credits != null ? st.session.credits
          : st.total && st.total.credits != null ? st.total.credits : st.credits;
        const accepted = st.session && st.session.accepted != null ? st.session.accepted : st.accepted;
        el.textContent = "🎂 " + (credits != null ? credits + "¢" : (accepted || 0) + " baked");
      }
    } catch (_) {}
  }
  function initTier() {
    renderTier();
    setInterval(renderCake, 15000);
    document.addEventListener("g4f:cake:accepted", renderCake);
    window.addEventListener("storage", (e) => {
      if (["g4f_session", "g4f_user", "g4f_expires"].includes(e.key)) renderTier();
    });
    document.addEventListener("g4f-login:changed", renderTier);
    $("#sidebar-login-btn").addEventListener("click", (e) => { e.preventDefault(); loginMembers(); });
    $("#sidebar-logout-btn").addEventListener("click", logoutMembers);
    const connect = $("#discord-connect-link");
    if (connect) connect.href = "https://auth.g4f.space/members/auth/discord";
    const verify = $("#discord-verify-btn");
    if (verify) verify.addEventListener("click", async () => {
      try {
        const r = await fetch("https://auth.g4f.space/members/api/discord/verify", { credentials: "include" });
        R().toast(r.ok ? "Discord verified" : "Discord not connected yet");
        renderTier();
      } catch (_) { R().toast("Discord verify failed"); }
    });
  }
  async function loginMembers() {
    if (window.G4FOAuth) {
      try { await window.G4FOAuth.authorize(location.origin + location.pathname, { server_url: R().settings.server_url }); return; }
      catch (e) { R().toast("Sign-in failed: " + (e.message || e)); return; }
    }
    location.hash = "#login";
  }
  async function logoutMembers() {
    try { if (window.G4FOAuth && window.G4FOAuth.revoke) await window.G4FOAuth.revoke(localStorage.getItem("g4f_session")); } catch (_) {}
    ["g4f_session", "g4f_user", "g4f_expires"].forEach((k) => localStorage.removeItem(k));
    renderTier();
    document.dispatchEvent(new Event("g4f-login:changed"));
    R().toast("Logged out");
  }
  window.cloudSyncLogout = logoutMembers;

  // ------------------------------------------------------------- addons
  const ADDONS = [
    ["Web search", "web_search"], ["Coding mode", "coding_mode"],
    ["AI features (follow-ups + titles)", "ai_features"],
    ["Public live chat room", "public_chat"],
    ["Cake credit baking", null], ["MCP tools", null], ["Cloud / secret sync", null],
  ];
  // Public live chat room: off unless settings.public_chat is set. The script
  // is only downloaded once enabled (same file as addon-public-chat.js).
  let publicChatLoading = false;
  function syncPublicChat() {
    const room = window.G4FPublicChat;
    if (!R().settings.public_chat) { if (room) room.unmount(); return; }
    if (room) return room.mount();
    if (publicChatLoading) return;
    publicChatLoading = true;
    const script = document.createElement("script");
    script.src = "/chat/live-chat.js?v=2026.12.27-addon";
    script.onload = () => { publicChatLoading = false; syncPublicChat(); };
    script.onerror = () => {
      publicChatLoading = false;
      script.remove();
      R().toast("Public live chat could not be loaded");
    };
    document.head.appendChild(script);
  }
  function renderAddons() {
    const panel = $("#addon-panel");
    panel.innerHTML = "";
    ADDONS.forEach(([label, key]) => {
      const row = document.createElement("label");
      row.className = "addon-item";
      row.innerHTML = '<span data-translate="true"></span>' + (key ? '<input type="checkbox" class="switch">' : '<span class="muted small">on</span>');
      row.querySelector("span").textContent = label;
      if (key) {
        const box = row.querySelector("input");
        box.checked = !!R().settings[key];
        box.addEventListener("change", () => {
          R().saveSettings({ [key]: box.checked });
          syncToolsMenu();
          if (key === "public_chat") syncPublicChat();
        });
      }
      panel.appendChild(row);
    });
  }
  function initAddons() {
    renderAddons();
    syncPublicChat();
    $("#addon-panel-toggle").addEventListener("click", (e) => {
      const panel = $("#addon-panel");
      const open = panel.hidden;
      panel.hidden = !open;
      e.currentTarget.setAttribute("aria-expanded", String(open));
      e.currentTarget.textContent = open ? "⌃" : "⌄";
    });
  }

  // ------------------------------------------- conversations: pin/private
  function syncConversationChrome() {
    const chat = R().active();
    $("#conversationTitle").textContent = chat ? chat.title || "New Conversation" : "New Conversation";
    $("#pin").classList.toggle("active", !!(chat && chat.pinned));
    const bar = $("#system-prompt-bar");
    const prompt = $("#chatPrompt");
    if (document.activeElement !== prompt) prompt.value = (chat && chat.system_prompt) || "";
    bar.hidden = !!R().settings.hide_system_prompt;
    $("#pin_container").textContent = chat && chat.pinned ? "📌 Pinned conversation" : "";
    $("#show-log-top").hidden = !R().settings.debug_mode && localStorage.getItem("debugMode") !== "true";
    document.body.classList.toggle("no-animations", R().settings.simulate_typing === false);
  }
  function initConversations() {
    $("#new-private-chat").addEventListener("click", () => { R().newPrivateChat(); syncConversationChrome(); });
    $("#pin").addEventListener("click", () => {
      const chat = R().active();
      if (!chat) return R().toast("No conversation to pin");
      chat.pinned = !chat.pinned;
      R().persist(); R().renderChatList(); syncConversationChrome();
    });
    $("#show-log-top").addEventListener("click", showLog);
    $("#chatPrompt").addEventListener("input", (e) => {
      const chat = R().active();
      if (chat) { chat.system_prompt = e.target.value; R().persist(); }
    });
    $("#hide-system-prompt").addEventListener("click", (e) => {
      const bar = $("#system-prompt-bar");
      const ta = $("#chatPrompt");
      ta.hidden = !ta.hidden;
      e.currentTarget.setAttribute("aria-expanded", String(!ta.hidden));
      e.currentTarget.textContent = ta.hidden ? "⌄" : "⌃";
    });
    // Right-click / long-press a chat item: rename, export, pin, delete.
    $("#chat-list").addEventListener("contextmenu", (e) => {
      const item = e.target.closest(".chat-item");
      if (!item) return;
      e.preventDefault();
      const title = item.querySelector(".title").textContent.replace(/^[📌🕶]\s*/, "");
      const chat = R().chats.find((c) => (c.title || "New chat") === title);
      if (!chat) return;
      const action = prompt("Chat actions: rename / pin / export / delete", "rename");
      if (!action) return;
      if (action === "rename") { const t = prompt("New title", chat.title); if (t) chat.title = t; }
      else if (action === "pin") chat.pinned = !chat.pinned;
      else if (action === "export") return download(chat.title + ".json", JSON.stringify(chat, null, 2));
      else if (action === "delete") return R().deleteChat(chat.id);
      R().persist(); R().renderChatList(); syncConversationChrome();
    });
    new MutationObserver(syncConversationChrome).observe($("#chat-list"), { childList: true });
    new MutationObserver(syncConversationChrome).observe($("#messages"), { childList: true });
  }

  // ------------------------------------------------------------ downloads
  function download(name, text, type) {
    const a = $("#download");
    const url = URL.createObjectURL(new Blob([text], { type: type || "application/json" }));
    a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }
  window.save_storage = (settingsOnly) => {
    if (settingsOnly) download("g4f-settings.json", JSON.stringify(R().settings, null, 2));
    else download("g4f-conversations.json", JSON.stringify({ chats: R().chats.filter((c) => !c.private), activeId: R().activeId }, null, 2));
  };
  window.delete_conversations = () => {
    if (!confirm("Clear all conversations?")) return;
    R().setChats([], null);
    R().toast("Conversations cleared");
  };

  // ---------------------------------------------- import / export transfer
  function normalizeImported(data) {
    // g4f export
    if (data && Array.isArray(data.chats)) return data.chats;
    // ChatGPT export: [{title, mapping:{id:{message:{author:{role},content:{parts}}}}}}]
    if (Array.isArray(data) && data[0] && data[0].mapping) {
      return data.map((conv) => {
        const messages = Object.values(conv.mapping)
          .filter((n) => n.message && n.message.content && Array.isArray(n.message.content.parts))
          .sort((a, b) => (a.message.create_time || 0) - (b.message.create_time || 0))
          .map((n) => ({ role: n.message.author.role === "user" ? "user" : "assistant",
                         content: n.message.content.parts.filter((p) => typeof p === "string").join("\n") }))
          .filter((m) => m.content);
        return { id: "imp" + Math.random().toString(36).slice(2), title: conv.title || "Imported chat",
                 created: Date.now(), updated: Date.now(), messages };
      }).filter((c) => c.messages.length);
    }
    // Gemini / generic: [{title, messages:[{role,content}]}] or single chat
    const list = Array.isArray(data) ? data : [data];
    return list.filter((c) => c && Array.isArray(c.messages)).map((c) => ({
      id: c.id || "imp" + Math.random().toString(36).slice(2),
      title: c.title || "Imported chat", created: c.created || Date.now(),
      updated: c.updated || Date.now(),
      messages: c.messages.map((m) => ({ role: m.role === "user" ? "user" : "assistant",
        content: typeof m.content === "string" ? m.content : JSON.stringify(m.content) })),
    }));
  }
  window.open_chat_transfer = () => {
    const input = document.createElement("input");
    input.type = "file"; input.accept = ".json,application/json";
    input.addEventListener("change", async () => {
      const file = input.files[0];
      if (!file) return;
      try {
        const chats = normalizeImported(JSON.parse(await file.text()));
        if (!chats.length) return R().toast("No chats found in file");
        R().setChats(R().chats.concat(chats), chats[0].id);
        R().toast("Imported " + chats.length + " chat(s)");
      } catch (e) { R().toast("Import failed: " + e.message); }
    });
    input.click();
  };

  // --------------------------------------------------------- chat tools
  function syncToolsMenu() {
    const s = R().settings;
    const set = (id, on) => {
      const b = $(id);
      b.setAttribute("aria-checked", String(!!on));
      b.classList.toggle("active", !!on);
      b.querySelector(".tool-state").textContent = on ? "On" : "Off";
    };
    set("#tool-search", s.web_search);
    set("#tool-coding", s.coding_mode);
    $("#chat-tools-reasoning-effort").value = s.reasoning_effort || "";
    const n = (s.web_search ? 1 : 0) + (s.coding_mode ? 1 : 0) + ((s.mcp_tools || []).length ? 1 : 0);
    const badge = $("#chat-tools-badge");
    badge.hidden = !n; badge.textContent = n;
    $("#chat-tools-mcp-state").textContent = (s.mcp_tools || []).length ? s.mcp_tools.length + " tools" : "None";
    renderAddons();
  }
  function initChatTools() {
    const menu = $("#chat-tools-menu");
    $("#chat-tools-button").addEventListener("click", (e) => {
      menu.hidden = !menu.hidden;
      e.currentTarget.setAttribute("aria-expanded", String(!menu.hidden));
      syncToolsMenu();
    });
    document.addEventListener("click", (e) => {
      if (!menu.hidden && !e.target.closest("#chat-tools-menu,#chat-tools-button")) menu.hidden = true;
    });
    $("#tool-search").addEventListener("click", () => { R().saveSettings({ web_search: !R().settings.web_search }); syncToolsMenu(); });
    $("#tool-coding").addEventListener("click", () => { R().saveSettings({ coding_mode: !R().settings.coding_mode }); syncToolsMenu(); });
    $("#chat-tools-reasoning-effort").addEventListener("change", (e) => R().saveSettings({ reasoning_effort: e.target.value }));
    $("#chat-tools-manage").addEventListener("click", () => {
      menu.hidden = true;
      openSettingsTab("advanced");
    });
    syncToolsMenu();
  }

  // ------------------------------------------------------------ composer
  function estimateTokens(text) {
    let tokens = 0;
    for (const ch of text) tokens += /[\u3000-\u9fff\uf900-\ufaff]/.test(ch) ? 1 : 0.25;
    return Math.ceil(tokens);
  }
  function initComposer() {
    const input = $("#input");
    const updateCount = () => {
      const el = $("#input-count");
      if (!R().settings.count_tokens) { el.textContent = ""; return; }
      const words = input.value.trim() ? input.value.trim().split(/\s+/).length : 0;
      el.textContent = input.value ? words + " words · ~" + estimateTokens(input.value) + " tokens" : "";
    };
    input.addEventListener("input", updateCount);
    $("#hide-input").addEventListener("click", () => {
      const form = $("#composer");
      form.classList.toggle("collapsed");
      $("#hide-input").textContent = form.classList.contains("collapsed") ? "⌃" : "⌄";
    });
    $("#code-insert").addEventListener("click", () => {
      const start = input.selectionStart || input.value.length;
      input.value = input.value.slice(0, start) + "\n```\n\n```\n" + input.value.slice(start);
      input.focus();
      input.dispatchEvent(new Event("input"));
    });
    $("#add-message").addEventListener("click", () => {
      const text = input.value.trim();
      if (!text) return;
      R().addMessage("user", text);
      input.value = ""; input.dispatchEvent(new Event("input"));
    });
    $("#regenerate").addEventListener("click", () => {
      const chat = R().active();
      if (!chat || R().running) return;
      const idx = chat.messages.map((m) => m.role).lastIndexOf("assistant");
      if (idx < 0) return R().toast("Nothing to regenerate");
      chat.messages = chat.messages.slice(0, idx);
      R().renderMessages(); R().generate();
    });
    // Media selector (image / camera / audio record / link)
    const media = $("#media-select");
    $("#attach").addEventListener("click", (e) => { e.stopImmediatePropagation(); media.hidden = !media.hidden; }, true);
    $("#media-close").addEventListener("click", () => (media.hidden = true));
    $("#media-image").addEventListener("click", () => { media.hidden = true; $("#file-input").click(); });
    $("#media-camera").addEventListener("click", () => { media.hidden = true; $("#camera-input").click(); });
    $("#camera-input").addEventListener("change", async (e) => { await R().addFiles(e.target.files); e.target.value = ""; });
    $("#media-link").addEventListener("click", () => {
      media.hidden = true;
      const url = prompt("Add link (URL)");
      if (url) { input.value = (input.value + " " + url).trim(); input.dispatchEvent(new Event("input")); input.focus(); }
    });
    let recorder = null, chunks = [];
    $("#media-audio").addEventListener("click", async () => {
      media.hidden = true;
      if (recorder && recorder.state === "recording") { recorder.stop(); return; }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        recorder = new MediaRecorder(stream); chunks = [];
        recorder.ondataavailable = (e) => chunks.push(e.data);
        recorder.onstop = async () => {
          stream.getTracks().forEach((t) => t.stop());
          const file = new File([new Blob(chunks, { type: recorder.mimeType })], "recording.webm", { type: recorder.mimeType });
          await R().addFiles([file]);
          R().toast("Audio attached");
        };
        recorder.start();
        R().toast("Recording… tap 🎙 again to stop");
      } catch (e) { R().toast("Microphone unavailable"); }
    });
  }

  // ------------------------------------------------------------ settings
  const TABS = [
    ["general", "General"], ["prompts", "Prompts"], ["providers", "Providers"],
    ["api", "Custom Provider"], ["advanced", "Advanced"], ["cloudsync", "Cloud Sync"],
  ];
  function openSettingsTab(tab) {
    $("#open-settings").click();
    const btn = document.querySelector('#settings-tabs [data-tab="' + tab + '"]');
    if (btn) btn.click();
  }
  function field(label, controlHtml, hint) {
    return '<div class="field"><label data-translate="true">' + esc(label) + "</label>" + controlHtml +
      (hint ? '<small class="muted">' + esc(hint) + "</small>" : "") + "</div>";
  }
  function toggle(key, label, hint) {
    return '<div class="field row"><label data-translate="true">' + esc(label) + (hint ? ' <small class="muted">' + esc(hint) + "</small>" : "") +
      '</label><input type="checkbox" class="switch" data-setting="' + key + '"></div>';
  }
  function buildSettings() {
    const tabs = $("#settings-tabs"), panels = $("#settings-tab-panels");
    tabs.innerHTML = TABS.map(([id, label], i) =>
      '<button type="button" class="settings-tab' + (i === 0 ? " active" : "") + '" data-tab="' + id +
      '" role="tab" aria-selected="' + (i === 0) + '" data-translate="true">' + label + "</button>").join("");
    panels.innerHTML =
      '<div class="settings-panel" data-panel="general">' +
        toggle("render_markdown", "Render Markdown") +
        toggle("simulate_typing", "Simulate Typing") +
        toggle("ai_features", "AI Features", "follow-ups + title generation") +
        field("Reasoning Effort", '<select data-setting="reasoning_effort"><option value="">Default</option><option value="none">None</option><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option><option value="xhigh">Extra high</option></select>') +
        toggle("disable_history", "Disable Conversation History") +
        toggle("count_tokens", "Count Words and Tokens") +
        toggle("download_media", "Download Generated Media") +
        toggle("store_request", "Store Requests (debugging / training)", "local g4f server only") +
        toggle("automatic_orientation", "Automatic Orientation (16:9 or 9:16)") +
        field("Input Max Height (px)", '<input type="number" min="100" max="500" data-setting="input_max_height">') +
        field("Speech Recognition Language", '<input type="text" placeholder="Default: navigator.language" data-setting="recognition_language">') +
        field("Synthesize Voice", '<select data-setting="voice" id="voice-select"><option value="">Default voice</option></select>') +
        toggle("hide_system_prompt", "Hide System Prompt") +
        '<div class="settings-actions">' +
          '<button type="button" class="btn ghost" id="act-clear">Clear Conversations</button>' +
          '<button type="button" class="btn ghost" id="act-export">Export Conversations</button>' +
          '<button type="button" class="btn ghost" id="act-transfer">Import / Export Chats</button>' +
          '<button type="button" class="btn ghost" id="act-export-settings">Export Settings</button>' +
          '<button type="button" class="btn ghost" id="act-language">Language Selection</button>' +
          '<button type="button" class="btn ghost" id="act-translate">Translate UI</button>' +
          '<button type="button" class="btn ghost" id="act-delete-translations">Delete Translations</button>' +
          '<button type="button" class="btn ghost" id="act-log">Show log</button>' +
        "</div></div>" +
      '<div class="settings-panel" data-panel="prompts" hidden>' +
        field("Global System Prompt", '<textarea rows="4" data-setting="global_prompt" placeholder="Render image URLs in Markdown format: ![](http://example/image.jpg)"></textarea>') +
        field("System Prompt Template", '<textarea rows="4" data-setting="system_prompt" placeholder="You are a helpful assistant."></textarea>') +
      "</div>" +
      '<div class="settings-panel" data-panel="providers" hidden>' +
        '<div id="providers-api-keys-container"></div><div id="providers-toggle-container"></div>' +
      "</div>" +
      '<div class="settings-panel" data-panel="api" hidden>' +
        field("Custom Provider Base URL", '<input type="url" placeholder="http://localhost:8080/v1" data-setting="custom_api_base">', "Used when Provider = Custom") +
        field("Custom Provider API Key", '<input type="text" placeholder="API key" data-setting="custom_api_key">') +
      "</div>" +
      '<div class="settings-panel" data-panel="advanced" hidden>' +
        toggle("log_routing", "Log/Routing URL", "route requests through local backend") +
        toggle("report_error", "Report Errors") +
        toggle("debug_mode", "Debug Mode") +
        '<div class="field"><label>MCP Servers <button type="button" class="btn ghost small-btn" id="add-mcp-server-btn">＋ Add</button></label>' +
          '<div id="mcp-servers-list"></div></div>' +
        '<div class="field"><label>MCP Tools <button type="button" class="btn ghost small-btn" id="refresh-mcp-tools-btn">↻ Refresh</button></label>' +
          '<div id="mcp-tools-list" class="muted small">No tools loaded.</div></div>' +
        '<div class="field"><label>PA Providers <button type="button" class="btn ghost small-btn" id="refresh-pa-providers-btn">↻ Refresh</button></label>' +
          '<div id="pa-providers-list" class="muted small">Not loaded.</div></div>' +
      "</div>" +
      '<div class="settings-panel" data-panel="cloudsync" hidden>' +
        '<div id="cloudSyncLogin"><p class="muted">Login to sync your conversations across devices.</p>' +
          '<button type="button" class="btn primary" id="cloudSyncLoginBtn">Login to Members Area</button></div>' +
        '<div id="cloudSyncSection" hidden>' +
          '<p>Logged in as: <strong id="cloudSyncUser" class="notranslate"></strong></p>' +
          toggle("secret_sync", "Auto-upload to Secret Storage") +
          '<div class="field"><label>Secret Storage Location</label><div class="segmented">' +
            '<button type="button" id="storageModeLocal">Local Server</button>' +
            '<button type="button" id="storageModeCloud">Cloud (g4f.space)</button></div></div>' +
          '<div class="settings-actions">' +
            '<button type="button" class="btn ghost" id="secretSyncUpload">🔒 Upload to Secret Storage</button>' +
            '<button type="button" class="btn ghost" id="secretSyncDownload">🔓 Download from Secret Storage</button>' +
            '<button type="button" class="btn ghost" id="secretRequestBtn">📡 Get Secret from Online Device</button>' +
            '<button type="button" class="btn ghost" id="cloudSyncLogoutBtn">Logout</button>' +
          "</div></div>" +
      "</div>";

    tabs.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-tab]");
      if (!btn) return;
      $$("#settings-tabs .settings-tab").forEach((b) => {
        b.classList.toggle("active", b === btn);
        b.setAttribute("aria-selected", String(b === btn));
      });
      $$("#settings-tab-panels .settings-panel").forEach((p) => (p.hidden = p.dataset.panel !== btn.dataset.tab));
      if (btn.dataset.tab === "providers") renderProvidersTab();
      if (btn.dataset.tab === "cloudsync") renderCloudSync();
      if (btn.dataset.tab === "advanced") { renderMcpServers(); }
    });

    // Bind every [data-setting] control to settings (immediate save).
    panels.addEventListener("change", (e) => {
      const el = e.target.closest("[data-setting]");
      if (!el) return;
      const key = el.dataset.setting;
      const value = el.type === "checkbox" ? el.checked
        : el.type === "number" ? Number(el.value) || 200 : el.value;
      R().saveSettings({ [key]: value }).then(() => {
        syncToolsMenu(); syncConversationChrome();
        if (key === "debug_mode") localStorage.setItem("debugMode", String(value));
      });
    });
    panels.addEventListener("input", (e) => {
      const el = e.target.closest('textarea[data-setting], input[type="text"][data-setting], input[type="url"][data-setting]');
      if (el) R().saveSettings({ [el.dataset.setting]: el.value });
    });

    $("#act-clear").addEventListener("click", () => window.delete_conversations());
    $("#act-export").addEventListener("click", () => window.save_storage());
    $("#act-transfer").addEventListener("click", () => window.open_chat_transfer());
    $("#act-export-settings").addEventListener("click", () => window.save_storage(true));
    $("#act-language").addEventListener("click", () => window.open_language_selection());
    $("#act-translate").addEventListener("click", () => {
      if (window.framework && window.framework.translateAll) window.framework.translateAll();
      else window.open_language_selection();
    });
    $("#act-delete-translations").addEventListener("click", () => {
      Object.keys(localStorage).filter((k) => /translat/i.test(k)).forEach((k) => localStorage.removeItem(k));
      location.reload();
    });
    $("#act-log").addEventListener("click", showLog);
    $("#cloudSyncLoginBtn").addEventListener("click", loginMembers);
    $("#cloudSyncLogoutBtn").addEventListener("click", logoutMembers);
    $("#storageModeLocal").addEventListener("click", () => { R().saveSettings({ storage_mode: "local" }); renderCloudSync(); });
    $("#storageModeCloud").addEventListener("click", () => { R().saveSettings({ storage_mode: "cloud" }); renderCloudSync(); });
    $("#secretSyncUpload").addEventListener("click", () => secretSync("upload"));
    $("#secretSyncDownload").addEventListener("click", () => secretSync("download"));
    $("#secretRequestBtn").addEventListener("click", () => secretSync("request"));
    $("#add-mcp-server-btn").addEventListener("click", () => {
      const url = prompt("MCP server URL (https:// or ws://)", "https://mcp.g4f.space/mcp");
      if (!url) return;
      const servers = (R().settings.mcp_servers || []).concat([{ url, enabled: true }]);
      R().saveSettings({ mcp_servers: servers }).then(renderMcpServers);
    });
    $("#refresh-mcp-tools-btn").addEventListener("click", refreshMcpTools);
    $("#refresh-pa-providers-btn").addEventListener("click", refreshPaProviders);
    fillSettingsControls();
    fillVoices();
  }
  function fillSettingsControls() {
    const s = R().settings;
    $$("#settings-tab-panels [data-setting]").forEach((el) => {
      const v = s[el.dataset.setting];
      if (el.type === "checkbox") el.checked = !!v;
      else if (document.activeElement !== el) el.value = v == null ? "" : v;
    });
  }
  function fillVoices() {
    const sel = $("#voice-select");
    if (!sel || !("speechSynthesis" in window)) return;
    const fill = () => {
      const voices = window.speechSynthesis.getVoices();
      sel.innerHTML = '<option value="">Default voice</option>' +
        voices.map((v) => '<option value="' + esc(v.name) + '">' + esc(v.name + " (" + v.lang + ")") + "</option>").join("");
      sel.value = R().settings.voice || "";
    };
    fill();
    window.speechSynthesis.onvoiceschanged = fill;
  }

  // ------------------------------------------------------------ providers
  async function renderProvidersTab() {
    const keysBox = $("#providers-api-keys-container");
    const toggleBox = $("#providers-toggle-container");
    keysBox.innerHTML = '<p class="muted small">Loading providers…</p>';
    let providers = [];
    try { providers = await R().backend.providers(R().settings); } catch (_) {}
    if (!Array.isArray(providers) || !providers.length) {
      try {
        const j = await (await fetch("/dist/js/providers.json")).json();
        providers = Object.keys(j.providers || {}).filter((k) => k !== "default")
          .map((k) => ({ id: k, label: k }));
      } catch (_) {}
    }
    const s = R().settings;
    const disabled = new Set(s.disabled_providers || []);
    keysBox.innerHTML = "<h3>Provider API keys</h3>";
    toggleBox.innerHTML = "<h3>Enable / disable providers</h3>";
    providers.slice(0, 80).forEach((p) => {
      const id = p.id || p.name;
      if (!id) return;
      const row = document.createElement("div");
      row.className = "field provider-row";
      row.innerHTML = "<label></label>" +
        '<input type="password" placeholder="API key (optional)" autocomplete="off">' +
        '<div class="provider-actions"><button type="button" class="btn ghost small-btn get-key">Get API key</button>' +
        '<button type="button" class="btn ghost small-btn login">Login</button></div>';
      row.querySelector("label").textContent = p.label || id;
      const input = row.querySelector("input");
      input.value = (s.provider_api_keys || {})[id] || "";
      input.addEventListener("change", () => {
        const keys = Object.assign({}, R().settings.provider_api_keys, { [id]: input.value.trim() });
        R().saveSettings({ provider_api_keys: keys });
      });
      row.querySelector(".get-key").addEventListener("click", () => {
        const url = p.api_key_url || p.url || ("https://g4f.dev/chat/#" + encodeURIComponent(id));
        window.open(url, "_blank", "noopener");
      });
      row.querySelector(".login").addEventListener("click", async () => {
        // Select the provider, then run the shared OAuth/login flow.
        await R().saveSettings({ provider: id });
        const sel = $("#provider");
        if (sel) sel.value = id;
        if (window.G4FOAuth) {
          try { await window.G4FOAuth.authorize(location.origin + location.pathname, { server_url: R().settings.server_url, provider: id }, id); return; }
          catch (e) { /* fall through */ }
        }
        R().toast("Login for " + id + ": use the Server sign-in above");
      });
      keysBox.appendChild(row);

      const trow = document.createElement("div");
      trow.className = "field row";
      trow.innerHTML = "<label></label><input type=\"checkbox\" class=\"switch\">";
      trow.querySelector("label").textContent = p.label || id;
      const box = trow.querySelector("input");
      box.checked = !disabled.has(id);
      box.addEventListener("change", () => {
        const next = new Set(R().settings.disabled_providers || []);
        box.checked ? next.delete(id) : next.add(id);
        R().saveSettings({ disabled_providers: Array.from(next) });
      });
      toggleBox.appendChild(trow);
    });
    if (!providers.length) keysBox.innerHTML = '<p class="muted small">No providers available from this server.</p>';
  }

  // ------------------------------------------------------------------ MCP
  function renderMcpServers() {
    const box = $("#mcp-servers-list");
    const servers = R().settings.mcp_servers || [];
    box.innerHTML = servers.length ? "" : '<p class="muted small">No MCP servers. Default: https://mcp.g4f.space/mcp</p>';
    servers.forEach((srv, i) => {
      const row = document.createElement("div");
      row.className = "field row";
      row.innerHTML = "<span class='small'></span><span><input type='checkbox' class='switch'> " +
        "<button type='button' class='btn ghost small-btn'>✕</button></span>";
      row.querySelector("span").textContent = srv.url;
      const boxEl = row.querySelector("input");
      boxEl.checked = srv.enabled !== false;
      boxEl.addEventListener("change", () => {
        const next = servers.slice(); next[i] = Object.assign({}, srv, { enabled: boxEl.checked });
        R().saveSettings({ mcp_servers: next });
      });
      row.querySelector("button").addEventListener("click", () => {
        R().saveSettings({ mcp_servers: servers.filter((_, j) => j !== i) }).then(renderMcpServers);
      });
      box.appendChild(row);
    });
  }
  async function refreshMcpTools() {
    const box = $("#mcp-tools-list");
    box.textContent = "Loading tools…";
    const servers = (R().settings.mcp_servers || []).filter((s) => s.enabled !== false);
    const urls = servers.length ? servers.map((s) => s.url) : ["https://mcp.g4f.space/mcp"];
    const tools = [];
    try {
      if (!window.MCPClient) throw new Error("MCP client not loaded");
      const client = new window.MCPClient();
      for (const url of urls) {
        const list = await (client.fetchTools ? client.fetchTools(url) : client.listTools(url));
        (list || []).forEach((t) => tools.push({ server: url, tool: t }));
      }
    } catch (e) {
      box.textContent = "Could not load MCP tools: " + (e.message || e);
      return;
    }
    if (!tools.length) { box.textContent = "No tools found."; return; }
    const selected = new Set((R().settings.mcp_tools || []).map((t) => t.function && t.function.name));
    box.innerHTML = "";
    tools.forEach(({ tool }) => {
      const name = tool.name;
      const row = document.createElement("label");
      row.className = "addon-item";
      row.innerHTML = "<span></span><input type='checkbox' class='switch'>";
      row.querySelector("span").textContent = name + (tool.description ? " — " + tool.description.slice(0, 80) : "");
      const boxEl = row.querySelector("input");
      boxEl.checked = selected.has(name);
      boxEl.addEventListener("change", () => {
        let next = (R().settings.mcp_tools || []).filter((t) => !(t.function && t.function.name === name));
        if (boxEl.checked) next.push({ type: "function", function: { name, description: tool.description || "", parameters: tool.inputSchema || { type: "object", properties: {} } } });
        R().saveSettings({ mcp_tools: next }).then(syncToolsMenu);
      });
      box.appendChild(row);
    });
  }
  async function refreshPaProviders() {
    const box = $("#pa-providers-list");
    box.textContent = "Loading…";
    try {
      const base = (R().settings.server_url || location.origin).replace(/\/+$/, "");
      const r = await fetch(base + "/pa/providers", { headers: R().settings.api_key ? { authorization: "Bearer " + R().settings.api_key } : {} });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const data = await r.json();
      const list = Array.isArray(data) ? data : data.providers || [];
      box.innerHTML = list.length
        ? list.map((p) => '<div class="addon-item"><span>' + esc(p.label || p.id || p.name || p) + "</span></div>").join("")
        : "No PA providers in workspace.";
    } catch (e) {
      box.textContent = "PA providers unavailable: " + (e.message || e);
    }
  }

  // ------------------------------------------------------- cloud / secret
  function renderCloudSync() {
    const user = currentUser();
    const name = user && (user.username || user.name || user.email);
    $("#cloudSyncLogin").hidden = !!name;
    $("#cloudSyncSection").hidden = !name;
    if (name) $("#cloudSyncUser").textContent = name;
    $("#storageModeLocal").classList.toggle("active", R().settings.storage_mode !== "cloud");
    $("#storageModeCloud").classList.toggle("active", R().settings.storage_mode === "cloud");
    fillSettingsControls();
  }
  function secretBase() {
    return R().settings.storage_mode === "cloud"
      ? "https://g4f.space"
      : (R().settings.server_url || location.origin).replace(/\/+$/, "");
  }
  async function secretSync(action) {
    const headers = { "content-type": "application/json" };
    const token = localStorage.getItem("g4f_session") || R().settings.api_key;
    if (token) headers.authorization = "Bearer " + token;
    try {
      if (action === "upload") {
        const r = await fetch(secretBase() + "/v1/secret/conversations/sync", {
          method: "POST", headers,
          body: JSON.stringify({ chats: R().chats.filter((c) => !c.private), activeId: R().activeId }),
        });
        if (!r.ok) throw new Error("HTTP " + r.status);
        R().toast("Uploaded to secret storage");
      } else if (action === "download") {
        const r = await fetch(secretBase() + "/v1/secret/conversations", { headers });
        if (!r.ok) throw new Error("HTTP " + r.status);
        const data = await r.json();
        const chats = normalizeImported(data);
        if (!chats.length) return R().toast("Secret storage is empty");
        R().setChats(chats, data.activeId);
        R().toast("Downloaded " + chats.length + " chat(s)");
      } else {
        const r = await fetch(secretBase() + "/v1/secret/request", { method: "POST", headers, body: "{}" });
        if (!r.ok) throw new Error("HTTP " + r.status);
        R().toast("Secret requested from online device");
      }
    } catch (e) {
      R().toast("Secret sync failed: " + (e.message || e));
    }
  }

  // --------------------------------------------------------------- picker
  function initPicker() {
    $("#picker-refresh").addEventListener("click", async () => {
      await R().refreshModels(true);
      $("#model-search").dispatchEvent(new Event("input"));
      renderPickerProviders();
    });
    $("#picker-clear").addEventListener("click", () => {
      $("#model-search").value = "";
      $("#model-search").dispatchEvent(new Event("input"));
    });
    $("#picker-show-hidden").addEventListener("click", (e) => {
      const on = e.currentTarget.getAttribute("aria-pressed") !== "true";
      e.currentTarget.setAttribute("aria-pressed", String(on));
      renderPickerProviders(on);
    });
    $("#model-chip").addEventListener("click", () => setTimeout(renderPickerProviders, 0));
    $("#model-search").addEventListener("input", renderPickerTags);
    $("#model-list").addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (!btn) return;
      const id = btn.title || "";
      const tags = window.getModelTags ? window.getModelTags(id) : [];
      $("#picker-detail").textContent = id
        ? id + (tags && tags.length ? " · " + tags.join(", ") : "") + " · server " + R().settings.server_url
        : "Auto: best available model";
      $("#picker-count").textContent = R().models().length;
    });
  }
  async function renderPickerProviders(showHidden) {
    const box = $("#picker-providers");
    if (!box) return;
    let providers = [];
    try { providers = await R().backend.providers(R().settings); } catch (_) {}
    if (!Array.isArray(providers) || !providers.length) {
      try { providers = await R().fallbackProviders(); } catch (_) { providers = []; }
    }
    const disabled = new Set(R().settings.disabled_providers || []);
    box.innerHTML = "";
    const auto = document.createElement("button");
    auto.textContent = "Auto (AnyProvider)";
    auto.className = !R().settings.provider ? "selected" : "";
    auto.addEventListener("click", () => selectProvider(""));
    box.appendChild(auto);
    (providers || []).forEach((p) => {
      const id = p.id || p.name;
      if (!id || (!showHidden && disabled.has(id))) return;
      const b = document.createElement("button");
      b.textContent = (p.label || id) + (disabled.has(id) ? " (disabled)" : "");
      b.className = R().settings.provider === id ? "selected" : "";
      b.addEventListener("click", () => selectProvider(id));
      box.appendChild(b);
    });
    const custom = document.createElement("button");
    custom.textContent = "Custom provider";
    custom.className = R().settings.provider === "Custom" ? "selected" : "";
    custom.addEventListener("click", () => selectProvider("Custom"));
    box.appendChild(custom);
    $("#picker-count").textContent = R().models().length;
    renderPickerTags();
  }
  async function selectProvider(id) {
    await R().saveSettings({ provider: id });
    const sel = $("#provider");
    if (sel) sel.value = id;
    await R().refreshModels(true);
    $("#model-search").dispatchEvent(new Event("input"));
    renderPickerProviders();
  }
  function renderPickerTags() {
    const box = $("#picker-tags");
    if (!box || !window.getModelTags) return;
    const tags = new Set();
    R().models().slice(0, 200).forEach((m) => (window.getModelTags(m) || []).forEach((t) => tags.add(t)));
    box.innerHTML = "";
    Array.from(tags).slice(0, 24).forEach((tag) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "tag-chip"; b.textContent = tag;
      b.addEventListener("click", () => {
        $("#model-search").value = tag;
        $("#model-search").dispatchEvent(new Event("input"));
      });
      box.appendChild(b);
    });
  }

  // ------------------------------------------------------ message actions
  window.G4FRustFeatures = {
    messageAction(action, chat, idx) {
      const msg = chat.messages[idx];
      if (!msg) return;
      const text = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
      if (action === "speak") R().speakText(text);
      else if (action === "download") download("message.md", text, "text/markdown");
      else if (action === "edit") {
        const edited = prompt("Edit message", text);
        if (edited == null || edited === text || R().running) return;
        chat.messages = chat.messages.slice(0, idx);
        R().renderMessages();
        R().send(edited);
      }
    },
  };

  // ------------------------------------------- rendering: math/yt/lightbox
  function enhanceMessages() {
    $$("#messages .g4f-md").forEach((node) => {
      if (node.dataset.enhanced) return;
      node.dataset.enhanced = "1";
      const text = node.textContent || "";
      if (/\$\$|\\\(|\\\[/.test(text) && window.loadMathJax) {
        window.loadMathJax().then(() => {
          if (window.MathJax && window.MathJax.typesetPromise) window.MathJax.typesetPromise([node]).catch(() => {});
        });
      }
      $$("a", node).forEach((a) => {
        const m = a.href.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/)([\w-]{6,})/);
        if (m && !a.dataset.yt) {
          a.dataset.yt = "1";
          const frame = document.createElement("iframe");
          frame.className = "yt-embed";
          frame.src = "https://www.youtube-nocookie.com/embed/" + m[1];
          frame.allow = "accelerometer; autoplay; encrypted-media; picture-in-picture";
          frame.allowFullscreen = true;
          frame.loading = "lazy";
          a.after(frame);
          if (window.loadYouTubeAPI) window.loadYouTubeAPI();
        }
      });
      $$("img", node).forEach((img) => {
        if (img.closest("a[href]")) return;
        img.addEventListener("click", () => {
          const box = $("#media-lightbox");
          box.querySelector("img").src = img.src;
          box.hidden = false;
          if (R().settings.download_media) {
            const a = $("#download");
            a.href = img.src; a.download = "g4f-image"; /* offered via lightbox click only */
          }
        });
      });
    });
    // Word/token counts under assistant messages.
    if (R().settings.count_tokens) {
      $$("#messages .msg.assistant").forEach((node) => {
        const meta = node.querySelector(".meta");
        if (!meta || meta.querySelector(".count")) return;
        const text = (node.querySelector(".bubble") || {}).textContent || "";
        if (!text.trim()) return;
        const span = document.createElement("span");
        span.className = "count muted";
        span.textContent = text.trim().split(/\s+/).length + " words · ~" + estimateTokens(text) + " tokens";
        meta.appendChild(span);
      });
    }
  }

  // ------------------------------------------------------- AI features
  async function aiComplete(promptText) {
    const s = R().settings;
    const base = (s.server_url || location.origin).replace(/\/+$/, "");
    const r = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: Object.assign({ "content-type": "application/json" },
        s.api_key ? { authorization: "Bearer " + s.api_key } : {}),
      body: JSON.stringify({ model: s.model || undefined, provider: s.provider || undefined,
        messages: [{ role: "user", content: promptText }] }),
    });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const j = await r.json();
    return (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "";
  }
  function initAiFeatures() {
    document.addEventListener("g4f:chat-done", async (e) => {
      const { chat, msg } = e.detail;
      if (R().settings.secret_sync && !chat.private) secretSync("upload").catch(() => {});
      if (!R().settings.ai_features || msg.error || !msg.content) return;
      try {
        if (chat.messages.filter((m) => m.role === "user").length === 1) {
          const title = (await aiComplete("Give a short title (max 6 words, no quotes) for this conversation:\n" +
            chat.messages.map((m) => m.role + ": " + String(m.content).slice(0, 300)).join("\n"))).trim();
          if (title) { chat.title = title.slice(0, 60); R().persist(); R().renderChatList(); syncConversationChrome(); }
        }
        const raw = await aiComplete("Suggest 3 short follow-up questions for this answer, one per line, no numbering:\n" + msg.content.slice(0, 1500));
        const followUps = raw.split("\n").map((l) => l.replace(/^[-*\d.\s]+/, "").trim()).filter(Boolean).slice(0, 3);
        if (!followUps.length) return;
        const wrap = document.createElement("div");
        wrap.className = "follow-ups";
        followUps.forEach((q) => {
          const b = document.createElement("button");
          b.type = "button"; b.textContent = q;
          b.addEventListener("click", () => R().send(q));
          wrap.appendChild(b);
        });
        $("#messages").appendChild(wrap);
      } catch (_) { /* AI features are best-effort */ }
    });
  }

  // ------------------------------------------------------------ language
  window.open_language_selection = () => {
    const wrap = $("#language-frame-wrap");
    $("#language-frame").src = "/language-selection.html";
    wrap.hidden = false;
  };
  window.deleteTranslations = () => {
    // Only legacy per-page caches. The selected package
    // (selectedTranslationLanguage + globalTranslations) must survive:
    // the language-change handler calls this right before reloading, and
    // deleting the selection there made picking a language a no-op.
    Object.keys(localStorage)
      .filter((k) => k.startsWith("translations"))
      .forEach((k) => localStorage.removeItem(k));
  };
  function initLanguage() {
    window.addEventListener("message", (e) => {
      if (e.origin !== location.origin) return;
      if (e.data && e.data.type === "g4f-language:changed") {
        localStorage.setItem("languageSelectionPrompted", "true");
        $("#language-frame-wrap").hidden = true;
        window.deleteTranslations();
        location.reload();
      } else if (e.data && e.data.type === "g4f-language:dismiss") {
        localStorage.setItem("languageSelectionPrompted", "true");
        $("#language-frame-wrap").hidden = true;
      }
    });
    $("#language-frame-wrap").addEventListener("click", (e) => {
      if (e.target.id === "language-frame-wrap") e.target.hidden = true;
    });
  }

  // ---------------------------------------------------- extension bridge
  function initExtensionBridge() {
    const announce = () => { try { window.parent.postMessage({ type: "g4f-chat:ready" }, "*"); } catch (_) {} };
    announce();
    window.addEventListener("load", announce);
    const ask = (promptText) => { if (promptText) R().send(promptText); };
    const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
    if (hash.get("q")) {
      const q = hash.get("q");
      history.replaceState({}, document.title, location.pathname + location.search);
      setTimeout(() => ask(q), 300);
    }
    window.addEventListener("message", (e) => {
      if (e.origin !== location.origin && e.source !== window.parent) return;
      const data = e.data || {};
      if (data.type === "g4f-ext:hello") window.g4fExtHost = true;
      else if (data.type === "g4f-ext:ask" && typeof data.prompt === "string") ask(data.prompt);
      else if (data.type === "g4f-ext:auth-done") document.dispatchEvent(new Event("g4f-login:changed"));
    });
    window.addEventListener("storage", (e) => {
      if (["g4f_session", "g4f_user", "g4f_expires"].includes(e.key)) {
        try { window.parent.postMessage({ type: "g4f-ext:auth-done" }, "*"); } catch (_) {}
      }
    });
    window.handle_ask = (sendNow, promptText) => { if (sendNow) ask(promptText); };
    window.open_settings = () => $("#open-settings").click();
  }

  // MCP client gates its default server on window.isCodingMode().
  window.isCodingMode = () => !!(R() && R().settings.coding_mode);
  function initWebMcp() {
    if (!window.webMCP || !window.webMCP.registerTool) return;
    try {
      window.webMCP.registerTool({
        name: "g4f_ask",
        description: "Ask the G4F chat a question",
        parameters: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
        execute: async ({ prompt }) => { R().send(prompt); return { ok: true }; },
      });
      window.webMCP.registerTool({
        name: "g4f_new_chat",
        description: "Start a new G4F conversation",
        parameters: { type: "object", properties: {} },
        execute: async () => { R().newChat(); return { ok: true }; },
      });
    } catch (_) {}
  }

  // ---------------------------------------------------------------- init
  ready(() => {
    initConsent();
    initTier();
    initAddons();
    initConversations();
    initChatTools();
    initComposer();
    buildSettings();
    initPicker();
    initAiFeatures();
    initLanguage();
    initExtensionBridge();
    initWebMcp();
    $("#lightbox-close").addEventListener("click", () => ($("#media-lightbox").hidden = true));
    $("#media-lightbox").addEventListener("click", (e) => { if (e.target.id === "media-lightbox") e.target.hidden = true; });
    // Keep settings controls + chrome in sync when the sheet opens.
    $("#open-settings").addEventListener("click", () => setTimeout(() => { fillSettingsControls(); renderCloudSync(); }, 0));
    $("#open-settings-2").addEventListener("click", () => setTimeout(() => { fillSettingsControls(); renderCloudSync(); }, 0));
    new MutationObserver(() => { enhanceMessages(); }).observe($("#messages"), { childList: true, subtree: true });
    syncConversationChrome();
    syncToolsMenu();
    if (selectedLanguage()) window.framework.translateAll().catch(() => {});
    if (window.loadRenderLibs) window.loadRenderLibs();
  });
})();
