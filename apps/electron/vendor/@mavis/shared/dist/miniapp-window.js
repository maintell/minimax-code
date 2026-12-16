/** Main passes the opaque handle id to the Mini App preload through Chromium argv. */
export const MINIAPP_SURFACE_ID_ARGUMENT_PREFIX = '--mavis-miniapp-surface-id=';
/**
 * `surface.window` manifest fields: the whitelisted `BaseWindowConstructorOptions`
 * passthrough for a popped-out Mini App window. Position, `parent`, `title`, and
 * close behavior are never declarable; the Host always applies those itself.
 * `clickThrough` is also the ceiling for the page's runtime window `update`.
 */
export const MINIAPP_SURFACE_WINDOW_DIMENSION_FIELDS = [
    'width',
    'height',
    'minWidth',
    'minHeight',
];
export const MINIAPP_SURFACE_WINDOW_BOOLEAN_FIELDS = [
    'resizable',
    'frame',
    'transparent',
    'alwaysOnTop',
    'skipTaskbar',
    'clickThrough',
];
export const MINIAPP_SURFACE_WINDOW_FIELDS = [
    ...MINIAPP_SURFACE_WINDOW_DIMENSION_FIELDS,
    ...MINIAPP_SURFACE_WINDOW_BOOLEAN_FIELDS,
];
export const MINIAPP_SURFACE_WINDOW_DIMENSION_MIN = 200;
export const MINIAPP_SURFACE_WINDOW_DIMENSION_MAX = 10_000;
const MINIAPP_SURFACE_WINDOW_FIELD_SET = new Set(MINIAPP_SURFACE_WINDOW_FIELDS);
const MINIAPP_SURFACE_WINDOW_MIN_PAIRS = [
    ['minWidth', 'width'],
    ['minHeight', 'height'],
];
function isSurfaceWindowDimension(value) {
    return (typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= MINIAPP_SURFACE_WINDOW_DIMENSION_MIN &&
        value <= MINIAPP_SURFACE_WINDOW_DIMENSION_MAX);
}
/**
 * The full `surface.window` rule set, shared by the manifest reader and the
 * Electron broker (which re-validates instead of trusting the Utility side).
 * Returns a copy holding only the declared fields; `undefined` values count as absent.
 */
export function validateMiniAppSurfaceWindow(value) {
    if (!isPlainRecord(value))
        return { ok: false, reason: 'surface.window must be an object' };
    if (Object.keys(value).some((key) => !MINIAPP_SURFACE_WINDOW_FIELD_SET.has(key))) {
        return { ok: false, reason: 'surface.window contains an unknown field' };
    }
    const window = {};
    for (const key of MINIAPP_SURFACE_WINDOW_DIMENSION_FIELDS) {
        const entry = value[key];
        if (entry === undefined)
            continue;
        if (!isSurfaceWindowDimension(entry)) {
            return {
                ok: false,
                reason: `surface.window.${key} must be an integer between ${MINIAPP_SURFACE_WINDOW_DIMENSION_MIN} and ${MINIAPP_SURFACE_WINDOW_DIMENSION_MAX}`,
            };
        }
        window[key] = entry;
    }
    for (const [minKey, key] of MINIAPP_SURFACE_WINDOW_MIN_PAIRS) {
        const min = window[minKey];
        const size = window[key];
        if (min !== undefined && size !== undefined && min > size) {
            return {
                ok: false,
                reason: `surface.window.${minKey} must not exceed surface.window.${key}`,
            };
        }
    }
    for (const key of MINIAPP_SURFACE_WINDOW_BOOLEAN_FIELDS) {
        const entry = value[key];
        if (entry === undefined)
            continue;
        if (typeof entry !== 'boolean') {
            return { ok: false, reason: `surface.window.${key} must be a boolean` };
        }
        window[key] = entry;
    }
    // Electron transparent windows require an explicit frameless surface.
    if (window.transparent === true && window.frame !== false) {
        return {
            ok: false,
            reason: 'surface.window.transparent requires surface.window.frame to be false',
        };
    }
    return { ok: true, value: window };
}
export const MINIAPP_WINDOW_ERROR_CODES = [
    'inline_mode',
    'not_permitted',
    'busy',
    'result_unknown',
    'invalid_request',
];
const MINIAPP_WINDOW_PATCH_DIMENSIONS = ['width', 'height'];
const MINIAPP_WINDOW_PATCH_COORDINATES = ['x', 'y'];
/** No manifest equivalent; a wide but bounded runtime range keeps a malformed patch from being unbounded. */
const MINIAPP_WINDOW_COORDINATE_MAX = 100_000;
const MINIAPP_WINDOW_PATCH_BOOLEANS = [
    'visible',
    'resizable',
    'alwaysOnTop',
    'clickThrough',
    'skipTaskbar',
];
/** Declared once in the manifest (`surface.window`); a runtime patch never changes them. */
const MINIAPP_WINDOW_CONSTRUCTION_ONLY_KEYS = new Set([
    'frame',
    'transparent',
    'minWidth',
    'minHeight',
]);
const MINIAPP_WINDOW_PATCH_KEYS = new Set([
    'mode',
    ...MINIAPP_WINDOW_PATCH_DIMENSIONS,
    ...MINIAPP_WINDOW_PATCH_COORDINATES,
    ...MINIAPP_WINDOW_PATCH_BOOLEANS,
]);
function isPlainRecord(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}
function readPatchValue(key, value) {
    if (key === 'mode')
        return value === 'inline' || value === 'window';
    if (MINIAPP_WINDOW_PATCH_DIMENSIONS.includes(key)) {
        return (typeof value === 'number' &&
            Number.isFinite(value) &&
            value > 0 &&
            value <= MINIAPP_SURFACE_WINDOW_DIMENSION_MAX);
    }
    if (MINIAPP_WINDOW_PATCH_COORDINATES.includes(key)) {
        return (typeof value === 'number' &&
            Number.isFinite(value) &&
            Math.abs(value) <= MINIAPP_WINDOW_COORDINATE_MAX);
    }
    return typeof value === 'boolean';
}
/**
 * Shared by the preload and Main so both boundaries enforce one allowlist.
 * Non-object / unknown key / wrong type -> `invalid_request`; a construction-only
 * manifest key (`frame`, `transparent`, `minWidth`, `minHeight`) -> `not_permitted`.
 * `undefined` values are treated as absent.
 */
export function parseMiniAppWindowPatch(value) {
    if (!isPlainRecord(value))
        return { ok: false, code: 'invalid_request' };
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
    if (entries.some(([key]) => !MINIAPP_WINDOW_PATCH_KEYS.has(key) && !MINIAPP_WINDOW_CONSTRUCTION_ONLY_KEYS.has(key))) {
        return { ok: false, code: 'invalid_request' };
    }
    if (entries.some(([key]) => MINIAPP_WINDOW_CONSTRUCTION_ONLY_KEYS.has(key))) {
        return { ok: false, code: 'not_permitted' };
    }
    if (entries.some(([key, entry]) => !readPatchValue(key, entry))) {
        return { ok: false, code: 'invalid_request' };
    }
    return { ok: true, patch: Object.fromEntries(entries) };
}
const MINIAPP_WINDOW_OPTION_NUMBERS = [
    'width',
    'height',
    'minWidth',
    'minHeight',
    'x',
    'y',
];
const MINIAPP_WINDOW_OPTION_BOOLEANS = [
    'visible',
    'resizable',
    'frame',
    'transparent',
    'alwaysOnTop',
    'clickThrough',
    'skipTaskbar',
];
function parseMiniAppWindowOptions(value) {
    if (!isPlainRecord(value))
        return null;
    const options = {};
    for (const key of MINIAPP_WINDOW_OPTION_NUMBERS) {
        const entry = value[key];
        if (typeof entry !== 'number' || !Number.isFinite(entry))
            return null;
        options[key] = entry;
    }
    for (const key of MINIAPP_WINDOW_OPTION_BOOLEANS) {
        const entry = value[key];
        if (typeof entry !== 'boolean')
            return null;
        options[key] = entry;
    }
    // Built only from the two key lists above, so the key order is fixed too
    // (the preload compares states by their JSON).
    return options;
}
/** Rebuilds a state from only the contract fields; anything else is dropped. */
export function parseMiniAppWindowState(value) {
    if (!isPlainRecord(value))
        return null;
    const behavior = value.modeChangeReloadsPage === true ? { modeChangeReloadsPage: true } : {};
    if (value.mode === 'inline')
        return { mode: 'inline', ...behavior };
    if (value.mode !== 'window')
        return null;
    const window = parseMiniAppWindowOptions(value.window);
    return window ? { mode: 'window', window, ...behavior } : null;
}
/** Page-facing allowlist: `not_found` and unknown codes are not representable here. */
export function parseMiniAppWindowResult(value) {
    if (!isPlainRecord(value))
        return null;
    if (value.success === true) {
        const state = parseMiniAppWindowState(value.state);
        return state ? { success: true, state } : null;
    }
    const code = MINIAPP_WINDOW_ERROR_CODES.find((candidate) => candidate === value.code);
    return value.success === false && code ? { success: false, code } : null;
}
//# sourceMappingURL=miniapp-window.js.map