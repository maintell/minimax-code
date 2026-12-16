import { EN_RUNTIME_TRANSLATIONS, } from './en.js';
import { ZH_HANS_RUNTIME_TRANSLATIONS } from './zh-Hans.js';
const DEFAULT_RUNTIME_LOCALE = 'en';
const SUPPORTED_ELECTRON_LOCALE_LANGUAGES = new Set(['en', 'zh']);
const RUNTIME_TRANSLATIONS = {
    en: EN_RUNTIME_TRANSLATIONS,
    'zh-Hans': ZH_HANS_RUNTIME_TRANSLATIONS,
};
/** Extract the canonical language subtag from a BCP 47 locale. */
export function getRuntimeLocaleLanguage(locale) {
    const candidate = locale?.trim().replace(/_/gu, '-');
    if (!candidate)
        return DEFAULT_RUNTIME_LOCALE;
    try {
        return new Intl.Locale(candidate).language.toLowerCase();
    }
    catch {
        return candidate.split('-')[0]?.toLowerCase() || DEFAULT_RUNTIME_LOCALE;
    }
}
function resolveRuntimeLocale(locale) {
    return getRuntimeLocaleLanguage(locale) === 'zh' ? 'zh-Hans' : DEFAULT_RUNTIME_LOCALE;
}
/**
 * Resolve the effective runtime locale in Electron / CLI / headless processes:
 * prefers a supported `MAVIS_ELECTRON_LOCALE` (`en` / `en-*` / `zh` / `zh-*`),
 * then falls back to `Intl`, POSIX `LANG`, and `'en'`.
 */
export function resolveRuntimeProcessLocale(env = globalThis.process?.env) {
    const electronLocale = env?.MAVIS_ELECTRON_LOCALE?.trim();
    if (electronLocale &&
        SUPPORTED_ELECTRON_LOCALE_LANGUAGES.has(getRuntimeLocaleLanguage(electronLocale))) {
        return electronLocale.replace(/_/gu, '-');
    }
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
    if (intlLocale)
        return intlLocale;
    const lang = env?.LANG?.split('.')[0]?.replace(/_/gu, '-');
    return lang || DEFAULT_RUNTIME_LOCALE;
}
export function translateRuntimeText(locale, key) {
    return RUNTIME_TRANSLATIONS[resolveRuntimeLocale(locale)][key];
}
//# sourceMappingURL=index.js.map