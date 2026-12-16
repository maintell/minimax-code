import { BACKDROP_BLUR_MAX } from './sites.js';
import { parseThemeHex } from './theme-derive.js';
/**
 * The one shape rule of `backdrop.glass`: the runtime reads an author's argument with it and the
 * window the answer it gets. Only the fields named come back, a tint in canonical hex.
 */
export function checkBackdropGlass(value) {
    if (value === false)
        return { ok: true, glass: false };
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return { ok: false, field: 'glass' };
    }
    const { blur, tint, opacity, ...rest } = value;
    const unknown = Object.keys(rest).find((name) => rest[name] !== undefined);
    if (unknown !== undefined)
        return { ok: false, field: `glass.${unknown}` };
    if (!isNumberIn(blur, BACKDROP_BLUR_MAX))
        return { ok: false, field: 'glass.blur' };
    const hex = typeof tint === 'string' ? parseThemeHex(tint) : undefined;
    if (tint !== undefined && hex === undefined)
        return { ok: false, field: 'glass.tint' };
    if (!isNumberIn(opacity, 1))
        return { ok: false, field: 'glass.opacity' };
    return {
        ok: true,
        glass: {
            ...(blur === undefined ? {} : { blur }),
            ...(hex === undefined ? {} : { tint: hex }),
            ...(opacity === undefined ? {} : { opacity }),
        },
    };
}
/** Absent, or a number from 0 to `max`. */
function isNumberIn(value, max) {
    return value === undefined || (typeof value === 'number' && value >= 0 && value <= max);
}
//# sourceMappingURL=backdrop-glass.js.map