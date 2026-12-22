import { app, ipcMain, shell } from "electron";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, writeFile, rm, mkdtemp, copyFile } from "node:fs/promises";
import path from "node:path";
import { IPC_CHANNELS } from "../../config/constants";
import { windowManager } from "../../windows";
import { isSignedOutWindow } from "./pending-link-slot";
export let BUNNY_OPEN_ACTION = 'bunny/open';
function isMainWindowFrame(event) {
    const main = windowManager.getWindowByType('archon');
    return Boolean(main &&
        !main.isDestroyed() &&
        main.webContents === event.sender &&
        event.senderFrame === event.sender.mainFrame);
}
const SHORTCUT_STARTUP_TIMEOUT_MS = 60000;
let request;
export function isBunnyShortcutOpening() {
    return request !== undefined;
}
/** Record the launch before any product window reaches ready-to-show. */
export function rememberBunnyOpenRequest() {
    if (isSignedOutWindow(windowManager.getWindowType()))
        return false;
    if (request)
        return true;
    const id = randomUUID();
    const timeout = setTimeout(() => finishBunnyOpenRequest(id, false), SHORTCUT_STARTUP_TIMEOUT_MS);
    timeout.unref();
    request = { id, claimed: false, openingWindow: false, timeout };
    return true;
}
/** Consume the claimed request before starting the same independent window as the sidebar. */
export function beginBunnyShortcutWindow(id) {
    if (!request || request.id !== id || !request.claimed || request.openingWindow)
        return false;
    request.openingWindow = true;
    clearTimeout(request.timeout);
    return true;
}
export function finishBunnyOpenRequest(id, opened) {
    if (request?.id !== id)
        return;
    clearTimeout(request.timeout);
    request = undefined;
    if (!opened)
        windowManager.focusWindowByType('archon');
}
export function setupBunnyOpen(protocol, windowsDevArgs) {
    app.on('browser-window-created', (_event, window) => {
        window.once('show', () => {
            if (!request || !isSignedOutWindow(windowManager.getTypeByWindowId(window.id)))
                return;
            finishBunnyOpenRequest(request.id, false);
        });
    });
    ipcMain.handle(IPC_CHANNELS.DEEPLINK_TAKE_BUNNY_OPEN, (event) => {
        if (!isMainWindowFrame(event) || !request || request.claimed)
            return null;
        request.claimed = true;
        return request.id;
    });
    ipcMain.handle(IPC_CHANNELS.BUNNY_CREATE_DESKTOP_SHORTCUT, async (event) => {
        if (!isMainWindowFrame(event))
            throw new Error('unauthorized_sender');
        const url = `${protocol}://${BUNNY_OPEN_ACTION}`;
        try {
            if (process.platform === 'darwin') {
                await createMacShortcut(url);
            }
            else if (process.platform === 'win32') {
                await createWindowsShortcut([...windowsDevArgs, url]);
            }
            else {
                throw new Error('unsupported_platform');
            }
            return 'created';
        }
        catch (error) {
            if (error.code === 'EEXIST')
                return 'already-exists';
            throw error;
        }
    });
}
const BUNNY_LAUNCHER_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>launch</string>
  <key>CFBundleIdentifier</key><string>com.minimax.bunny.shortcut</string>
  <key>CFBundleName</key><string>Bunny</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
</dict></plist>
`;
function shellArgument(value) {
    return "'" + value.replace(/'/g, "'\"'\"'") + "'";
}
async function createMacShortcut(url) {
    const shortcut = path.join(app.getPath('desktop'), 'Bunny.app');
    const appBundle = path.resolve(app.getPath('exe'), '../../..');
    const contents = path.join(shortcut, 'Contents');
    const binaries = path.join(contents, 'MacOS');
    // Reserve the name first so a duplicate click never overwrites an existing file.
    await mkdir(shortcut);
    try {
        await mkdir(binaries, { recursive: true });
        // An app launcher delivers the link to this installation without opening Safari or Terminal.
        await writeFile(path.join(binaries, 'launch'), `#!/bin/sh\nexec /usr/bin/open -a ${shellArgument(appBundle)} ${shellArgument(url)}\n`, { mode: 0o755 });
        await writeFile(path.join(contents, 'Info.plist'), BUNNY_LAUNCHER_PLIST);
    }
    catch (error) {
        await rm(shortcut, { recursive: true, force: true });
        throw error;
    }
}
function windowsArgument(value) {
    // Windows doubles backslashes before a closing or escaped double quote.
    return '"' + value.replace(/(\\*)("|$)/g, '$1$1$2').replace(/"/g, '\\"') + '"';
}
async function createWindowsShortcut(args) {
    const desktopShortcut = path.join(app.getPath('desktop'), 'Bunny.lnk');
    const temp = await mkdtemp(path.join(app.getPath('temp'), 'bunny-shortcut-'));
    try {
        const shortcut = path.join(temp, 'Bunny.lnk');
        const target = app.getPath('exe');
        if (!shell.writeShortcutLink(shortcut, { target, args: args.map(windowsArgument).join(' ') })) {
            throw new Error('shortcut_creation_failed');
        }
        await copyFile(shortcut, desktopShortcut, constants.COPYFILE_EXCL);
    }
    finally {
        await rm(temp, { recursive: true, force: true });
    }
}
