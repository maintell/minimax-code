const MAX_AUTOSTART_LIMIT = 100;
/** Rebuilds a state from contract fields only; any unknown or invalid field rejects it. */
export function parseMiniAppAutostartState(value) {
    if (!isPlainRecord(value) || !hasOnlyKeys(value, ['pluginId', 'enabled', 'limit'])) {
        return null;
    }
    const { pluginId, enabled, limit } = value;
    if (typeof pluginId !== 'string' || !pluginId || pluginId.length > 256)
        return null;
    if (typeof enabled !== 'boolean')
        return null;
    if (typeof limit !== 'number' ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > MAX_AUTOSTART_LIMIT) {
        return null;
    }
    return { pluginId, enabled, limit };
}
function hasOnlyKeys(value, keys) {
    return Object.keys(value).every((key) => keys.includes(key));
}
function isPlainRecord(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}
//# sourceMappingURL=miniapp-autostart.js.map