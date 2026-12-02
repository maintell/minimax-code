export const COMPACTION_CONFIG_DEFAULTS = {
    defaultCacheTtlSeconds: 3600,
    requestShape: 'shared_prefix',
};
const MODEL_MODES = new Set(['off', 'cache_expired', 'always']);
const REQUEST_SHAPES = new Set(['shared_prefix', 'isolated']);
/**
 * config.yaml `compaction`; every invalid value falls back field by field. `modelMode` has no
 * fixed default: the caller passes the one the `beta.compactionModel` rollout resolved, so an
 * explicit `modelMode` still wins over the build default.
 */
export function parseCompactionConfig(raw, options) {
    const value = isRecord(raw) ? raw : {};
    const model = nonEmptyString(value.model);
    return {
        ...(model === undefined ? {} : { model, ...compactionModelLevel(value) }),
        modelMode: MODEL_MODES.has(value.modelMode)
            ? value.modelMode
            : options.defaultModelMode,
        defaultCacheTtlSeconds: positiveSafeInteger(value.defaultCacheTtlSeconds) ??
            COMPACTION_CONFIG_DEFAULTS.defaultCacheTtlSeconds,
        requestShape: REQUEST_SHAPES.has(value.requestShape)
            ? value.requestShape
            : COMPACTION_CONFIG_DEFAULTS.requestShape,
    };
}
/** `modelVariant` / `modelThinking`, parsed the way `defaultModelVariant` / `defaultModelThinking` are. */
function compactionModelLevel(value) {
    const effort = isRecord(value.modelThinking)
        ? nonEmptyString(value.modelThinking.effort)
        : undefined;
    return {
        ...(typeof value.modelVariant === 'string' ? { modelVariant: value.modelVariant } : {}),
        ...(effort === undefined ? {} : { modelThinking: { effort } }),
    };
}
function nonEmptyString(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
function positiveSafeInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
//# sourceMappingURL=compaction-config.js.map