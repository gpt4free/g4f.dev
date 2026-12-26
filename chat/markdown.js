/* Small, safe Markdown renderer (no dependencies, HTML is always escaped). */
(function () {
  "use strict";
  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const safeUrl = (u) => {
    const url = u.trim();
    if (/[\u0000-\u0020\u007f\\]/.test(url)) return "#";
    if (/^(https?:|mailto:|data:image\/)/i.test(url)) return url;
    return /^[a-z][a-z\d+.-]*:/i.test(url) || url.startsWith("//") ? "#" : url;
  };

  function decodeAttribute(value) {
    const named = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
    return value.replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (match, entity) => {
      if (entity[0] !== "#") return named[entity.toLowerCase()];
      const code = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code) : "\ufffd";
    });
  }

  function htmlAttributes(text) {
    const attrs = Object.create(null);
    const re = /\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gy;
    let m, pos = 0;
    while ((m = re.exec(text))) {
      const name = m[1].toLowerCase();
      if (!(name in attrs)) attrs[name] = decodeAttribute(m[2] ?? m[3] ?? m[4] ?? "");
      pos = re.lastIndex;
    }
    return /^\s*\/?\s*$/.test(text.slice(pos)) ? attrs : null;
  }

  function linkedImage(anchorText, imageText) {
    const anchor = htmlAttributes(anchorText);
    const image = htmlAttributes(imageText);
    if (!anchor || !image || !anchor.href || !image.src) return null;
    let html = '<a href="' + esc(safeUrl(anchor.href)) + '" target="_blank" rel="noopener noreferrer"';
    if (anchor["data-src"]) html += ' data-src="' + esc(safeUrl(anchor["data-src"])) + '"';
    for (const name of ["data-width", "data-height"]) {
      if (/^[1-9]\d*$/.test(anchor[name] || "")) html += " " + name + '="' + anchor[name] + '"';
    }
    html += '><img src="' + esc(safeUrl(image.src)) + '" alt="' + esc(image.alt || "") + '"';
    for (const name of ["width", "height"]) {
      if (/^[1-9]\d*$/.test(image[name] || "")) html += " " + name + '="' + image[name] + '"';
    }
    return html + ' loading="lazy"></a>';
  }

  const KEYWORDS = /\b(fn|let|mut|const|pub|impl|struct|enum|trait|use|mod|match|if|else|for|while|loop|return|async|await|def|class|import|from|function|var|new|this|self|true|false|None|null|undefined|in|of|try|catch|except|finally|with|as|type|interface|export|default|yield|break|continue|static|void|int|str|bool|public|private)\b/g;

  const HASH_COMMENT = /^(py|python|sh|bash|shell|zsh|yaml|yml|toml|ruby|rb|r|perl|ini|conf|dockerfile|make|makefile)$/i;

  function highlight(code, lang) {
    // Tokenise strings and comments first so keywords inside them aren't touched.
    const out = [];
    const hash = HASH_COMMENT.test(lang || "");
    const re = hash ? /(#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/g;
    let last = 0, m;
    while ((m = re.exec(code))) {
      out.push(plain(code.slice(last, m.index)));
      out.push(m[1] ? '<span class="g4f-tok-c">' + esc(m[1]) + "</span>" : '<span class="g4f-tok-s">' + esc(m[2]) + "</span>");
      last = re.lastIndex;
    }
    out.push(plain(code.slice(last)));
    return out.join("");
    function plain(s) {
      return esc(s).replace(KEYWORDS, '<span class="g4f-tok-k">$1</span>').replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="g4f-tok-n">$1</span>');
    }
  }

  const REASONING_TAG = /<(\/)?(details|summary)(\s[^>]*)?>/gi;

  const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(.*)$/;
  const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/;
  const closesFence = (line, marker) => {
    const text = line.trim();
    return text.length >= marker.length && text === marker[0].repeat(text.length);
  };
  const indentOf = (line) => line.match(/^\s*/)[0].replace(/\t/g, "    ").length;

  // A list from lines[start] on. Items may contain nested lists, code and
  // paragraphs, and blank lines between items do not end the list.
  function list(lines, start, opts) {
    const first = lines[start].match(LIST_ITEM);
    const ordered = /\d/.test(first[2]);
    const indent = indentOf(lines[start]);
    const items = [];
    let i = start;
    const isSibling = (line) => {
      const m = line.match(LIST_ITEM);
      return !!m && /\d/.test(m[2]) === ordered && indentOf(line) < indent + 2;
    };
    const nextText = (at) => { while (at < lines.length && !lines[at].trim()) at++; return at; };
    while (i < lines.length && isSibling(lines[i])) {
      const m = lines[i].match(LIST_ITEM);
      const width = Math.min(indentOf(lines[i]) + m[2].length + m[3].length, indent + 6);
      const body = [m[4]];
      let fence = (m[4].match(FENCE) || [])[1];
      i++;
      while (i < lines.length) {
        const line = lines[i];
        if (fence) {
          if (closesFence(line, fence)) fence = null;
        } else if (!line.trim()) {
          const next = nextText(i);
          if (next === lines.length || indentOf(lines[next]) < indent + 2) break;
        } else if (indentOf(line) < indent + 2) {
          break;
        } else {
          fence = (line.match(FENCE) || [])[1];
        }
        body.push(line.replace(/\t/g, "    ").replace(new RegExp("^ {0," + width + "}"), ""));
        i++;
      }
      // The text up to the first nested block belongs to the item itself.
      let text = 0;
      while (text < body.length && body[text].trim() && !FENCE.test(body[text]) && (text === 0 || !/^\s*(>|#{1,6}\s|\|)/.test(body[text])) && (text === 0 || !LIST_ITEM.test(body[text]))) text++;
      items.push("<li>" + inline(body.slice(0, text).map((l) => l.trim()).join("\n")).replace(/\n/g, "<br>") + render(body.slice(text).join("\n"), opts) + "</li>");
      const next = nextText(i);
      if (next < lines.length && isSibling(lines[next])) i = next;
    }
    const number = parseInt(first[2], 10);
    const tag = ordered ? "ol" : "ul";
    return { next: i, html: "<" + tag + (ordered && number !== 1 ? ' start="' + number + '"' : "") + ">" + items.join("") + "</" + tag + ">" };
  }

  function inline(text) {
    const codes = [];
    let s = text.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return "\u0000" + (codes.length - 1) + "\u0000"; });
    const images = [];
    s = s.replace(/<a\b((?:[^>"']|"[^"]*"|'[^']*')*)>\s*<img\b((?:[^>"']|"[^"]*"|'[^']*')*)>\s*<\/a\s*>/gi,
      (match, anchor, image) => {
        const html = linkedImage(anchor, image);
        if (!html) return match;
        images.push(html);
        return "\u0002" + (images.length - 1) + "\u0002";
      });
    // Preserve reasoning tags injected by the chat framework.
    const htmlTags = [];
    s = s.replace(REASONING_TAG, (m) => { htmlTags.push(m); return "\u0001" + (htmlTags.length - 1) + "\u0001"; });
    s = esc(s);
    s = s.replace(/\u0001(\d+)\u0001/g, (_, i) => htmlTags[+i]);
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, url) => '<img alt="' + alt + '" src="' + esc(safeUrl(url.replace(/&amp;/g, "&"))) + '" loading="lazy">');
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => '<a href="' + esc(safeUrl(url.replace(/&amp;/g, "&"))) + '" target="_blank" rel="noopener noreferrer">' + label + "</a>");
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (_, pre, url) => pre + '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + "</a>");
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/__([^_]+)__/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>").replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, "$1<em>$2</em>");
    s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");
    return s.replace(/\u0002(\d+)\u0002/g, (_, i) => images[+i])
      .replace(/\u0000(\d+)\u0000/g, (_, i) => "<code>" + esc(codes[+i]) + "</code>");
  }

  function render(src, opts) {
    const lines = String(src || "").replace(/\r\n?/g, "\n").split("\n");
    const html = [];
    let i = 0;
    const COPY = '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';
    while (i < lines.length) {
      const line = lines[i];
      const fence = line.match(FENCE);
      if (fence) {
        const lang = fence[2] || "text";
        const body = [];
        i++;
        while (i < lines.length && !closesFence(lines[i], fence[1])) body.push(lines[i++]);
        i++; // closing fence (or end of a still-streaming block)
        html.push('<div class="g4f-code"><div class="g4f-code-head"><span>' + esc(lang) + '</span><button type="button" class="g4f-copy-code">' + COPY + "Copy</button></div><pre><code>" + highlight(body.join("\n"), lang) + "</code></pre></div>");
        continue;
      }
      if (/^\s*$/.test(line)) { i++; continue; }
      // Lines made of <details>/<summary> tags are blocks of their own.
      if (/^\s*(<\/?(details|summary)(\s[^>]*)?>.*)$/i.test(line) && line.replace(/<summary>.*?<\/summary>/gi, "").replace(REASONING_TAG, "").trim() === "") {
        html.push(inline(line.trim())); i++; continue;
      }
      const h = line.match(/^(#{1,6})\s+(.*)$/);
      if (h) { html.push("<h" + h[1].length + ">" + inline(h[2]) + "</h" + h[1].length + ">"); i++; continue; }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { html.push("<hr>"); i++; continue; }
      if (/^\s*>/.test(line)) {
        const q = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ""));
        html.push("<blockquote>" + render(q.join("\n"), opts) + "</blockquote>");
        continue;
      }
      if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
        const row = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
        const head = row(line);
        i += 2;
        const rows = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(row(lines[i++]));
        html.push("<table><thead><tr>" + head.map((c) => "<th>" + inline(c) + "</th>").join("") + "</tr></thead><tbody>" +
          rows.map((r) => "<tr>" + r.map((c) => "<td>" + inline(c) + "</td>").join("") + "</tr>").join("") + "</tbody></table>");
        continue;
      }
      if (LIST_ITEM.test(line)) {
        const result = list(lines, i, opts);
        html.push(result.html);
        i = result.next;
        continue;
      }
      const para = [];
      while (i < lines.length && lines[i].trim() && !/^(\s*(```|~~~)|#{1,6}\s|\s*>|\s*([-*+]|\d+[.)])\s)/.test(lines[i])) para.push(lines[i++]);
      if (!para.length) para.push(lines[i++]);
      html.push("<p>" + para.map(inline).join("<br>") + "</p>");
    }
    return html.join("");
  }

  window.G4FMarkdown = { render, escape: esc };
  // markdown-it compatible shim for existing chat framework.
  if (!window.markdownit) {
    window.markdownit = function (opts) {
      return { render: function (src) { return render(src, opts || {}); } };
    };
  }
})();
