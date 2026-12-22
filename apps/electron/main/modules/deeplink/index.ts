/**
 * Deep Link 模块
 * 支持从网页唤起桌面端应用
 *
 * 协议格式 (根据语言和环境区分):
 * - 国内版线上: minimax-cn://action?param1=value1&param2=value2
 * - 海外版线上: minimax://action?param1=value1&param2=value2
 * - 国内版测试: minimax-cn-test://action?param1=value1&param2=value2
 * - 海外版测试: minimax-test://action?param1=value1&param2=value2
 * - 国内版预发: minimax-cn-staging://action?param1=value1&param2=value2
 * - 海外版预发: minimax-staging://action?param1=value1&param2=value2
 *
 * 示例:
 * - minimax://open                    打开应用
 * - minimax://chat?message=hello      打开并发送消息
 * - minimax://navigate?url=xxx        打开并导航到指定页面
 * - minimax://auth-callback           OAuth 完成后仅唤起应用；凭证仍由 Shared OAuth Core 读取
 * - minimax://workspace/open?path=xxx 以本机目录新建任务（`mcode app`），见 workspace-open.ts
 * - minimax://plugin/try?name=xxx     试用指定插件（Chrome 扩展），见 plugin-try.ts
 * - minimax://plugin/details?name=xxx 打开该本地插件的详情页（插件设置区），见 plugin-details.ts
 * - minimax://plugin/boot?name=xxx    把该插件的开机页面设为开机画面（转换器安装后调用），见 plugin-boot.ts
 * - minimax://plugin/marketplace?name=xxx 打开该官方插件的市场详情（Web 端「在桌面端打开」），见 plugin-marketplace.ts
 */
import * as path from "path";
import { app } from "electron";
import { windowManager, getMainWindow } from "../../windows";
import { IPC_CHANNELS } from "../../config/constants";
import { bringToFront } from "../../utils";
import { isTest, isStaging, isZh, isDev } from "../../config/env";
import { buildDevProtocolLaunchArgs } from "../../config/dev-protocol-launch";
import { resolveLocalRuntimeDataDir } from "../local-runtime/data-dir";
import { getWindowsOpenFilePaths } from "../dock/windows-file-arguments";
import { buildSingleInstanceLockKey } from "./single-instance-lock";
import { isSupportedDeepLinkUrl, parseDeepLink, SHARE_DEEP_LINK_ACTION } from "./parse";
import { BUNNY_OPEN_ACTION, rememberBunnyOpenRequest, setupBunnyOpen } from "./bunny-open";
import { setPendingShareLink } from "./pending-share-link";
import { WORKSPACE_OPEN_ACTION, rememberWorkspaceOpenRequest, setupWorkspaceOpen } from "./workspace-open";
import { PLUGIN_TRY_ACTION, rememberPluginTryRequest, setupPluginTry } from "./plugin-try";
import { PLUGIN_DETAILS_ACTION, rememberPluginDetailsRequest } from "./plugin-details";
import { PLUGIN_BOOT_ACTION, rememberPluginBootRequest } from "./plugin-boot";
import { PLUGIN_MARKETPLACE_ACTION, rememberPluginMarketplaceRequest, setupPluginMarketplace } from "./plugin-marketplace";
import { CONNECTION_SETTINGS_ACTION, rememberConnectionSettingsRequest, setupConnectionSettings } from "./connection-settings";
function getProtocolEnvSuffix() {
    const domainUrl = process.env.NEXT_PUBLIC_DOMAIN_URL || '';
    if (isTest ||
        domainUrl.includes('matrix-test.xaminim.com') ||
        domainUrl.includes('matrix-overseas-test.xaminim.com')) {
        return '-test';
    }
    if (isStaging ||
        domainUrl.includes('matrix-pre.xaminim.com') ||
        domainUrl.includes('matrix-overseas-pre.xaminim.com')) {
        return '-staging';
    }
    return '';
}
// 自定义协议名称：根据语言和环境区分
// 格式: minimax[-cn][-env]
// 例如: minimax (英文线上), minimax-cn (中文线上), minimax-test (英文测试), minimax-cn-staging (中文预发)
// 注意: 开发环境不需要区分，因为不会打包
function getProtocolNameByEnv() {
    const base = isZh ? 'minimax-cn' : 'minimax';
    const envSuffix = getProtocolEnvSuffix();
    return `${base}${envSuffix}`;
}
export let PROTOCOL_NAME = getProtocolNameByEnv();
function isDeepLinkUrl(url) {
    return isSupportedDeepLinkUrl(url);
}
const handlers = new Map([
    [WORKSPACE_OPEN_ACTION, rememberWorkspaceOpenRequest],
    [PLUGIN_TRY_ACTION, rememberPluginTryRequest],
    [PLUGIN_DETAILS_ACTION, rememberPluginDetailsRequest],
    [PLUGIN_BOOT_ACTION, rememberPluginBootRequest],
    [PLUGIN_MARKETPLACE_ACTION, rememberPluginMarketplaceRequest],
    [CONNECTION_SETTINGS_ACTION, rememberConnectionSettingsRequest],
]);
let deepLinkEventHandlersInstalled = false;
async function handleDeepLink(url) {
    // The registered protocol may be invoked with an invalid legacy callback.
    // Never log the raw URL because it can contain credentials before parsing
    // has had a chance to reject it.
    console.log('[DeepLink] handleDeepLink called');
    const parsed = parseDeepLink(url);
    if (!parsed) {
        console.log('[DeepLink] Failed to parse url');
        return;
    }
    console.log('[DeepLink] Parsed action:', parsed.action, 'params:', Object.keys(parsed.params));
    if (parsed.action === BUNNY_OPEN_ACTION) {
        const queued = rememberBunnyOpenRequest();
        if (!app.isReady())
            return;
        if (!queued) {
            // The login window is already in use; let the user see it.
            windowManager.focusWindow();
            return;
        }
        if (!getMainWindow())
            await windowManager.createInitialWindow();
        getMainWindow()?.webContents.send(IPC_CHANNELS.DEEPLINK_RECEIVED, parsed);
        return;
    }
    // 注册的处理器先暂存请求，再通知当前窗口。
    // 处理器暂存的状态（如 pendingShareLink）必须在任何渲染进程能拉取之前就绪。
    const handler = handlers.get(parsed.action);
    if (handler) {
        // 在等待处理器之前记录：ready 前到达的深链把建窗交给启动流程。
        const arrivedAfterReady = app.isReady();
        // 先记下请求再通知渲染进程：冷启动时窗口可能尚未创建，渲染进程收到通知时就能取到请求。
        try {
            await handler(parsed);
        }
        catch (error) {
            console.warn('[DeepLink] Handler failed for action:', parsed.action, error);
        }
        // macOS 冷启动时 open-url 早于 ready：抢先创建会占住 createInitialWindow 的进行中标记，
        // 让启动流程跳过建窗。但处理器（如慢盘上的目录检查）可能在启动流程建好窗口、渲染进程
        // 已领取过之后才完成，这时仍要通知已有窗口。
        if (!arrivedAfterReady) {
            const startupWindow = getMainWindow();
            if (startupWindow && !startupWindow.isDestroyed()) {
                startupWindow.webContents.send(IPC_CHANNELS.DEEPLINK_RECEIVED, parsed);
            }
            return;
        }
    }
    let mainWindow = getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed?.()) {
        await windowManager.createInitialWindow();
        mainWindow = getMainWindow();
    }
    if (mainWindow && !mainWindow.isDestroyed?.()) {
        if (mainWindow.isMinimized()) {
            mainWindow.restore();
        }
        // macOS/Windows 关闭按钮会将主窗口 hide() 到托盘（isMinimized() 为 false 且不可见）；
        // macOS 自定义协议走 open-url 而非 second-instance，必须显式 show() 并激活前台应用。
        mainWindow.show?.();
        if (process.platform === 'darwin') {
            app.dock?.show?.();
            app.focus?.({ steal: true });
        }
        mainWindow.focus();
        mainWindow.webContents.send(IPC_CHANNELS.DEEPLINK_RECEIVED, parsed);
    }
    if (!handler) {
        // 默认处理：只聚焦窗口
        console.log('[DeepLink] No handler for action:', parsed.action);
    }
}
export function registerDeepLinkHandler(action, handler) {
    handlers.set(action, handler);
}
// The running renderer also receives the push above; the pending copy covers
// cold start and the login window, where that push is lost.
registerDeepLinkHandler(SHARE_DEEP_LINK_ACTION, (action) => {
    setPendingShareLink(action.params.code);
});
/**
 * Acquire the single-instance lock before any protocol registration.
 * This small pre-bootstrap boundary lets the Electron entrypoint finalize
 * app identity/userData and apply startup guards before loading the rest of
 * the deep-link dependency graph.
 */
export function acquireSingleInstanceLock() {
    // Packaged apps retain the single-instance lock and second-instance deep-link routing.
    // Acquire the lock before protocol registration so a secondary process cannot replace it.
    const lockKey = buildSingleInstanceLockKey(PROTOCOL_NAME, {
        isDev: isDev,
        isTest: isTest,
        isStaging: isStaging,
        devIdentity: process.env.MAVIS_ELECTRON_DEV_APP_ID,
    });
    const launchData = {
        ...lockKey,
        ...(process.platform === 'win32'
            ? (() => {
                const openFilePaths = getWindowsOpenFilePaths(process.argv);
                return openFilePaths.length ? { openFilePaths } : {};
            })()
            : {}),
    };
    const gotTheLock = app.requestSingleInstanceLock(launchData);
    if (!gotTheLock) {
        // Ordinary dev launches may share data. Keep protocol callbacks routed to
        // the existing lock owner, including Windows OAuth launches.
        if (isDev && !process.argv.some(isDeepLinkUrl))
            return true;
        app.quit();
        return false;
    }
    return true;
}
/**
 * Install launch-time deep-link listeners immediately after the single-instance
 * lock is acquired. Electron does not replay second-instance/open-url events,
 * so lifecycle setup may safely repeat this call but must not be the first one.
 */
export function setupDeepLinkEventHandlers() {
    if (deepLinkEventHandlersInstalled)
        return;
    deepLinkEventHandlersInstalled = true;
    // Plugin processes inherit this through local-runtime. The Chrome extension bridge passes it on,
    // so the extension's "Back to MiniMax Code" button wakes exactly this build instead of guessing.
    process.env.MCODE_APP_SCHEME = PROTOCOL_NAME;
    setupWorkspaceOpen();
    setupBunnyOpen(PROTOCOL_NAME, process.platform === 'win32' && process.defaultApp ? getWindowsDevProtocolArgs() : []);
    setupPluginTry();
    setupPluginMarketplace();
    setupConnectionSettings();
    // Windows passes the shortcut as argv. Queue it before normal startup
    // builds the main window, so the renderer can claim it without flashing Home.
    const launchUrl = process.argv.find(isDeepLinkUrl);
    if (launchUrl && parseDeepLink(launchUrl)?.action === BUNNY_OPEN_ACTION) {
        rememberBunnyOpenRequest();
    }
    app.on('second-instance', (_event, commandLine) => {
        const url = commandLine.find(isDeepLinkUrl);
        if (url) {
            handleDeepLink(url);
            if (parseDeepLink(url)?.action === BUNNY_OPEN_ACTION)
                return;
        }
        bringToFront();
    });
    app.on('open-url', (event, url) => {
        event.preventDefault();
        handleDeepLink(url);
    });
}
/**
 * 设置 Deep Link 协议
 * 必须在 app ready 之前调用
 */
export function setupDeepLink(lockAlreadyAcquired = false) {
    const gotTheLock = lockAlreadyAcquired || acquireSingleInstanceLock();
    if (!gotTheLock)
        return false;
    setupDeepLinkEventHandlers();
    if (isDev && process.platform === 'darwin') {
        // 每个 worktree 都有独立的开发版 .app，却共用测试环境的回调协议。
        // macOS 可能把当前 app 识别为协议客户端，同时仍把 URL 交给旧 worktree；
        // 因此开发启动时始终重新声明当前 app 为默认处理器。
        const ok = app.setAsDefaultProtocolClient(PROTOCOL_NAME);
        if (!ok) {
            console.warn(`[DeepLink] Failed to reclaim macOS dev protocol handler: ${PROTOCOL_NAME}`);
        }
    }
    else if (process.defaultApp) {
        // Dev mode starts the generic Electron binary. Always refresh the handler:
        // macOS can report Electron.app as the default client while its launch args
        // still point at the placeholder "path-to-app".
        const protocolArgs = process.platform === 'win32' ? getWindowsDevProtocolArgs() : [getDevMainEntry()];
        const ok = app.setAsDefaultProtocolClient(PROTOCOL_NAME, process.execPath, protocolArgs);
        if (!ok) {
            console.warn(`[DeepLink] Failed to register dev protocol handler: ${PROTOCOL_NAME}`);
        }
    }
    else {
        const isDefaultClient = app.isDefaultProtocolClient(PROTOCOL_NAME);
        if (!isDefaultClient) {
            if (process.platform === 'win32') {
                // Windows: production needs the concrete executable path.
                app.setAsDefaultProtocolClient(PROTOCOL_NAME, process.execPath);
            }
            else {
                // Packaged macOS/Linux builds declare schemes in electron-builder config.
                app.setAsDefaultProtocolClient(PROTOCOL_NAME);
            }
        }
    }
    const deepLinkUrl = process.argv.find(isDeepLinkUrl);
    if (deepLinkUrl && parseDeepLink(deepLinkUrl)?.action !== BUNNY_OPEN_ACTION) {
        app.whenReady().then(() => {
            // 稍微延迟，确保窗口已创建
            setTimeout(() => handleDeepLink(deepLinkUrl), 500);
        });
    }
    return true;
}
function getDevMainEntry() {
    return path.join(app.getAppPath(), 'dist', 'main', 'index.js');
}
function getWindowsDevProtocolArgs() {
    return [getDevMainEntry(), ...buildDevProtocolLaunchArgs(buildDevProtocolLaunchEnvironment())];
}
function buildDevProtocolLaunchEnvironment() {
    return {
        NEXT_PUBLIC_BUILD_ENV: process.env.NEXT_PUBLIC_BUILD_ENV,
        NEXT_PUBLIC_LOCALE: process.env.NEXT_PUBLIC_LOCALE,
        NODE_ENV: process.env.NODE_ENV,
        MAVIS_DATA_DIR: resolveLocalRuntimeDataDir(),
        MAVIS_DEV_USE_GIT_PROFILE: process.env.MAVIS_DEV_USE_GIT_PROFILE,
        MAVIS_ELECTRON_DEV_APP_ID: process.env.MAVIS_ELECTRON_DEV_APP_ID,
        MAVIS_ELECTRON_DEV_APP_NAME: process.env.MAVIS_ELECTRON_DEV_APP_NAME,
        MAVIS_ELECTRON_DEV_DISPLAY_NAME: process.env.MAVIS_ELECTRON_DEV_DISPLAY_NAME,
        MAVIS_ELECTRON_DEV_LABEL: process.env.MAVIS_ELECTRON_DEV_LABEL,
        MAVIS_ELECTRON_DEV_USER_DATA_DIR: process.env.MAVIS_ELECTRON_DEV_USER_DATA_DIR,
        MAVIS_ELECTRON_DEV_PORT: process.env.MAVIS_ELECTRON_DEV_PORT,
    };
}
export function getProtocolName() {
    return PROTOCOL_NAME;
}
