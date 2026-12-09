"""Generate sitemap.xml for the static site.

Usage: python3 sitemap.py
"""
import os
import re
from urllib.parse import quote
from xml.etree.ElementTree import Element, SubElement, ElementTree

SKIP_DIRS = {".git", ".github", "node_modules", "private", "dist", "unfinished", "workers", "scripts", "etc", "cmd", "api", "background"}
SKIP_FILES = {"404.html", "template.html", "error-popup.html", "test-webgpu-models.html", "background.html"}
# Pages that only redirect elsewhere are not indexed.
REDIRECT = re.compile(r'<meta[^>]+http-equiv=["\']refresh["\']', re.I)
# Locale-prefixed copies are generated at deploy time and listed via hreflang.
LOCALE_DIR = re.compile(r"^[a-z]{2}$")


def generate_sitemap(directory, base_url):
    urls = []
    for root, dirs, files in os.walk(directory):
        rel_root = os.path.relpath(root, directory)
        top = rel_root.split(os.sep)[0]
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS and not (rel_root == "." and LOCALE_DIR.match(d))]
        if top in SKIP_DIRS:
            continue
        for filename in files:
            if not filename.endswith(".html") or filename in SKIP_FILES:
                continue
            path = os.path.join(root, filename)
            with open(path, encoding="utf-8", errors="ignore") as handle:
                if REDIRECT.search(handle.read(4096)):
                    continue
            rel_path = os.path.relpath(path, directory).replace(os.sep, "/")
            if rel_path.endswith("index.html"):
                rel_path = rel_path[: -len("index.html")]
            urls.append(f"{base_url.rstrip('/')}/{quote(rel_path)}")

    urlset = Element("urlset", xmlns="http://www.sitemaps.org/schemas/sitemap/0.9")
    for url in sorted(set(urls), key=lambda u: (u.count("/"), u)):
        SubElement(SubElement(urlset, "url"), "loc").text = url
    tree = ElementTree(urlset)
    with open(os.path.join(directory, "sitemap.xml"), "wb") as handle:
        tree.write(handle, encoding="utf-8", xml_declaration=True)
    return len(urls)


if __name__ == "__main__":
    count = generate_sitemap(os.path.dirname(os.path.abspath(__file__)), "https://g4f.dev")
    print(f"sitemap.xml: {count} URLs")
