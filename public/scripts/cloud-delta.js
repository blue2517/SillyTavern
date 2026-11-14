const DANGEROUS_PATH_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_CHAT_BASELINES = 10;
const LIGHTWEIGHT_SETTINGS_FIELDS = [
    'world_names',
    'quickReplyPresets',
    'themes',
    'movingUIPresets',
    'enable_extensions',
    'enable_extensions_auto_update',
    'enable_accounts',
    'request_compression',
];

/**
 * Checks whether a value is a plain JSON-serializable object.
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

function isJsonOmitted(value) {
    return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

/**
 * Deeply clones a value into canonical JSON-compatible data structures.
 * Preserves immutable JS strings by reference (O(1) for huge script strings).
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
 * Computes a minimal structural JSON delta between canonical baseline `prev` and current `next`.
 * @param {any} prev Baseline JSON value
 * @param {any} next Current JS value
 * @param {Array<string|number>} [path=[]] Current path
 * @param {number} [depth=0] Current depth
 * @param {number} [maxDepth=10] Maximum recursion depth
 * @param {Array<object>} [ops=[]] Accumulated operations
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
 * Applies delta operations to `target`.
 * @param {any} target Target JSON object or array
 * @param {Array<object>} ops Operations generated by `computeObjectDelta`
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
        for (const seg of path) {
            if (typeof seg === 'string' && DANGEROUS_PATH_KEYS.has(seg)) {
                throw new Error(`Unsafe delta path segment: ${seg}`);
            }
        }

        if (op === 'root' || (op === 'set' && path.length === 0)) {
            root = cloneJsonValue(value);
            continue;
        }

        if (op === 'len') {
            let arr = root;
            for (const seg of path) {
                arr = arr[seg];
            }
            if (!Array.isArray(arr) || !Number.isInteger(value) || value < 0) {
                throw new Error('Delta len target is not an array or invalid length');
            }
            arr.length = value;
            continue;
        }

        let parent = root;
        for (let i = 0; i < path.length - 1; i++) {
            parent = parent[path[i]];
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

// =========================================================================
// Settings Delta State
// =========================================================================
let settingsBaseline = { data: null, revision: null };

export function initSettingsBaseline(settingsObj, revision) {
    settingsBaseline = {
        data: settingsObj ? cloneJsonValue(settingsObj) : null,
        revision: revision || null,
    };
}

export function buildSettingsSaveBody(payload) {
    if (settingsBaseline.data && settingsBaseline.revision) {
        const ops = computeObjectDelta(settingsBaseline.data, payload, [], 0, 10);
        if (ops.length === 0) {
            return { skip: true, isDelta: false, body: '' };
        }
        const deltaBody = JSON.stringify({
            __delta: {
                baseRevision: settingsBaseline.revision,
                ops,
            },
        });
        return { skip: false, isDelta: true, body: deltaBody, ops };
    }
    return { skip: false, isDelta: false, body: JSON.stringify(payload) };
}

export function commitSettingsBaseline(payload, revision) {
    settingsBaseline = {
        data: cloneJsonValue(payload),
        revision: revision || null,
    };
}

export function clearSettingsBaseline() {
    settingsBaseline = { data: null, revision: null };
}

// =========================================================================
// Chat Delta State (LRU Map up to 10 chats)
// =========================================================================
/** @type {Map<string, { revision: string, header: any, messages: any[] }>} */
const chatBaselines = new Map();

function setChatBaselineLru(chatKey, entry) {
    if (chatBaselines.has(chatKey)) {
        chatBaselines.delete(chatKey);
    }
    chatBaselines.set(chatKey, entry);
    if (chatBaselines.size > MAX_CHAT_BASELINES) {
        const oldestKey = chatBaselines.keys().next().value;
        chatBaselines.delete(oldestKey);
    }
}

export function initChatBaseline(chatKey, chatHeader, messages, revision) {
    if (!chatKey || !revision || !chatHeader || !Array.isArray(messages)) {
        chatBaselines.delete(chatKey);
        return;
    }
    setChatBaselineLru(chatKey, {
        revision,
        header: cloneJsonValue(chatHeader),
        messages: messages.map(cloneJsonValue),
    });
}

export function buildChatSavePayload(chatKey, baseFields, chatHeader, trimmedChat, force = false) {
    const base = !force ? chatBaselines.get(chatKey) : null;
    if (!force && base && base.revision) {
        const headerOps = computeObjectDelta(base.header, chatHeader, [], 0, 8);
        const oldLen = base.messages.length;
        const newLen = trimmedChat.length;
        const commonLen = Math.min(oldLen, newLen);

        const modified = [];
        for (let i = 0; i < commonLen; i++) {
            const ops = computeObjectDelta(base.messages[i], trimmedChat[i], [], 0, 8);
            if (ops.length > 0) {
                const opsSize = JSON.stringify(ops).length;
                const fullSize = JSON.stringify(trimmedChat[i]).length;
                if (opsSize < fullSize) {
                    modified.push({ index: i, ops });
                } else {
                    modified.push({ index: i, message: trimmedChat[i] });
                }
            }
        }

        const appended = newLen > oldLen ? trimmedChat.slice(oldLen) : [];
        if (headerOps.length === 0 && modified.length === 0 && appended.length === 0 && oldLen === newLen) {
            return { skip: true, isDelta: false, body: '' };
        }

        const deltaObj = {
            ...baseFields,
            __delta: {
                baseRevision: base.revision,
                totalMessages: newLen,
                headerOps,
                modified,
                appended,
            },
        };
        return { skip: false, isDelta: true, body: JSON.stringify(deltaObj) };
    }

    return {
        skip: false,
        isDelta: false,
        body: JSON.stringify({ ...baseFields, chat: [chatHeader, ...trimmedChat] }),
    };
}

export function commitChatBaseline(chatKey, chatHeader, trimmedChat, revision) {
    if (!chatKey || !revision) {
        chatBaselines.delete(chatKey);
        return;
    }
    setChatBaselineLru(chatKey, {
        revision,
        header: cloneJsonValue(chatHeader),
        messages: trimmedChat.map(cloneJsonValue),
    });
}

export function clearChatBaseline(chatKey) {
    if (chatKey) {
        chatBaselines.delete(chatKey);
    }
}

// =========================================================================
// Preset & World Info Delta Helpers
// =========================================================================
/** @type {Map<string, { revision: string, data: any }>} */
const presetBaselines = new Map();

export function initPresetBaseline(apiId, name, presetObj, revision) {
    if (!apiId || !name || !revision || !presetObj) {
        return;
    }
    presetBaselines.set(`${apiId}:${name}`, {
        revision,
        data: cloneJsonValue(presetObj),
    });
}

export function clearPresetBaseline(apiId, name) {
    if (apiId && name) {
        presetBaselines.delete(`${apiId}:${name}`);
    }
}

export async function savePresetWithDelta({ apiId, name, preset, headers, compressRequest }) {
    const key = `${apiId}:${name}`;
    const base = presetBaselines.get(key);
    let isDelta = false;
    let bodyStr;

    if (base && base.revision) {
        const ops = computeObjectDelta(base.data, preset, [], 0, 10);
        if (ops.length === 0) {
            return {
                ok: true,
                status: 200,
                json: async () => ({ name, revision: base.revision }),
            };
        }
        isDelta = true;
        bodyStr = JSON.stringify({
            apiId,
            name,
            __delta: {
                baseRevision: base.revision,
                ops,
            },
        });
    } else {
        bodyStr = JSON.stringify({ apiId, name, preset });
    }

    const requestInit = await compressRequest({
        method: 'POST',
        headers,
        body: bodyStr,
    });
    let response = await fetch('/api/presets/save', requestInit);

    if (response.status === 409 && isDelta) {
        console.debug('[cloud-delta] Preset delta 409, retrying with full preset payload');
        const fullRequestInit = await compressRequest({
            method: 'POST',
            headers,
            body: JSON.stringify({ apiId, name, preset }),
        });
        response = await fetch('/api/presets/save', fullRequestInit);
    }

    if (response.ok) {
        const payloadClone = await response.clone().json().catch(() => null);
        if (payloadClone?.revision) {
            const finalKey = `${apiId}:${payloadClone.name || name}`;
            const clonedPreset = cloneJsonValue(preset);
            presetBaselines.set(finalKey, { revision: payloadClone.revision, data: clonedPreset });
            if (finalKey !== key) {
                presetBaselines.set(key, { revision: payloadClone.revision, data: clonedPreset });
            }
        }
    }

    return response;
}

/** @type {Map<string, { revision: string, data: any }>} */
const worldInfoBaselines = new Map();

export function initWorldInfoBaseline(name, dataObj, revision) {
    if (!name || !revision || !dataObj) {
        return;
    }
    worldInfoBaselines.set(name, {
        revision,
        data: cloneJsonValue(dataObj),
    });
}

export function clearWorldInfoBaseline(name) {
    if (name) {
        worldInfoBaselines.delete(name);
    }
}

export async function saveWorldInfoWithDelta({ name, data, headers, compressRequest }) {
    const base = worldInfoBaselines.get(name);
    let isDelta = false;
    let bodyStr;

    if (base && base.revision) {
        const ops = computeObjectDelta(base.data, data, [], 0, 10);
        if (ops.length === 0) {
            return {
                ok: true,
                status: 200,
                json: async () => ({ ok: true, revision: base.revision }),
            };
        }
        isDelta = true;
        bodyStr = JSON.stringify({
            name,
            __delta: {
                baseRevision: base.revision,
                ops,
            },
        });
    } else {
        bodyStr = JSON.stringify({ name, data });
    }

    const requestInit = await compressRequest({
        method: 'POST',
        headers,
        body: bodyStr,
    });
    let response = await fetch('/api/worldinfo/edit', requestInit);

    if (response.status === 409 && isDelta) {
        console.debug('[cloud-delta] WorldInfo delta 409, retrying with full payload');
        const fullRequestInit = await compressRequest({
            method: 'POST',
            headers,
            body: JSON.stringify({ name, data }),
        });
        response = await fetch('/api/worldinfo/edit', fullRequestInit);
    }

    if (response.ok) {
        const resData = await response.clone().json().catch(() => null);
        if (resData?.revision) {
            worldInfoBaselines.set(name, { revision: resData.revision, data: cloneJsonValue(data) });
        }
    }

    return response;
}

// =========================================================================
// Lightweight /api/settings/get Interceptor for Third-Party Extensions
// =========================================================================
let settingsGetInterceptorInstalled = false;
let cachedSettingsProvider = null;

/**
 * Intercepts third-party `fetch('/api/settings/get', { body: '{}' })` calls after startup,
 * requesting only lightweight server metadata over the wire and merging cached heavy startup data.
 * @param {() => object | null} getCachedFullSettingsResponse Returns cached startup response + latest serialized settings
 */
export function installSettingsGetInterceptor(getCachedFullSettingsResponse) {
    cachedSettingsProvider = getCachedFullSettingsResponse;
    if (settingsGetInterceptorInstalled || typeof window === 'undefined' || typeof window.fetch !== 'function') {
        return;
    }
    settingsGetInterceptorInstalled = true;

    const origFetch = window.fetch.bind(window);
    window.fetch = async function cloudSettingsGetFetch(input, init) {
        const cachedFull = typeof cachedSettingsProvider === 'function' ? cachedSettingsProvider() : null;
        if (!cachedFull) {
            return origFetch(input, init);
        }

        const rawUrl = typeof input === 'string' ? input : (input instanceof Request ? input.url : '');
        let pathname = '';
        try {
            pathname = new URL(rawUrl, window.location.origin).pathname;
        } catch {
            return origFetch(input, init);
        }

        const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
        if (pathname !== '/api/settings/get' || method !== 'POST') {
            return origFetch(input, init);
        }

        if (typeof init?.body === 'string') {
            let parsedBody = {};
            try {
                parsedBody = init.body.trim() ? JSON.parse(init.body) : {};
            } catch {
                return origFetch(input, init);
            }

            if (parsedBody && !parsedBody.full && !Array.isArray(parsedBody.fields)) {
                const nextInit = {
                    ...init,
                    body: JSON.stringify({ fields: LIGHTWEIGHT_SETTINGS_FIELDS }),
                };
                const res = await origFetch(input, nextInit);
                if (!res.ok) {
                    return res;
                }
                const lightData = await res.json();
                const latestCached = cachedSettingsProvider() || cachedFull;
                const merged = {
                    ...latestCached,
                    ...lightData,
                };
                return new Response(JSON.stringify(merged), {
                    status: res.status,
                    statusText: res.statusText,
                    headers: new Headers({ 'Content-Type': 'application/json; charset=utf-8' }),
                });
            }
        }

        return origFetch(input, init);
    };
}
