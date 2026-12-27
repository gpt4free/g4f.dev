/* ================================================================== *
 * Addon: Magic Input (opt-in, enable it in the Addon Manager)
 *
 * Cleans up what you paste before it is sent: decodes Base64, URL
 * encoding, HTML entities and JWTs, formats JSON, puts code in fences,
 * turns HTML into Markdown, repairs broken encodings and loads linked
 * pages as Markdown (backend tool "mark_it_down").
 *
 * Text inside ``` fences and `inline code` is never touched.
 * ================================================================== */

const MAGIC_INPUT_ID = 'builtin:magic-input';
const STORAGE_KEY = 'g4f.magicInput.v1';
const MAX_INPUT = 500000;
const MAX_DEPTH = 3;
const MAX_LINKS = 3;
const MAX_PAGE = 10000;
const LINK_TIMEOUT = 20000;

export const TRANSFORMS = {
    encoding: 'Repair broken encoding (Ã¼ → ü), remove invisible characters',
    json: 'Format JSON and JSON Lines',
    html: 'Convert HTML to Markdown',
    code: 'Put code, diffs and stack traces in fences',
    entities: 'Decode HTML entities (&amp;amp; → &amp;)',
    escapes: 'Decode \\u00fc and \\n escapes',
    jwt: 'Decode JWTs (the signature is removed)',
    base64: 'Decode Base64 text',
    url: 'Decode URL encoding (%20)',
    table: 'Turn pasted spreadsheet cells into a table',
    tracking: 'Remove tracking parameters from links',
    links: 'Load linked pages as Markdown',
};

// ------------------------------------------------------------------
// Pure helpers (unit-tested in scripts/magic-input.test.mjs)
// ------------------------------------------------------------------

export function fence(text, language = '') {
    const longest = Math.max(2, ...(text.match(/`{3,}/g) || []).map((run) => run.length));
    const marks = '`'.repeat(longest + 1);
    return `${marks}${language}\n${text.replace(/^\n+|\s+$/g, '')}\n${marks}`;
}

// Split into [{text, open}]; fenced parts (also unclosed ones) are not open.
export function splitFences(text) {
    const parts = [];
    let lines = [];
    let marker = null;
    const flush = (open) => {
        if (lines.length) parts.push({ text: lines.join(''), open });
        lines = [];
    };
    for (const line of text.match(/[^\n]*\n|[^\n]+$/g) || []) {
        const match = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)/);
        if (marker) {
            lines.push(line);
            if (match && match[1][0] === marker[0] && match[1].length >= marker.length && !match[2].trim()) {
                flush(false);
                marker = null;
            }
        } else if (match) {
            flush(true);
            marker = match[1];
            lines.push(line);
        } else {
            lines.push(line);
        }
    }
    flush(!marker);
    return parts;
}

// --- encoding -------------------------------------------------------
const CP1252 = new Map([...'€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ'].map((c, i) => [c, 0x80 + i]));
const CONT = `[\\u0080-\\u00bf${[...CP1252.keys()].join('')}]`;
const MOJIBAKE = new RegExp(`[\\u00c2-\\u00df]${CONT}|[\\u00e0-\\u00ef]${CONT}{2}|[\\u00f0-\\u00f4]${CONT}{3}`, 'g');
// Certain signs. Everything else also occurs in real text (»TÜ…«, cliché…”)
// and is only repaired next to one of these, or in a longer chain.
const MOJIBAKE_SURE = /[ÂÃ][\u00a0-\u00bf]|â€|ðŸ|ï¿½|ï»¿/;
const MOJIBAKE_CHAIN = new RegExp(`(?:[\\u00c2-\\u00df]${CONT}){3}`);

function utf8(bytes) {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes));
    } catch (e) {
        return null;
    }
}

export function fixEncoding(text) {
    // Twice: text is sometimes encoded wrongly two times.
    for (let i = 0; i < 2 && (MOJIBAKE_SURE.test(text) || MOJIBAKE_CHAIN.test(text)); i++) {
        text = text.replace(MOJIBAKE, (run) =>
            utf8([...run].map((c) => CP1252.get(c) ?? c.charCodeAt(0))) ?? run);
    }
    return text
        .replace(/\r\n?/g, '\n')
        .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
        // Zero width joiners stay: emoji and some scripts need them.
        .replace(/[\u200b\u2060\ufeff\u00ad]/g, '')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
        .replace(/\u00a0/g, ' ');
}

// --- entities -------------------------------------------------------
const ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '', hellip: '…', ndash: '–', mdash: '—',
    lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', lsaquo: '‹', rsaquo: '›', bull: '•',
    euro: '€', trade: '™', larr: '←', uarr: '↑', rarr: '→', darr: '↓', minus: '−', ne: '≠', le: '≤', ge: '≥',
    infin: '∞', OElig: 'Œ', oelig: 'œ', Scaron: 'Š', scaron: 'š', ensp: ' ', emsp: ' ', thinsp: ' ',
};
('iexcl cent pound curren yen brvbar sect uml copy ordf laquo not - reg macr deg plusmn sup2 sup3 acute micro para '
    + 'middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil '
    + 'Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash '
    + 'Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute '
    + 'ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute '
    + 'ucirc uuml yacute thorn yuml').split(' ').forEach((name, i) => {
    if (name !== '-') ENTITIES[name] = String.fromCharCode(0xa1 + i);
});
const ENTITY = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,7}));/g;

export function decodeEntities(text) {
    return text.replace(ENTITY, (all, dec, hex, name) => {
        if (name) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : all;
        const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
        if (code === 0xa0) return ' ';
        if (code < 32 && code !== 9 && code !== 10) return all;
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return all;
        return String.fromCodePoint(code);
    });
}

// --- JSON -----------------------------------------------------------
// Re-indents without touching numbers: JSON.stringify(JSON.parse(…)) would
// change long ids (12345678901234567890) and 1.0.
export function prettyJson(source) {
    JSON.parse(source); // throws when it is not JSON
    const tokens = source.match(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g) || [];
    let out = '';
    let depth = 0;
    const newline = () => `\n${'  '.repeat(depth)}`;
    tokens.forEach((token, i) => {
        if (token === '{' || token === '[') {
            out += token;
            depth++;
            if (!/^[}\]]$/.test(tokens[i + 1])) out += newline();
        } else if (token === '}' || token === ']') {
            depth--;
            if (!/^[{[]$/.test(tokens[i - 1])) out += newline();
            out += token;
        } else if (token === ',') {
            out += token + newline();
        } else if (token === ':') {
            out += ': ';
        } else {
            out += token[0] === '"' ? JSON.stringify(JSON.parse(token)) : token;
        }
    });
    return out;
}

// Index after the bracket that closes the one at `start`, or -1.
function closingIndex(text, start) {
    let depth = 0;
    for (let i = start; i < text.length; i++) {
        const c = text[i];
        if (c === '"') {
            for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
        } else if (c === '{' || c === '[') {
            depth++;
        } else if ((c === '}' || c === ']') && --depth === 0) {
            return i + 1;
        }
    }
    return -1;
}

function isJsonObject(line) {
    if (!/^\s*\{.*\}\s*$/.test(line)) return false;
    try { JSON.parse(line); return true; } catch (e) { return false; }
}

function jsonPieces(text) {
    const jsonl = [];
    let rest = '';
    const lines = text.split('\n');
    for (let i = 0; i < lines.length;) {
        let end = i;
        while (end < lines.length && isJsonObject(lines[end])) end++;
        if (end - i >= 2) {
            jsonl.push(open(rest), block(fence(lines.slice(i, end).join('\n'), 'jsonl')));
            rest = '';
            i = end;
        } else {
            rest += lines[i] + (i < lines.length - 1 ? '\n' : '');
            i++;
        }
    }
    jsonl.push(open(rest));
    const result = mapOpen(jsonl, (part) => {
        const pieces = [];
        const start = /(^|\n)([^\n{[]*: ?|[ \t]*)(?=[{[])/g;
        let from = 0;
        let match;
        for (let tries = 0; tries < 50 && (match = start.exec(part)); tries++) {
            const at = match.index + match[0].length;
            const before = part.slice(from, at);
            const previous = before.trimEnd().split('\n').pop();
            const end = closingIndex(part, at);
            const source = part.slice(at, end);
            start.lastIndex = at + 1;
            if (end < 0) continue;
            const after = part.slice(end);
            // Not inside other code or a <script>.
            if (/[=(,{[>]$/.test(previous) || !/^[ \t]*(\n|$)/.test(after) || /^\s*[)\]},;<]/.test(after)) continue;
            if (source.length < (source[0] === '{' ? 5 : 20)) continue;
            let pretty;
            try { pretty = prettyJson(source); } catch (e) { continue; }
            pieces.push(open(before), block(fence(pretty, 'json')));
            from = start.lastIndex = end;
        }
        if (!pieces.length) return part;
        return [...pieces, open(part.slice(from))];
    });
    return result.length > 1 ? result : text;
}

// --- HTML -----------------------------------------------------------
const BLOCK_TAGS = new Set(('html body main article section header footer nav aside div p h1 h2 h3 h4 h5 h6 ul ol li '
    + 'dl dt dd table thead tbody tfoot tr td th caption blockquote pre figure figcaption address form fieldset '
    + 'details summary').split(' '));
const INLINE_TAGS = new Set('a span b strong i em u s del ins mark small sub sup code kbd label font center button'.split(' '));
const VOID_TAGS = new Set('br hr img input meta link area base col embed source track wbr'.split(' '));
const DROP_TAGS = new Set('script style head template noscript svg iframe object select textarea'.split(' '));
const TAG = /<!--[\s\S]*?-->|<![a-zA-Z][^>]*>|<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'"<>])*)>/g;
const IMPLIED_END = {
    li: ['li'], p: ['p'], tr: ['tr', 'td', 'th'], td: ['td', 'th'], th: ['td', 'th'], dt: ['dt', 'dd'], dd: ['dt', 'dd'],
};

const isKnownTag = (name) => BLOCK_TAGS.has(name) || INLINE_TAGS.has(name) || VOID_TAGS.has(name) || DROP_TAGS.has(name);

function attribute(attrs, name) {
    const match = attrs.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i'));
    return match ? decodeEntities(match[1] ?? match[2] ?? match[3]).trim() : '';
}

export function htmlToMarkdown(html) {
    const kept = []; // code blocks, exempt from all whitespace handling
    const stack = [{ tag: '', attrs: '', out: '', block: true }];
    const top = () => stack[stack.length - 1];
    const inside = (...tags) => stack.findLast((frame) => tags.includes(frame.tag));
    const add = (text) => {
        const frame = top();
        if (text.startsWith('\n')) frame.out = frame.out.replace(/[ \t]+$/, '');
        else if (frame.block && !inside('pre') && (!frame.out || frame.out.endsWith('\n'))) text = text.replace(/^ +/, '');
        frame.out += text;
    };
    const oneLine = (text) => text.replace(/\s+/g, ' ').trim();
    const wrap = (text, mark) => {
        const inner = text.trim();
        if (!inner || inner.includes('\n')) return text;
        return `${/^\s/.test(text) ? ' ' : ''}${mark}${inner}${mark}${/\s$/.test(text) ? ' ' : ''}`;
    };
    const table = (rows) => {
        rows = rows.filter((row) => row.some(Boolean));
        const width = Math.max(0, ...rows.map((row) => row.length));
        // One column or code in cells: a layout table.
        if (width < 2 || rows.some((row) => row.some((cell) => cell.includes('\ue000')))) {
            return rows.flat().filter(Boolean).join('\n\n');
        }
        return markdownTable(rows.map((row) => row.map(oneLine)));
    };
    const close = () => {
        const { tag, attrs, out, rows, cells } = stack.pop();
        const content = out.trim();
        const heading = tag.match(/^h([1-6])$/);
        if (DROP_TAGS.has(tag)) return;
        if (tag === 'pre') {
            const language = `${attrs} ${out.match(/^\ue002(.*?)\ue002/)?.[1] || ''}`.match(/lang(?:uage)?-([\w+#-]+)/)?.[1] || '';
            kept.push(fence(out.replace(/\ue002.*?\ue002/g, ''), language));
            add(`\n\n\ue000${kept.length - 1}\ue001\n\n`);
        } else if (inside('pre')) {
            add(tag === 'code' && !top().out.trim() ? `\ue002${attrs.replace(/\s+/g, ' ')}\ue002${out}` : out);
        } else if (heading) {
            if (content) add(`\n\n${'#'.repeat(heading[1])} ${oneLine(content)}\n\n`);
        } else if (tag === 'li') {
            const list = inside('ul', 'ol');
            const marker = list?.tag === 'ol' ? `${list.count = (list.count || 0) + 1}. ` : '- ';
            if (content) add(`\n${marker}${content.replace(/\n{2,}(?=(- |\d+\. ))/g, '\n').replace(/\n(?=[^\n])/g, `\n${' '.repeat(marker.length)}`)}\n`);
        } else if (tag === 'ul' || tag === 'ol') {
            add(`\n\n${content.replace(/\n{2,}(?=(- |\d+\. ))/g, '\n')}\n\n`);
        } else if (tag === 'blockquote') {
            if (content) add(`\n\n${content.replace(/\n{3,}/g, '\n\n').replace(/^/gm, '> ').replace(/> $/gm, '>')}\n\n`);
        } else if ((tag === 'td' || tag === 'th') && inside('tr')) {
            inside('tr').cells.push(content);
        } else if (tag === 'tr' && inside('table')) {
            inside('table').rows.push(cells);
        } else if (tag === 'table') {
            add(`\n\n${content ? `${content}\n\n` : ''}${table(rows)}\n\n`);
        } else if (['thead', 'tbody', 'tfoot'].includes(tag)) {
            add(out);
        } else if (tag === 'a') {
            const href = attribute(attrs, 'href');
            const label = oneLine(content);
            if (!label || content.includes('\ue000') || !/^(https?:|mailto:)/i.test(href)) add(out);
            else add(`${/^\s/.test(out) ? ' ' : ''}[${label}](${href.replace(/[\s()]/g, encodeURIComponent)})${/\s$/.test(out) ? ' ' : ''}`);
        } else if (tag === 'b' || tag === 'strong') {
            add(wrap(out, '**'));
        } else if (tag === 'i' || tag === 'em') {
            add(wrap(out, '*'));
        } else if (tag === 's' || tag === 'del') {
            add(wrap(out, '~~'));
        } else if (tag === 'code' || tag === 'kbd') {
            add(wrap(out, '`'));
        } else if (BLOCK_TAGS.has(tag)) {
            if (content) add(`\n\n${content}\n\n`);
        } else {
            add(out);
        }
    };
    const text = (raw) => {
        if (!raw || inside(...DROP_TAGS)) return;
        raw = raw.replace(/[\ue000-\ue002]/g, '');
        add(decodeEntities(inside('pre') ? raw : raw.replace(/\s+/g, ' ')));
    };

    let last = 0;
    const tags = new RegExp(TAG);
    for (let match; (match = tags.exec(html));) {
        text(html.slice(last, match.index));
        last = match.index + match[0].length;
        const name = match[2]?.toLowerCase();
        if (!name) continue;
        const attrs = match[3];
        if (!match[1]) {
            if (name === 'br') { if (!inside(...DROP_TAGS)) add('\n'); continue; }
            if (name === 'hr') { add('\n\n---\n\n'); continue; }
            if (name === 'img') {
                const src = attribute(attrs, 'src');
                const alt = oneLine(attribute(attrs, 'alt'));
                add(/^https?:/i.test(src) ? `![${alt}](${src.replace(/[\s()]/g, encodeURIComponent)})` : alt);
                continue;
            }
            if (VOID_TAGS.has(name)) continue;
            if (name === 'script' || name === 'style') {
                // Raw text: a "<" in it is no tag.
                const end = html.slice(last).search(new RegExp(`</${name}`, 'i'));
                last = tags.lastIndex = end < 0 ? html.length : last + end;
                continue;
            }
            while (stack.length > 1 && IMPLIED_END[name]?.includes(top().tag)) close();
            stack.push({ tag: name, attrs, out: '', block: BLOCK_TAGS.has(name), rows: [], cells: [] });
        } else {
            const index = stack.findLastIndex((frame) => frame.tag === name);
            if (index > 0) while (stack.length > index) close();
        }
    }
    text(html.slice(last));
    while (stack.length > 1) close();
    return stack[0].out
        .replace(/[ \t]+$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        // In a list or quote every line needs the same prefix.
        .replace(/^(.*?)\ue000(\d+)\ue001/gm, (all, prefix, i) =>
            prefix + kept[i].replace(/\n/g, `\n${prefix.replace(/(- |\d+\. )/g, (m) => ' '.repeat(m.length))}`));
}

const TEMPLATE_CODE = /<\?php|<%|\{\{|\{%|className=|=\{/;

function htmlPieces(text) {
    let first = -1;
    let last = -1;
    const opened = new Set();
    let closed = false;
    for (const match of text.matchAll(TAG)) {
        const name = match[2]?.toLowerCase();
        const known = name ? isKnownTag(name) : /^<!doctype/i.test(match[0]);
        if (!known) continue;
        if (first < 0) {
            // A tag in a string literal is code.
            if (/["'`(=]/.test(text[match.index - 1] || '')) return text;
            first = match.index;
        }
        last = match.index + match[0].length;
        if (!match[1]) opened.add(name);
        else closed ||= opened.has(name);
    }
    if (!closed || TEMPLATE_CODE.test(text)) return text;
    const outside = `${text.slice(0, first)}\n${text.slice(last)}`;
    if (outside.split('\n').some(isStrongCode)) return text;
    const markdown = htmlToMarkdown(text.slice(first, last));
    // One formatted phrase in a sentence stays in the sentence.
    const inline = !markdown.includes('\n') && !/^(#|- |\d+\. |> |\|)/.test(markdown);
    return [open(text.slice(0, first)), inline ? done(markdown) : block(markdown), open(text.slice(last))];
}

// --- code -----------------------------------------------------------
const PROSE_LINE = /^\s*([-*•>] |\d+[.)] )/;
const STRONG_CODE = [
    /[;{]\s*$/, /^\s*[}\])]+[;,)]*\s*$/, /^\s*\}\s*(else|catch|finally|while)\b/,
    /^\s*(async\s+)?(def|class)\s+\w+.*:\s*$/, /^\s*(if|elif|while)\b.*[=<>().[\]!].*:\s*$/, /^\s*(else|try|finally):\s*$/,
    /^\s*(for .+ in .+|except\b.*|with .+ as .+):\s*$/,
    /^\s*(import [\w.{}*, ]+( from ['"].*)?|from [\w.]+ import .+)\s*$/, /^\s*@\w[\w.]*(\(.*\))?\s*$/,
    /^\s*(export\s+)?(const|let|var|function|interface|type|enum)\s+[\w${[].*[={(]/, /=>\s*[\w({[]/,
    /^\s*(public|private|protected|static|final|abstract)\s+\w/, /^\s*(func|fn|pub fn|impl|package|use)\s+\w.*[({;]/,
    /^\s*#(include|define|ifdef|ifndef|endif|pragma)\b/, /^#!\//, /^\s*<\?(php|xml)\b/, /^\s*(\/\/|\/\*|\*\/)/,
    /^\s*[\w$.[\]'"]+\s*([+\-*/%|&]?=)\s*[^\s=]/, /^\s*(return|throw|raise|yield|await)\b.*[();'"\d]\s*$/,
    /^\s*[\w$.]+\([^)]*\)\s*$/, /^\s*[\w$.]+\(.*\)[;:]?\s*$/, /^\s*<\/?[A-Za-z][^>]*>\s*$/,
    /^\s*(SELECT\b.+\bFROM|INSERT INTO|UPDATE \S+ SET|DELETE FROM|CREATE (TABLE|INDEX|VIEW)|ALTER TABLE)\b/,
    /^\s*at .+[:(].*\d+\)?\s*$/, /^\s*File ".+", line \d+/, /^Traceback \(most recent call last\)/,
    /^\s*(\$|PS [^>]*>) \w/, /^\w*(Error|Exception)\b.*: /,
];
// One line is enough for these.
const SOLO_CODE = [
    /^\s*(SELECT\b.+\bFROM\b.+|INSERT INTO\b.+|UPDATE \S+ SET .+|DELETE FROM .+);\s*$/,
    /^\s*(\$ )?curl\s.*(https?:\/\/|\s-[A-Za-z-])/,
    /^\s*(\$ )?(sudo|git|npm|npx|pip3?|docker|kubectl|apt|apt-get|python3?) [a-z-]+ .*(^| )--?[a-z]/,
];

function isStrongCode(line) {
    line = line.slice(0, 1000); // minified files have very long lines
    if (!line.trim() || PROSE_LINE.test(line)) return false;
    return SOLO_CODE.some((re) => re.test(line)) || STRONG_CODE.some((re) => re.test(line));
}

export function guessLanguage(code) {
    const rules = [
        ['diff', /^(diff --git |@@ -\d)/m], ['php', /<\?php/], ['xml', /^\s*<\?xml/],
        ['text', /^Traceback \(most recent|^\s+at .+[:(].*\d+\)?$/m],
        ['tsx', /\bclassName=|=>\s*<|return\s*\(?\s*<[A-Za-z]/],
        ['bash', /^\s*(#!.*\b(ba|z)?sh\b|\$ |curl |sudo |git |npm |npx |pip3? |docker |kubectl |apt |apt-get |echo |export \w+=)/m],
        ['python', /^\s*(async )?def \w+\(.*:\s*$|^\s*(elif .*|else|try):\s*$|^\s*from [\w.]+ import |^\s*import \w[\w., ]*$|^#!.*python|^\s*for .+ in .+:\s*$|^\s*print\(/m],
        ['cpp', /^\s*#include\s*<\w+>|\bstd::/m], ['c', /^\s*#(include|define)\b/m],
        ['go', /^package \w+$|^func .*\{$|:=/m], ['rust', /\bfn \w+.*\{|\blet mut\b|^use \w+::/m],
        ['csharp', /^\s*using [\w.]+;|\bnamespace [\w.]+/m],
        ['java', /^\s*import java|\bpublic (static|class|void|final)\b|System\.out/m],
        ['typescript', /^\s*(export )?(interface|type|enum) \w+|\b(const|let) \w+: |\): \w+(<.*>)? \{/m],
        ['javascript', /\b(const|let|var) [\w{[$]|=>|\bfunction\b|console\.|require\(/],
        ['sql', /^\s*(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER)\b/m],
        ['css', /^\s*[.#@]?[\w-][^;{}]*\{\s*$[\s\S]*^\s*[\w-]+:\s*[^;]+;/m],
        ['html', /^\s*<[a-z][^>]*>/m],
    ];
    return rules.find(([, re]) => re.test(code))?.[0] || '';
}

function codePieces(text) {
    const lines = text.split('\n');
    const pieces = [];
    let prose = [];
    for (let i = 0; i < lines.length;) {
        const isDiff = /^(diff --git |--- \S)/.test(lines[i]) && lines.slice(i, i + 8).some((line) => /^@@ -\d/.test(line));
        if (!isDiff && !isStrongCode(lines[i])) { prose.push(lines[i++]); continue; }
        let end = i + 1; // after the last code line
        let strong = 1;
        for (let j = i + 1; j < lines.length; j++) {
            const line = lines[j];
            if (!line.trim()) continue;
            if (isDiff ? /^([-+ @\\]|diff |index |new |deleted |similarity |rename )/.test(line) : isStrongCode(line)) {
                strong++;
            } else if (!/^(\s{2,}|\t)\S/.test(line) && !(/^\s*#/.test(line) && /\S/.test(lines[j - 1]))) {
                break; // neither indented nor a comment
            }
            end = j + 1;
        }
        const code = lines.slice(i, end);
        const used = code.filter((line) => line.trim()).length;
        if (isDiff || (strong >= 2 && strong / used >= 0.3) || SOLO_CODE.some((re) => re.test(code[0]))) {
            const source = code.join('\n');
            pieces.push(open(prose.join('\n')), block(fence(source, guessLanguage(source))));
            prose = lines[end] === undefined ? [] : [''];
        } else {
            prose.push(...code);
        }
        i = end;
    }
    if (!pieces.length) return text;
    return [...pieces, open(prose.join('\n'))];
}

// --- encoded words --------------------------------------------------
function base64ToText(value) {
    value = value.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
    if (value.length % 4 === 1) return null;
    let text;
    try {
        text = utf8([...atob(value)].map((c) => c.charCodeAt(0)));
    } catch (e) {
        return null;
    }
    // Control characters: it was binary data or no Base64 at all.
    if (!text || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufffd]/.test(text)) return null;
    return text;
}

export function decodeBase64(value) {
    value = value.replace(/\s+/g, '');
    if (!/[a-z]/.test(value) || !/[A-Z]/.test(value)) return null;
    const text = base64ToText(value);
    if (value.length < 24) {
        // Short values could be ordinary words or names: they must be complete
        // Base64 and give plain text.
        if (value.length % 4 || !text || !/^[\p{Script=Latin}\d\s.,:;!?'"(){}[\]<>/=_@&#%+*|\\-]+$/u.test(text)) return null;
        if (!value.endsWith('=') && /[{}[\]<>|\\]/.test(text)) return null; // "Installments"
        if (btoa(String.fromCharCode(...new TextEncoder().encode(text))) !== value) return null;
    }
    // A long word decodes to rare characters, encoded text to common ones.
    if (!text || (text.match(/[\p{L}\p{N}\p{Zs}\n\t.,:;!?'"(){}[\]<>/=_@&#%+*|\\-]/gu) || []).length / [...text].length < 0.9) return null;
    const scripts = ['Latin', 'Cyrillic', 'Greek', 'Han', 'Arabic', 'Hebrew', 'Hangul', 'Devanagari', 'Thai']
        .filter((script) => new RegExp(`\\p{Script=${script}}`, 'u').test(text));
    return scripts.length > 2 ? null : text;
}

export function decodeJwt(token) {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
        const [header, payload] = parts.slice(0, 2).map((part) => JSON.parse(base64ToText(part)));
        if (!header?.alg || !payload || typeof payload !== 'object') return null;
        return prettyJson(`{"header":${base64ToText(parts[0])},"payload":${base64ToText(parts[1])}}`);
    } catch (e) {
        return null;
    }
}

const JWT = /(?<![\w.-])(?:Bearer\s+)?(eyJ[\w-]+\.[\w-]+\.[\w-]*)(?![\w.-])/g;
const DATA_URI = /data:(?:text\/[\w.+-]+|application\/json)(?:;charset=[\w-]+)?;base64,([A-Za-z0-9+/_-]+={0,2})/g;
const BASE64 = /(?<![\w+/=.-])((?:[A-Za-z0-9+/]{60,76}\n)+[A-Za-z0-9+/]+={0,2}|[A-Za-z0-9+/_-]{6,}={1,2}|[A-Za-z0-9+/_-]{12,})(?![\w+/=-]|\.\w)/g;

function decodeUrlWord(word) {
    if (!word.includes('%') || word.includes('://') || (word.match(/%[0-9a-f]{2}/gi) || []).length < 2) return word;
    try { return decodeURIComponent(word); } catch (e) { return word; }
}

function decodeEscapes(text) {
    let out = text.replace(/(?:\\u[0-9a-fA-F]{4})+/g, (run) => {
        const value = JSON.parse(`"${run}"`);
        return /[\u0000-\u0008\u000b-\u001f]|\p{Cs}/u.test(value) ? run : value;
    });
    // "line 1\nline 2\nline 3" copied from a log; not C:\new\notes.
    if (!text.trim().includes('\n') && (text.match(/\\n/g) || []).length >= 2 && !/[A-Za-z]:\\|\\\\/.test(text)) {
        out = out.replace(/\\r?\\n|\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"');
    }
    return out;
}

// --- tables and links -----------------------------------------------
function markdownTable(rows) {
    const width = Math.max(...rows.map((row) => row.length));
    const line = (row) => `| ${Array.from({ length: width }, (_, i) => (row[i] || '').trim().replace(/\|/g, '\\|')).join(' | ')} |`;
    return [line(rows[0]), `|${' --- |'.repeat(width)}`, ...rows.slice(1).map(line)].join('\n');
}

function tablePieces(text) {
    const pieces = [];
    let from = 0;
    for (const match of text.matchAll(/(?:^[^\n\t]*\t[^\n]*(?:\n|$)){2,}/gm)) {
        const rows = match[0].replace(/\n$/, '').split('\n').map((row) => row.split('\t'));
        // Indented text has tabs too, but no equal cells.
        if (rows.some((row) => row.length !== rows[0].length) || rows.every((row) => !row[0].trim())) continue;
        pieces.push(open(text.slice(from, match.index)), block(markdownTable(rows)));
        from = match.index + match[0].length;
    }
    return pieces.length ? [...pieces, open(text.slice(from))] : text;
}

const LINK = /https?:\/\/[^\s<>"'`|]+/g;
const TRACKING = /^(utm_\w+|fbclid|gclid|dclid|msclkid|mc_eid|igshid|yclid|_hsenc|_hsmi)=/i;

function cleanLink(url) {
    return url.replace(/\?([^#]*)/, (all, query) => {
        const params = query.split('&');
        const kept = params.filter((param) => !TRACKING.test(param));
        if (kept.length === params.length) return all;
        return kept.length ? `?${kept.join('&')}` : '';
    });
}

export function findLinks(text) {
    const links = [];
    for (let [url] of text.matchAll(LINK)) {
        url = url.replace(/[.,;:!?*\]]+$/, '');
        while (url.endsWith(')') && url.split(')').length > url.split('(').length) url = url.slice(0, -1);
        if (/\.(png|jpe?g|gif|webp|svg|avif|ico|mp[34]|m4a|wav|ogg|webm|mov|zip|exe|gz)([?#]|$)/i.test(url)) continue;
        if (!links.includes(url)) links.push(url);
    }
    return links;
}

// --- pipeline -------------------------------------------------------
// open: still plain text, later steps may change it. done: finished, stays
// in its line. block: finished, needs its own lines.
const open = (text) => ({ text, open: true });
const done = (text) => ({ text });
const block = (text) => ({ text, block: true });

function mapOpen(pieces, fn) {
    return pieces.flatMap((piece) => {
        if (!piece.open || !piece.text.trim()) return [piece];
        const result = fn(piece.text);
        return typeof result === 'string' ? [open(result)] : result;
    });
}

const CODE_SPAN = /(`+)(?!`)[^\n]*?[^`\n]\1(?!`)/g;

function outsideCodeSpans(text, fn) {
    let out = '';
    let last = 0;
    for (const match of text.matchAll(CODE_SPAN)) {
        out += fn(text.slice(last, match.index)) + match[0];
        last = match.index + match[0].length;
    }
    return out + fn(text.slice(last));
}

// Replace matches outside of `code` by finished pieces; fn → piece or null.
function replaceWords(text, pattern, fn) {
    const spans = [...text.matchAll(CODE_SPAN)].map((m) => [m.index, m.index + m[0].length]);
    const pieces = [];
    let last = 0;
    for (const match of text.matchAll(pattern)) {
        if (spans.some(([from, to]) => match.index < to && match.index + match[0].length > from)) continue;
        const piece = fn(match);
        if (!piece) continue;
        pieces.push(open(text.slice(last, match.index)), piece);
        last = match.index + match[0].length;
    }
    return pieces.length ? [...pieces, open(text.slice(last))] : text;
}

function joinPieces(pieces) {
    let out = '';
    let afterBlock = false;
    for (const piece of pieces) {
        if (!piece.text) continue;
        if ((piece.block && out.trim() && !out.endsWith('\n')) || (afterBlock && !piece.text.startsWith('\n'))) {
            out = `${out.replace(/[ \t]+$/, '')}\n`;
        }
        out += piece.text;
        afterBlock = !!piece.block;
    }
    return out;
}

/** Returns {text, applied, links}: the new text, the ids of the transforms
 *  that changed something, and the links in the user's own text. */
export function magicText(input, options = {}, depth = 0) {
    const applied = new Set();
    const on = (id) => options[id] !== false;
    const result = { text: input, applied, links: [] };
    if (!input.trim() || input.length > MAX_INPUT) return result;
    // Only a link: chat already loads that page as an attachment.
    if (!depth && /^\s*https?:\/\/\S+\s*$/.test(input)) return result;

    const again = (text) => {
        if (depth >= MAX_DEPTH) return text;
        const inner = magicText(text, options, depth + 1);
        inner.applied.forEach((id) => applied.add(id));
        return inner.text;
    };
    const finished = (text) => (text.includes('\n') ? block(text) : done(text));
    const parts = splitFences(input).map((part) => (part.open ? open(part.text) : { text: part.text }));
    let pieces = parts;
    const step = (id, fn) => {
        if (!on(id)) return;
        pieces = mapOpen(pieces, (text) => {
            const changed = fn(text);
            if (changed !== text) applied.add(id);
            return changed;
        });
    };
    // Decoded text can contain anything again: JSON, HTML, code, …
    const decode = (id, fn) => step(id, (text) => {
        const decoded = outsideCodeSpans(text, fn);
        if (decoded === text) return text;
        const next = again(decoded);
        return next === decoded ? decoded : [{ text: next }];
    });

    step('encoding', fixEncoding);
    step('json', jsonPieces);
    step('html', htmlPieces);
    step('code', codePieces);
    // A single &amp; or %20 is often what the question is about.
    decode('entities', (text) => ((text.match(ENTITY) || []).length >= 2 ? decodeEntities(text) : text));
    decode('escapes', decodeEscapes);
    step('jwt', (text) => replaceWords(text, JWT, (match) => {
        const decoded = decodeJwt(match[1]);
        return decoded && block(`JWT (decoded, signature removed):\n${fence(decoded, 'json')}`);
    }));
    for (const [pattern, toText] of [[DATA_URI, base64ToText], [BASE64, decodeBase64]]) {
        step('base64', (text) => replaceWords(text, pattern, (match) => {
            const decoded = toText(match[1])?.trim();
            return decoded ? finished(again(decoded)) : null;
        }));
    }
    decode('url', (text) => text.replace(/\S+/g, decodeUrlWord));
    step('table', tablePieces);
    step('tracking', (text) => outsideCodeSpans(text, (part) => part.replace(LINK, cleanLink)));

    if (applied.size) result.text = joinPieces(pieces);
    for (const piece of pieces) {
        if (piece.open) outsideCodeSpans(piece.text, (part) => { result.links.push(...findLinks(part)); return part; });
    }
    result.links = [...new Set(result.links)];
    return result;
}

export function pageBlock(url, markdown) {
    return `Content of ${url} (loaded page, not written by me):\n${fence(markdown, 'markdown')}`;
}

// ------------------------------------------------------------------
// Addon
// ------------------------------------------------------------------
let options = {};
let undoText = null;
const els = {};

function loadOptions() {
    try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
        options = saved && typeof saved === 'object' ? saved : {};
    } catch (e) {
        options = {};
    }
}

function saveOptions() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(options)); } catch (e) { /* storage unavailable */ }
}

async function fetchPage(url) {
    const response = await fetch(`${window.framework?.backendUrl || ''}/backend-api/v2/webmcp/tools`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            method: 'tools/call',
            params: { name: 'mark_it_down', arguments: { url, max_content_length: MAX_PAGE } },
        }),
        signal: AbortSignal.timeout(LINK_TIMEOUT),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { result, error } = await response.json();
    if (!result?.markdown_content) throw new Error(result?.error || error?.message || 'No content');
    return result.markdown_content;
}

/** Called by handle_ask (addon-ask.js) with the text of the composer. */
async function transformUserInput(input) {
    const { text, applied, links } = magicText(input, options);
    const notes = [...applied].map((id) => TRANSFORMS[id].split(' (')[0]);
    let output = text;
    if (options.links !== false && links.length) {
        const urls = links.slice(0, MAX_LINKS);
        const pages = await Promise.allSettled(urls.map(fetchPage));
        pages.forEach((page, i) => {
            if (page.status === 'fulfilled') {
                output = `${output.trimEnd()}\n\n${pageBlock(urls[i], page.value)}`;
                notes.push(`Loaded ${urls[i]}`);
            } else {
                console.warn('[magic-input] page not loaded', urls[i], page.reason);
                notes.push(`Could not load ${urls[i]}`);
            }
        });
    }
    if (notes.length) window.ChatAddonHost?.notify?.(`Magic Input: ${notes.join(' · ')}`, 'info', 4000);
    return output;
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

function setComposer(value) {
    const input = document.getElementById('userInput');
    if (!input) return;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
}

function button(label, onClick) {
    const node = el('button', null, label);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
}

function buildPanel() {
    if (els.panel) return;
    const style = el('style', null, `
#magic-input-panel{position:fixed;inset:auto 16px 16px auto;width:min(430px,calc(100vw - 24px));max-height:min(84vh,780px);overflow:auto;box-sizing:border-box;z-index:9500;background:var(--colour-1,#171717);color:var(--colour-3,#eee);border:1px solid var(--blur-border,#333);border-radius:18px;box-shadow:0 18px 60px rgba(0,0,0,.45);padding:18px;display:none;font:inherit}
#magic-input-panel.open{display:block}
#magic-input-panel h2{margin:0;font-size:18px}
#magic-input-panel .mi-head,#magic-input-panel .mi-row{display:flex;align-items:center;gap:10px}
#magic-input-panel .mi-head button{margin-left:auto}
#magic-input-panel label{display:flex;gap:10px;align-items:flex-start;padding:6px 0;font-size:14px;cursor:pointer}
#magic-input-panel button{border:1px solid var(--blur-border,#333);background:rgba(127,127,127,.12);color:inherit;border-radius:999px;padding:7px 13px;cursor:pointer;font:inherit}
#magic-input-panel .mi-note{font-size:12px;opacity:.7}
@media (max-width:560px){#magic-input-panel{inset:auto 8px 8px 8px;width:auto}}`);
    style.id = 'magic-input-css';
    document.head.append(style);

    const panel = el('section');
    panel.id = 'magic-input-panel';
    panel.setAttribute('aria-label', 'Magic Input');
    const head = el('div', 'mi-head');
    const close = button('✕', () => togglePanel(false));
    close.setAttribute('aria-label', 'Close Magic Input');
    head.append(el('h2', null, 'Magic Input'), close);
    panel.append(head, el('p', 'mi-note',
        'Runs when you send a message. Text in ``` fences and `code` is never changed.'));
    for (const [id, label] of Object.entries(TRANSFORMS)) {
        const row = el('label');
        const box = el('input');
        box.type = 'checkbox';
        box.checked = options[id] !== false;
        box.addEventListener('change', () => { options[id] = box.checked; saveOptions(); });
        row.append(box, el('span', null, decodeEntities(label)));
        panel.append(row);
    }
    const row = el('div', 'mi-row');
    row.append(
        button('Apply to draft now', () => {
            const current = document.getElementById('userInput')?.value || '';
            const { text, applied } = magicText(current, options);
            if (!applied.size) { els.status.textContent = 'Nothing to change in the draft.'; return; }
            undoText = current;
            setComposer(text);
            els.status.textContent = `Applied: ${[...applied].join(', ')}.`;
        }),
        button('Undo', () => {
            if (undoText === null) { els.status.textContent = 'Nothing to undo.'; return; }
            setComposer(undoText);
            undoText = null;
            els.status.textContent = 'Draft restored.';
        }),
    );
    els.status = el('p', 'mi-note');
    els.status.setAttribute('role', 'status');
    panel.append(row, els.status);
    document.body.append(panel);
    els.panel = panel;
}

function togglePanel(force) {
    buildPanel();
    els.panel.classList.toggle('open', force);
}

function load() {
    loadOptions();
    window.transformUserInput = transformUserInput;
    window.ChatAddonHost?.sidebar?.register?.({
        id: 'magic-input-btn',
        title: 'Magic Input',
        label: 'Magic Input',
        ariaLabel: 'Open Magic Input settings',
        icon: 'fa-solid fa-wand-magic-sparkles',
        order: 95,
        onClick: () => togglePanel(),
    });
}

function unload() {
    delete window.transformUserInput;
    window.ChatAddonHost?.sidebar?.unregister?.('magic-input-btn');
    document.getElementById('magic-input-panel')?.remove();
    document.getElementById('magic-input-css')?.remove();
    undoText = null;
    for (const key of Object.keys(els)) delete els[key];
}

if (typeof window !== 'undefined' && window.ChatAddons) {
    window.ChatAddons.register({
        id: MAGIC_INPUT_ID,
        name: 'Magic Input',
        version: '1.0.0',
        description: 'Cleans up your message when you send it: decodes Base64, URLs, entities and JWTs, formats JSON, fences code, converts HTML to Markdown, repairs encodings and loads linked pages. Fenced text stays as it is.',
        author: 'g4f',
        builtin: true,
        defaultEnabled: false,
        permissions: ['ui:sidebar', 'ui:notify', 'storage:local', 'dom:write', 'net:fetch'],
        load,
        unload,
    });
}

export default {};
