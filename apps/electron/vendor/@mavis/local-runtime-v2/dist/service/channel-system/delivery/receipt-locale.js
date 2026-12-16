/**
 * Locale resolution for channel-facing receipt/notice text.
 *
 * Migration copy (MR1) of the two tiny v1 helpers the channel system used
 * (`runtime/locale.ts` + `utils/locale.ts`). Copied instead of imported
 * because the v1 modules sit outside the migrated ownership and hold no
 * state; the language detection itself stays in @mavis/shared/runtime-i18n.
 */
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import { getRuntimeLocaleLanguage, resolveRuntimeProcessLocale } from '@mavis/shared/runtime-i18n';
/** Electron locale first; system locale fallback for CLI/headless hosts. */
export function resolveLocalRuntimeLocale() {
    return resolveRuntimeProcessLocale();
}
export function isChineseLocale(locale) {
    return getRuntimeLocaleLanguage(locale) === 'zh';
}
/**
 * Whether channel-system status cards, notices, and placeholders should render in English.
 *
 * - Explicit `locale`: follows `getRuntimeLocaleLanguage(locale) !== 'zh'`.
 * - Omitted `locale`: inspects `process.env.MAVIS_ELECTRON_LOCALE` (always set by the Desktop
 *   host); when unset (headless / unit tests without Electron locale), preserves historical
 *   Chinese defaults.
 */
export function isChannelEnglishLocale(locale) {
    return isBunnyEnglishLocale(locale);
}
function formatDirectAttachmentLabel(type, isEn) {
    if (type === 'image')
        return isEn ? '[Image]' : '[图片]';
    if (type === 'video' || type === 'media')
        return isEn ? '[Video]' : '[视频]';
    return undefined;
}
function formatAudioPlaceholder(durationSeconds, isEn) {
    if (durationSeconds === undefined)
        return isEn ? '[Voice]' : '[语音]';
    return isEn ? `[Voice ${durationSeconds}s]` : `[语音 ${durationSeconds}秒]`;
}
export function formatAttachmentPlaceholder(type, options) {
    const isEn = isChannelEnglishLocale(options?.locale);
    if (type === 'audio')
        return formatAudioPlaceholder(options?.durationSeconds, isEn);
    const direct = formatDirectAttachmentLabel(type, isEn);
    if (direct)
        return direct;
    const label = isEn ? '[File]' : '[文件]';
    return options?.name ? `${label} ${options.name}`.trim() : label;
}
//# sourceMappingURL=receipt-locale.js.map