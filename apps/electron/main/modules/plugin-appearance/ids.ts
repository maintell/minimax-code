import { createHash } from "node:crypto";
import { isPluginAppearanceItemId } from "@mavis/shared/plugin-appearance";
/**
 * Host-side identifiers for plugin appearance. Plugin keys, item ids and content digests come
 * from plugin packages, so everything that becomes a path segment, URL host or persisted
 * appearance value is derived through a hash instead of being used verbatim.
 */
export { isPluginAppearanceValue } from "@mavis/shared/desktop-appearance";

function sha256Hex(value) {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}
/** 16 hex chars; the cache directory and the `mcode-appearance://` host of one plugin. */
export function pluginKeyHash(pluginKey) {
    return sha256Hex(`plugin-key\u0000${pluginKey}`).slice(0, 16);
}
/** 24 hex chars; the cache directory of one published content version. */
export function contentDigestKey(contentDigest) {
    return sha256Hex(`content-digest\u0000${contentDigest}`).slice(0, 24);
}
/** Persisted in `appearance.themePackId` (39 chars, within the 80-char limit). */
export function pluginThemeValue(ref) {
    return `plugin:${sha256Hex(`theme\u0000${ref.pluginKey}\u0000${ref.itemId}`).slice(0, 32)}`;
}
/** Persisted in `preferences.uiFontFamily` / `codeFontFamily`. */
export function pluginFontValue(ref) {
    return `plugin:${sha256Hex(`font\u0000${ref.pluginKey}\u0000${ref.itemId}`).slice(0, 32)}`;
}
/** The item id rule declarations are validated against, so every accepted item can be used. */
export let isSafeItemId = isPluginAppearanceItemId;
export function fontUnitName(fontId) {
    return `font-${fontId}`;
}
export function wallpaperUnitName(wallpaperId) {
    return `wallpaper-${wallpaperId}`;
}
export function pageUnitName(slot) {
    return `page-${slot}`;
}
export function sameRef(left, right) {
    return !!left && !!right && left.pluginKey === right.pluginKey && left.itemId === right.itemId;
}
