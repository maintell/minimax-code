/**
 * Settings that change what Bunny or its tasks do, read as one snapshot and diffed against the
 * last recorded values. Only keys that matter for replay are kept, and secret-looking config
 * leaves are reduced to a hash so the history never holds credentials.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { settingKey } from './store.js';
/** Counters that move on their own and do not steer behavior. */
const NOISY_KEY = /(?:^|\.)telemetry(?:\.|$)/u;
/** Main-store preferences that affect a Bunny run. */
const PREFERENCE_PREFIXES = ['bunny.', 'llm-context-inspector.', 'memoryV2.'];
/** Top-level config keys that change Bunny or its tasks: models, permissions, Bunny switches, memory. */
const CONFIG_KEYS = [
    'permissionMode',
    'defaultModel',
    'defaultModelVariant',
    'defaultModelThinking',
    'bunny',
    'memory',
];
const SECRET_KEY = /api[-_]?key|token|secret|password|credential|authorization|cookie/iu;
const MAX_DEPTH = 6;
function parseRows(rows, keep) {
    const out = {};
    for (const row of rows) {
        if (!keep(row.key) || NOISY_KEY.test(row.key))
            continue;
        try {
            out[row.key] = JSON.parse(row.valueJson);
        }
        catch {
            out[row.key] = { unparsed: row.valueJson };
        }
    }
    return out;
}
export function bunnySettingValues(rows) {
    return parseRows(rows, () => true);
}
export function preferenceValues(rows) {
    return parseRows(rows, (key) => PREFERENCE_PREFIXES.some((prefix) => key.startsWith(prefix)));
}
/** Flattens the kept config subtrees into dotted leaves, e.g. `bunny.verdictGate`. */
export function configValues(config) {
    const out = {};
    if (!config || typeof config !== 'object')
        return out;
    const visit = (value, path, depth) => {
        const leaf = path.slice(path.lastIndexOf('.') + 1);
        if (SECRET_KEY.test(leaf) && value !== undefined && value !== null) {
            out[path] = {
                redactedSha256: createHash('sha256')
                    .update(JSON.stringify(value))
                    .digest('hex')
                    .slice(0, 16),
            };
            return;
        }
        if (value && typeof value === 'object' && !Array.isArray(value) && depth < MAX_DEPTH) {
            for (const [key, child] of Object.entries(value))
                visit(child, `${path}.${key}`, depth + 1);
            return;
        }
        if (value !== undefined)
            out[path] = value;
    };
    for (const key of CONFIG_KEYS)
        visit(config[key], key, 0);
    return out;
}
/**
 * Records for every key whose value differs from `known` (updated in place). A key missing from
 * the snapshot is recorded as removed.
 */
export function diffSettings(known, snapshot, context) {
    const records = [];
    for (const store of Object.keys(snapshot)) {
        const values = snapshot[store] ?? {};
        const prefix = settingKey(store, '');
        for (const [key, value] of Object.entries(values)) {
            const id = settingKey(store, key);
            const had = known.has(id);
            const old = known.get(id);
            if (had && isDeepStrictEqual(old, value))
                continue;
            records.push({
                kind: 'setting',
                ...context,
                store,
                key,
                ...(had ? { old } : {}),
                new: value,
            });
            known.set(id, value);
        }
        for (const id of [...known.keys()]) {
            if (!id.startsWith(prefix))
                continue;
            const key = id.slice(prefix.length);
            if (Object.prototype.hasOwnProperty.call(values, key))
                continue;
            records.push({ kind: 'setting', ...context, store, key, old: known.get(id), removed: true });
            known.delete(id);
        }
    }
    return records;
}
//# sourceMappingURL=settings.js.map