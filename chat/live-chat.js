/* Public live chat room panel for g4f.dev/chat/ (index + rust parity).
 *
 * Self-contained: injects a toggle button (bottom-left, clear of the cake
 * widget bottom-right) and a panel that talks to wss://g4f.space/live-chat/ws.
 * All peer-supplied strings are rendered with textContent only — never
 * innerHTML — so a message cannot inject markup into another visitor's page.
 * The connection is opened lazily on first open and reconnects with backoff
 * while the panel stays open.
 */
(function () {
  "use strict";
  if (window.__g4fLiveChat) return;
  window.__g4fLiveChat = true;

  var WS_URL = (location.hostname === "localhost" || location.hostname === "127.0.0.1")
    ? "ws://" + location.hostname + ":8788/live-chat/ws"
    : "wss://g4f.space/live-chat/ws";
  var NICK_KEY = "g4f-live-chat-nick";
  var MAX_RENDERED = 100;

  var style = document.createElement("style");
  style.textContent = [
    "#g4f-livechat-toggle{position:fixed;left:16px;bottom:16px;z-index:2147482900;",
    "padding:10px 14px;border-radius:999px;border:1px solid rgba(255,255,255,.25);",
    "background:#14532d;color:#fff;font:600 14px/1 system-ui,sans-serif;cursor:pointer;",
    "box-shadow:0 4px 16px rgba(0,0,0,.35)}",
    "#g4f-livechat-toggle .lc-dot{display:inline-block;width:8px;height:8px;border-radius:50%;",
    "background:#9ca3af;margin-right:7px;vertical-align:1px}",
    "#g4f-livechat-toggle.lc-online .lc-dot{background:#4ade80}",
    "#g4f-livechat-panel{position:fixed;left:16px;bottom:64px;z-index:2147482900;",
    "width:min(92vw,360px);height:min(70dvh,520px);display:none;flex-direction:column;",
    "background:#111827;color:#e5e7eb;border:1px solid rgba(255,255,255,.18);border-radius:14px;",
    "box-shadow:0 12px 40px rgba(0,0,0,.5);font:14px/1.45 system-ui,sans-serif;overflow:hidden}",
    "#g4f-livechat-panel.lc-open{display:flex}",
    ".lc-head{display:flex;align-items:center;gap:8px;padding:10px 12px;background:#14532d;color:#fff}",
    ".lc-head b{flex:1;font-size:14px}",
    ".lc-head span{font-size:12px;opacity:.85}",
    ".lc-head button{background:none;border:0;color:#fff;font-size:18px;cursor:pointer;padding:2px 6px}",
    ".lc-msgs{flex:1;overflow-y:auto;padding:10px 12px;display:flex;flex-direction:column;gap:6px}",
    ".lc-msg{word-break:break-word}",
    ".lc-msg .lc-nick{font-weight:700;color:#86efac;margin-right:6px}",
    ".lc-msg .lc-time{font-size:11px;opacity:.55;margin-left:6px}",
    ".lc-sys{font-size:12px;opacity:.7;text-align:center}",
    ".lc-form{display:flex;gap:6px;padding:10px;border-top:1px solid rgba(255,255,255,.14)}",
    ".lc-form input{flex:1;min-width:0;padding:9px 10px;border-radius:9px;",
    "border:1px solid rgba(255,255,255,.25);background:#1f2937;color:#e5e7eb;font:inherit}",
    ".lc-form button{padding:9px 14px;border-radius:9px;border:0;background:#16a34a;",
    "color:#fff;font:600 14px system-ui,sans-serif;cursor:pointer}",
    ".lc-nickrow{display:flex;gap:6px;padding:10px;border-top:1px solid rgba(255,255,255,.14)}",
    ".lc-nickrow input{flex:1;min-width:0;padding:9px 10px;border-radius:9px;",
    "border:1px solid rgba(255,255,255,.25);background:#1f2937;color:#e5e7eb;font:inherit}",
    ".lc-nickrow button{padding:9px 14px;border-radius:9px;border:0;background:#16a34a;",
    "color:#fff;font:600 14px system-ui,sans-serif;cursor:pointer}"
  ].join("");
  document.head.appendChild(style);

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
  var joinBtn = document.createElement("button");
  joinBtn.type = "submit";
  joinBtn.textContent = "Join";
  nickRow.append(nickInput, joinBtn);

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
  document.body.append(toggle, panel);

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
    el.className = "lc-msg";
    var nick = document.createElement("span");
    nick.className = "lc-nick";
    nick.textContent = String(message.nick || "?");
    var text = document.createElement("span");
    text.textContent = String(message.text || "");
    var time = document.createElement("span");
    time.className = "lc-time";
    if (message.ts) {
      time.textContent = new Date(message.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    }
    el.append(nick, text, time);
    msgs.appendChild(el);
    trim();
    msgs.scrollTop = msgs.scrollHeight;
  }

  function setPresence(count) {
    presence.textContent = count == null ? "offline" : count + " online";
    toggle.classList.toggle("lc-online", count != null);
  }

  function connect() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    ws = new WebSocket(WS_URL);
    ws.addEventListener("open", function () {
      reconnectDelay = 1000;
      var nick = nickInput.value.trim();
      if (nick) ws.send(JSON.stringify({ type: "join", nick: nick }));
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
        setPresence(frame.presence);
        system("Joined the public room. Be kind — nicknames are not verified.");
        input.focus();
      } else if (frame.type === "msg") {
        render(frame);
      } else if (frame.type === "presence") {
        setPresence(frame.count);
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
      ws.send(JSON.stringify({ type: "join", nick: nick }));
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
})();
