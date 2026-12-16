/**
 * Windows background desktop ("shadow desktop") policy shared by the Electron main process,
 * the CUA utility and the local-runtime utility's Computer Use broker.
 *
 * On by default on Windows: admission falls back to the physical desktop whenever the machine
 * cannot run an RDP child session. `MINIMAX_CU_SHADOW_DESKTOP=0` turns it off.
 */
export let SHADOW_DESKTOP_ENV = 'MINIMAX_CU_SHADOW_DESKTOP';
/** UI language the main process hands the CUA utility when it forks it ('zh' or 'en'). */
export let CUA_LANGUAGE_ENV = 'MAVIS_CUA_LANGUAGE';
/** Title of the background desktop window and its Task Scheduler tasks; English unless 'zh'. */
export function shadowDesktopTitle(language) {
    return language === 'zh' ? 'MiniMax Code - 后台桌面' : 'MiniMax Code - Background Desktop';
}
export function shadowDesktopEnabled(platform = process.platform, env = process.env) {
    return platform === 'win32' && env[SHADOW_DESKTOP_ENV] !== '0';
}
// Nested deadlines, innermost first: child-session connect, whole shadow admission (connect +
// driver launch + first capture), the CUA utility's cua-ready deadline in the main process, and
// the broker's wait in the runtime utility (still below PTC run_code's 120s default wall clock).
export let SHADOW_CONNECT_TIMEOUT_MS = 60000;
export let SHADOW_ADMISSION_TIMEOUT_MS = 75000;
const CUA_READY_TIMEOUT_MS = 30000;
const SHADOW_CUA_READY_TIMEOUT_MS = 90000;
const BROKER_READY_TIMEOUT_MS = 35000;
const SHADOW_BROKER_READY_TIMEOUT_MS = 95000;
export function cuaUtilityReadyTimeoutMs(enabled = shadowDesktopEnabled()) {
    return enabled ? SHADOW_CUA_READY_TIMEOUT_MS : CUA_READY_TIMEOUT_MS;
}
export function computerUseBrokerReadyTimeoutMs(enabled = shadowDesktopEnabled()) {
    return enabled ? SHADOW_BROKER_READY_TIMEOUT_MS : BROKER_READY_TIMEOUT_MS;
}
const SHADOW_MIN_WIDTH = 640;
const SHADOW_MIN_HEIGHT = 480;
const SHADOW_MAX_WIDTH = 1920;
const SHADOW_MAX_HEIGHT = 1200;
/**
 * Physical-pixel size for the RDP child session that fits within ShadowDesktopHost's
 * 90%-of-work-area client window (`ClientSize`), so mstscax renders 1:1 without SmartSizing
 * downscaling before `frame` captures it.
 */
export function resolveShadowDesktopSize(display) {
    const workW = display?.workArea?.width;
    const workH = display?.workArea?.height;
    const scale = display?.scaleFactor ?? 1;
    if (typeof workW !== 'number' ||
        typeof workH !== 'number' ||
        !Number.isFinite(workW) ||
        !Number.isFinite(workH) ||
        workW <= 0 ||
        workH <= 0 ||
        typeof scale !== 'number' ||
        !Number.isFinite(scale) ||
        scale <= 0) {
        return undefined;
    }
    const fitW = Math.floor((Math.round(workW * scale) * 9) / 10);
    const fitH = Math.floor((Math.round(workH * scale) * 9) / 10);
    const maxW = Math.min(fitW, SHADOW_MAX_WIDTH);
    const maxH = Math.min(fitH, SHADOW_MAX_HEIGHT);
    if (maxW < SHADOW_MIN_WIDTH || maxH < SHADOW_MIN_HEIGHT)
        return undefined;
    const rawAspectW = display?.bounds?.width;
    const rawAspectH = display?.bounds?.height;
    const aspectW = typeof rawAspectW === 'number' && Number.isFinite(rawAspectW) && rawAspectW > 0
        ? rawAspectW
        : workW;
    const aspectH = typeof rawAspectH === 'number' && Number.isFinite(rawAspectH) && rawAspectH > 0
        ? rawAspectH
        : workH;
    let width = maxW;
    let height = Math.round((maxW * aspectH) / aspectW);
    if (height > maxH) {
        height = maxH;
        width = Math.round((maxH * aspectW) / aspectH);
    }
    width = Math.min(maxW, width) & ~1;
    height = Math.min(maxH, height) & ~1;
    if (width < SHADOW_MIN_WIDTH || height < SHADOW_MIN_HEIGHT)
        return undefined;
    return { width, height };
}
export function isShadowDesktopSize(value) {
    if (!value || typeof value !== 'object')
        return false;
    const { width, height } = value;
    return (typeof width === 'number' &&
        typeof height === 'number' &&
        Number.isSafeInteger(width) &&
        Number.isSafeInteger(height) &&
        width >= SHADOW_MIN_WIDTH &&
        width <= 7680 &&
        height >= SHADOW_MIN_HEIGHT &&
        height <= 4320);
}
