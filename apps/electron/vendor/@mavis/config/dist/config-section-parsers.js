export function parsePluginsConfig(raw) {
    if (raw === undefined)
        return { forbidden: [] };
    if (raw === null ||
        typeof raw !== 'object' ||
        Array.isArray(raw) ||
        (Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null)) {
        throw new Error('Invalid plugins config: expected an object.');
    }
    const { forbidden } = raw;
    if (forbidden === undefined)
        return { forbidden: [] };
    if (!Array.isArray(forbidden)) {
        throw new Error('Invalid plugins.forbidden config: expected an array of plugin names.');
    }
    const names = new Set();
    for (const [index, name] of forbidden.entries()) {
        if (!isPluginNameEntry(name)) {
            throw new Error(`Invalid plugins.forbidden[${index}]: expected a non-empty plugin name string.`);
        }
        names.add(normalizePluginName(name));
    }
    return { forbidden: [...names] };
}
/** What counts as one plugins.forbidden entry; the parser and the fail-closed path share it. */
function isPluginNameEntry(value) {
    return typeof value === 'string' && value.trim() !== '';
}
/**
 * How plugin names compare against plugins.forbidden: trimmed, NFKC, lowercased.
 * Every place that enforces the deny-list uses this, so it cannot drift from
 * what the list stores.
 */
export function normalizePluginName(name) {
    return name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}
/**
 * The plugins.forbidden names that are still readable in an invalid plugins
 * section. Failing closed keeps them: dropping the list would load official
 * plugins the user turned off.
 */
export function readableForbiddenPlugins(raw) {
    const forbidden = raw != null && typeof raw === 'object' && !Array.isArray(raw)
        ? raw.forbidden
        : undefined;
    if (!Array.isArray(forbidden))
        return [];
    return [...new Set(forbidden.filter(isPluginNameEntry).map(normalizePluginName))];
}
export function parseStartupRecoveryFault(raw) {
    if (!raw || typeof raw !== 'object')
        return {};
    const step = Reflect.get(raw, 'step');
    const mode = Reflect.get(raw, 'mode');
    if (typeof step !== 'string' || (mode !== 'hang' && mode !== 'fail'))
        return {};
    return { startupRecoveryFault: { step, mode } };
}
/** A test fault section kept as written when it is an object; its owner checks its fields. */
export function parseTestFault(key, raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return {};
    return { [key]: raw };
}
const MAX_PLUGIN_APPEARANCE_READY_DELAY_SECONDS = 600;
const MAX_PLUGIN_APPEARANCE_FONT_NAMES = 10_000;
const MAX_PLUGIN_APPEARANCE_FONT_NAME_LENGTH = 100;
/** A list of font family names for the system font test switches; null when malformed. */
function parseFontNameList(value) {
    if (!Array.isArray(value))
        return undefined;
    const names = value
        .filter((name) => typeof name === 'string' &&
        name.trim().length > 0 &&
        name.length <= MAX_PLUGIN_APPEARANCE_FONT_NAME_LENGTH)
        .slice(0, MAX_PLUGIN_APPEARANCE_FONT_NAMES);
    return names.length > 0 ? names : undefined;
}
/**
 * `pluginAppearanceStartupFault: { runtimeReadyDelaySeconds: 45 }`, `{ runtimeStart: fail }`,
 * `{ accountInit: fail }`, `{ accountInitDelaySeconds: 20 }`, `{ reducedMotion: true }`,
 * `{ bootOverlay: off }`, or the system font switches `{ systemFonts: fail }`,
 * `{ systemFontsDelaySeconds: 6 }`, `{ systemFontsList: [Georgia] }`,
 * `{ systemFontsGenerate: 2500 }` and `{ systemFontsExtra: [NoSuchFont-Fixture] }`. Anything else
 * is dropped.
 */
export function parsePluginAppearanceStartupFault(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return {};
    const delay = Reflect.get(raw, 'runtimeReadyDelaySeconds');
    const start = Reflect.get(raw, 'runtimeStart');
    const accountInit = Reflect.get(raw, 'accountInit');
    const accountInitDelay = Reflect.get(raw, 'accountInitDelaySeconds');
    const reducedMotion = Reflect.get(raw, 'reducedMotion');
    const bootOverlay = Reflect.get(raw, 'bootOverlay');
    const systemFonts = Reflect.get(raw, 'systemFonts');
    const systemFontsDelay = Reflect.get(raw, 'systemFontsDelaySeconds');
    const systemFontsGenerate = Reflect.get(raw, 'systemFontsGenerate');
    const fault = {};
    const delaySeconds = (value) => typeof value === 'number' &&
        Number.isFinite(value) &&
        value > 0 &&
        value <= MAX_PLUGIN_APPEARANCE_READY_DELAY_SECONDS
        ? Math.round(value * 1000)
        : undefined;
    const readyDelayMs = delaySeconds(delay);
    if (readyDelayMs !== undefined)
        fault.runtimeReadyDelayMs = readyDelayMs;
    if (start === 'fail')
        fault.failRuntimeStart = true;
    if (accountInit === 'fail')
        fault.failAccountInit = true;
    const accountInitDelayMs = delaySeconds(accountInitDelay);
    if (accountInitDelayMs !== undefined)
        fault.accountInitDelayMs = accountInitDelayMs;
    if (reducedMotion === true)
        fault.reducedMotion = true;
    if (bootOverlay === 'off')
        fault.skipBootOverlay = true;
    if (systemFonts === 'fail')
        fault.failSystemFonts = true;
    const systemFontsDelayMs = delaySeconds(systemFontsDelay);
    if (systemFontsDelayMs !== undefined)
        fault.systemFontsDelayMs = systemFontsDelayMs;
    const systemFontsList = parseFontNameList(Reflect.get(raw, 'systemFontsList'));
    if (systemFontsList)
        fault.systemFontsList = systemFontsList;
    if (typeof systemFontsGenerate === 'number' &&
        Number.isInteger(systemFontsGenerate) &&
        systemFontsGenerate > 0 &&
        systemFontsGenerate <= MAX_PLUGIN_APPEARANCE_FONT_NAMES) {
        fault.systemFontsGenerate = systemFontsGenerate;
    }
    const systemFontsExtra = parseFontNameList(Reflect.get(raw, 'systemFontsExtra'));
    if (systemFontsExtra)
        fault.systemFontsExtra = systemFontsExtra;
    return Object.keys(fault).length > 0 ? { pluginAppearanceStartupFault: fault } : {};
}
export function parseNotificationsConfig(raw) {
    if (raw == null || typeof raw !== 'object' || Array.isArray(raw))
        return undefined;
    const obj = raw;
    return {
        branchFinish: typeof obj.branchFinish === 'boolean' ? obj.branchFinish : false,
    };
}
//# sourceMappingURL=config-section-parsers.js.map