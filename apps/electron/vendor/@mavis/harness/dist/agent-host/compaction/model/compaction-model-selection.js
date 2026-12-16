/**
 * Which model runs one compaction. Pure: every fact it needs is an input, so the
 * decision table can be asserted cell by cell.
 *
 * `cache_expired` only swaps the model when the checkpoint request could not read the
 * main request's prompt cache anyway — either the request is already isolated, or the
 * cache has gone cold. A warm cache keeps the Turn's model, which is the only way the
 * shared-prefix request still hits it.
 */
export function selectCompactionModel(input) {
    const facts = { ttlMs: input.cacheTtlMs, ttlSource: input.ttlSource };
    const idleMs = input.lastModelRequestAtMs === undefined
        ? undefined
        : Math.max(0, input.nowMs - input.lastModelRequestAtMs);
    const withIdle = (selection) => ({
        ...selection,
        ...facts,
        ...(idleMs === undefined ? {} : { idleMs }),
    });
    switch (input.mode) {
        case 'off':
            return withIdle({ use: 'turn', reason: 'mode_off' });
        case 'always':
            return withIdle(unusableDedicatedModel(input) ?? { use: 'dedicated', reason: 'always' });
        case 'cache_expired': {
            const unusable = unusableDedicatedModel(input);
            if (unusable)
                return withIdle(unusable);
            if (input.requestShape === 'isolated') {
                return withIdle({ use: 'dedicated', reason: 'isolated_request' });
            }
            return withIdle(cacheState(input, idleMs));
        }
        default: {
            const exhaustive = input.mode;
            throw new RangeError(`Unsupported compaction model mode: ${String(exhaustive)}`);
        }
    }
}
/** Why the configured compaction model cannot replace the Turn's route, or `undefined` when it can. */
function unusableDedicatedModel(input) {
    const compactionModelKey = input.compactionModelKey?.trim();
    if (!compactionModelKey)
        return { use: 'turn', reason: 'no_model' };
    const runtimeKey = input.compactionModelRuntimeKey?.trim();
    // Either form naming the Turn's route means one model: a configured key that already is the
    // runtime key, or one the runtime translated (an OAuth custom provider runs under its bare
    // provider key). The runtime withholds the translation when two routes share a name.
    if (sameModelKey(compactionModelKey, input.turnModelKey) ||
        (runtimeKey !== undefined && runtimeKey !== '' && sameModelKey(runtimeKey, input.turnModelKey))) {
        return { use: 'turn', reason: 'same_model' };
    }
    return undefined;
}
/** Whether the Turn's route could still read its own prompt cache for this request. */
function cacheState(input, idleMs) {
    // Another model wrote the newest answer, so this route's prompt cache is not readable
    // however recent it is: the prefix it would hit was never written by this model.
    const lastModelKey = input.lastModelRequestModelKey?.trim();
    if (lastModelKey && !sameModelKey(lastModelKey, input.turnModelKey)) {
        return { use: 'dedicated', reason: 'model_changed' };
    }
    // A session that never sent a request has no warm cache to lose.
    if (idleMs === undefined || idleMs > input.cacheTtlMs) {
        return { use: 'dedicated', reason: 'cache_expired' };
    }
    return { use: 'turn', reason: 'cache_warm' };
}
/**
 * Two keys name the same route only when they are the same key.
 *
 * `custom_provider:<id>/<model>` and `<id>/<model>` are two different routes: the first is a
 * user-owned provider, the second an entry of the `provider` tree, with its own endpoint and
 * credentials. Configuration allows both to carry the same `<id>`, so dropping the prefix
 * would call a same-named pair the same model and read a cache neither of them wrote.
 */
function sameModelKey(compactionModelKey, turnModelKey) {
    return compactionModelKey.trim() === turnModelKey.trim();
}
//# sourceMappingURL=compaction-model-selection.js.map