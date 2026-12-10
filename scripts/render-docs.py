#!/usr/bin/env python3
"""Re-render the documentation pages with docs/template.html.

The deploy workflow refreshes the pages that come from xtekky/gpt4free with
tools/docs_publish.py (see .github/workflows/static.yml). Older pages in this
repository were rendered once by GitHub's Markdown API and are not part of that
manifest; this script wraps their existing article markup in the current
template so every page shares one layout.

Usage:
    python3 scripts/render-docs.py [--publisher /path/to/gpt4free/tools]

With --publisher, Markdown files that have no HTML page yet (for example the
provider guides) are rendered with docs_publish.markdown_to_html as well.
"""

from __future__ import annotations

import argparse
import html
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOCS = ROOT / "docs"
TEMPLATE = DOCS / "template.html"
MANIFEST = DOCS / ".g4f-docs-manifest.json"
# Hand-written hub pages, not rendered from Markdown.
HUBS = {"index.html", "providers/index.html", "review/index.html", "template.html"}

MAIN_RE = re.compile(r"<main\b[^>]*>([\s\S]*?)</main>", re.I)
ARTICLE_RE = re.compile(r'<article class="prose docs-article" id="docs-article">\n([\s\S]*?)\n    </article>')
TAG_RE = re.compile(r"<[^>]+>")
HEADING_RE = re.compile(r"<h([12])\b[^>]*>([\s\S]*?)</h\1>", re.I)
FENCE_RE = re.compile(r"^\s*(```|~~~)")
MD_HEADING_RE = re.compile(r"^ {0,3}#{1,2}\s+(.*?)\s*#*\s*$")


def title_from_html(article: str, fallback: str) -> str:
    match = HEADING_RE.search(article)
    if match:
        text = html.unescape(TAG_RE.sub("", match.group(2))).strip()
        if text:
            return re.sub(r"\s+", " ", text)
    return fallback


def title_from_markdown(markdown: str, fallback: str) -> str:
    in_fence = False
    for line in markdown.splitlines():
        if FENCE_RE.match(line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        match = MD_HEADING_RE.match(line)
        if match:
            text = re.sub(r"[\x60*_~]", "", match.group(1)).strip()
            if text:
                return text
    return fallback


def fallback_title(relative: str) -> str:
    stem = Path(relative).stem.replace("_", " ").replace("-", " ").strip()
    return stem[:1].upper() + stem[1:] if stem else "GPT4Free Documentation"


def render(template: str, title: str, filename: str, article: str) -> str:
    return (
        template.replace("{{ title }}", html.escape(title))
        .replace("{{ filename }}", html.escape(filename, quote=True))
        .replace("{{ article }}", article.strip())
    )


def existing_article(page: str):
    match = ARTICLE_RE.search(page)
    if match:
        return match.group(1)
    match = MAIN_RE.search(page)
    return match.group(1) if match else None


def main() -> int:
    parser = argparse.ArgumentParser(description="Re-render the documentation pages with docs/template.html.")
    parser.add_argument("--publisher", type=Path, help="path to gpt4free/tools (docs_publish.py)")
    args = parser.parse_args()

    markdown_to_html = None
    if args.publisher:
        sys.path.insert(0, str(args.publisher))
        from docs_publish import markdown_to_html  # type: ignore

    template = TEMPLATE.read_text(encoding="utf-8")
    managed = set()
    if MANIFEST.is_file():
        files = json.loads(MANIFEST.read_text(encoding="utf-8")).get("files", {})
        managed = {entry.get("html") for entry in files.values() if isinstance(entry, dict)}

    wrapped = rendered = 0
    for page in sorted(DOCS.rglob("*.html")):
        relative = page.relative_to(DOCS).as_posix()
        if relative in HUBS:
            continue
        article = existing_article(page.read_text(encoding="utf-8"))
        markdown_path = page.with_suffix(".md")
        if relative in managed and markdown_to_html and markdown_path.is_file():
            markdown = markdown_path.read_text(encoding="utf-8")
            article = markdown_to_html(markdown)
            title = title_from_markdown(markdown, fallback_title(relative))
            rendered += 1
        elif article is not None:
            title = title_from_html(article, fallback_title(relative))
            wrapped += 1
        else:
            print("skipped (no article markup):", relative)
            continue
        page.write_text(render(template, title, relative, article), encoding="utf-8")

    if markdown_to_html:
        for markdown_path in sorted(DOCS.rglob("*.md")):
            relative = markdown_path.relative_to(DOCS).with_suffix(".html").as_posix()
            if markdown_path.name == "README.md" or relative in HUBS:
                continue
            target = markdown_path.with_suffix(".html")
            if target.exists():
                continue
            markdown = markdown_path.read_text(encoding="utf-8")
            title = title_from_markdown(markdown, fallback_title(relative))
            target.write_text(render(template, title, relative, markdown_to_html(markdown)), encoding="utf-8")
            rendered += 1

    print(f"wrapped {wrapped} pages, rendered {rendered} pages")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
