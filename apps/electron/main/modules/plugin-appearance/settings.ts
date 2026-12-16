import { PLUGIN_SETTING_TEXT_MAX_LENGTH } from "@mavis/shared/plugin-appearance";
/** Plugin settings declared in `appearance.json` (spec 6.2); the host owns values and validation. */
function isStringArray(value) {
    return Array.isArray(value) && value.every((item) => typeof item === 'string');
}
function isUniqueSubset(value, allowed) {
    return new Set(value).size === value.length && value.every((item) => allowed.includes(item));
}
export function isValidPluginSettingValue(declaration, value) {
    switch (declaration.type) {
        case 'boolean':
            return typeof value === 'boolean';
        case 'select':
            return (typeof value === 'string' && declaration.options.some((option) => option.value === value));
        case 'multiselect':
            return (isStringArray(value) &&
                isUniqueSubset(value, declaration.options.map((option) => option.value)));
        case 'number':
            return (typeof value === 'number' &&
                Number.isFinite(value) &&
                (declaration.min === undefined || value >= declaration.min) &&
                (declaration.max === undefined || value <= declaration.max));
        case 'text':
            return typeof value === 'string' && value.length <= PLUGIN_SETTING_TEXT_MAX_LENGTH;
        case 'files':
            return isStringArray(value) && isUniqueSubset(value, declaration.files);
        default:
            return false;
    }
}
export function defaultPluginSettingValue(declaration) {
    if (declaration.default !== undefined &&
        isValidPluginSettingValue(declaration, declaration.default)) {
        return Array.isArray(declaration.default) ? [...declaration.default] : declaration.default;
    }
    switch (declaration.type) {
        case 'boolean':
            return false;
        case 'select':
            return declaration.options[0]?.value ?? '';
        case 'number':
            return declaration.min ?? 0;
        case 'text':
            return '';
        case 'multiselect':
        case 'files':
            return [];
        default:
            return '';
    }
}
/** Current values: stored values that are still valid for the declaration, defaults otherwise. */
export function resolvePluginSettingValues(declarations, stored) {
    const values = {};
    for (const declaration of declarations) {
        const storedValue = stored?.[declaration.key];
        values[declaration.key] =
            storedValue !== undefined && isValidPluginSettingValue(declaration, storedValue)
                ? Array.isArray(storedValue)
                    ? [...storedValue]
                    : storedValue
                : defaultPluginSettingValue(declaration);
    }
    return values;
}
/** Accepts only declared keys with valid values; any violation rejects the whole patch. */
export function validatePluginSettingsPatch(declarations, patch) {
    if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
        return { ok: false, message: 'settings must be an object' };
    }
    const values = {};
    for (const [key, value] of Object.entries(patch)) {
        const declaration = declarations.find((item) => item.key === key);
        if (!declaration)
            return { ok: false, message: `undeclared setting: ${key}` };
        if (!isValidPluginSettingValue(declaration, value)) {
            return { ok: false, message: `invalid value for setting: ${key}` };
        }
        values[key] = Array.isArray(value) ? [...value] : value;
    }
    return { ok: true, values };
}
