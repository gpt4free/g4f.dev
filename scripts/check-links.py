"""Report internal links and asset references that point at missing files.

Usage: python3 scripts/check-links.py  (exits 1 when something is broken)
"""
import os, re, sys, html
from urllib.parse import urlparse, unquote
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SKIP = {'.git', 'node_modules', 'private', 'unfinished'}
IGNORE_PREFIX = ('/playground', '/v1', '/backend-api', '/api/', '/media/', '/thumbnail/', '/files/', '/search/', '/providers/', '/logo/', '/members/', '/stats/', '/challenge', '/cake', '/mcp', '/chat/share', '/screenshot', '/images/', '/custom/', '/pa/')
ATTR = re.compile(r'''(?:href|src)\s*=\s*["']([^"'#?]+)[^"']*["']''', re.I)
SCRIPT = re.compile(r'<script\b[\s\S]*?</script>', re.I)
TPL = 'DOLLAR' + '{'
def exists(path):
    p = os.path.join(ROOT, path.lstrip('/'))
    if os.path.isfile(p): return True
    if os.path.isdir(p) and os.path.isfile(os.path.join(p, 'index.html')): return True
    if os.path.isfile(p + '.html'): return True
    return False
broken = {}
for root, dirs, files in os.walk(ROOT):
    dirs[:] = [d for d in dirs if d not in SKIP]
    for f in files:
        if not f.endswith('.html'): continue
        full = os.path.join(root, f)
        rel = os.path.relpath(full, ROOT)
        s = open(full, encoding='utf-8', errors='ignore').read()
        if rel == 'docs/template.html': continue
        s = SCRIPT.sub('', s)
        for m in ATTR.finditer(s):
            url = html.unescape(m.group(1)).strip()
            if url.startswith('https://g4f.dev/'):
                url = url[len('https://g4f.dev'):]
            elif not url or url.startswith(('http:', 'https:', 'mailto:', 'data:', 'javascript:', 'blob:', '//', '{', 'tel:')) or url.startswith(TPL.replace('DOLLAR', chr(36))):
                continue
            if '{{' in url or TPL.replace('DOLLAR', chr(36)) in url: continue
            if url.startswith('/'):
                path = unquote(url)
            else:
                path = os.path.normpath(os.path.join('/' + os.path.dirname(rel), unquote(url)))
            if path.startswith(IGNORE_PREFIX): continue
            # docs.js sends repository-relative source links to GitHub.
            if rel.startswith('docs/') and (not url.startswith('/') or re.match(r'/(g4f|docker|etc|tools|projects)/', url)) and re.search(r'(^|/)(g4f|docker|etc|tools|projects)/|[.](py|toml|ya?ml|txt|cfg|sh|json)\Z', url):
                continue
            if not exists(path):
                broken.setdefault(path, set()).add(rel)
for k in sorted(broken):
    v = sorted(broken[k])
    print(k, '<-', ', '.join(v[:6]) + (' ...(%d)' % len(v) if len(v) > 6 else ''))
print('broken references:', len(broken))
sys.exit(1 if broken else 0)
