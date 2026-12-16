/* g4f.dev — shared behaviour for site pages (header, theme, code blocks). */
(() => {
  "use strict";
  const root = document.documentElement;
  const THEME_KEY = "g4f-theme";

  // Theme ------------------------------------------------------------------
  // The initial value is applied by an inline snippet in <head> to avoid a
  // flash; this only handles the toggle.
  const systemTheme = () => (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
  const currentTheme = () => root.dataset.theme || systemTheme();
  document.addEventListener("click", (event) => {
    const toggle = event.target.closest("[data-theme-toggle]");
    if (!toggle) return;
    const next = currentTheme() === "light" ? "dark" : "light";
    root.dataset.theme = next;
    try { localStorage.setItem(THEME_KEY, next); } catch (e) { /* private mode */ }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = next === "light" ? "#faf9f6" : "#101113";
  });

  // Header -----------------------------------------------------------------
  const header = document.querySelector(".site-header");
  if (header) {
    const onScroll = () => header.classList.toggle("is-scrolled", window.scrollY > 4);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });

    const menu = header.querySelector(".menu-btn");
    const nav = header.querySelector(".nav");
    if (menu && nav) {
      const setOpen = (open) => {
        header.classList.toggle("nav-open", open);
        menu.setAttribute("aria-expanded", String(open));
      };
      menu.addEventListener("click", () => {
        const open = !header.classList.contains("nav-open");
        setOpen(open);
        if (open) {
          // The links precede the menu button in the tab order.
          nav.scrollTop = 0;
          nav.querySelector("a[href]")?.focus({ preventScroll: true });
        }
      });
      nav.querySelectorAll("a").forEach((link) => link.addEventListener("click", () => setOpen(false)));
      header.addEventListener("focusout", (event) => {
        if (event.relatedTarget && !header.contains(event.relatedTarget)) setOpen(false);
      });
      document.addEventListener("keydown", (event) => {
        if (event.key !== "Escape" || !header.classList.contains("nav-open")) return;
        setOpen(false);
        if (header.contains(event.target)) menu.focus({ preventScroll: true });
      });
    }

    // Mark the current page in the navigation.
    const here = location.pathname.replace(/index\.html$/, "").replace(/\.html$/, "");
    header.querySelectorAll(".nav a[href^='/']").forEach((link) => {
      const target = new URL(link.href).pathname.replace(/index\.html$/, "").replace(/\.html$/, "");
      if (target !== "/" && (here === target || here.startsWith(target.endsWith("/") ? target : target + "/"))) {
        link.setAttribute("aria-current", "page");
      }
    });
  }

  // Code tabs ----------------------------------------------------------------
  document.querySelectorAll("[data-tabs]").forEach((group) => {
    const tabs = [...group.querySelectorAll("[role='tab']")];
    const select = (tab) => {
      tabs.forEach((other) => {
        const selected = other === tab;
        other.setAttribute("aria-selected", String(selected));
        other.tabIndex = selected ? 0 : -1;
        const panel = document.getElementById(other.getAttribute("aria-controls"));
        if (panel) panel.hidden = !selected;
      });
    };
    tabs.forEach((tab, index) => {
      tab.addEventListener("click", () => select(tab));
      tab.addEventListener("keydown", (event) => {
        const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
        if (!step && event.key !== "Home" && event.key !== "End") return;
        event.preventDefault();
        const next = event.key === "Home" ? tabs[0] : event.key === "End" ? tabs.at(-1)
          : tabs[(index + step + tabs.length) % tabs.length];
        next.focus();
        select(next);
      });
    });
  });

  // Copy buttons -------------------------------------------------------------
  const copyText = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    }
  };
  const resets = new WeakMap();
  document.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-copy]");
    if (!button) return;
    let text = button.getAttribute("data-copy");
    if (!text) {
      const scope = button.closest("[data-copy-scope]") || button.parentElement;
      const visible = [...scope.querySelectorAll("pre")].find((pre) => !pre.closest("[hidden]"));
      text = visible ? visible.innerText : "";
    }
    if (!text || !(await copyText(text.replace(/\n$/, "")))) return;
    button.classList.add("is-copied");
    const label = button.querySelector("[data-copy-label]");
    const pending = resets.get(button);
    if (pending) clearTimeout(pending.timer);
    const previous = pending?.previous ?? label?.textContent;
    if (label) label.textContent = "Copied";
    const timer = setTimeout(() => {
      button.classList.remove("is-copied");
      if (label) label.textContent = previous;
      resets.delete(button);
    }, 1600);
    resets.set(button, { timer, previous });
  });

  // Year in footer -------------------------------------------------------------
  document.querySelectorAll("[data-year]").forEach((el) => { el.textContent = String(new Date().getFullYear()); });
})();
