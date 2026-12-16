import { IncrementalSha256 } from '../../../agent-host/history/incremental-sha256.js';
const HASH_CHUNK_CHARS = 16_384;
/**
 * Incremental streaming version of {@link semanticHistoryRevision}: callers feed
 * canonical records one at a time while streaming an archive object and obtain
 * the exact array SHA-256 revision without retaining intermediate record bodies.
 */
export function createIncrementalHistoryHasher() {
    const hasher = new CanonicalJsonHasher();
    let count = 0;
    let finished;
    hasher.write('[');
    return {
        push(record) {
            if (finished !== undefined) {
                throw new Error('Incremental history hasher has already been finalized');
            }
            if (count > 0)
                hasher.write(',');
            hasher.writeTopLevel(record);
            count += 1;
        },
        digest() {
            if (finished === undefined) {
                hasher.write(']');
                finished = `sha256:${hasher.digestHex()}`;
            }
            return finished;
        },
    };
}
/**
 * Stable semantic revision: SHA-256 over the JSON array of recursively
 * key-sorted records, streamed without allocating sorted object copies or a
 * whole-record JSON string. Archive revisions in generation markers use it.
 */
export function semanticHistoryRevision(records) {
    const hasher = createIncrementalHistoryHasher();
    records.forEach((record) => hasher.push(record));
    return hasher.digest();
}
export function sha256Base64Url(value) {
    const hash = new IncrementalSha256();
    hash.update(value);
    return hash.digestBase64Url();
}
/** The record without its generation marker; only the canonical envelope fields remain. */
export function withoutHistoryArtifact(record) {
    return {
        message_id: record.message_id,
        turn_id: record.turn_id,
        message: record.message,
        ...(record.turn_config ? { turn_config: record.turn_config } : {}),
    };
}
export function sameJson(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
}
class CanonicalJsonHasher {
    hash = new IncrementalSha256();
    ancestors = new Set();
    buffer = '';
    write(text) {
        this.buffer += text;
        if (this.buffer.length >= HASH_CHUNK_CHARS)
            this.flush();
    }
    digestHex() {
        this.flush();
        return this.hash.digestHex();
    }
    writeTopLevel(value) {
        if (!this.writeValue(value, '')) {
            throw new Error('Invalid canonical history envelope: value is not JSON serializable');
        }
    }
    writeValue(value, key) {
        if (hasCallableToJson(value))
            return this.writeKeyedFallback(key, value);
        if (value === null || typeof value !== 'object')
            return this.writeScalar(value);
        if (Array.isArray(value)) {
            this.writeArray(value);
            return true;
        }
        if (isPlainRecord(value)) {
            this.writeRecord(value);
            return true;
        }
        return this.writeKeyedFallback(key, value);
    }
    writeScalar(value) {
        const serialized = JSON.stringify(value);
        if (serialized === undefined)
            return false;
        this.write(serialized);
        return true;
    }
    writeKeyedFallback(key, value) {
        if (key === '') {
            const root = JSON.stringify(sortJsonValue(value));
            if (root === undefined)
                return false;
            this.write(root);
            return true;
        }
        const prefix = `{${JSON.stringify(key)}:`;
        const wrapped = JSON.stringify({ [key]: sortJsonValue(value) });
        if (wrapped === '{}')
            return false;
        this.write(wrapped.slice(prefix.length, -1));
        return true;
    }
    writeArray(items) {
        this.enter(items);
        try {
            this.write('[');
            for (let index = 0; index < items.length; index += 1) {
                if (index > 0)
                    this.write(',');
                if (!this.writeValue(items[index], String(index)))
                    this.write('null');
            }
            this.write(']');
        }
        finally {
            this.ancestors.delete(items);
        }
    }
    writeRecord(record) {
        this.enter(record);
        try {
            this.write('{');
            let emitted = 0;
            for (const key of sortedCanonicalRecordKeys(record)) {
                emitted = this.writeRecordEntry(key, record[key], emitted);
            }
            this.write('}');
        }
        finally {
            this.ancestors.delete(record);
        }
    }
    writeRecordEntry(key, prop, emitted) {
        if (!isJsonPropertyCandidate(prop))
            return emitted;
        const prefix = `${emitted > 0 ? ',' : ''}${JSON.stringify(key)}:`;
        if (isStreamableScalar(prop)) {
            this.write(`${prefix}${JSON.stringify(prop)}`);
            return emitted + 1;
        }
        if (typeof prop === 'object' && prop !== null && isStreamableContainer(prop)) {
            this.write(prefix);
            this.writeValue(prop, key);
            return emitted + 1;
        }
        const holderPrefix = `{${JSON.stringify(key)}:`;
        const wrapped = JSON.stringify({ [key]: sortJsonValue(prop) });
        if (wrapped === '{}')
            return emitted;
        this.write(`${prefix}${wrapped.slice(holderPrefix.length, -1)}`);
        return emitted + 1;
    }
    enter(container) {
        if (this.ancestors.has(container)) {
            throw new TypeError('Converting circular structure to JSON');
        }
        this.ancestors.add(container);
    }
    flush() {
        if (this.buffer.length === 0)
            return;
        this.hash.update(this.buffer);
        this.buffer = '';
    }
}
const CANONICAL_ARRAY_INDEX = /^(?:0|[1-9]\d*)$/u;
const MAX_ARRAY_INDEX = 0xffffffff - 1;
/**
 * Matches `Object.keys(Object.fromEntries(Object.keys(record).sort()...))`:
 * ECMAScript `OrdinaryOwnPropertyKeys` places canonical array indices
 * (`0 <= index < 2^32 - 1`) in ascending numeric order ahead of string keys.
 */
function sortedCanonicalRecordKeys(record) {
    const indices = [];
    const strings = [];
    for (const key of Object.keys(record)) {
        const index = canonicalArrayIndex(key);
        if (index !== undefined)
            indices.push(index);
        else
            strings.push(key);
    }
    indices.sort((left, right) => left - right);
    strings.sort();
    return [...indices.map(String), ...strings];
}
function canonicalArrayIndex(key) {
    if (!CANONICAL_ARRAY_INDEX.test(key))
        return undefined;
    const index = Number(key);
    return index <= MAX_ARRAY_INDEX ? index : undefined;
}
function isJsonPropertyCandidate(value) {
    if (value === undefined || typeof value === 'symbol')
        return false;
    if (typeof value === 'function')
        return hasCallableToJson(value);
    return true;
}
function isStreamableScalar(value) {
    return (value === null ||
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean' ||
        typeof value === 'bigint');
}
function hasCallableToJson(value) {
    return ((typeof value === 'object' || typeof value === 'function') &&
        value !== null &&
        'toJSON' in value &&
        typeof Reflect.get(value, 'toJSON') === 'function');
}
function isStreamableContainer(value) {
    return !hasCallableToJson(value) && (Array.isArray(value) || isPlainRecord(value));
}
function sortJsonValue(value) {
    if (Array.isArray(value))
        return Array.from(value, sortJsonValue);
    if (!isPlainRecord(value))
        return value;
    return Object.fromEntries(Object.keys(value)
        .sort()
        .map((key) => [key, sortJsonValue(value[key])]));
}
function isPlainRecord(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}
//# sourceMappingURL=canonical-record.js.map