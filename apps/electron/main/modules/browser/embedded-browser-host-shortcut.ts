import { resolveShortcutBindings, matchesKeyboardEvent, keyboardEventToAccelerator } from "@mavis/shared/keyboard-shortcuts";
/** Claimed before the page sees the key. */
const EMBEDDED_BROWSER_SHORTCUT_ACTIONS = [
    'workspacePanel.closeCurrentTab',
    'browser.open',
    // Like Chrome, Cmd/Ctrl+Shift+T reopens a closed tab before the page sees the key.
    'browser.reopenClosedTab',
    'files.open',
];
/**
 * Page first: these reach the host only when the page left the key unhandled
 * (reported by the page preload after dispatch), so a site that uses the same
 * key keeps it.
 */
const EMBEDDED_BROWSER_PAGE_FIRST_SHORTCUT_ACTIONS = [
    'search.history',
];
export function toKeyboardEvent(input) {
    // Electron's before-input-event Input has no getModifierState. Some
    // Electron versions surface an 'altgr' entry in Input.modifiers — honor it
    // so AltGr typing on Windows layouts is never treated as a shortcut (the
    // shared matcher applies its Windows AltGraph guard). When the entry is
    // absent this stays fail-open, which is acceptable: the forwarded surface
    // is only Ctrl+W/T/P and Ctrl+Shift+T, and default bindings carry no Alt, so plain AltGr
    // combinations (Ctrl+Alt) cannot match them anyway. Needs real-Windows
    // verification for the exact modifiers payload.
    const altGr = input.modifiers?.some((modifier) => modifier.toLowerCase() === 'altgr') ?? false;
    return {
        code: input.code,
        key: input.key,
        ctrlKey: input.control,
        metaKey: input.meta,
        altKey: input.alt,
        shiftKey: input.shift,
        getModifierState: (state) => state === 'AltGraph' && altGr,
    };
}
/**
 * True when a raw `before-input-event` Input matches one action's resolved
 * bindings. Shared by `forwardEmbeddedBrowserHostShortcut` (which forwards a
 * batch of actions to the File Panel host) and callers that need to
 * recognize a single action locally — e.g. a detached Mini App window
 * handling its own Cmd/Ctrl+W instead of forwarding it.
 */
export function matchesEmbeddedBrowserShortcutAction(input, action, overrides, platform = process.platform) {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.isComposing)
        return false;
    return matchesShortcutAction(toKeyboardEvent(input), action, overrides, platform);
}
function matchesShortcutAction(keyboardEvent, action, overrides, platform) {
    const shortcutPlatform = platform === 'darwin' ? 'mac' : 'windows';
    return resolveShortcutBindings(action, overrides, shortcutPlatform).some((binding) => matchesKeyboardEvent(binding, keyboardEvent, shortcutPlatform));
}
/** Focus the host and replay the key there; the host owns action routing and modal guards. */
function sendShortcutToHost(contents, keyboardEvent, platform) {
    const shortcutPlatform = platform === 'darwin' ? 'mac' : 'windows';
    const modifiers = [];
    if (keyboardEvent.ctrlKey)
        modifiers.push('control');
    if (keyboardEvent.metaKey)
        modifiers.push('meta');
    if (keyboardEvent.altKey)
        modifiers.push('alt');
    if (keyboardEvent.shiftKey)
        modifiers.push('shift');
    contents.focus();
    // Send a balanced pair.
    const keyCode = keyboardEventToAccelerator(keyboardEvent, shortcutPlatform)?.split('+').at(-1) ??
        keyboardEvent.key;
    contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
}
/** Native page key events do not bubble into the host renderer. */
export function forwardEmbeddedBrowserHostShortcut(event, input, host, overrides, platform = process.platform) {
    const matches = EMBEDDED_BROWSER_SHORTCUT_ACTIONS.some((action) => matchesEmbeddedBrowserShortcutAction(input, action, overrides, platform));
    const contents = host?.webContents;
    if (!matches || !host || host.isDestroyed() || !contents || contents.isDestroyed())
        return false;
    event.preventDefault();
    sendShortcutToHost(contents, toKeyboardEvent(input), platform);
    return true;
}
const MAX_PAGE_SHORTCUT_KEY_LENGTH = 64;
/** The page is untrusted: accept only the exact report shape the preload sends. */
export function parseEmbeddedBrowserPageShortcutKey(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return null;
    const report = value;
    const text = (field) => typeof field === 'string' && field.length > 0 && field.length <= MAX_PAGE_SHORTCUT_KEY_LENGTH;
    const flags = ['ctrlKey', 'metaKey', 'altKey', 'shiftKey', 'altGraph'];
    if (!text(report.key) || !text(report.code))
        return null;
    if (!flags.every((flag) => typeof report[flag] === 'boolean'))
        return null;
    if (report.fnKey !== undefined && typeof report.fnKey !== 'boolean')
        return null;
    return {
        key: report.key,
        code: report.code,
        ctrlKey: report.ctrlKey,
        metaKey: report.metaKey,
        altKey: report.altKey,
        shiftKey: report.shiftKey,
        altGraph: report.altGraph,
        ...(report.fnKey === true ? { fnKey: true } : {}),
    };
}
function toPageShortcutKeyboardEvent(report) {
    if (!(report.ctrlKey || report.metaKey || report.altKey || report.shiftKey || report.fnKey)) {
        return null;
    }
    return {
        code: report.code,
        key: report.key,
        ctrlKey: report.ctrlKey,
        metaKey: report.metaKey,
        altKey: report.altKey,
        shiftKey: report.shiftKey,
        getModifierState: (state) => (state === 'AltGraph' && report.altGraph) || (state === 'Fn' && report.fnKey === true),
    };
}
/**
 * True when an unhandled page key report matches one page-first shortcut
 * action under the user's current bindings (including custom Alt/Shift/Fn overrides).
 */
export function matchesEmbeddedBrowserPageShortcutAction(value, action, overrides, platform = process.platform) {
    const report = parseEmbeddedBrowserPageShortcutKey(value);
    if (!report)
        return false;
    const keyboardEvent = toPageShortcutKeyboardEvent(report);
    if (!keyboardEvent)
        return false;
    return matchesShortcutAction(keyboardEvent, action, overrides, platform);
}
/**
 * Replays an unhandled page key in the host when it matches a page-first
 * shortcut (browsing history) under the user's current bindings.
 */
export function forwardEmbeddedBrowserPageShortcut(value, contents, overrides, platform = process.platform) {
    const report = parseEmbeddedBrowserPageShortcutKey(value);
    if (!report)
        return false;
    const keyboardEvent = toPageShortcutKeyboardEvent(report);
    if (!keyboardEvent)
        return false;
    const matches = EMBEDDED_BROWSER_PAGE_FIRST_SHORTCUT_ACTIONS.some((action) => matchesShortcutAction(keyboardEvent, action, overrides, platform));
    if (!matches || !contents || contents.isDestroyed())
        return false;
    sendShortcutToHost(contents, keyboardEvent, platform);
    return true;
}
