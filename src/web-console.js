import process from 'node:process';
import util from 'node:util';
import express from 'express';

const MAX_ENTRIES = 1500;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024; // 2 MB

/**
 * @typedef {object} LogEntry
 * @property {number} id
 * @property {number} ts
 * @property {'stdout'|'stderr'} stream
 * @property {string} text
 * @property {number} bytes
 */

/** @type {LogEntry[]} */
const logBuffer = [];
let totalBufferedBytes = 0;
const SERVER_BOOT_ID = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
let nextEntryId = Date.now() * 1000;
let captureInstalled = false;

/** @type {Set<import('express').Response>} */
const sseClients = new Set();

/**
 * Appends a captured chunk to the bounded ring buffer and broadcasts it to SSE clients.
 * @param {'stdout'|'stderr'} stream Stream name
 * @param {string} text Decoded UTF-8 chunk
 */
function pushChunk(stream, text) {
    if (!text) {
        return;
    }

    const byteLen = Buffer.byteLength(text, 'utf8');
    const entry = {
        id: nextEntryId++,
        ts: Date.now(),
        stream,
        text,
        bytes: byteLen,
    };

    logBuffer.push(entry);
    totalBufferedBytes += byteLen;

    while (logBuffer.length > MAX_ENTRIES || totalBufferedBytes > MAX_TOTAL_BYTES) {
        const dropped = logBuffer.shift();
        if (!dropped) break;
        totalBufferedBytes -= dropped.bytes;
    }

    if (sseClients.size > 0) {
        const frame = `event: log\ndata: ${JSON.stringify({
            id: entry.id,
            ts: entry.ts,
            stream: entry.stream,
            text: entry.text,
        })}\n\n`;
        for (const client of sseClients) {
            try {
                client.write(frame);
                if (typeof client.flush === 'function') {
                    client.flush();
                }
            } catch {
                sseClients.delete(client);
            }
        }
    }
}

/**
 * Wraps `process.stdout.write` and `process.stderr.write` (idempotent)
 * and enables ANSI colors in `util.inspect` even under non-TTY (e.g. systemd).
 */
export function installWebConsoleCapture() {
    util.inspect.defaultOptions.colors = true;
    if (captureInstalled) {
        return;
    }
    captureInstalled = true;

    for (const streamName of /** @type {const} */ (['stdout', 'stderr'])) {
        const target = process[streamName];
        const origWrite = target.write.bind(target);

        target.write = function wrappedWrite(chunk, encoding, callback) {
            try {
                let text;
                if (typeof chunk === 'string') {
                    text = chunk;
                } else if (Buffer.isBuffer(chunk) || ArrayBuffer.isView(chunk)) {
                    const enc = (typeof encoding === 'string' && Buffer.isEncoding(encoding)) ? encoding : 'utf8';
                    text = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString(enc);
                } else if (chunk !== undefined && chunk !== null) {
                    text = String(chunk);
                }
                if (text) {
                    pushChunk(streamName, text);
                }
            } catch {
                // Never break stdout/stderr writes if capture throws
            }

            return origWrite(chunk, encoding, callback);
        };
    }
}

const CONSOLE_HTML = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>SillyTavern 在线控制台</title>
<style>
:root {
    --bg: #0c0c0c;
    --panel: #161616;
    --border: #2c2c2c;
    --fg: #cccccc;
    --muted: #808080;
    --accent: #3b78ff;
    --ok: #16c60c;
    --warn: #f9f1a5;
    --err: #e74856;
}
* { box-sizing: border-box; }
html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: var(--bg);
    color: var(--fg);
    font-family: "Cascadia Mono", "Consolas", "JetBrains Mono", "Microsoft YaHei UI", monospace;
    overflow: hidden;
    display: flex;
    flex-direction: column;
}
.toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
    font-size: 13px;
    user-select: none;
}
.brand {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 600;
    color: #f2f2f2;
    margin-right: 4px;
}
.badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 12px;
    border: 1px solid var(--border);
    background: #101010;
}
.dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--warn);
}
.badge.connected .dot { background: var(--ok); }
.badge.disconnected .dot { background: var(--err); }
.search-box {
    flex: 1 1 200px;
    max-width: 340px;
    background: #0c0c0c;
    color: #f2f2f2;
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 4px 8px;
    font-family: inherit;
    font-size: 12px;
    outline: none;
}
.search-box:focus { border-color: var(--accent); }
.btn {
    background: #202020;
    color: #e5e5e5;
    border: 1px solid #353535;
    border-radius: 4px;
    padding: 4px 10px;
    font-family: inherit;
    font-size: 12px;
    cursor: pointer;
    transition: background 0.12s, border-color 0.12s;
}
.btn:hover { background: #2a2a2a; border-color: #4a4a4a; }
.btn.active {
    background: #193153;
    border-color: var(--accent);
    color: #ffffff;
}
.btn.danger:hover {
    background: #42181c;
    border-color: var(--err);
}
.spacer { flex: 1; }
.meta-count {
    font-size: 12px;
    color: var(--muted);
}
#terminal {
    flex: 1;
    overflow-y: auto;
    overflow-x: auto;
    padding: 10px 14px 20px;
    font-size: 13.5px;
    line-height: 1.42;
    tab-size: 4;
}
.log-line {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    min-height: 1.42em;
}
body.nowrap .log-line {
    white-space: pre;
    overflow-wrap: normal;
}
.log-line.stderr-line {
    background: rgba(197, 15, 31, 0.08);
}
.log-line.hidden {
    display: none;
}
.ts {
    color: #6b6b6b;
    margin-right: 8px;
    user-select: none;
}
body:not(.show-ts) .ts {
    display: none;
}
#jumpBottom {
    position: fixed;
    right: 22px;
    bottom: 20px;
    z-index: 20;
    display: none;
    background: #1d3557;
    color: #ffffff;
    border: 1px solid var(--accent);
    border-radius: 999px;
    padding: 6px 14px;
    font-size: 12px;
    font-family: inherit;
    cursor: pointer;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.55);
}
#jumpBottom.visible { display: inline-flex; align-items: center; gap: 6px; }
</style>
</head>
<body class="wrap">
<div class="toolbar">
    <div class="brand">
        <span>SillyTavern 控制台</span>
        <span id="connBadge" class="badge"><span class="dot"></span><span id="connText">连接中</span></span>
    </div>
    <input id="filterInput" class="search-box" type="search" placeholder="过滤关键字（如 Chat Completion / usage / error）" />
    <button id="btnAutoScroll" class="btn active" type="button">自动滚动: 开</button>
    <button id="btnWrap" class="btn active" type="button">自动换行: 开</button>
    <button id="btnTs" class="btn" type="button">时间戳: 关</button>
    <button id="btnCopy" class="btn" type="button">复制全部</button>
    <button id="btnClearLocal" class="btn" type="button">清屏</button>
    <button id="btnClearServer" class="btn danger" type="button">清空服务端缓存</button>
    <span class="spacer"></span>
    <span id="lineCount" class="meta-count">0 行</span>
</div>

<div id="terminal" role="log" aria-live="polite"></div>
<button id="jumpBottom" type="button">↓ 跳至最新</button>

<script>
(() => {
    const MAX_DOM_LINES = 4000;
    const Campbell16 = [
        '#0c0c0c', '#c50f1f', '#13a10e', '#c19c00',
        '#0037da', '#881798', '#3a96dd', '#cccccc',
        '#767676', '#e74856', '#16c60c', '#f9f1a5',
        '#3b78ff', '#b4009e', '#61d6d6', '#f2f2f2',
    ];

    const terminal = document.getElementById('terminal');
    const connBadge = document.getElementById('connBadge');
    const connText = document.getElementById('connText');
    const filterInput = document.getElementById('filterInput');
    const btnAutoScroll = document.getElementById('btnAutoScroll');
    const btnWrap = document.getElementById('btnWrap');
    const btnTs = document.getElementById('btnTs');
    const btnCopy = document.getElementById('btnCopy');
    const btnClearLocal = document.getElementById('btnClearLocal');
    const btnClearServer = document.getElementById('btnClearServer');
    const lineCountEl = document.getElementById('lineCount');
    const jumpBottom = document.getElementById('jumpBottom');

    let lastSeenId = 0;
    let serverBootId = null;
    let autoScroll = true;
    let wrapLines = true;
    let showTimestamps = false;
    let filterKeyword = '';
    let ansiEscCarry = '';
    let currentLineEl = null;
    let currentLinePlain = '';
    let currentLineStream = 'stdout';
    let scrollScheduled = false;

    const ansiState = {
        fg: null,
        bg: null,
        bold: false,
        dim: false,
        italic: false,
        underline: false,
    };

    function resetAnsi() {
        ansiState.fg = null;
        ansiState.bg = null;
        ansiState.bold = false;
        ansiState.dim = false;
        ansiState.italic = false;
        ansiState.underline = false;
    }

    function xterm256ToCss(n) {
        if (n < 0 || n > 255) return null;
        if (n < 16) return Campbell16[n];
        if (n < 232) {
            const c = n - 16;
            const steps = [0, 95, 135, 175, 215, 255];
            const r = steps[Math.floor(c / 36)];
            const g = steps[Math.floor((c % 36) / 6)];
            const b = steps[c % 6];
            return 'rgb(' + r + ',' + g + ',' + b + ')';
        }
        const gray = 8 + (n - 232) * 10;
        return 'rgb(' + gray + ',' + gray + ',' + gray + ')';
    }

    function applySgrParams(paramStr) {
        if (paramStr === '') {
            resetAnsi();
            return;
        }
        const codes = paramStr.split(';').map((x) => (x === '' ? 0 : Number.parseInt(x, 10)));
        for (let i = 0; i < codes.length; i++) {
            const code = codes[i];
            if (Number.isNaN(code)) continue;
            if (code === 0) resetAnsi();
            else if (code === 1) ansiState.bold = true;
            else if (code === 2) ansiState.dim = true;
            else if (code === 3) ansiState.italic = true;
            else if (code === 4) ansiState.underline = true;
            else if (code === 22) { ansiState.bold = false; ansiState.dim = false; }
            else if (code === 23) ansiState.italic = false;
            else if (code === 24) ansiState.underline = false;
            else if (code >= 30 && code <= 37) ansiState.fg = Campbell16[code - 30];
            else if (code === 39) ansiState.fg = null;
            else if (code >= 40 && code <= 47) ansiState.bg = Campbell16[code - 40];
            else if (code === 49) ansiState.bg = null;
            else if (code >= 90 && code <= 97) ansiState.fg = Campbell16[8 + (code - 90)];
            else if (code >= 100 && code <= 107) ansiState.bg = Campbell16[8 + (code - 100)];
            else if (code === 38 || code === 48) {
                const isFg = code === 38;
                const mode = codes[i + 1];
                if (mode === 5 && i + 2 < codes.length) {
                    const col = xterm256ToCss(codes[i + 2]);
                    if (isFg) ansiState.fg = col;
                    else ansiState.bg = col;
                    i += 2;
                } else if (mode === 2 && i + 4 < codes.length) {
                    const r = Math.max(0, Math.min(255, codes[i + 2] || 0));
                    const g = Math.max(0, Math.min(255, codes[i + 3] || 0));
                    const b = Math.max(0, Math.min(255, codes[i + 4] || 0));
                    const col = 'rgb(' + r + ',' + g + ',' + b + ')';
                    if (isFg) ansiState.fg = col;
                    else ansiState.bg = col;
                    i += 4;
                }
            }
        }
    }

    function buildSpan(text) {
        const span = document.createElement('span');
        span.textContent = text;
        let styles = '';
        if (ansiState.fg) styles += 'color:' + ansiState.fg + ';';
        if (ansiState.bg) styles += 'background-color:' + ansiState.bg + ';';
        if (ansiState.bold) styles += 'font-weight:700;';
        if (ansiState.dim) styles += 'opacity:0.72;';
        if (ansiState.italic) styles += 'font-style:italic;';
        if (ansiState.underline) styles += 'text-decoration:underline;';
        if (styles) span.setAttribute('style', styles);
        return span;
    }

    function formatTs(ts) {
        const d = new Date(ts);
        const p = (n) => String(n).padStart(2, '0');
        return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    }

    function matchesFilter(plainText) {
        if (!filterKeyword) return true;
        return plainText.toLowerCase().includes(filterKeyword);
    }

    function ensureCurrentLine(ts, stream) {
        if (currentLineEl) return currentLineEl;
        const div = document.createElement('div');
        div.className = 'log-line' + (stream === 'stderr' ? ' stderr-line' : '');
        div.dataset.plain = '';
        const tsEl = document.createElement('span');
        tsEl.className = 'ts';
        tsEl.textContent = '[' + formatTs(ts) + ']';
        div.appendChild(tsEl);
        terminal.appendChild(div);
        currentLineEl = div;
        currentLinePlain = '';
        currentLineStream = stream;

        while (terminal.childElementCount > MAX_DOM_LINES) {
            terminal.removeChild(terminal.firstElementChild);
        }
        return div;
    }

    function finalizeLineFilter(lineEl, plain) {
        lineEl.dataset.plain = plain;
        lineEl.classList.toggle('hidden', !matchesFilter(plain));
    }

    function appendPlainSegment(lineEl, seg) {
        if (!seg) return;
        currentLinePlain += seg;
        lineEl.appendChild(buildSpan(seg));
        finalizeLineFilter(lineEl, currentLinePlain);
    }

    function ingestText(ts, stream, rawText) {
        const normalized = ansiEscCarry + rawText.replace(/\r\n/g, '\n');
        ansiEscCarry = '';

        // Strip OSC sequences cleanly if any, handle incomplete trailing CSI
        const csiRegex = /\x1b\[([0-9;]*)([A-Za-z])/g;
        let idx = 0;
        let match;

        const processPlainWithNewlines = (plain) => {
            if (!plain) return;
            const parts = plain.split('\n');
            for (let i = 0; i < parts.length; i++) {
                const lineEl = ensureCurrentLine(ts, stream);
                if (stream === 'stderr' && currentLineStream !== 'stderr') {
                    lineEl.classList.add('stderr-line');
                    currentLineStream = 'stderr';
                }
                if (parts[i].length > 0) {
                    const cleanSeg = parts[i].replace(/\r/g, '');
                    appendPlainSegment(lineEl, cleanSeg);
                }
                if (i < parts.length - 1) {
                    finalizeLineFilter(lineEl, currentLinePlain);
                    currentLineEl = null;
                    currentLinePlain = '';
                }
            }
        };

        while ((match = csiRegex.exec(normalized)) !== null) {
            if (match.index > idx) {
                processPlainWithNewlines(normalized.slice(idx, match.index));
            }
            if (match[2] === 'm') {
                applySgrParams(match[1]);
            }
            idx = csiRegex.lastIndex;
        }

        const tail = normalized.slice(idx);
        const partialEsc = tail.match(/\x1b(?:\[[0-9;]*)?$/);
        if (partialEsc) {
            processPlainWithNewlines(tail.slice(0, partialEsc.index));
            ansiEscCarry = partialEsc[0];
        } else {
            processPlainWithNewlines(tail);
        }

        lineCountEl.textContent = terminal.childElementCount + ' 行';
    }

    function scrollToBottomNow() {
        terminal.scrollTop = terminal.scrollHeight;
    }

    function scheduleScroll() {
        if (!autoScroll || scrollScheduled) return;
        scrollScheduled = true;
        requestAnimationFrame(() => {
            scrollScheduled = false;
            if (autoScroll) scrollToBottomNow();
        });
    }

    function setAutoScroll(enabled) {
        autoScroll = enabled;
        btnAutoScroll.classList.toggle('active', enabled);
        btnAutoScroll.textContent = '自动滚动: ' + (enabled ? '开' : '关');
        jumpBottom.classList.toggle('visible', !enabled);
        if (enabled) scrollToBottomNow();
    }

    function resetView() {
        terminal.innerHTML = '';
        currentLineEl = null;
        currentLinePlain = '';
        ansiEscCarry = '';
        resetAnsi();
        lineCountEl.textContent = '0 行';
    }

    terminal.addEventListener('scroll', () => {
        const nearBottom = terminal.scrollHeight - terminal.scrollTop - terminal.clientHeight < 36;
        if (!nearBottom && autoScroll) {
            setAutoScroll(false);
        } else if (nearBottom && !autoScroll) {
            setAutoScroll(true);
        }
    });

    jumpBottom.addEventListener('click', () => setAutoScroll(true));
    btnAutoScroll.addEventListener('click', () => setAutoScroll(!autoScroll));

    btnWrap.addEventListener('click', () => {
        wrapLines = !wrapLines;
        document.body.classList.toggle('nowrap', !wrapLines);
        btnWrap.classList.toggle('active', wrapLines);
        btnWrap.textContent = '自动换行: ' + (wrapLines ? '开' : '关');
    });

    btnTs.addEventListener('click', () => {
        showTimestamps = !showTimestamps;
        document.body.classList.toggle('show-ts', showTimestamps);
        btnTs.classList.toggle('active', showTimestamps);
        btnTs.textContent = '时间戳: ' + (showTimestamps ? '开' : '关');
    });

    filterInput.addEventListener('input', () => {
        filterKeyword = filterInput.value.trim().toLowerCase();
        const children = terminal.children;
        for (let i = 0; i < children.length; i++) {
            const el = children[i];
            const plain = el.dataset.plain || '';
            el.classList.toggle('hidden', !matchesFilter(plain));
        }
        if (autoScroll) scheduleScroll();
    });

    btnCopy.addEventListener('click', async () => {
        const lines = [];
        const children = terminal.children;
        for (let i = 0; i < children.length; i++) {
            if (!children[i].classList.contains('hidden')) {
                lines.push(children[i].dataset.plain || '');
            }
        }
        try {
            await navigator.clipboard.writeText(lines.join('\n'));
            const prev = btnCopy.textContent;
            btnCopy.textContent = '已复制';
            setTimeout(() => { btnCopy.textContent = prev; }, 1200);
        } catch {
            btnCopy.textContent = '复制失败';
            setTimeout(() => { btnCopy.textContent = '复制全部'; }, 1200);
        }
    });

    btnClearLocal.addEventListener('click', () => {
        resetView();
    });

    btnClearServer.addEventListener('click', async () => {
        try {
            await fetch('/console/clear', { method: 'GET', cache: 'no-store' });
        } catch {
            // ignore
        }
    });

    function connect() {
        const es = new EventSource('/console/stream?since=' + encodeURIComponent(String(lastSeenId)));
        connBadge.classList.remove('connected', 'disconnected');
        connText.textContent = '连接中';

        es.addEventListener('open', () => {
            connBadge.classList.add('connected');
            connBadge.classList.remove('disconnected');
            connText.textContent = '已连接';
        });

        es.addEventListener('boot', (ev) => {
            const info = JSON.parse(ev.data);
            if (serverBootId !== null && info.bootId && info.bootId !== serverBootId) {
                lastSeenId = 0;
                ingestText(Date.now(), 'stdout', '\n\x1b[33m--- [服务端已重启，已重新接入新日志流] ---\x1b[0m\n');
            }
            if (info.bootId) {
                serverBootId = info.bootId;
            }
        });

        es.addEventListener('init', (ev) => {
            const entries = JSON.parse(ev.data);
            for (const entry of entries) {
                if (entry.id > lastSeenId) {
                    lastSeenId = entry.id;
                    ingestText(entry.ts, entry.stream, entry.text);
                }
            }
            scheduleScroll();
        });

        es.addEventListener('log', (ev) => {
            const entry = JSON.parse(ev.data);
            if (entry.id > lastSeenId) {
                lastSeenId = entry.id;
                ingestText(entry.ts, entry.stream, entry.text);
                scheduleScroll();
            }
        });

        es.addEventListener('clear', () => {
            resetView();
        });

        es.addEventListener('error', () => {
            connBadge.classList.remove('connected');
            connBadge.classList.add('disconnected');
            connText.textContent = '重连中';
        });
    }

    connect();
})();
</script>
</body>
</html>`;

export const router = express.Router();

router.get('/', (_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(CONSOLE_HTML);
});

router.get('/stream', (req, res) => {
    const since = Number(req.query.since || 0) || 0;

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const initialEntries = logBuffer
        .filter((e) => e.id > since)
        .map((e) => ({ id: e.id, ts: e.ts, stream: e.stream, text: e.text }));

    res.write(`event: boot\ndata: ${JSON.stringify({ bootId: SERVER_BOOT_ID })}\n\n`);
    res.write(`event: init\ndata: ${JSON.stringify(initialEntries)}\n\n`);
    res.flush?.();

    sseClients.add(res);

    const keepaliveTimer = setInterval(() => {
        try {
            res.write(': keepalive\n\n');
            res.flush?.();
        } catch {
            clearInterval(keepaliveTimer);
            sseClients.delete(res);
        }
    }, 15000);

    req.on('close', () => {
        clearInterval(keepaliveTimer);
        sseClients.delete(res);
    });
});

router.get('/clear', (_req, res) => {
    logBuffer.length = 0;
    totalBufferedBytes = 0;
    for (const client of sseClients) {
        try {
            client.write('event: clear\ndata: {}\n\n');
            client.flush?.();
        } catch {
            sseClients.delete(client);
        }
    }
    res.json({ ok: true });
});
