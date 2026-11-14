import crypto from 'node:crypto';
import fs from 'node:fs';

const DANGEROUS_PATH_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const INSTANCE_ID = crypto.randomUUID().slice(0, 8);

/**
 * Checks whether a value is a plain JSON-serializable dictionary object.
 * @param {any} value Value to test
 * @returns {boolean} True if plain object
 */
export function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/**
 * Returns true if an object property value is omitted by JSON.stringify.
 * @param {any} value Value to check
 * @returns {boolean} True if omitted
 */
function isJsonOmitted(value) {
    return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

/**
 * Deeply clones a value into canonical JSON-compatible data structures.
 * Preserves immutable JS strings by reference (O(1) for huge script strings)
 * and matches JSON.stringify handling of undefined, NaN/Infinity, and toJSON.
 * @param {any} value Input value
 * @returns {any} Cloned JSON-compatible value
 */
export function cloneJsonValue(value) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }
    if (isJsonOmitted(value)) {
        return undefined;
    }
    if (typeof value === 'object' && typeof value.toJSON === 'function') {
        return cloneJsonValue(value.toJSON());
    }
    if (Array.isArray(value)) {
        const len = value.length;
        const out = new Array(len);
        for (let i = 0; i < len; i++) {
            const raw = i in value ? value[i] : undefined;
            const cloned = isJsonOmitted(raw) ? null : cloneJsonValue(raw);
            out[i] = cloned === undefined ? null : cloned;
        }
        return out;
    }
    if (typeof value === 'object') {
        const out = {};
        for (const key of Object.keys(value)) {
            const raw = value[key];
            if (isJsonOmitted(raw)) {
                continue;
            }
            const cloned = cloneJsonValue(raw);
            if (cloned !== undefined) {
                out[key] = cloned;
            }
        }
        return out;
    }
    return undefined;
}

/**
 * Computes a minimal structural JSON delta between `prev` and `next`.
 * `prev` is expected to be canonical JSON (e.g. from `cloneJsonValue` or `JSON.parse`).
 * @param {any} prev Baseline JSON value
 * @param {any} next Current JS value
 * @param {Array<string|number>} [path=[]] Current property path
 * @param {number} [depth=0] Current recursion depth
 * @param {number} [maxDepth=10] Maximum recursion depth before leaf comparison
 * @param {Array<object>} [ops=[]] Accumulated delta operations
 * @returns {Array<object>} Array of delta operations
 */
export function computeObjectDelta(prev, next, path = [], depth = 0, maxDepth = 10, ops = []) {
    if (prev === next) {
        return ops;
    }

    if (next !== null && typeof next === 'object' && typeof next.toJSON === 'function' && !Array.isArray(next)) {
        next = next.toJSON();
        if (prev === next) {
            return ops;
        }
    }

    if (typeof prev === 'number' || typeof next === 'number') {
        const normPrev = typeof prev === 'number' ? (Number.isFinite(prev) ? prev : null) : prev;
        const normNext = typeof next === 'number' ? (Number.isFinite(next) ? next : null) : next;
        if (normPrev === normNext) {
            return ops;
        }
    }

    if (isPlainObject(prev) && (isPlainObject(next) || (typeof next === 'object' && next !== null && !Array.isArray(next)))) {
        if (depth >= maxDepth) {
            const canonNext = cloneJsonValue(next);
            if (JSON.stringify(prev) !== JSON.stringify(canonNext)) {
                ops.push({ op: path.length === 0 ? 'root' : 'set', path, value: canonNext });
            }
            return ops;
        }

        for (const key of Object.keys(prev)) {
            const nextVal = Object.hasOwn(next, key) ? next[key] : undefined;
            if (isJsonOmitted(nextVal)) {
                ops.push({ op: 'del', path: [...path, key] });
            }
        }

        for (const key of Object.keys(next)) {
            const nextVal = next[key];
            if (isJsonOmitted(nextVal)) {
                continue;
            }
            if (!Object.hasOwn(prev, key)) {
                const cloned = cloneJsonValue(nextVal);
                if (cloned !== undefined) {
                    ops.push({ op: 'set', path: [...path, key], value: cloned });
                }
            } else {
                computeObjectDelta(prev[key], nextVal, [...path, key], depth + 1, maxDepth, ops);
            }
        }

        return ops;
    }

    if (Array.isArray(prev) && Array.isArray(next)) {
        if (depth >= maxDepth) {
            const canonNext = cloneJsonValue(next);
            if (JSON.stringify(prev) !== JSON.stringify(canonNext)) {
                ops.push({ op: path.length === 0 ? 'root' : 'set', path, value: canonNext });
            }
            return ops;
        }

        const oldLen = prev.length;
        const newLen = next.length;
        const commonLen = Math.min(oldLen, newLen);

        for (let i = 0; i < commonLen; i++) {
            const rawNext = i in next ? next[i] : undefined;
            const elemNext = isJsonOmitted(rawNext) ? null : rawNext;
            computeObjectDelta(prev[i], elemNext, [...path, i], depth + 1, maxDepth, ops);
        }

        for (let i = commonLen; i < newLen; i++) {
            const rawNext = i in next ? next[i] : undefined;
            const elemNext = isJsonOmitted(rawNext) ? null : cloneJsonValue(rawNext);
            ops.push({ op: 'set', path: [...path, i], value: elemNext === undefined ? null : elemNext });
        }

        if (newLen < oldLen) {
            ops.push({ op: 'len', path, value: newLen });
        }

        return ops;
    }

    const clonedNext = cloneJsonValue(next);
    if (path.length === 0) {
        ops.push({ op: 'root', path: [], value: clonedNext });
    } else {
        ops.push({ op: 'set', path, value: clonedNext === undefined ? null : clonedNext });
    }
    return ops;
}

/**
 * Validates that a delta path contains no dangerous prototype keys.
 * @param {Array<string|number>} segments Path segments
 */
function assertSafePath(segments) {
    if (!Array.isArray(segments)) {
        throw new Error('Invalid delta path');
    }
    for (const seg of segments) {
        if (typeof seg === 'string' && DANGEROUS_PATH_KEYS.has(seg)) {
            throw new Error(`Unsafe delta path segment: ${seg}`);
        }
    }
}

/**
 * Applies a sequence of delta operations to `target` in-place (except `root` replacement).
 * Throws on invalid paths or prototype pollution attempts.
 * @param {any} target Target JSON object or array
 * @param {Array<object>} ops Delta operations from `computeObjectDelta`
 * @returns {any} Updated target
 */
export function applyObjectDelta(target, ops) {
    if (!Array.isArray(ops)) {
        throw new Error('Delta ops must be an array');
    }

    let root = target;
    for (const item of ops) {
        if (!item || typeof item !== 'object') {
            throw new Error('Invalid delta op');
        }
        const { op, path = [], value } = item;
        assertSafePath(path);

        if (op === 'root' || (op === 'set' && path.length === 0)) {
            root = cloneJsonValue(value);
            continue;
        }

        if (op === 'len') {
            let arr = root;
            for (const seg of path) {
                if (arr === null || typeof arr !== 'object') {
                    throw new Error('Delta len target path missing');
                }
                arr = arr[seg];
            }
            if (!Array.isArray(arr) || !Number.isInteger(value) || value < 0) {
                throw new Error('Delta len target is not an array or invalid length');
            }
            arr.length = value;
            continue;
        }

        if (path.length === 0) {
            throw new Error(`Delta op "${op}" requires a non-empty path`);
        }

        let parent = root;
        for (let i = 0; i < path.length - 1; i++) {
            const seg = path[i];
            if (parent === null || typeof parent !== 'object') {
                throw new Error('Delta intermediate parent is not an object');
            }
            parent = parent[seg];
        }

        if (parent === null || typeof parent !== 'object') {
            throw new Error('Delta target parent is not an object');
        }

        const lastKey = path[path.length - 1];
        if (op === 'set') {
            parent[lastKey] = cloneJsonValue(value);
        } else if (op === 'del') {
            delete parent[lastKey];
        } else {
            throw new Error(`Unknown delta op: ${op}`);
        }
    }

    return root;
}

/**
 * mtime/size-validated JSON file cache with monotonic per-process revision IDs.
 */
export class FileStateCache {
    constructor() {
        /** @type {Map<string, { data: any, rawText: string, mtimeMs: number, size: number, counter: number, revision: string }>} */
        this.cache = new Map();
        this.globalCounter = 0;
    }

    /**
     * Generates a fresh monotonic revision token.
     * @returns {string}
     */
    nextRevision() {
        this.globalCounter += 1;
        return `${INSTANCE_ID}:${this.globalCounter}`;
    }

    /**
     * Loads and caches a JSON file if missing from cache or modified on disk.
     * @param {string} filePath Absolute file path
     * @returns {{ data: any, rawText: string, revision: string } | null}
     */
    getOrLoadJson(filePath) {
        if (!filePath || !fs.existsSync(filePath)) {
            this.cache.delete(filePath);
            return null;
        }

        const stat = fs.statSync(filePath);
        const existing = this.cache.get(filePath);
        if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
            return {
                data: existing.data,
                rawText: existing.rawText,
                revision: existing.revision,
            };
        }

        const rawText = fs.readFileSync(filePath, 'utf8');
        const data = JSON.parse(rawText);
        const counter = (existing?.counter ?? 0) + 1;
        const revision = this.nextRevision();

        this.cache.set(filePath, {
            data,
            rawText,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            counter,
            revision,
        });

        return { data, rawText, revision };
    }

    /**
     * Serializes `newData`, writes it via `writeFn`, and updates the cache.
     * @param {string} filePath Absolute file path
     * @param {any} newData New JSON object
     * @param {(filePath: string, rawText: string) => void} writeFn Atomic file writer
     * @returns {{ revision: string, rawText: string }}
     */
    saveFullJson(filePath, newData, writeFn) {
        const normalized = cloneJsonValue(newData);
        const rawText = JSON.stringify(normalized, null, 4);
        writeFn(filePath, rawText);
        const stat = fs.statSync(filePath);
        const existing = this.cache.get(filePath);
        const counter = (existing?.counter ?? 0) + 1;
        const revision = this.nextRevision();

        this.cache.set(filePath, {
            data: normalized,
            rawText,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            counter,
            revision,
        });

        return { revision, rawText };
    }

    /**
     * Applies a delta against the cached file if `baseRevision` matches, writes atomically, and bumps revision.
     * @param {string} filePath Absolute file path
     * @param {string} baseRevision Client baseline revision token
     * @param {Array<object>} ops Delta operations
     * @param {(filePath: string, rawText: string) => void} writeFn Atomic file writer
     * @param {(updatedData: any) => void} [validateFn] Optional post-delta validator
     * @returns {{ ok: true, revision: string, rawText: string } | { ok: false, reason: string }}
     */
    applyDeltaAndSaveJson(filePath, baseRevision, ops, writeFn, validateFn = undefined) {
        let entry;
        try {
            entry = this.getOrLoadJson(filePath);
        } catch {
            return { ok: false, reason: 'resync_required' };
        }

        if (!entry || !baseRevision || entry.revision !== baseRevision) {
            return { ok: false, reason: 'resync_required' };
        }

        let workingData = cloneJsonValue(entry.data);
        try {
            if (Array.isArray(ops) && ops.length > 0) {
                workingData = applyObjectDelta(workingData, ops);
            }
            if (typeof validateFn === 'function') {
                validateFn(workingData);
            }
        } catch (err) {
            console.warn('[cloud-delta] Failed applying JSON delta, requesting resync:', err?.message || err);
            return { ok: false, reason: 'resync_required' };
        }

        const rawText = JSON.stringify(workingData, null, 4);
        writeFn(filePath, rawText);
        const stat = fs.statSync(filePath);
        const prevCache = this.cache.get(filePath);
        const counter = (prevCache?.counter ?? 0) + 1;
        const revision = this.nextRevision();

        this.cache.set(filePath, {
            data: workingData,
            rawText,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            counter,
            revision,
        });

        return { ok: true, revision, rawText };
    }

    /**
     * Removes a file from cache.
     * @param {string} filePath Absolute file path
     */
    invalidate(filePath) {
        if (filePath) {
            this.cache.delete(filePath);
        }
    }
}

/**
 * Shared FileStateCache for preset files (so /api/settings/get and /api/presets/* share revisions).
 */
export const presetStateCache = new FileStateCache();

/**
 * Shared FileStateCache for World Info files.
 */
export const worldInfoStateCache = new FileStateCache();

/**
 * Per-floor JSONL chat state cache and delta application engine.
 */
export class ChatStateCache {
    constructor() {
        /** @type {Map<string, { headerObj: any, headerLine: string, messageObjs: any[], messageLines: string[], mtimeMs: number, size: number, counter: number, revision: string }>} */
        this.cache = new Map();
        this.globalCounter = 0;
    }

    nextRevision() {
        this.globalCounter += 1;
        return `${INSTANCE_ID}:c:${this.globalCounter}`;
    }

    /**
     * Loads and caches a chat JSONL file if missing or modified on disk.
     * Returns null when the file does not exist or has no valid lines.
     * @param {string} chatFilePath Absolute chat file path
     */
    getOrLoadChat(chatFilePath) {
        if (!chatFilePath || !fs.existsSync(chatFilePath)) {
            this.cache.delete(chatFilePath);
            return null;
        }

        const stat = fs.statSync(chatFilePath);
        const existing = this.cache.get(chatFilePath);
        if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
            return existing;
        }

        const raw = fs.readFileSync(chatFilePath, 'utf8');
        if (!raw || raw.length === 0) {
            this.cache.delete(chatFilePath);
            return null;
        }

        const rawLines = raw.split('\n');
        const parsedObjects = [];
        const canonicalLines = [];

        for (const rawLine of rawLines) {
            const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
            if (!line) {
                continue;
            }
            try {
                const parsed = JSON.parse(line);
                if (parsed) {
                    parsedObjects.push(parsed);
                    canonicalLines.push(line);
                }
            } catch {
                // Skip invalid line matching tryParse().filter(x => x) semantics
            }
        }

        if (parsedObjects.length === 0) {
            this.cache.delete(chatFilePath);
            return null;
        }

        const entry = {
            headerObj: parsedObjects[0],
            headerLine: canonicalLines[0],
            messageObjs: parsedObjects.slice(1),
            messageLines: canonicalLines.slice(1),
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            counter: (existing?.counter ?? 0) + 1,
            revision: this.nextRevision(),
        };
        this.cache.set(chatFilePath, entry);
        return entry;
    }

    /**
     * Refreshes cache immediately after a full chat save write completes.
     * @param {string} chatFilePath Absolute chat file path
     * @param {Array<object>} chatData Full `[header, ...messages]` array
     * @param {string} jsonlData Written JSONL string
     * @returns {string|null} New revision token
     */
    updateFromFullChat(chatFilePath, chatData, jsonlData) {
        if (!chatFilePath || !Array.isArray(chatData) || chatData.length === 0 || !fs.existsSync(chatFilePath)) {
            this.invalidate(chatFilePath);
            return null;
        }

        const stat = fs.statSync(chatFilePath);
        const existing = this.cache.get(chatFilePath);
        const lines = typeof jsonlData === 'string' && jsonlData.length > 0
            ? jsonlData.split('\n')
            : chatData.map(m => JSON.stringify(m));

        const headerObj = cloneJsonValue(chatData[0]);
        const messageObjs = chatData.slice(1).map(cloneJsonValue);
        const headerLine = lines[0] ?? JSON.stringify(headerObj);
        const messageLines = lines.slice(1);
        const revision = this.nextRevision();

        this.cache.set(chatFilePath, {
            headerObj,
            headerLine,
            messageObjs,
            messageLines,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            counter: (existing?.counter ?? 0) + 1,
            revision,
        });

        return revision;
    }

    /**
     * Builds the updated JSONL content and staged cache entry without mutating the active cache until `commitWrite` is called.
     * @param {string} chatFilePath Absolute chat file path
     * @param {object} delta `{ baseRevision, totalMessages, headerOps, modified, appended }`
     * @param {(nextHeader: object) => Promise<void>} checkIntegrityFn Integrity checker (throws on mismatch)
     * @returns {Promise<{ ok: true, jsonlData: string, entry: object } | { ok: false, reason: string }>}
     */
    async applyChatDelta(chatFilePath, delta, checkIntegrityFn) {
        if (!delta || typeof delta !== 'object') {
            return { ok: false, reason: 'resync_required' };
        }

        const current = this.getOrLoadChat(chatFilePath);
        if (!current || !delta.baseRevision || current.revision !== delta.baseRevision) {
            return { ok: false, reason: 'resync_required' };
        }

        const totalMessages = delta.totalMessages;
        const headerOps = Array.isArray(delta.headerOps) ? delta.headerOps : [];
        const modified = Array.isArray(delta.modified) ? delta.modified : [];
        const appended = Array.isArray(delta.appended) ? delta.appended : [];
        const keepCount = Number.isInteger(totalMessages) ? totalMessages - appended.length : -1;

        if (!Number.isInteger(totalMessages) || totalMessages < 0 || keepCount < 0 || keepCount > current.messageObjs.length) {
            return { ok: false, reason: 'resync_required' };
        }

        for (const mod of modified) {
            if (!mod || !Number.isInteger(mod.index) || mod.index < 0 || mod.index >= current.messageObjs.length) {
                return { ok: false, reason: 'resync_required' };
            }
        }

        let nextHeader = cloneJsonValue(current.headerObj);
        try {
            if (headerOps.length > 0) {
                nextHeader = applyObjectDelta(nextHeader, headerOps);
            }
        } catch (err) {
            console.warn('[cloud-delta] Failed applying chat header delta:', err?.message || err);
            return { ok: false, reason: 'resync_required' };
        }

        if (typeof checkIntegrityFn === 'function') {
            await checkIntegrityFn(nextHeader);
        }

        const nextMessageObjs = current.messageObjs.slice(0, keepCount);
        const nextMessageLines = current.messageLines.slice(0, keepCount);

        try {
            for (const mod of modified) {
                if (mod.index >= keepCount) {
                    continue;
                }
                if (Array.isArray(mod.ops)) {
                    const updatedMsg = applyObjectDelta(cloneJsonValue(current.messageObjs[mod.index]), mod.ops);
                    nextMessageObjs[mod.index] = updatedMsg;
                    nextMessageLines[mod.index] = JSON.stringify(updatedMsg);
                } else if (mod.message && typeof mod.message === 'object') {
                    const clonedMsg = cloneJsonValue(mod.message);
                    nextMessageObjs[mod.index] = clonedMsg;
                    nextMessageLines[mod.index] = JSON.stringify(clonedMsg);
                } else {
                    return { ok: false, reason: 'resync_required' };
                }
            }
        } catch (err) {
            console.warn('[cloud-delta] Failed applying chat message delta:', err?.message || err);
            return { ok: false, reason: 'resync_required' };
        }

        for (const msg of appended) {
            const clonedMsg = cloneJsonValue(msg);
            nextMessageObjs.push(clonedMsg);
            nextMessageLines.push(JSON.stringify(clonedMsg));
        }

        const nextHeaderLine = JSON.stringify(nextHeader);
        const jsonlData = [nextHeaderLine, ...nextMessageLines].join('\n');

        return {
            ok: true,
            jsonlData,
            entry: {
                headerObj: nextHeader,
                headerLine: nextHeaderLine,
                messageObjs: nextMessageObjs,
                messageLines: nextMessageLines,
                counter: current.counter + 1,
            },
        };
    }

    /**
     * Commits staged chat entry after disk write succeeds and returns the new revision token.
     * @param {string} chatFilePath Absolute chat file path
     * @param {object} stagedEntry Staged entry from `applyChatDelta`
     * @returns {string} New revision token
     */
    commitWrite(chatFilePath, stagedEntry) {
        const stat = fs.statSync(chatFilePath);
        const revision = this.nextRevision();
        this.cache.set(chatFilePath, {
            ...stagedEntry,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            revision,
        });
        return revision;
    }

    /**
     * Removes a chat file from cache.
     * @param {string} chatFilePath Absolute chat file path
     */
    invalidate(chatFilePath) {
        if (chatFilePath) {
            this.cache.delete(chatFilePath);
        }
    }
}
