/**
 * Token and literal vocabularies for element props. The renderer maps token names to host design
 * tokens.
 */
export const SPACING_TOKENS = ['1', '1.5', '2', '3', '4', '5', '6'];
export const SIZE_TOKENS = ['xs', 'sm', 'base', 'lg'];
export const WEIGHT_TOKENS = ['default', 'medium', 'semibold'];
export const TONE_TOKENS = [
    'primary',
    'secondary',
    'tertiary',
    'accent',
    'danger',
    'success',
    'warning',
];
export const DIMENSION_MAX = 4096;
export const Z_INDEX_MAX = 20;
export function isHexColor(value) {
    return (typeof value === 'string' &&
        /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(value));
}
export function isColorValue(value) {
    return TONE_TOKENS.some((tone) => tone === value) || isHexColor(value);
}
export function isPercentWidth(value) {
    return typeof value === 'string' && /^(?:100|[1-9]\d?)%$/.test(value);
}
export function isSignedPercent(value) {
    return typeof value === 'string' && /^(?:0|-?(?:100|[1-9]\d?))%$/.test(value);
}
export function isDimensionValue(value) {
    return ((typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= DIMENSION_MAX) ||
        isPercentWidth(value));
}
export function isOffsetValue(value) {
    return ((typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= -DIMENSION_MAX &&
        value <= DIMENSION_MAX) ||
        isSignedPercent(value));
}
export function isOpacityValue(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}
export const DISPLAY_VALUES = ['flex', 'none'];
export const VISIBILITY_VALUES = [
    'visible',
    'hidden',
];
export const POSITION_VALUES = ['relative', 'absolute'];
export const ALIGN_SELF_VALUES = [
    'auto',
    'start',
    'center',
    'end',
    'stretch',
];
export const PORTAL_TARGETS = ['site'];
export function isPortalValue(value) {
    return typeof value === 'boolean' || value === 'site';
}
export const RADIUS_TOKENS = ['sm', 'md', 'lg', 'full'];
export const BOX_DIRECTIONS = ['row', 'column'];
export const BOX_ALIGNS = ['start', 'center', 'end', 'stretch'];
export const BOX_JUSTIFIES = ['start', 'center', 'end', 'between'];
/** Visibility/display of an element while its hover `scope` is hovered. */
export const HOVER_DISPLAYS = ['flex', 'none', 'show', 'hide'];
export const BUTTON_VARIANTS = ['default', 'plain'];
/** A drawing hint: `dismiss` draws a compact close control, with `label` as its accessible name. */
export const BUTTON_ROLES = ['dismiss'];
/**
 * `Icon` is a value type, not an element: a closed set of names the renderer maps to host icon
 * components. Unknown names render as nothing; custom SVG is not accepted.
 */
export const ICON_NAMES = [
    'plus',
    'minus',
    'check',
    'close',
    'search',
    'refresh',
    'settings',
    'edit',
    'trash',
    'copy',
    'link',
    'external-link',
    'file',
    'folder',
    'code',
    'terminal',
    'play',
    'stop',
    'kanban',
    'list',
    'info',
    'warning',
    'error',
    'star',
    'user',
    'clock',
    'calendar',
    'bug',
    'branch',
    'plugin',
    'chevron-right',
    'chevron-down',
    'more',
];
/** `Icon.plus === 'plus'`; any prop typed `IconName` also accepts the string literal. */
export const Icon = Object.freeze(Object.fromEntries(ICON_NAMES.map((name) => [name, name])));
//# sourceMappingURL=tokens.js.map