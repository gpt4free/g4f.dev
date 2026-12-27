/* ================================================================== *
 * Addon: Stream Renderer
 *
 * Shows a message while it is being streamed without rendering all of it
 * again for every new token.
 *
 * Markdown is split where nothing that follows can change how the text before
 * looks: at blank lines outside of code, lists, math and <details>. Finished
 * blocks are rendered and highlighted once and then left alone. Only the last,
 * unfinished block is rendered again, and only as often as the device manages:
 * a slow phone gets fewer updates instead of a frozen page.
 * ================================================================== */

const LIST_ITEM = /^\s*([-*+]|\d{1,9}[.)])\s/;
const FENCE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const CONTAINER_TAG = /<(\/?)(details|think|thought|table|div)\b[^>]*>/gi;

/**
 * Finds the end of the finished blocks in a growing text. Only complete lines
 * are looked at, each of them once.
 */
function createBlockScanner() {
    let position = 0;      // start of the first line not looked at yet
    let boundary = 0;      // everything before this is finished
    let fence = null;      // the open code fence: { marker, start }
    let inMath = false;
    let depth = 0;         // open container tags
    let inList = false;
    let afterBlank = false;

    function line(text, start, end) {
        const content = text.slice(start, end);
        if (fence) {
            const close = content.trim();
            if (close.length >= fence.marker.length && close === fence.marker[0].repeat(close.length)) {
                const topLevel = !fence.indented;
                fence = null;
                if (topLevel && !depth) boundary = end + 1;
            }
            return;
        }
        if (!content.trim()) {
            afterBlank = true;
            return;
        }
        const indented = /^(\s{2,}|\t)/.test(content);
        const item = LIST_ITEM.test(content);
        if (!inMath && !depth && (afterBlank && !(inList && (item || indented)))) {
            boundary = start;
            inList = false;
        }
        afterBlank = false;
        inList = inList || item;
        const open = content.match(FENCE);
        // `` ```js `` opens a block, "```x``` y" is inline code.
        if (open && !(open[2][0] === "`" && open[3].includes("`"))) {
            const nested = inList && indented;
            if (!nested && !depth && !inMath) {
                boundary = start;
                inList = false;
            }
            fence = { marker: open[2], indented: nested, start };
            return;
        }
        if ((content.match(/\$\$/g) || []).length % 2) inMath = !inMath;
        else if (!inMath && /^\s*\\\[\s*$/.test(content)) inMath = true;
        else if (inMath && /\\\]\s*$/.test(content)) inMath = false;
        for (const tag of content.matchAll(CONTAINER_TAG)) depth = Math.max(0, depth + (tag[1] ? -1 : 1));
    }

    return {
        scan(text) {
            for (let end; (end = text.indexOf("\n", position)) !== -1; position = end + 1) line(text, position, end);
            return boundary;
        },
        /** Start of the open code block, if it is all that is left. */
        openFence: () => (fence && fence.start === boundary ? fence : null),
    };
}

/**
 * @param {Element} container  receives the message
 * @param {object} options
 *   render(markdown) -> html
 *   enhance(element)   runs once per finished block (highlighting, math)
 *   plain() -> bool    show the text as it is instead of rendering it
 *   afterRender()      runs after the page changed (scrolling)
 */
function createStreamRenderer(container, { render, enhance, plain, afterRender } = {}) {
    let text = "";
    let stable = "";       // the part shown as finished blocks
    let scanner, tail, code, codeLength;
    let frame = 0, cost = 0, last = -Infinity;
    let dirty = false;

    function reset() {
        stable = "";
        scanner = createBlockScanner();
        code = null;
        tail = document.createElement("div");
        tail.className = "stream-tail";
        tail.style.display = "contents";
        container.replaceChildren(tail);
    }

    /** Code can be long, so an open code block only gets the new characters. */
    function showCode(fence) {
        const bodyStart = text.indexOf("\n", fence.start) + 1;
        if (!code) {
            tail.innerHTML = render(text.slice(fence.start, bodyStart));
            const element = tail.querySelector("pre code") || tail.querySelector("pre");
            if (!element) return false;
            element.textContent = "";
            code = element.appendChild(document.createTextNode(""));
            codeLength = 0;
        }
        // Hold back what may become the closing fence.
        let end = text.length;
        const lineStart = text.lastIndexOf("\n") + 1;
        if (lineStart >= bodyStart && /^\s*[`~]*$/.test(text.slice(lineStart))) end = Math.max(bodyStart, lineStart - 1);
        const body = text.slice(bodyStart + codeLength, end);
        if (body) code.appendData(body);
        codeLength += body.length;
        return true;
    }

    function paint() {
        // Other code may have replaced the content, and a retry starts over.
        if (!tail || tail.parentNode !== container || !text.startsWith(stable)) reset();
        dirty = false;
        if (plain?.()) {
            if (!code) {
                const pre = document.createElement("pre");
                code = pre.appendChild(document.createTextNode(""));
                tail.replaceChildren(pre);
            }
            code.appendData(text.slice(code.length));
            return;
        }
        const boundary = scanner.scan(text);
        if (boundary > stable.length) {
            const block = document.createElement("div");
            block.className = "stream-block";
            block.style.display = "contents";
            block.innerHTML = render(text.slice(stable.length, boundary));
            tail.before(block);
            tail.replaceChildren();
            code = null;
            stable = text.slice(0, boundary);
            enhance?.(block);
        }
        const fence = scanner.openFence();
        if (fence && showCode(fence)) return;
        code = null;
        tail.innerHTML = render(text.slice(stable.length));
    }

    function run() {
        const start = performance.now();
        paint();
        afterRender?.();
        last = performance.now();
        // A moving average, so that one slow frame does not cause a pause.
        cost = cost ? cost * 0.7 + (last - start) * 0.3 : last - start;
    }

    function tick() {
        frame = 0;
        if (!dirty || !container.isConnected) return;
        // Spend at most a fifth of the time on rendering.
        if (performance.now() - last < cost * 4) schedule();
        else run();
    }

    function schedule() {
        if (!frame) frame = requestAnimationFrame(tick);
    }

    return {
        /** Show `value`, the complete text so far, with one of the next frames. */
        push(value) {
            if (value === text && !dirty) return;
            text = value;
            dirty = true;
            schedule();
        },
        /** Show the latest text now. */
        flush() {
            if (dirty && container.isConnected) run();
        },
        stop() {
            if (frame) cancelAnimationFrame(frame);
            frame = 0;
            dirty = false;
        },
    };
}

export default { createStreamRenderer, createBlockScanner };
