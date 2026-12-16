/**
 * `theme.set`'s argument, read once: the shape check, the anchor rules, the palette floor and the
 * derivation every mode goes through. The host (`services/theme.service.ts`) reads a call with it,
 * and so does the authoring test driver — a test then refuses exactly what the host refuses instead
 * of recording an effect the host would have rejected.
 *
 * It lives under `sdk/` rather than next to the service because the packaged test Worker resolves
 * only the modules `asarUnpack` copies out of the archive (see `test/helpers/worker-import-chain.ts`),
 * and `sdk/**` is one of them. Nothing here touches a session record; the service owns that.
 */
import { BACKDROP_BLUR_MAX, BACKDROP_DEFAULT_APPEARANCE, BACKDROP_DIM_MAX, BACKDROP_SCENE_MAX, checkBackdropGlass, deriveThemeModes, MINIMUM_TEXT_CONTRAST, MIN_THEME_ANCHORS, parseThemeHex, REQUIRED_THEME_ANCHORS, THEME_ANCHOR_NAMES, } from '@mavis/shared/plugin-extension';
import { ExtensionServiceError } from '../errors.js';
const REQUIRED_ANCHORS = REQUIRED_THEME_ANCHORS;
const MIN_ANCHORS = MIN_THEME_ANCHORS;
/** Both modes are derived at `set` time: the window can switch to either without asking again. */
const MODES = Object.freeze(['light', 'dark']);
/**
 * The one reading of a `theme.set` argument. A malformed argument throws `ARGUMENT_INVALID` and a
 * palette that cannot be read throws `THEME_PALETTE_REJECTED`, both before any caller touches the
 * session.
 */
export function planThemeSet(arg) {
    const { backdrop, colors } = parseThemeSet(arg);
    if (colors === undefined)
        return { backdrop };
    const derived = deriveColors(colors);
    return {
        backdrop,
        colors: derived.colors,
        ...(derived.scheme === undefined ? {} : { scheme: derived.scheme }),
    };
}
/**
 * The anchors into a full pack, every mode at once, because the window can switch between them
 * without another `set`. A palette that is unreadable is refused whole, with the pair and the ratio
 * the author has to fix; the verdict is on the anchors as written, measured before any correction.
 *
 * Anchors given per mode are judged per mode, and the message says which; one set for both has one
 * verdict and names no mode.
 */
function deriveColors(named) {
    const halves = named.kind === 'flat' ? { light: named.anchors, dark: named.anchors } : named.anchors;
    const derived = deriveThemeModes(halves);
    const written = MODES.filter((mode) => halves[mode] !== undefined);
    const rejections = named.kind === 'flat'
        ? [rejectionOf('colors', derived.light)]
        : written.map((mode) => rejectionOf(`colors.${mode}`, derived[mode]));
    const refused = rejections.filter((line) => line !== undefined);
    if (refused.length > 0) {
        throw new ExtensionServiceError('THEME_PALETTE_REJECTED', refused.join('; '));
    }
    // Only both halves leave light and dark to the user. A flat set and a single half derive one pack
    // for both modes, and the window wears it in the scheme its panels came out in.
    const single = named.kind === 'flat' || written.length === 1;
    return {
        colors: {
            anchors: named.anchors,
            modes: { light: derived.light.modeData, dark: derived.dark.modeData },
            accessibility: { light: derived.light.accessibility, dark: derived.dark.accessibility },
            diagnostics: written.flatMap((mode) => derived[mode].diagnostics.map((line) => `${mode}: ${line}`)),
        },
        ...(single ? { scheme: derived.light.scheme } : {}),
    };
}
function rejectionOf(field, { reject }) {
    if (!reject)
        return undefined;
    const { pair, ratio } = reject;
    return `theme.set ${field}: ${pair[0]} on ${pair[1]} reads ${ratio.toFixed(2)}:1 as declared, below the ${MINIMUM_TEXT_CONTRAST}:1 floor; change one of these two anchors`;
}
const DEFAULT_BACKDROP = Object.freeze({
    scene: '',
    ...BACKDROP_DEFAULT_APPEARANCE,
});
/**
 * Normalizes a `theme.set` argument: at least one attribute, and none this build does not know, so
 * a theme written for another build is refused instead of half applied. A malformed argument throws
 * `ARGUMENT_INVALID`, so the author sees it in the audit row.
 */
function parseThemeSet(arg) {
    if (!isPlainObject(arg)) {
        throw new ExtensionServiceError('ARGUMENT_INVALID', 'theme.set takes a { backdrop?, colors? } object');
    }
    const { backdrop, colors } = knownKeys('theme.set', arg, ['backdrop', 'colors']);
    if (backdrop === undefined && colors === undefined) {
        throw new ExtensionServiceError('ARGUMENT_INVALID', 'theme.set names at least one of backdrop, colors; theme.clear removes the theme');
    }
    return {
        backdrop: backdrop === undefined ? DEFAULT_BACKDROP : parseBackdrop(backdrop),
        ...(colors === undefined ? {} : { colors: parseColors(colors) }),
    };
}
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * Shape first: `colors: null` or `colors: 5` is a malformed argument, never an empty one, so it can
 * neither crash the read nor clear another plugin's theme. A `light` or `dark` key makes it one set
 * of anchors per mode; anything else is read as one set for both.
 */
function parseColors(colors) {
    const read = requireObject('colors', colors);
    const keys = Object.keys(read).filter((key) => read[key] !== undefined);
    if (!keys.some(isMode))
        return { kind: 'flat', anchors: parseAnchors('colors', read) };
    const unknown = keys.find((key) => !isMode(key));
    if (unknown !== undefined) {
        throw new ExtensionServiceError('ARGUMENT_INVALID', `theme.set colors names "${unknown}" next to light / dark; put every anchor in one of them, or name neither`);
    }
    const halves = {};
    for (const mode of MODES) {
        if (read[mode] === undefined)
            continue;
        const field = `colors.${mode}`;
        halves[mode] = parseAnchors(field, requireObject(field, read[mode]));
    }
    return { kind: 'halves', anchors: halves };
}
function isMode(key) {
    return MODES.includes(key);
}
function requireObject(field, value) {
    if (!isPlainObject(value)) {
        throw new ExtensionServiceError('ARGUMENT_INVALID', `theme.set ${field} must be an object`);
    }
    return value;
}
/** The fields of a closed object; an attribute off the list is refused by name, never dropped. */
function knownKeys(owner, value, known) {
    const unknown = Object.keys(value).find((key) => value[key] !== undefined && !known.includes(key));
    if (unknown !== undefined) {
        throw new ExtensionServiceError('ARGUMENT_INVALID', unknownKey(owner, unknown, known));
    }
    return value;
}
function parseBackdrop(value) {
    const { scene, blur, dim, glass } = knownKeys('theme.set backdrop', requireObject('backdrop', value), ['scene', 'blur', 'dim', 'glass']);
    if (typeof scene !== 'string' || scene.length === 0 || scene.length > BACKDROP_SCENE_MAX) {
        throw new ExtensionServiceError('ARGUMENT_INVALID', `theme.set backdrop.scene is a non-empty name of at most ${BACKDROP_SCENE_MAX} characters`);
    }
    return {
        scene,
        blur: numberIn(blur, [0, BACKDROP_BLUR_MAX], BACKDROP_DEFAULT_APPEARANCE.blur, 'backdrop.blur'),
        dim: numberIn(dim, [0, BACKDROP_DIM_MAX], BACKDROP_DEFAULT_APPEARANCE.dim, 'backdrop.dim'),
        ...(glass === undefined ? {} : { glass: parseGlass(glass) }),
    };
}
/** Only the fields the author named: the window fills the rest with its own. */
function parseGlass(value) {
    const checked = checkBackdropGlass(value);
    if (checked.ok)
        return checked.glass;
    throw new ExtensionServiceError('ARGUMENT_INVALID', glassProblem(checked.field));
}
function glassProblem(field) {
    switch (field) {
        case 'glass':
            return 'theme.set backdrop.glass must be an object, or false for none';
        case 'glass.blur':
            return numberRule('backdrop.glass.blur', [0, BACKDROP_BLUR_MAX]);
        case 'glass.opacity':
            return numberRule('backdrop.glass.opacity', [0, 1]);
        case 'glass.tint':
            return hexRule('backdrop.glass.tint');
        default:
            return unknownKey('theme.set backdrop.glass', field.slice('glass.'.length), [
                'blur',
                'tint',
                'opacity',
            ]);
    }
}
function numberRule(field, [min, max]) {
    return `theme.set ${field} is a number between ${min} and ${max}`;
}
function hexRule(field) {
    return `theme.set ${field} is a hex color: #rgb, #rgba, #rrggbb or #rrggbbaa, such as #1b2430`;
}
function unknownKey(owner, name, known) {
    return `${owner} does not take "${name}"; it takes ${known.join(', ')}`;
}
function numberIn(value, range, fallback, field) {
    return value === undefined ? fallback : requireNumber(value, range, field);
}
function requireNumber(value, range, field) {
    const [min, max] = range;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        throw new ExtensionServiceError('ARGUMENT_INVALID', numberRule(field, range));
    }
    return value;
}
/**
 * The syntax check is `parseThemeHex`, the same function `normalizeHex` is built on, so `#fff` is
 * accepted here *and* expanded there rather than passing one and being absorbed as grey by the
 * other.
 */
function requireHex(value, field) {
    const hex = typeof value === 'string' ? parseThemeHex(value) : undefined;
    if (hex === undefined) {
        throw new ExtensionServiceError('ARGUMENT_INVALID', hexRule(field));
    }
    return hex;
}
/** One named anchor: a known name and a color, in the canonical form the derivation reads. */
function parseAnchor(field, name, value) {
    if (!THEME_ANCHOR_NAMES.includes(name)) {
        throw new ExtensionServiceError('ARGUMENT_INVALID', `theme.set ${field} names an unknown anchor "${name}"; use ${THEME_ANCHOR_NAMES.join(', ')}`);
    }
    return requireHex(value, `${field}.${name}`);
}
function parseAnchors(field, colors) {
    const anchors = {};
    for (const [name, value] of Object.entries(colors)) {
        anchors[name] = parseAnchor(field, name, value);
    }
    const count = Object.keys(anchors).length;
    // The table has exactly as many anchors as a theme may name, so only the floor can be missed.
    if (count < MIN_ANCHORS) {
        throw new ExtensionServiceError('ARGUMENT_INVALID', `theme.set ${field} takes at least ${MIN_ANCHORS} anchors, one entry each`);
    }
    for (const required of REQUIRED_ANCHORS) {
        if (anchors[required] === undefined) {
            throw new ExtensionServiceError('ARGUMENT_INVALID', `theme.set ${field} needs "${required}"; without it nothing can be made readable`);
        }
    }
    return anchors;
}
//# sourceMappingURL=theme-set.js.map