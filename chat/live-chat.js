/* Public live chat room panel for g4f.dev/chat/ (index + rust parity).
 *
 * Optional addon, off by default: loading this file shows nothing and opens
 * no connection. The host calls window.G4FPublicChat.mount() once the user
 * enables it (index: dist/js/addons/addon-public-chat.js, rust: the Addons
 * panel in rust-features.js) and unmount() when it is disabled again.
 *
 * mount() adds a toggle button (bottom-left, clear of the cake widget
 * bottom-right) and a panel that talks to wss://g4f.space/live-chat/ws.
 * All peer-supplied strings are rendered with textContent only — never
 * innerHTML — so a message cannot inject markup into another visitor's page.
 * The connection is opened lazily on first open and reconnects with backoff
 * while the panel stays open.
 */
(function () {
  "use strict";
  if (window.G4FPublicChat) return;

  var WS_URL = (location.hostname === "localhost" || location.hostname === "127.0.0.1")
    ? "ws://" + location.hostname + ":8788/live-chat/ws"
    : "wss://g4f.space/live-chat/ws";
  var NICK_KEY = "g4f-live-chat-nick";
  var MAX_RENDERED = 100;

  // Placement: the toggle must clear both composers. On phones the index
  // footer (toolbar + input + model row) is ~186px tall and the rust
  // composer ~140px, so bottom:16px sat on top of their left-hand buttons
  // (attach / model select); bottom:196px floats just above both. The
  // z-indexes stay under the rust drawer (30), sheets (50) and consent
  // overlay (80) instead of covering them: toggle 24 (hidden while the
  // mobile drawer is open), panel 45 (above the desktop drawer, below
  // sheets). At >=900px the rust drawer is a permanent 320px column, so
  // toggle and panel shift right of it.
  var style = document.createElement("style");
  style.textContent = [
    "#g4f-livechat-toggle{position:fixed;z-index:24;",
    "left:calc(12px + env(safe-area-inset-left,0px));",
    "bottom:calc(196px + env(safe-area-inset-bottom,0px));min-height:44px;",
    "padding:10px 14px;border-radius:999px;border:1px solid rgba(255,255,255,.25);",
    "background:#14532d;color:#fff;font:600 14px/1 system-ui,sans-serif;cursor:pointer;",
    "box-shadow:0 4px 16px rgba(0,0,0,.35)}",
    "#g4f-livechat-toggle .lc-dot{display:inline-block;width:8px;height:8px;border-radius:50%;",
    "background:#9ca3af;margin-right:7px;vertical-align:1px}",
    "#g4f-livechat-toggle.lc-online .lc-dot{background:#4ade80}",
    "#g4f-livechat-panel{position:fixed;z-index:45;",
    "left:calc(12px + env(safe-area-inset-left,0px));",
    "bottom:calc(12px + env(safe-area-inset-bottom,0px));",
    "width:min(92vw,360px);max-width:calc(100vw - 24px);",
    "height:min(70dvh,520px);max-height:calc(100dvh - 24px - env(safe-area-inset-bottom,0px));",
    "display:none;flex-direction:column;",
    "background:#111827;color:#e5e7eb;border:1px solid rgba(255,255,255,.18);border-radius:14px;",
    "box-shadow:0 12px 40px rgba(0,0,0,.5);font:14px/1.45 system-ui,sans-serif;overflow:hidden}",
    "@media (min-width:900px){#g4f-livechat-toggle{left:336px}",
    "#g4f-livechat-panel{left:336px;bottom:252px;max-height:calc(100dvh - 268px)}}",
    "#g4f-livechat-panel.lc-open{display:flex}",
    ".lc-head{display:flex;align-items:center;gap:8px;padding:10px 12px;background:#14532d;color:#fff}",
    ".lc-head b{flex:1;font-size:14px}",
    ".lc-head span{font-size:12px;opacity:.85}",
    ".lc-head button{background:none;border:0;color:#fff;font-size:18px;cursor:pointer;min-width:44px;min-height:44px;padding:2px 6px}",
    ".lc-msgs{flex:1;overflow-y:auto;padding:10px 12px;display:flex;flex-direction:column;gap:6px}",
    ".lc-msg{word-break:break-word}",
    ".lc-msg .lc-nick{font-weight:700;color:#86efac;margin-right:6px}",
    ".lc-msg.lc-bot .lc-nick{color:#93c5fd}",
    ".lc-badge{font-size:10px;font-weight:700;letter-spacing:.04em;background:#1d4ed8;",
    "color:#fff;border-radius:4px;padding:1px 5px;margin-right:6px;vertical-align:1px}",
    ".lc-msg .lc-report{background:none;border:0;color:#9ca3af;cursor:pointer;",
    "font-size:11px;padding:0 2px;margin-left:4px;opacity:.55}",
    ".lc-msg .lc-report:hover{opacity:1;color:#fca5a5}",
    ".lc-nickrow{flex-wrap:wrap}",
    ".lc-nickrow select{padding:9px 6px;border-radius:9px;border:1px solid rgba(255,255,255,.25);",
    "background:#1f2937;color:#e5e7eb;font:inherit}",
    ".lc-persona{flex-basis:100%}",
    ".lc-msg .lc-time{font-size:11px;opacity:.55;margin-left:6px}",
    ".lc-sys{font-size:12px;opacity:.7;text-align:center}",
    ".lc-form{display:flex;gap:6px;padding:10px;border-top:1px solid rgba(255,255,255,.14)}",
    ".lc-form input{flex:1;min-width:0;min-height:44px;padding:9px 10px;border-radius:9px;",
    "border:1px solid rgba(255,255,255,.25);background:#1f2937;color:#e5e7eb;font:inherit}",
    ".lc-form button{min-height:44px;padding:9px 14px;border-radius:9px;border:0;background:#16a34a;",
    "color:#fff;font:600 14px system-ui,sans-serif;cursor:pointer}",
    ".lc-nickrow{display:flex;gap:6px;padding:10px;border-top:1px solid rgba(255,255,255,.14)}",
    ".lc-nickrow input{flex:1;min-width:0;min-height:44px;padding:9px 10px;border-radius:9px;",
    "border:1px solid rgba(255,255,255,.25);background:#1f2937;color:#e5e7eb;font:inherit}",
    ".lc-nickrow button{min-height:44px;padding:9px 14px;border-radius:9px;border:0;background:#16a34a;",
    "color:#fff;font:600 14px system-ui,sans-serif;cursor:pointer}",
    // Last, so it wins over the font:inherit shorthand above: iOS Safari
    // zooms into focused fields whose font-size is under 16px.
    "@media (hover:none) and (pointer:coarse){.lc-form input,.lc-nickrow input{font-size:16px}}"
  ].join("");

  var toggle = document.createElement("button");
  toggle.id = "g4f-livechat-toggle";
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", "false");
  var dot = document.createElement("span");
  dot.className = "lc-dot";
  toggle.appendChild(dot);
  toggle.appendChild(document.createTextNode("Live chat"));

  var panel = document.createElement("section");
  panel.id = "g4f-livechat-panel";
  panel.setAttribute("aria-label", "Public live chat room");

  var head = document.createElement("div");
  head.className = "lc-head";
  var title = document.createElement("b");
  title.textContent = "Live chat";
  var presence = document.createElement("span");
  presence.textContent = "offline";
  var closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Close live chat");
  closeBtn.textContent = "×";
  head.append(title, presence, closeBtn);

  var msgs = document.createElement("div");
  msgs.className = "lc-msgs";
  msgs.setAttribute("aria-live", "polite");

  var nickRow = document.createElement("form");
  nickRow.className = "lc-nickrow";
  var nickInput = document.createElement("input");
  nickInput.placeholder = "Nickname";
  nickInput.maxLength = 24;
  nickInput.autocomplete = "nickname";
  try { nickInput.value = localStorage.getItem(NICK_KEY) || ""; } catch (e) { /* private mode */ }
  var roleSelect = document.createElement("select");
  roleSelect.setAttribute("aria-label", "Join as");
  [["user", "Human"], ["bot", "Bot"]].forEach(function (pair) {
    var opt = document.createElement("option");
    opt.value = pair[0];
    opt.textContent = pair[1];
    roleSelect.appendChild(opt);
  });
  var personaInput = document.createElement("input");
  personaInput.className = "lc-persona";
  personaInput.placeholder = "Bot persona (optional, shown to the room)";
  personaInput.maxLength = 120;
  personaInput.autocomplete = "off";
  personaInput.style.display = "none";
  roleSelect.addEventListener("change", function () {
    personaInput.style.display = roleSelect.value === "bot" ? "" : "none";
  });
  var joinBtn = document.createElement("button");
  joinBtn.type = "submit";
  joinBtn.textContent = "Join";
  nickRow.append(nickInput, roleSelect, joinBtn, personaInput);

  function joinFrame(nick) {
    var frame = { type: "join", nick: nick, role: roleSelect.value };
    if (roleSelect.value === "bot" && personaInput.value.trim()) {
      frame.persona = personaInput.value.trim();
    }
    return JSON.stringify(frame);
  }

  var form = document.createElement("form");
  form.className = "lc-form";
  form.style.display = "none";
  var input = document.createElement("input");
  input.placeholder = "Message everyone…";
  input.maxLength = 500;
  input.autocomplete = "off";
  var sendBtn = document.createElement("button");
  sendBtn.type = "submit";
  sendBtn.textContent = "Send";
  form.append(input, sendBtn);

  panel.append(head, msgs, nickRow, form);

  var ws = null;
  var joined = false;
  var open = false;
  var reconnectDelay = 1000;
  var reconnectTimer = null;
  var pingTimer = null;

  function system(text) {
    var el = document.createElement("div");
    el.className = "lc-sys";
    el.textContent = text;
    msgs.appendChild(el);
    trim();
    msgs.scrollTop = msgs.scrollHeight;
  }

  function trim() {
    while (msgs.children.length > MAX_RENDERED) msgs.removeChild(msgs.firstChild);
  }

  function render(message) {
    var el = document.createElement("div");
    el.className = "lc-msg" + (message.role === "bot" ? " lc-bot" : "");
    if (message.id != null) el.dataset.id = String(message.id);
    var nick = document.createElement("span");
    nick.className = "lc-nick";
    nick.textContent = String(message.nick || "?");
    if (message.role === "bot") {
      var badge = document.createElement("span");
      badge.className = "lc-badge";
      badge.textContent = "BOT";
      badge.title = "Self-declared bot, not verified";
      el.appendChild(badge);
    }
    var text = document.createElement("span");
    text.textContent = String(message.text || "");
    var time = document.createElement("span");
    time.className = "lc-time";
    if (message.ts) {
      time.textContent = new Date(message.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    }
    el.append(nick, text, time);
    if (message.id != null) {
      var report = document.createElement("button");
      report.type = "button";
      report.className = "lc-report";
      report.textContent = "report";
      report.title = "Report this message";
      report.addEventListener("click", function () {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "report", id: message.id }));
          report.disabled = true;
          report.textContent = "reported";
        }
      });
      el.appendChild(report);
    }
    msgs.appendChild(el);
    trim();
    msgs.scrollTop = msgs.scrollHeight;
  }

  function setPresence(count, bots) {
    if (count == null) {
      presence.textContent = "offline";
    } else {
      presence.textContent = count + " online" +
        (bots && bots.length ? " · " + bots.length + (bots.length === 1 ? " bot" : " bots") : "");
      if (bots && bots.length) {
        presence.title = bots.map(function (b) {
          return b.nick + (b.persona ? " — " + b.persona : "");
        }).join("\n");
      } else {
        presence.title = "";
      }
    }
    toggle.classList.toggle("lc-online", count != null);
  }

  function connect() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    ws = new WebSocket(WS_URL);
    ws.addEventListener("open", function () {
      reconnectDelay = 1000;
      var nick = nickInput.value.trim();
      if (nick) ws.send(joinFrame(nick));
      pingTimer = setInterval(function () {
        if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
      }, 30000);
    });
    ws.addEventListener("message", function (event) {
      var frame;
      try { frame = JSON.parse(event.data); } catch (e) { return; }
      if (frame.type === "history") {
        joined = true;
        nickRow.style.display = "none";
        form.style.display = "flex";
        msgs.textContent = "";
        (frame.messages || []).forEach(render);
        setPresence(frame.presence, frame.bots);
        system("Joined the public room. Be kind — nicknames and bot roles are not verified.");
        input.focus();
      } else if (frame.type === "msg") {
        render(frame);
      } else if (frame.type === "join" || frame.type === "leave") {
        system(String(frame.nick || "?") + (frame.role === "bot" ? " (bot" +
          (frame.persona ? ": " + frame.persona : "") + ")" : "") +
          (frame.type === "join" ? " joined" : " left"));
      } else if (frame.type === "moderated") {
        var gone = msgs.querySelector('[data-id="' + frame.id + '"]');
        if (gone) gone.remove();
        system("A message was removed by reports.");
      } else if (frame.type === "reported") {
        system("Thanks — report recorded.");
      } else if (frame.type === "presence") {
        setPresence(frame.count, frame.bots);
      } else if (frame.type === "error") {
        system(String(frame.message || "error"));
        if (!joined) nickRow.style.display = "flex";
      }
    });
    ws.addEventListener("close", function () {
      clearInterval(pingTimer);
      joined = false;
      setPresence(null);
      form.style.display = "none";
      nickRow.style.display = "flex";
      if (open) {
        system("Disconnected — reconnecting…");
        reconnectTimer = setTimeout(connect, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, 30000);
      }
    });
    ws.addEventListener("error", function () {
      try { ws.close(); } catch (e) { /* already closing */ }
    });
  }

  function setOpen(next) {
    open = next;
    panel.classList.toggle("lc-open", open);
    toggle.setAttribute("aria-expanded", String(open));
    if (open) {
      connect();
      (joined ? input : nickInput).focus();
    } else {
      clearTimeout(reconnectTimer);
      if (ws) { try { ws.close(); } catch (e) { /* already closed */ } ws = null; }
      joined = false;
      setPresence(null);
    }
  }

  toggle.addEventListener("click", function () { setOpen(!open); });
  closeBtn.addEventListener("click", function () { setOpen(false); });

  nickRow.addEventListener("submit", function (event) {
    event.preventDefault();
    var nick = nickInput.value.trim();
    if (!nick) { nickInput.focus(); return; }
    try { localStorage.setItem(NICK_KEY, nick); } catch (e) { /* private mode */ }
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(joinFrame(nick));
    } else {
      connect();
    }
  });

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    var text = input.value.trim();
    if (!text || !ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "msg", text: text }));
    input.value = "";
    input.focus();
  });

  window.G4FPublicChat = {
    mount: function () {
      if (toggle.isConnected) return;
      document.head.appendChild(style);
      document.body.append(toggle, panel);
    },
    unmount: function () {
      setOpen(false); // also closes the socket and stops reconnecting
      toggle.remove();
      panel.remove();
      style.remove();
    }
  };
})();
