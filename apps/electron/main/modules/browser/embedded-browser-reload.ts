import { matchesKeyboardEvent, resolveShortcutBindings } from "@mavis/shared/keyboard-shortcuts";
import { toKeyboardEvent } from "./embedded-browser-host-shortcut";
/**
 * Shared Electron menu accelerator for Window ▸ Reload. Embedded pages claim
 * the same chord in `before-input-event` so pressing it inside a page performs
 * a cache-bypassing page reload instead of reloading the whole app window.
 */
export let WINDOW_RELOAD_MENU_ACCELERATOR = 'CmdOrCtrl+Shift+R';
const HARD_RELOAD_ACCELERATOR = {
    mac: 'Command+Shift+R',
    windows: 'Ctrl+Shift+R',
};
function isHardReloadInput(input, platform) {
    if (input.type !== 'keyDown' || input.isComposing)
        return false;
    const shortcutPlatform = platform === 'darwin' ? 'mac' : 'windows';
    return matchesKeyboardEvent(HARD_RELOAD_ACCELERATOR[shortcutPlatform], toKeyboardEvent(input), shortcutPlatform);
}
/**
 * True when `input` must be claimed (`preventDefault()`) by the page. For
 * `Cmd/Ctrl+Shift+R` this includes OS key-repeat events so holding the chord
 * never falls through to the app menu's `WINDOW_RELOAD_MENU_ACCELERATOR`.
 */
export function claimsEmbeddedBrowserReloadShortcut(input, platform = process.platform, overrides = {}) {
    if (input.type !== 'keyDown' || input.isComposing)
        return false;
    if (isHardReloadInput(input, platform))
        return true;
    if (input.isAutoRepeat)
        return false;
    const shortcutPlatform = platform === 'darwin' ? 'mac' : 'windows';
    const event = toKeyboardEvent(input);
    return resolveShortcutBindings('workspacePanel.refreshCurrentTab', overrides, shortcutPlatform).some((accelerator) => matchesKeyboardEvent(accelerator, event, shortcutPlatform));
}
/** Non-repeat reload or hard-reload shortcut that should trigger a page reload. */
export function isEmbeddedBrowserReloadShortcut(input, platform = process.platform, overrides = {}) {
    return !input.isAutoRepeat && claimsEmbeddedBrowserReloadShortcut(input, platform, overrides);
}
/** Dispatches a normal tab reload, or cache-bypassing reload specifically on Cmd/Ctrl+Shift+R. */
export function runEmbeddedBrowserPageReload(input, webContents, reloadTab, platform = process.platform) {
    if (isHardReloadInput(input, platform) &&
        typeof webContents?.reloadIgnoringCache === 'function') {
        webContents.reloadIgnoringCache();
        return;
    }
    reloadTab();
}
