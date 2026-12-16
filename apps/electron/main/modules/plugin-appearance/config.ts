import { PLUGIN_WALLPAPER_ADJUSTMENT_KEYS, PLUGIN_WALLPAPER_FALLBACK_ADJUSTMENTS, clampPluginWallpaperAdjustment } from "@mavis/shared/plugin-appearance";
export let PLUGIN_APPEARANCE_SELECTION_KINDS = [
    'theme',
    'uiFont',
    'codeFont',
    'wallpaper',
    'boot',
    'pet',
];
export function createDefaultPluginAppearanceConfig() {
    return {
        selections: {},
        settings: {},
        wallpaperAdjustments: {},
        settingsPackageRoots: {},
        petNoticeShown: [],
        bootDeclinedPluginKeys: [],
    };
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const MAX_KEY_LENGTH = 512;
const MAX_PATH_LENGTH = 4096;
function isShortString(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= MAX_KEY_LENGTH;
}
export function normalizePluginAppearanceRef(value) {
    if (!isRecord(value))
        return null;
    if (!isShortString(value.pluginKey) || !isShortString(value.itemId))
        return null;
    return { pluginKey: value.pluginKey, itemId: value.itemId };
}
function normalizeSettingValue(value) {
    if (typeof value === 'boolean' || typeof value === 'string')
        return value;
    if (typeof value === 'number' && Number.isFinite(value))
        return value;
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
        return [...value];
    }
    return undefined;
}
function normalizeBounds(value) {
    if (!isRecord(value))
        return undefined;
    const { x, y, width, height } = value;
    if ([x, y, width, height].every((item) => typeof item === 'number' && Number.isFinite(item)) &&
        width > 0 &&
        height > 0) {
        return { x: x, y: y, width: width, height: height };
    }
    return undefined;
}
export function normalizePluginAppearanceConfig(value) {
    const config = createDefaultPluginAppearanceConfig();
    if (!isRecord(value))
        return config;
    if (isRecord(value.selections)) {
        for (const kind of PLUGIN_APPEARANCE_SELECTION_KINDS) {
            const ref = normalizePluginAppearanceRef(value.selections[kind]);
            if (ref)
                config.selections[kind] = ref;
        }
    }
    if (isRecord(value.settings)) {
        for (const [pluginKey, values] of Object.entries(value.settings)) {
            if (!isShortString(pluginKey) || !isRecord(values))
                continue;
            const normalized = {};
            for (const [key, raw] of Object.entries(values)) {
                const settingValue = normalizeSettingValue(raw);
                if (settingValue !== undefined)
                    normalized[key] = settingValue;
            }
            config.settings[pluginKey] = normalized;
        }
    }
    if (isRecord(value.wallpaperAdjustments)) {
        for (const [pluginKey, values] of Object.entries(value.wallpaperAdjustments)) {
            if (!isShortString(pluginKey) || !isRecord(values))
                continue;
            const normalized = {};
            for (const key of WALLPAPER_ADJUSTMENT_KEYS) {
                const adjustment = clampWallpaperAdjustment(key, values[key]);
                if (adjustment !== undefined)
                    normalized[key] = adjustment;
            }
            config.wallpaperAdjustments[pluginKey] = normalized;
        }
    }
    if (isRecord(value.settingsPackageRoots)) {
        for (const [pluginKey, rootPath] of Object.entries(value.settingsPackageRoots)) {
            if ((config.settings[pluginKey] !== undefined ||
                config.wallpaperAdjustments[pluginKey] !== undefined) &&
                typeof rootPath === 'string' &&
                rootPath.length > 0 &&
                rootPath.length <= MAX_PATH_LENGTH) {
                config.settingsPackageRoots[pluginKey] = rootPath;
            }
        }
    }
    const bounds = normalizeBounds(value.petBounds);
    if (bounds)
        config.petBounds = bounds;
    if (Array.isArray(value.petNoticeShown)) {
        config.petNoticeShown = [...new Set(value.petNoticeShown.filter(isShortString))];
    }
    if (isShortString(value.bootAutoSelectedPluginKey)) {
        config.bootAutoSelectedPluginKey = value.bootAutoSelectedPluginKey;
    }
    if (Array.isArray(value.bootDeclinedPluginKeys)) {
        config.bootDeclinedPluginKeys = [
            ...new Set(value.bootDeclinedPluginKeys.filter(isShortString)),
        ];
    }
    return config;
}
/**
 * Wallpaper adjustment ranges and fallback values come from `@mavis/shared/plugin-appearance`,
 * the same module the renderer uses for its sliders, so each only changes in one place.
 */
export let WALLPAPER_ADJUSTMENT_KEYS = PLUGIN_WALLPAPER_ADJUSTMENT_KEYS;
export let DEFAULT_WALLPAPER_ADJUSTMENTS = PLUGIN_WALLPAPER_FALLBACK_ADJUSTMENTS;
export function clampWallpaperAdjustment(key, value) {
    return clampPluginWallpaperAdjustment(key, value);
}
export function hasPluginAppearanceSelections(config) {
    return PLUGIN_APPEARANCE_SELECTION_KINDS.some((kind) => config.selections[kind] !== undefined);
}
