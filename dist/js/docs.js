/* Documentation pages: navigation state, table of contents, anchors, copy buttons. */
(() => {
  "use strict";
  const article = document.getElementById("docs-article");
  if (!article) return;

  // A page title from the first heading of the article. The publisher takes
  // the first "#" line of the Markdown, which can be a comment in a code block.
  const firstHeading = article.querySelector("h1, h2");
  if (firstHeading) {
    const text = firstHeading.textContent.replace(/\s+/g, " ").trim();
    if (text && !document.title.startsWith(text)) document.title = text + " · GPT4Free Docs";
  }

  // Markdown cross-links point at the .md sources; every source has a
  // rendered page next to it.
  article.querySelectorAll("a[href]").forEach((link) => {
    const url = new URL(link.getAttribute("href"), location.href);
    if (url.origin !== location.origin && url.hostname !== "g4f.dev") return;
    if (!/\/docs\/.*\.md$/i.test(url.pathname)) return;
    url.pathname = url.pathname.replace(/README\.md$/i, "index.html").replace(/\.md$/i, ".html");
    link.href = url.origin === location.origin ? url.pathname + url.search + url.hash : url.href;
  });

  // Upstream guides link to source files with paths relative to the
  // repository (for example g4f/Provider/__init__.py); send those to GitHub.
  article.querySelectorAll("a[href]").forEach((link) => {
    const raw = link.getAttribute("href");
    if (/^([a-z]+:|\/\/|#)/i.test(raw)) return;
    if (raw.startsWith("/") && !/^\/(g4f|docker|etc|tools|projects)\//.test(raw)) return;
    const match = raw.match(/(?:^|\/)((?:g4f|docker|etc|tools|projects)\/[^#?]*|[^/#?]+\.(?:py|toml|yml|yaml|txt|cfg|sh|json))(?:[#?].*)?$/i);
    if (match && !/\.(?:html|md)$/i.test(match[1])) {
      link.href = "https://github.com/xtekky/gpt4free/blob/main/" + match[1];
    }
  });

  // Filter the actual guide index, including section names. Do not fetch
  // a separate catalog or send what a reader types to a search service.
  const nav = document.querySelector(".docs-nav");
  if (nav) {
    const bar = document.createElement("div");
    bar.className = "docs-filter";
    const input = document.createElement("input");
    input.type = "search";
    input.placeholder = "Filter guides";
    input.setAttribute("aria-label", input.placeholder);
    input.autocomplete = "off";
    input.spellcheck = false;
    const status = document.createElement("span");
    status.setAttribute("role", "status");
    bar.append(input, status);
    nav.prepend(bar);
    const groups = [...nav.querySelectorAll(".docs-nav-group")].map((group) => ({
      group, title: group.querySelector("h2"), rows: [...group.querySelectorAll("li")],
    }));
    const update = () => {
      const query = input.value.trim().toLocaleLowerCase();
      let count = 0;
      for (const { group, title, rows } of groups) {
        const matches = !query || title?.textContent.toLocaleLowerCase().includes(query);
        let found = false;
        for (const row of rows) {
          row.hidden = !matches && !row.textContent.toLocaleLowerCase().includes(query);
          if (!row.hidden) {
            count++;
            found = true;
          }
        }
        group.hidden = !found;
      }
      status.textContent = !query ? "" : count ? "Matches: " + count : "No matches";
      nav.scrollTop = 0;
      const container = nav.closest(".docs-sidebar");
      if (container) container.scrollTop = 0;
    };
    input.addEventListener("input", update);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        nav.querySelector("li:not([hidden]) a")?.focus();
      }
      if (event.key === "Escape" && input.value) {
        event.preventDefault();
        event.stopPropagation();
        input.value = "";
        update();
      }
    });
  }


  // Current page in the sidebar.
  const normalize = (path) => path.replace(/index\.html$/, "").replace(/\/+$/, "/");
  const here = normalize(location.pathname);
  document.querySelectorAll(".docs-nav a").forEach((link) => {
    if (normalize(new URL(link.href, location.href).pathname) === here) {
      link.setAttribute("aria-current", "page");
      const nav = link.closest(".docs-sidebar");
      if (nav && nav.scrollHeight > nav.clientHeight) {
        nav.scrollTop = Math.max(0, link.offsetTop - nav.clientHeight / 3);
      }
    }
  });

  const sidebar = document.querySelector(".docs-sidebar");
  const toggle = document.querySelector(".docs-nav-toggle");
  if (sidebar && toggle) {
    sidebar.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !sidebar.classList.contains("is-open") || !toggle.offsetWidth) return;
      sidebar.classList.remove("is-open");
      toggle.setAttribute("aria-expanded", "false");
      toggle.focus();
    });
    toggle.addEventListener("click", () => {
      const open = !sidebar.classList.contains("is-open");
      sidebar.classList.toggle("is-open", open);
      toggle.setAttribute("aria-expanded", String(open));
    });
  }

  // Mark a hand-written "Table of Contents" so wide screens can hide it.
  article.querySelectorAll("h2, h3").forEach((heading) => {
    if (!/^(table of )?contents$/i.test(heading.textContent.trim())) return;
    const list = heading.nextElementSibling;
    if (list && /^(UL|OL)$/.test(list.tagName)) {
      heading.classList.add("inline-toc");
      list.classList.add("inline-toc");
    }
  });

  // Heading ids, anchors and the "On this page" list.
  const slug = (text) => text.toLowerCase().trim().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s+/g, "-").replace(/-+/g, "-").slice(0, 80) || "section";
  const used = new Set([...document.querySelectorAll("[id]")].map((el) => el.id));
  const tocList = document.getElementById("docs-toc-list");
  const headings = [...article.querySelectorAll("h2, h3")].filter((h) => h.textContent.trim() && !h.classList.contains("inline-toc") && !h.closest(".cell"));
  for (const heading of headings) {
    if (!heading.id) {
      let id = slug(heading.textContent);
      let n = 2;
      while (used.has(id)) id = slug(heading.textContent) + "-" + n++;
      heading.id = id;
      used.add(id);
    }
    const anchor = document.createElement("a");
    anchor.className = "heading-anchor";
    anchor.href = "#" + heading.id;
    anchor.setAttribute("aria-label", "Link to this section");
    anchor.textContent = "#";
    heading.prepend(anchor);
    if (tocList) {
      const li = document.createElement("li");
      li.className = "toc-" + heading.tagName.toLowerCase();
      const a = document.createElement("a");
      a.href = "#" + heading.id;
      a.textContent = heading.textContent.replace(/^#/, "").trim();
      li.append(a);
      tocList.append(li);
    }
  }

  // Highlight the section in view.
  if (tocList && "IntersectionObserver" in window && headings.length) {
    const links = new Map([...tocList.querySelectorAll("a")].map((a) => [a.getAttribute("href").slice(1), a]));
    let active = null;
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const link = links.get(entry.target.id);
        if (!link || link === active) continue;
        active?.classList.remove("is-active");
        link.classList.add("is-active");
        active = link;
      }
    }, { rootMargin: "-80px 0px -70% 0px" });
    headings.forEach((h) => observer.observe(h));
  }

  // Copy buttons on code blocks (site.js handles [data-copy] clicks).
  article.querySelectorAll("pre").forEach((pre) => {
    // Tabbed examples already have a shared button. Keep generated buttons
    // outside <pre> so the copy handler finds the code, never the label.
    if (pre.closest("[data-copy-scope]")) return;
    let host = pre.closest(".highlight");
    if (!host) {
      host = document.createElement("div");
      host.className = "highlight";
      pre.replaceWith(host);
      host.append(pre);
    }
    host.setAttribute("data-copy-scope", "");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "copy-btn code-copy";
    button.setAttribute("data-copy", "");
    button.setAttribute("aria-label", "Copy code");
    button.innerHTML = '<svg class="i-copy" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/></svg><svg class="i-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7"/></svg><span data-copy-label>Copy</span>';
    host.append(button);
  });

  // Syntax colors for blocks rendered without them (plain <code class="language-x">).
  const plain = article.querySelectorAll("pre code[class*='language-']:not(.hljs)");
  if (plain.length) {
    const script = document.createElement("script");
    script.src = "/dist/js/highlight.min.js";
    script.onload = () => plain.forEach((el) => { try { window.hljs.highlightElement(el); } catch (e) { /* unknown language */ } });
    document.head.append(script);
  }
})();
