import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { capturePlainJsonSnapshot, isDensePlainJsonArray, matchesPlainJsonSnapshot, } from '@mavis/agent-core/pi-turn-runner';
const MAX_ELEMENT_SNAPSHOT_NODES = 256;
const MAX_TOOL_SNAPSHOT_NODES = 512;
const MAX_PROMPT_BYTES_CACHE_ENTRIES = 32;
const MAX_ANCHOR_DIGEST_CACHE_ENTRIES = 32;
const elementBytesCache = new WeakMap();
const promptJsonBytesCache = new Map();
const toolSerializationCache = new WeakMap();
const toolsArraySerializationCache = new WeakMap();
const recentToolsHolder = {};
const sortedToolJsonCache = new WeakMap();
const anchorDigestLru = new Map();
const recentAnchorHolder = {};
const assistantFallbackDigestCache = new WeakMap();
/**
 * Returns cached UTF-8 byte length of JSON.stringify(item) when item is a
 * plain object/array without custom toJSON and unchanged since capture.
 * Returns undefined when item cannot be safely snapshotted.
 */
export function readCachedElementJsonBytes(item, serialize) {
    const cached = elementBytesCache.get(item);
    if (cached && matchesPlainJsonSnapshot(item, cached.snapshot)) {
        return cached.bytes;
    }
    const snapshot = capturePlainJsonSnapshot(item, MAX_ELEMENT_SNAPSHOT_NODES);
    if (!snapshot) {
        elementBytesCache.delete(item);
        return undefined;
    }
    const bytes = Buffer.byteLength(serialize(item), 'utf8');
    elementBytesCache.set(item, { snapshot, bytes });
    return bytes;
}
export function readCachedSystemPromptJsonBytes(systemPrompt, serialize) {
    const cached = promptJsonBytesCache.get(systemPrompt);
    if (cached !== undefined) {
        promptJsonBytesCache.delete(systemPrompt);
        promptJsonBytesCache.set(systemPrompt, cached);
        return cached;
    }
    const bytes = Buffer.byteLength(serialize(systemPrompt), 'utf8');
    promptJsonBytesCache.set(systemPrompt, bytes);
    if (promptJsonBytesCache.size > MAX_PROMPT_BYTES_CACHE_ENTRIES) {
        const oldest = promptJsonBytesCache.keys().next().value;
        if (oldest !== undefined)
            promptJsonBytesCache.delete(oldest);
    }
    return bytes;
}
function uncachedToolsSerialization(tools, serialize) {
    const serialized = serialize(tools);
    return { serialized, utf8Bytes: Buffer.byteLength(serialized, 'utf8') };
}
function serializeSinglePlainTool(tool, serialize) {
    if (typeof tool !== 'object' || tool === null || Array.isArray(tool))
        return undefined;
    const existing = toolSerializationCache.get(tool);
    if (existing && matchesPlainJsonSnapshot(tool, existing.snapshot))
        return existing;
    const snapshot = capturePlainJsonSnapshot(tool, MAX_TOOL_SNAPSHOT_NODES);
    if (!snapshot) {
        toolSerializationCache.delete(tool);
        return undefined;
    }
    const serialized = serialize(tool);
    const created = { snapshot, serialized, utf8Bytes: Buffer.byteLength(serialized, 'utf8') };
    toolSerializationCache.set(tool, created);
    return created;
}
function collectSerializedToolItems(tools, serialize) {
    const itemStrings = new Array(tools.length);
    let itemBytesSum = 0;
    for (let idx = 0; idx < tools.length; idx += 1) {
        const entry = serializeSinglePlainTool(tools[idx], serialize);
        if (!entry)
            return undefined;
        itemStrings[idx] = entry.serialized;
        itemBytesSum += entry.utf8Bytes;
    }
    return { itemStrings, itemBytesSum };
}
export function readCachedToolsSerialization(tools, serialize) {
    if (!isDensePlainJsonArray(tools))
        return uncachedToolsSerialization(tools, serialize);
    if (tools.length === 0)
        return { serialized: '[]', utf8Bytes: 2 };
    const collected = collectSerializedToolItems(tools, serialize);
    if (!collected)
        return uncachedToolsSerialization(tools, serialize);
    const reusable = findReusableToolsRecord(tools, collected.itemStrings);
    if (reusable)
        return { serialized: reusable.serialized, utf8Bytes: reusable.utf8Bytes };
    const serialized = `[${collected.itemStrings.join(',')}]`;
    const utf8Bytes = 2 + (tools.length - 1) + collected.itemBytesSum;
    const record = {
        itemStrings: collected.itemStrings,
        serialized,
        utf8Bytes,
    };
    toolsArraySerializationCache.set(tools, record);
    recentToolsHolder.current = record;
    return { serialized, utf8Bytes };
}
function findReusableToolsRecord(tools, itemStrings) {
    const byArray = toolsArraySerializationCache.get(tools);
    if (byArray && equalStringArrays(byArray.itemStrings, itemStrings)) {
        recentToolsHolder.current = byArray;
        return byArray;
    }
    const recent = recentToolsHolder.current;
    if (recent && equalStringArrays(recent.itemStrings, itemStrings)) {
        toolsArraySerializationCache.set(tools, recent);
        return recent;
    }
    return undefined;
}
function serializeSortedPlainTool(tool, sortKeysReplacer) {
    if (typeof tool !== 'object' || tool === null || Array.isArray(tool))
        return undefined;
    const existing = sortedToolJsonCache.get(tool);
    if (existing && matchesPlainJsonSnapshot(tool, existing.snapshot))
        return existing.sortedJson;
    const snapshot = capturePlainJsonSnapshot(tool, MAX_TOOL_SNAPSHOT_NODES);
    if (!snapshot) {
        sortedToolJsonCache.delete(tool);
        return undefined;
    }
    const sortedJson = JSON.stringify(tool, sortKeysReplacer);
    if (sortedJson === undefined)
        return undefined;
    sortedToolJsonCache.set(tool, { snapshot, sortedJson });
    return sortedJson;
}
function collectSortedToolJsons(tools, sortKeysReplacer) {
    const sortedToolJsons = new Array(tools.length);
    for (let idx = 0; idx < tools.length; idx += 1) {
        const sortedJson = serializeSortedPlainTool(tools[idx], sortKeysReplacer);
        if (sortedJson === undefined)
            return undefined;
        sortedToolJsons[idx] = sortedJson;
    }
    return sortedToolJsons;
}
function lookupCachedAnchorDigest(systemPrompt, sortedToolJsons) {
    const recent = recentAnchorHolder.current;
    if (recent &&
        recent.systemPrompt === systemPrompt &&
        equalStringArrays(recent.sortedToolJsons, sortedToolJsons)) {
        return recent.digest;
    }
    const promptSlot = anchorDigestLru.get(systemPrompt);
    if (!promptSlot || !equalStringArrays(promptSlot.sortedToolJsons, sortedToolJsons)) {
        return undefined;
    }
    anchorDigestLru.delete(systemPrompt);
    anchorDigestLru.set(systemPrompt, promptSlot);
    recentAnchorHolder.current = promptSlot;
    return promptSlot.digest;
}
export function readCachedAnchorContextFingerprint(systemPrompt, tools, sortKeysReplacer, computeFallback) {
    if (!isDensePlainJsonArray(tools))
        return computeFallback();
    const sortedToolJsons = collectSortedToolJsons(tools, sortKeysReplacer);
    if (!sortedToolJsons)
        return computeFallback();
    const existing = lookupCachedAnchorDigest(systemPrompt, sortedToolJsons);
    if (existing !== undefined)
        return existing;
    const contextJson = `{"systemPrompt":${JSON.stringify(systemPrompt)},"tools":[${sortedToolJsons.join(',')}]}`;
    const digest = createHash('sha256').update(contextJson).digest('hex');
    const record = { systemPrompt, sortedToolJsons, digest };
    anchorDigestLru.delete(systemPrompt);
    anchorDigestLru.set(systemPrompt, record);
    if (anchorDigestLru.size > MAX_ANCHOR_DIGEST_CACHE_ENTRIES) {
        const oldest = anchorDigestLru.keys().next().value;
        if (oldest !== undefined)
            anchorDigestLru.delete(oldest);
    }
    recentAnchorHolder.current = record;
    return digest;
}
export function readCachedAssistantFallbackIdentity(assistant, computeIdentity) {
    const cached = assistantFallbackDigestCache.get(assistant);
    if (cached && matchesPlainJsonSnapshot(assistant, cached.snapshot)) {
        return cached.digest;
    }
    const snapshot = capturePlainJsonSnapshot(assistant, MAX_ELEMENT_SNAPSHOT_NODES);
    const digest = computeIdentity();
    if (snapshot && digest !== undefined) {
        assistantFallbackDigestCache.set(assistant, { snapshot, digest });
    }
    else {
        assistantFallbackDigestCache.delete(assistant);
    }
    return digest;
}
function equalStringArrays(left, right) {
    if (left.length !== right.length)
        return false;
    for (let idx = 0; idx < left.length; idx += 1) {
        if (left[idx] !== right[idx])
            return false;
    }
    return true;
}
//# sourceMappingURL=footprint-serialization-cache.js.map