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
// Nested deadlines, innermost first: the whole shadow admission, then the CUA utility's
// cua-ready deadline in the main process, then the broker's wait in the runtime utility. Each
// leaves room for the inner one to fall back to the physical desktop and still report ready.
export let SHADOW_ADMISSION_TIMEOUT_MS = 60000;
const CUA_READY_TIMEOUT_MS = 30000;
const SHADOW_CUA_READY_TIMEOUT_MS = 75000;
const BROKER_READY_TIMEOUT_MS = 35000;
const SHADOW_BROKER_READY_TIMEOUT_MS = 80000;
export function cuaUtilityReadyTimeoutMs(enabled = shadowDesktopEnabled()) {
    return enabled ? SHADOW_CUA_READY_TIMEOUT_MS : CUA_READY_TIMEOUT_MS;
}
export function computerUseBrokerReadyTimeoutMs(enabled = shadowDesktopEnabled()) {
    return enabled ? SHADOW_BROKER_READY_TIMEOUT_MS : BROKER_READY_TIMEOUT_MS;
}
