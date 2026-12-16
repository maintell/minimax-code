import { PluginDesktopFacadeError } from './plugin-selector.js';
/** Opaque page cursors and page sizes of the Desktop plugin list endpoints. */
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
export function decodeInstalledCursor(value, filter) {
    if (!value)
        return undefined;
    const parsed = decodeCursor(value);
    if (parsed.version !== 1 || parsed.kind !== 'installed' || parsed.filter !== filter) {
        throw new PluginDesktopFacadeError('PLUGIN_CURSOR_INVALID');
    }
    return readInstalledStage(parsed, filter);
}
function readInstalledStage(parsed, filter) {
    if (parsed.stage === 'snapshot' && isOffset(parsed.offset)) {
        return { version: 1, kind: 'installed', filter, stage: 'snapshot', offset: parsed.offset };
    }
    throw new PluginDesktopFacadeError('PLUGIN_CURSOR_INVALID');
}
export function decodeLocalCursor(value, filter, category) {
    if (!value)
        return undefined;
    const parsed = decodeCursor(value);
    if (parsed.version !== 1 ||
        parsed.kind !== 'marketplace-local' ||
        parsed.filter !== filter ||
        parsed.category !== category ||
        !isOffset(parsed.offset)) {
        throw new PluginDesktopFacadeError('PLUGIN_CURSOR_INVALID');
    }
    return { version: 1, kind: 'marketplace-local', filter, category, offset: parsed.offset };
}
export function encodeCursor(value) {
    return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}
function decodeCursor(value) {
    try {
        const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            return parsed;
        }
    }
    catch {
        // Mapped to the stable cursor error below.
    }
    throw new PluginDesktopFacadeError('PLUGIN_CURSOR_INVALID');
}
export function pageLimit(value) {
    if (value === undefined)
        return DEFAULT_LIMIT;
    if (!Number.isInteger(value) || value <= 0) {
        throw new PluginDesktopFacadeError('PLUGIN_LIMIT_INVALID');
    }
    return Math.min(value, MAX_LIMIT);
}
function isOffset(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
//# sourceMappingURL=page-cursor.js.map