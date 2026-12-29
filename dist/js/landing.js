// Landing page: live console, download picker and GitHub stars.
const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- console
const form = $("live-form");
const input = $("live-input");
const output = $("live-output");
const submit = $("live-submit");
const status = $("live-status");
const statusText = $("live-status-text");
const history = [];
let clientPromise = null;
let controller = null;

function setStatus(state, text) {
  status.classList.remove("is-busy", "is-done", "is-error");
  if (state) status.classList.add("is-" + state);
  statusText.textContent = text;
}

function getClient() {
  clientPromise ||= import("/dist/js/client.js")
    .then(({ Pollinations }) => new Pollinations({
      logCallback: null,
      apiKey: window.localStorage?.getItem("g4f_session") || undefined
    }))
    .catch((error) => { clientPromise = null; throw error; });
  return clientPromise;
}

async function run(prompt) {
  if (controller) controller.abort();
  controller = new AbortController();
  const { signal } = controller;

  output.querySelector(".live-hint")?.remove();
  output.querySelector(".live-chips")?.remove();
  const turn = document.createElement("div");
  turn.className = "live-turn";
  const question = document.createElement("p");
  question.className = "live-q";
  question.textContent = prompt;
  const answer = document.createElement("div");
  answer.className = "live-a is-streaming";
  turn.append(question, answer);
  output.setAttribute("aria-busy", "true");
  output.append(turn);
  output.scrollTop = output.scrollHeight;

  // Batch streamed deltas into one append and at most one scroll per frame.
  // The final flush is synchronous, even in a background tab where frames pause.
  const node = document.createTextNode("");
  answer.append(node);
  let frame = null;
  let pending = "";
  const flush = () => {
    frame = null;
    if (!pending || signal.aborted) return;
    const follow = output.scrollHeight - output.clientHeight - output.scrollTop < 24;
    node.appendData(pending);
    pending = "";
    if (follow) output.scrollTop = output.scrollHeight;
  };

  submit.disabled = true;
  setStatus("busy", "Connecting…");
  const started = performance.now();
  let text = "";
  let model = "";
  try {
    const client = await getClient();
    if (signal.aborted) return;
    const messages = [...history, { role: "user", content: prompt }];
    const stream = await client.chat.completions.create({ messages, stream: true, signal });
    for await (const chunk of stream) {
      if (signal.aborted) break;
      model ||= chunk.model || "";
      const delta = chunk.choices?.[0]?.delta?.content || "";
      if (!delta) continue;
      if (!text) setStatus("busy", "Streaming" + (model ? " · " + model : ""));
      text += delta;
      pending += delta;
      if (frame === null) frame = requestAnimationFrame(flush);
    }
    if (signal.aborted) return;
    if (!text) throw new Error("The model returned an empty response.");
    if (history.length >= 4) history.splice(0, 2);
    history.push({ role: "user", content: prompt }, { role: "assistant", content: text });
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    setStatus("done", [model || "auto", "pollinations", seconds + "s"].join(" · "));
  } catch (error) {
    if (signal.aborted) return;
    answer.classList.add("is-error");
    if (!text && /sign in required/i.test(error?.message || "")) {
      const link = document.createElement("a");
      link.href = "/members.html";
      link.textContent = "Sign in";
      answer.append(link, " with a free account to use the API.");
      setStatus("error", "Sign in required");
    } else {
      if (!text) answer.textContent = "The request did not go through (" + (error?.message || "network error") + "). Free providers are sometimes busy; try again or open the full chat.";
      setStatus("error", "Request failed");
    }
  } finally {
    if (frame !== null) cancelAnimationFrame(frame);
    flush();
    answer.classList.remove("is-streaming");
    if (controller?.signal === signal) {
      output.setAttribute("aria-busy", "false");
      submit.disabled = false;
      controller = null;
    }
  }
}

if (form) {
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const prompt = input.value.trim();
    if (!prompt) return;
    input.value = "";
    run(prompt);
  });
  output.addEventListener("click", (event) => {
    const chip = event.target.closest("[data-prompt]");
    if (chip) run(chip.dataset.prompt);
  });
  // Warm the module cache once the visitor shows intent.
  input.addEventListener("focus", () => { getClient().catch(() => {}); }, { once: true });
}

// --------------------------------------------------------------- downloads
const RELEASES_PAGE = "https://github.com/xtekky/gpt4free/releases/latest";
const RELEASE_API = "https://api.github.com/repos/xtekky/gpt4free/releases/latest";
const copy = {
  windows: { kicker: "Recommended for Windows", title: "g4f-go for Windows (x64)", desc: "A small launcher that installs CPython and g4f on first run.", button: "Download for Windows" },
  macos: { kicker: "Recommended for macOS", title: "g4f-go for macOS", desc: "The launcher sets up its runtime automatically. Intel builds are listed below.", button: "Download for macOS" },
  linux: { kicker: "Recommended for Linux", title: "g4f-go for Linux", desc: "A portable launcher for desktops, servers and single-board computers.", button: "Download for Linux" },
  android: { kicker: "Recommended for Android", title: "G4F for Android", desc: "The native app runs the g4f server and chat UI on your phone.", button: "Download APK" },
  ios: { kicker: "No install needed on iOS", title: "Use GPT4Free in Safari", desc: "The web chat works in the browser and can be added to your home screen.", button: "Open chat" },
  unknown: { kicker: "Choose your platform", title: "Find the right build", desc: "Pick the launcher for your desktop or the Android app below.", button: "All releases" },
};

const translate = (text) => (window.framework?.translate ? window.framework.translate(text, false) : text);

function isAppleSilicon(uaData) {
  const arch = (uaData.architecture || "").toLowerCase();
  if (arch.includes("arm")) return true;
  if (arch.includes("x86")) return false;
  try {
    const gl = document.createElement("canvas").getContext("webgl");
    const ext = gl && gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "";
    if (/intel|amd|radeon/i.test(renderer)) return false;
  } catch (e) { /* WebGL unavailable */ }
  return true;
}

function detectTarget() {
  const ua = navigator.userAgent || "";
  const uaData = navigator.userAgentData || {};
  const platform = (uaData.platform || navigator.platform || "").toLowerCase();
  const arch = (uaData.architecture || "") + " " + (uaData.bitness || "");
  const isArm = /arm|aarch/i.test(arch) || /aarch64|arm64/i.test(ua);
  if (/android/i.test(ua)) return { os: "android", key: "android-apk" };
  if (/iphone|ipad|ipod/i.test(ua) || (platform.includes("mac") && navigator.maxTouchPoints > 1)) return { os: "ios" };
  if (platform.includes("win") || /windows/i.test(ua)) return { os: "windows", key: "g4f-go-windows-amd64" };
  if (platform.includes("mac") || /mac os x/i.test(ua)) return { os: "macos", key: isAppleSilicon(uaData) ? "g4f-go-darwin-arm64" : "g4f-go-darwin-amd64" };
  if (platform.includes("linux") || /linux/i.test(ua)) return { os: "linux", key: isArm ? "g4f-go-linux-arm64" : "g4f-go-linux-amd64" };
  return { os: "unknown" };
}

function findAsset(key, assets) {
  if (!key || !assets?.length) return null;
  if (key === "android-apk") return assets.find((asset) => /^g4f-.*\.apk$/i.test(asset.name)) || null;
  const suffix = key.replace(/^g4f-go-/, "-") + ".zip";
  return assets.find((asset) => asset.name.toLowerCase().endsWith(suffix)) || null;
}

function renderDownloads(release) {
  const assets = release?.assets || [];
  document.querySelectorAll("[data-download]").forEach((link) => {
    const asset = findAsset(link.dataset.download, assets);
    link.href = asset ? asset.browser_download_url : RELEASES_PAGE;
    if (asset) link.title = asset.name + " (" + Math.round(asset.size / 1048576) + " MB)";
  });
  const target = detectTarget();
  const text = copy[target.os] || copy.unknown;
  const button = $("download-rec-button");
  if (!button) return;
  $("download-rec-kicker").textContent = translate(text.kicker);
  $("download-rec-title").textContent = translate(text.title);
  $("download-rec-desc").textContent = translate(text.desc);
  button.textContent = translate(text.button);
  if (target.os === "ios") {
    button.href = "/chat/";
    button.removeAttribute("target");
  } else {
    const asset = findAsset(target.key, assets);
    button.href = asset ? asset.browser_download_url : RELEASES_PAGE;
  }
  if (release?.tag_name) {
    $("download-release").textContent = translate("Latest release") + " " + release.tag_name;
  }
}

renderDownloads(null);

// The download section and the star count are below the fold: fetch the
// GitHub data only when the visitor gets close to it.
const lazyTarget = $("download");
if (lazyTarget && "IntersectionObserver" in window) {
  const observer = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    observer.disconnect();
    loadGitHub();
  }, { rootMargin: "240px 0px" });
  observer.observe(lazyTarget);
} else {
  loadGitHub();
}

function formatStars(count) {
  return count >= 1000 ? (count / 1000).toFixed(count >= 10000 ? 0 : 1) + "k" : String(count);
}

function loadGitHub() {
  const headers = { Accept: "application/vnd.github+json" };
  fetch(RELEASE_API, { headers })
    .then((response) => (response.ok ? response.json() : null))
    .then((release) => release && renderDownloads(release))
    .catch(() => {});
  fetch("https://api.github.com/repos/xtekky/gpt4free", { headers })
    .then((response) => (response.ok ? response.json() : null))
    .then((repo) => {
      const stars = $("gh-stars");
      if (!repo || !stars || typeof repo.stargazers_count !== "number") return;
      stars.textContent = "\u2605 " + formatStars(repo.stargazers_count);
      stars.hidden = false;
    })
    .catch(() => {});
}
