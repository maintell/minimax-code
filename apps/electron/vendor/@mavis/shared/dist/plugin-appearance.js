/**
 * Plugin appearance contract shared by the plugin reader (local runtime), the Electron
 * main process and the renderer. A plugin declares its appearance in
 * `appearance/appearance.json`, referenced by `.minimax-plugin/plugin.json#appearance`.
 *
 * Everything here is data: the host applies themes and fonts itself and only loads
 * page slots (`boot`, `pet`) as static pages in a sandbox. See
 * `.harness/docs/specs/plugin-page-slots/spec.md`.
 */
export const PLUGIN_APPEARANCE_DECLARATION_PATH = 'appearance/appearance.json';
export const PLUGIN_APPEARANCE_SCHEMA_VERSION = 1;
/** Spec 1.7: one appearance item (font, wallpaper image, wallpaper video or poster, page file). */
export const PLUGIN_APPEARANCE_MAX_FILE_BYTES = 100 * 1024 * 1024;
/** Spec 1.7: one page slot's page directory. */
export const PLUGIN_APPEARANCE_MAX_PAGE_DIRECTORY_BYTES = 200 * 1024 * 1024;
/**
 * The whole package of a plugin that declares appearance, derived from the two limits above: room
 * for a full page directory and two of the largest single items. It stays a finite number on
 * purpose — a package cannot lift its own package-level limits by declaring appearance — and it is
 * the same budget the official archive path applies. It is a cap on the package, not the sum of
 * what the item rules allow: a package whose items each pass but together exceed it, or that
 * holds one file larger than it, is rejected as a whole.
 */
export const PLUGIN_APPEARANCE_MAX_PACKAGE_BYTES = PLUGIN_APPEARANCE_MAX_PAGE_DIRECTORY_BYTES + 2 * PLUGIN_APPEARANCE_MAX_FILE_BYTES;
export const PLUGIN_APPEARANCE_FONT_EXTENSIONS = ['.woff2', '.ttf', '.otf'];
/** Spec 2.9: wallpaper images and video posters. */
export const PLUGIN_WALLPAPER_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp'];
export const PLUGIN_WALLPAPER_VIDEO_EXTENSIONS = ['.mp4', '.webm'];
export const PLUGIN_PAGE_SLOTS = ['boot', 'pet'];
/** Longest value a `text` plugin setting accepts; the host rejects longer ones (spec 6.2). */
export const PLUGIN_SETTING_TEXT_MAX_LENGTH = 10_000;
export const PLUGIN_WALLPAPER_ADJUSTMENT_KEYS = ['blur', 'dim', 'readingSurfaceOpacity'];
export const PLUGIN_WALLPAPER_ADJUSTMENT_RANGES = {
    blur: { min: 0, max: 30 },
    dim: { min: 0, max: 70 },
    readingSurfaceOpacity: { min: 0, max: 100 },
};
/**
 * Adjustments of a plugin wallpaper that declares no defaults: the values a wallpaper the user
 * uploads starts with (`getDefaultWallpaperAppearance()` in the renderer, kept equal by a test).
 */
export const PLUGIN_WALLPAPER_FALLBACK_ADJUSTMENTS = {
    blur: 10,
    dim: 22,
    readingSurfaceOpacity: 60,
};
/** Clamps one adjustment into its range; undefined for a value that is not a finite number. */
export function clampPluginWallpaperAdjustment(key, value) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return undefined;
    const range = PLUGIN_WALLPAPER_ADJUSTMENT_RANGES[key];
    return Math.min(range.max, Math.max(range.min, value));
}
const ITEM_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
/** The id of a theme, font, wallpaper or setting: what a declaration may use and the host accepts. */
export function isPluginAppearanceItemId(value) {
    return typeof value === 'string' && ITEM_ID.test(value);
}
/** Largest radius a theme may set, in px: the bound of both the declaration check and the renderer. */
export const PLUGIN_THEME_MAX_RADIUS = 64;
/**
 * Theme token names a theme may set. The bundled theme packs use these same lists
 * (`THEME_PACK_COLOR_TOKENS` / `THEME_PACK_CODE_TOKENS` in the renderer are these arrays).
 */
export { THEME_CODE_TOKENS as PLUGIN_THEME_CODE_TOKENS, THEME_COLOR_TOKENS as PLUGIN_THEME_COLOR_TOKENS, } from './plugin-extension/theme-tokens.js';
/**
 * Reader diagnostics. `DECLARATION_INVALID` drops the whole appearance; the item codes drop one
 * theme, font, wallpaper, page or setting; `FIELD_IGNORED` drops one unknown field (e.g. `iconStyle`, `css`).
 * A diagnostic names the item or field, never its value.
 */
export const PLUGIN_APPEARANCE_DIAGNOSTIC_CODES = [
    'APPEARANCE_DECLARATION_INVALID',
    'APPEARANCE_ITEM_INVALID',
    'APPEARANCE_ITEM_TOO_LARGE',
    'APPEARANCE_FIELD_IGNORED',
    'APPEARANCE_DIAGNOSTICS_TRUNCATED',
];
//# sourceMappingURL=plugin-appearance.js.map