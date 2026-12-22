export let WINDOWS_TITLEBAR_HEIGHT = 40;
const owners = new WeakSet();
export function hideWindowsMenuBar(window) {
    if (process.platform !== 'win32' || !owners.has(window.webContents))
        return;
    window.setAutoHideMenuBar(false);
    window.setMenuBarVisibility(false);
}
/** Windows product windows (main and Session windows) opt into in-flow renderer chrome. */
export function installWindowsTitlebar(window) {
    if (process.platform !== 'win32')
        return;
    owners.add(window.webContents);
    hideWindowsMenuBar(window);
    // Native accelerators remain available, but Alt/F10 must not reveal a menu row.
    window.webContents.on('before-input-event', (event, input) => {
        if (input.key === 'Alt' ||
            (input.key === 'F10' && !input.shift && !input.control && !input.alt)) {
            event.preventDefault();
        }
    });
}
