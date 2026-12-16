export const PROJECT_BOUND_MINIAPP_MAX_LENGTH = 128;
const CONTROL_CHARACTER = /\p{Cc}/u;
function boundedText(value) {
    if (typeof value !== 'string')
        return null;
    const trimmed = value.trim();
    if (trimmed.length < 1 || trimmed.length > PROJECT_BOUND_MINIAPP_MAX_LENGTH)
        return null;
    return CONTROL_CHARACTER.test(trimmed) ? null : trimmed;
}
/** A record from JSON (or a bare object literal), never a class instance or array. */
function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}
export function parseProjectBoundMiniApp(value) {
    if (!isPlainObject(value))
        return null;
    // Own keys, including non-enumerable and symbol ones: only the two persisted fields may exist.
    const keys = Reflect.ownKeys(value);
    if (keys.length !== 2 || !keys.includes('pluginId') || !keys.includes('displayName'))
        return null;
    const pluginId = boundedText(value.pluginId);
    const displayName = boundedText(value.displayName);
    return pluginId && displayName ? { pluginId, displayName } : null;
}
/** Undefined means no supported canonical value; null is an explicit unbind. */
export function parseProjectBoundMiniAppMetadata(json) {
    try {
        const metadata = JSON.parse(json ?? '{}');
        if (!isPlainObject(metadata) || !Object.hasOwn(metadata, 'boundMiniApp')) {
            return undefined;
        }
        const value = metadata.boundMiniApp;
        return value === null ? null : (parseProjectBoundMiniApp(value) ?? undefined);
    }
    catch {
        return undefined;
    }
}
export function serializeProjectBoundMiniAppPatch(value) {
    return JSON.stringify({
        boundMiniApp: value === null
            ? null
            : { pluginId: value.pluginId.trim(), displayName: value.displayName.trim() },
    });
}
//# sourceMappingURL=project-bound-miniapp.js.map