/**
 * Render tree validator shared by the renderer and the `extension test` harness: structure, token
 * props and caps, without a schema library. Objects are closed (an unknown key fails), and
 * closed-set values that render as nothing when unknown (icons, hover tone and display) become
 * `undefined` instead of failing the subtree. The cleaned value is a copy; the input is untouched.
 */
import { SVG_SIZE_MAX, SVG_SOURCE_MAX } from './catalog.js';
import { LINK_HREF_MAX_LENGTH } from './link-href.js';
import { BOX_ALIGNS, BOX_DIRECTIONS, BOX_JUSTIFIES, BUTTON_ROLES, BUTTON_VARIANTS, HOVER_DISPLAYS, ICON_NAMES, isColorValue, isPercentWidth, RADIUS_TOKENS, SIZE_TOKENS, SPACING_TOKENS, TONE_TOKENS, WEIGHT_TOKENS, } from './tokens.js';
import { checkRenderTreeLimits } from './tree-limits.js';
import { TREE_LIMITS } from './tree.js';
const KEY_MAX_LENGTH = 256;
const SHORT_STRING_MAX_LENGTH = 256;
const ok = (value) => ({ ok: true, value });
const fail = (path, message, category = 'invalid_type', aborted = true) => ({
    ok: false,
    path,
    message,
    category,
    aborted,
});
function isRecord(value) {
    return (typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        !(value instanceof Date) &&
        !(value instanceof Map) &&
        !(value instanceof Set) &&
        !('then' in value &&
            typeof value.then === 'function' &&
            'catch' in value &&
            typeof value.catch === 'function'));
}
function hasOwn(value, key) {
    return Object.prototype.hasOwnProperty.call(value, key);
}
const optional = (field) => (value, path) => value === undefined ? ok(undefined) : field(value, path);
/** Any invalid value becomes `undefined`: the renderer draws nothing for it. */
const lenient = (field) => (value, path) => {
    const result = field(value, path);
    return result.ok ? result : ok(undefined);
};
const string = (max) => (value, path) => {
    if (typeof value !== 'string')
        return fail(path, 'Expected a string');
    return value.length > max
        ? fail(path, `String longer than ${max}`, 'too_big', false)
        : ok(value);
};
/**
 * What breaks the prop contract of a string `Svg.source` before its markup is read: `too-long`
 * (over `SVG_SOURCE_MAX` UTF-16 code units) or `blank`; `undefined` for a source the markup check
 * may scan. This validator refuses the first two with the whole tree (`invalid-svg`), and the
 * Worker exit leaves them to it rather than scanning them.
 */
export function svgSourcePropFault(source) {
    if (source.length > SVG_SOURCE_MAX)
        return 'too-long';
    return source.trim() === '' ? 'blank' : undefined;
}
/** `Svg.source`: a string with no `svgSourcePropFault`. */
const svgSource = (value, path) => {
    if (typeof value !== 'string')
        return fail(path, 'Expected a string');
    const fault = svgSourcePropFault(value);
    if (fault === 'too-long') {
        return fail(path, `String longer than ${SVG_SOURCE_MAX}`, 'too_big', false);
    }
    return fault === 'blank' ? fail(path, 'Empty SVG source', 'too_small', false) : ok(value);
};
/** `Svg.width` / `Svg.height`: CSS pixels, finite, above 0 and at most `SVG_SIZE_MAX`. */
const svgSize = (value, path) => {
    if (typeof value !== 'number')
        return fail(path, 'Expected a number');
    return Number.isFinite(value) && value > 0 && value <= SVG_SIZE_MAX
        ? ok(value)
        : fail(path, `Expected a size above 0 and at most ${SVG_SIZE_MAX}`, 'too_big', false);
};
const oneOf = (values) => (value, path) => typeof value === 'string' && values.includes(value)
    ? ok(value)
    : fail(path, `Expected one of ${values.join(' | ')}`);
const boolean = (value, path) => typeof value === 'boolean' ? ok(value) : fail(path, 'Expected a boolean');
/** A whole number within `[min, max]`. */
const integer = (min, max) => (value, path) => {
    if (typeof value !== 'number' || Number.isNaN(value))
        return fail(path, 'Expected a number');
    if (!Number.isInteger(value))
        return fail(path, 'Expected integer', 'invalid_type', false);
    if (value < min)
        return fail(path, `Number smaller than ${min}`, 'too_small', false);
    return value > max ? fail(path, `Number greater than ${max}`, 'too_big', false) : ok(value);
};
/** A string with visible text, at most `max` long. */
const nonBlank = (max) => (value, path) => {
    if (typeof value !== 'string')
        return fail(path, 'Expected a string');
    if (value.length > max)
        return fail(path, `String longer than ${max}`, 'too_big', false);
    return value.trim() === '' ? fail(path, 'Blank string', 'too_small', false) : ok(value);
};
/**
 * An optional number that keeps "not written" apart from "written but not finite": absent stays
 * `undefined`, while `null`, `NaN` and `Infinity` (all `null` after JSON) become `null`.
 */
const figure = (value, path) => {
    if (value === undefined)
        return ok(undefined);
    if (value === null)
        return ok(null);
    if (typeof value !== 'number')
        return fail(path, 'Expected a number');
    return ok(Number.isFinite(value) ? value : null);
};
/** A tone token or a hex color; fails like `oneOf` so token-only failures stay unchanged. */
const colorValue = (value, path) => isColorValue(value)
    ? ok(value)
    : fail(path, `Expected one of ${TONE_TOKENS.join(' | ')} or a hex color`);
/** A whole percentage from `"1%"` to `"100%"`. */
const percentWidth = (value, path) => isPercentWidth(value) ? ok(value) : fail(path, 'Expected a percentage from 1% to 100%');
/** `Svg.width`: a `percentWidth` string, else `svgSize` pixels. */
const svgWidth = (value, path) => typeof value === 'string' ? percentWidth(value, path) : svgSize(value, path);
const handle = (value, path) => {
    if (!isRecord(value))
        return fail(path, 'Expected a callback handle');
    return object({
        plugin: (plugin, at) => typeof plugin !== 'string'
            ? fail(at, 'Expected a string')
            : plugin.length === 0
                ? fail(at, 'Empty plugin', 'too_small', false)
                : ok(plugin),
        handle: (id, at) => {
            if (typeof id !== 'number' || Number.isNaN(id))
                return fail(at, 'Expected a number');
            if (!Number.isInteger(id))
                return fail(at, 'Expected integer', 'invalid_type', false);
            return id < 0 ? fail(at, 'Negative handle', 'too_small', false) : ok(id);
        },
    })(value, path);
};
const literal = (expected) => (value, path) => value === expected ? ok(value) : fail(path, `Expected "${expected}"`);
const array = (item) => (value, path) => {
    if (!Array.isArray(value))
        return fail(path, 'Expected an array');
    const out = [];
    let failure;
    for (let index = 0; index < value.length; index += 1) {
        const result = item(value[index], [...path, index]);
        if (!result.ok)
            failure = failure ? { ...failure, aborted: failure.aborted || result.aborted } : result;
        else
            out.push(result.value);
    }
    return failure ?? ok(out);
};
/** Closed object: declared keys are checked in order, then any other key fails. */
const object = (shape) => (value, path) => {
    if (!isRecord(value))
        return fail(path, 'Expected an object');
    const out = {};
    let failure;
    for (const [key, field] of Object.entries(shape)) {
        const result = field(value[key], [...path, key]);
        if (!result.ok)
            failure = failure ? { ...failure, aborted: failure.aborted || result.aborted } : result;
        else if (key !== '__proto__' && (result.value !== undefined || key in value))
            out[key] = result.value;
    }
    const keys = [];
    for (const key in value)
        if (!hasOwn(shape, key))
            keys.push(key);
    return (failure ??
        (keys.length === 0 ? ok(out) : fail(path, 'Unknown key', 'unrecognized_keys', false)));
};
function elementFields(limits, node) {
    const text = string(limits.maxTextLength);
    const optionalText = optional(text);
    const shortText = optional(string(SHORT_STRING_MAX_LENGTH));
    const spacing = optional(oneOf(SPACING_TOKENS));
    const tone = optional(oneOf(TONE_TOKENS));
    const color = optional(colorValue);
    const size = optional(oneOf(SIZE_TOKENS));
    const flag = optional(boolean);
    const callback = optional(handle);
    const element = (type, props, children) => object({
        type: literal(type),
        key: optional(string(KEY_MAX_LENGTH)),
        props: object(props),
        ...(children ? { children: optional(array(children)) } : {}),
    });
    return {
        Box: element('Box', {
            padding: spacing,
            gap: spacing,
            direction: optional(oneOf(BOX_DIRECTIONS)),
            align: optional(oneOf(BOX_ALIGNS)),
            justify: optional(oneOf(BOX_JUSTIFIES)),
            wrap: flag,
            grow: flag,
            border: flag,
            radius: optional(oneOf(RADIUS_TOKENS)),
            background: color,
            hover: optional(object({
                background: lenient(oneOf(TONE_TOKENS)),
                display: lenient(oneOf(HOVER_DISPLAYS)),
            })),
            scope: shortText,
            width: optional(percentWidth),
            shrink: flag,
            scrollX: flag,
            paddingX: spacing,
            paddingY: spacing,
        }, node),
        Text: element('Text', {
            size,
            weight: optional(oneOf(WEIGHT_TOKENS)),
            tone: color,
            background: color,
            truncate: flag,
            mono: flag,
            tabular: flag,
            maxLines: optional(integer(1, 100)),
        }, text),
        Markdown: element('Markdown', { text, dim: flag }),
        Code: element('Code', { source: text, language: shortText, wrap: flag }),
        Tag: element('Tag', { label: text, tone }),
        Button: element('Button', {
            label: text,
            tone,
            size,
            disabled: flag,
            icon: lenient(oneOf(ICON_NAMES)),
            variant: optional(oneOf(BUTTON_VARIANTS)),
            role: optional(oneOf(BUTTON_ROLES)),
            onPress: callback,
        }),
        Input: element('Input', {
            value: optionalText,
            placeholder: optionalText,
            label: optionalText,
            rows: optional(integer(1, 12)),
            submitLabel: optional(nonBlank(64)),
            onInput: callback,
            onSubmit: callback,
        }),
        Select: element('Select', {
            value: optionalText,
            options: array(object({ value: text, label: text })),
            label: optionalText,
            onSelect: callback,
        }),
        Switch: element('Switch', { checked: boolean, label: optionalText, onChange: callback }),
        Spinner: element('Spinner', { label: optionalText }),
        Progress: element('Progress', {
            label: nonBlank(SHORT_STRING_MAX_LENGTH),
            value: figure,
            max: figure,
            valueText: shortText,
            tone: color,
        }),
        Link: element('Link', { href: string(LINK_HREF_MAX_LENGTH), label: shortText, size }, text),
        Svg: element('Svg', {
            source: svgSource,
            alt: shortText,
            width: optional(svgWidth),
            height: optional(svgSize),
        }),
    };
}
/** Builds a validator for one set of caps (a site's tree profile) and element allow-list. */
export function createRenderTreeValidator(limits = TREE_LIMITS, options = {}) {
    const allowed = options.elements ? new Set(options.elements) : undefined;
    const text = string(limits.maxTextLength);
    const hostNode = object({ type: literal('host') });
    const host = options.coreKind === 'none'
        ? (_value, path) => fail(path, 'This site has no host view to draw', 'custom', false)
        : hostNode;
    const node = (value, path) => {
        const result = rawNode(value, path);
        // Match the old string/discriminated-object union: only non-aborted branches expose their
        // issue path. A structural failure reports the union root, not a nested speculative path.
        return !result.ok && result.aborted ? fail(path, 'Invalid input', 'invalid_union') : result;
    };
    const rawNode = (value, path) => {
        if (typeof value === 'string')
            return text(value, path);
        if (!isRecord(value))
            return fail(path, 'Expected a text or element node');
        if (value.type === 'host')
            return host(value, path);
        const type = value.type;
        if (allowed && typeof type === 'string' && hasOwn(elements, type) && !allowed.has(type)) {
            return fail([...path, 'type'], `${type} is not allowed on this site`, 'custom', false);
        }
        const field = typeof type === 'string' && hasOwn(elements, type)
            ? elements[type]
            : undefined;
        return field ? field(value, path) : fail([...path, 'type'], 'Unknown element type');
    };
    const elements = elementFields(limits, node);
    const nodes = array(node);
    return Object.freeze({
        node: (value) => node(value, []),
        tree: (value) => {
            const violation = checkRenderTreeLimits(value, limits);
            if (violation)
                return fail([], `Render tree exceeds limits: ${violation.kind}`, 'custom');
            const result = (Array.isArray(value) ? nodes : node)(value, []);
            return (!result.ok && result.aborted ? fail([], 'Invalid input', 'invalid_union') : result);
        },
    });
}
//# sourceMappingURL=tree-validator.js.map