import { BrowserWindow, ipcMain, shell, clipboard } from "electron";
import { classifyDesktopLoginError } from "@mavis/shared/desktop-login-diagnostics";
import { IPC_CHANNELS } from "../config/constants";
import { openExternalTarget } from "../utils/open-external-target";
import { openUrlInBrowser, locateNamedBrowser, launchNamedBrowser } from "../utils/open-url-in-browser";
import { recordMcodeBrowserInstallSource, isMcodeBrowserStoreUrl, readMcodeBrowserExtensionsStatus, prepareManualExtensionFolder } from "../utils/mcode-browser-extension";
import { resolveLocalRuntimeDataDir } from "../modules/local-runtime/data-dir";
import logger from "../utils/logger";
import { getMainWindow } from "../windows/mainWindow";
import { isSessionWindow } from "../windows/sessionWindowIdentity";
import { setMacWindowButtonVisibility } from "../windows/window-button-visibility";
/**
 * Window controls act on the calling window when it is an independent Session
 * window; every other caller keeps the historical main-window behavior.
 */
function controlTarget(event) {
    const sender = BrowserWindow.fromWebContents(event.sender);
    if (sender && !sender.isDestroyed() && isSessionWindow(sender))
        return sender;
    return getMainWindow();
}
/**
 * Traffic-light visibility belongs strictly to the calling product window
 * (main window or an independent Session window), never falling back to the
 * main window from another surface such as Mini Chat or a subframe.
 */
function macWindowButtonTarget(event) {
    if (!event.sender)
        return null;
    if (event.senderFrame && event.senderFrame !== event.sender.mainFrame)
        return null;
    const sender = BrowserWindow.fromWebContents(event.sender);
    if (!sender || sender.isDestroyed())
        return null;
    if (sender === getMainWindow() || isSessionWindow(sender))
        return sender;
    return null;
}
function getExternalUrlLogContext(url) {
    try {
        const { protocol, hostname, pathname } = new URL(url);
        return { protocol, hostname, pathname };
    }
    catch {
        return { urlType: 'relative_or_invalid' };
    }
}
// 记下是本构建引导用户安装的 Chrome 扩展，扩展说明页的「回到 MiniMax Code」据此唤起本构建
function noteMcodeBrowserInstallSource() {
    recordMcodeBrowserInstallSource().catch((error) => {
        logger.warn({ msg: '[WindowIPC] mcode-browser install source failed', error: String(error) });
    });
}
export function setupWindowIPC() {
    ipcMain.handle(IPC_CHANNELS.WINDOW_MINIMIZE, (event) => {
        controlTarget(event)?.minimize();
    });
    ipcMain.handle(IPC_CHANNELS.WINDOW_RESTORE, (event) => {
        const mainWindow = controlTarget(event);
        if (mainWindow) {
            mainWindow.restore();
            mainWindow.focus();
        }
    });
    ipcMain.handle(IPC_CHANNELS.WINDOW_MAXIMIZE, (event) => {
        const mainWindow = controlTarget(event);
        if (mainWindow?.isMaximized()) {
            mainWindow.unmaximize();
        }
        else {
            mainWindow?.maximize();
        }
        return mainWindow?.isMaximized();
    });
    ipcMain.handle(IPC_CHANNELS.WINDOW_CLOSE, (event) => {
        controlTarget(event)?.close();
    });
    // 检查窗口是否最大化（包括全屏状态）
    ipcMain.handle(IPC_CHANNELS.WINDOW_IS_MAXIMIZED, (event) => {
        const mainWindow = controlTarget(event);
        // macOS 上点击绿色按钮是进入全屏，需要同时检查
        return mainWindow?.isMaximized();
    });
    ipcMain.handle(IPC_CHANNELS.WINDOW_IS_FULL_SCREEN, (event) => {
        const mainWindow = controlTarget(event);
        return mainWindow?.isFullScreen();
    });
    ipcMain.handle(IPC_CHANNELS.WINDOW_SET_BUTTON_VISIBILITY, (event, visible) => {
        if (typeof visible !== 'boolean')
            return;
        const target = macWindowButtonTarget(event);
        if (!target)
            return;
        setMacWindowButtonVisibility(target, visible);
    });
    ipcMain.handle(IPC_CHANNELS.OPEN_EXTERNAL, async (_, url) => {
        try {
            await openExternalTarget(url);
            logger.info({
                msg: '[WindowIPC] external target open resolved',
                ...getExternalUrlLogContext(url),
            });
            return { success: true };
        }
        catch (error) {
            const errorMessage = String(error);
            logger.error({
                msg: '[WindowIPC] external target open failed',
                ...getExternalUrlLogContext(url),
                error: errorMessage,
            });
            const diagnostics = classifyDesktopLoginError(error, 'browser_open_failed', process.platform);
            return {
                success: false,
                error: errorMessage,
                diagnostics,
                ...(diagnostics.errorCode === 'no_default_browser'
                    ? { errorCode: 'no_default_browser' }
                    : {}),
            };
        }
    });
    // 用指定浏览器打开链接（插件安装后的引导页）；浏览器未安装时只报告，不换浏览器
    ipcMain.handle(IPC_CHANNELS.OPEN_URL_IN_BROWSER, async (_, url, browser) => {
        if (isMcodeBrowserStoreUrl(url))
            noteMcodeBrowserInstallSource();
        const result = await openUrlInBrowser(url, browser);
        const context = typeof url === 'string' ? getExternalUrlLogContext(url) : {};
        if (result.success) {
            logger.info({ msg: '[WindowIPC] named browser open resolved', browser, ...context });
        }
        else {
            logger.warn({
                msg: '[WindowIPC] named browser open failed',
                browser,
                errorCode: result.errorCode,
                ...context,
            });
        }
        return result;
    });
    // mcode-browser：Chrome / Edge 扩展状态（已启用 / 已停用 / 未安装 / 没装对应浏览器）
    ipcMain.handle(IPC_CHANNELS.MCODE_BROWSER_EXTENSION_STATUS, async () => {
        try {
            const browsers = await readMcodeBrowserExtensionsStatus({
                isChromeInstalled: async () => Boolean(await locateNamedBrowser('chrome')),
                isEdgeInstalled: async () => Boolean(await locateNamedBrowser('edge')),
            });
            return { success: true, status: browsers.chrome, browsers };
        }
        catch (error) {
            logger.warn({
                msg: '[WindowIPC] mcode-browser extension status failed',
                error: String(error),
            });
            return { success: false, errorCode: 'read_failed' };
        }
    });
    // mcode-browser：把插件里的扩展复制到固定文件夹，并在文件管理器里选中它（手动安装时拖进 Chrome / Edge）
    ipcMain.handle(IPC_CHANNELS.MCODE_BROWSER_REVEAL_MANUAL_EXTENSION, async () => {
        noteMcodeBrowserInstallSource();
        const result = await prepareManualExtensionFolder(resolveLocalRuntimeDataDir());
        if (!result.success) {
            logger.warn({
                msg: '[WindowIPC] mcode-browser manual extension failed',
                errorCode: result.errorCode,
            });
            return result;
        }
        shell.showItemInFolder(result.path);
        return { success: true };
    });
    // mcode-browser：浏览器不接受从外部打开内部扩展管理页，先复制地址再启动对应浏览器，由用户粘贴
    ipcMain.handle(IPC_CHANNELS.MCODE_BROWSER_OPEN_CHROME_EXTENSIONS, async (_, rawBrowser) => {
        const target = rawBrowser === 'edge' ? 'edge' : 'chrome';
        clipboard.writeText(target === 'edge' ? 'edge://extensions' : 'chrome://extensions');
        const result = await launchNamedBrowser(target);
        if (!result.success) {
            logger.warn({ msg: `[WindowIPC] ${target} launch failed`, errorCode: result.errorCode });
        }
        return result;
    });
}
