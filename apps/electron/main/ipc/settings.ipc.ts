import { getInstalledUpdateCache } from "../modules/updater/installed-cache-electron";
import { resolveShortcutBindings } from "@mavis/shared/keyboard-shortcuts";
import os from "os";
import path from "path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { app, globalShortcut, BrowserWindow, shell, dialog, ipcMain } from "electron";
import { createTray, getTray, destroyTray, refreshTrayMenu } from "../modules/tray";
import { setupArchonMenu } from "../modules/menu";
import { toggleArchonMiniChatWindow } from "../windows";
import { windowManager } from "../windows/manager";
import { SHORTCUT_KEYS, IPC_CHANNELS } from "../config/constants";
import logger from "../utils/logger";
import { readWindowsRegistryValue, expandEnvVars } from "../utils/open-url-in-browser";
import { requestRendererRelaunch } from "../lifecycle/application-bootstrap";
import { getDesktopConfig, setDesktopConfig } from "./storage.ipc";
import { startPowerSourceMonitoring, setKeepAwakeEnabled } from "../modules/power";
import { ensureComputerUseUtilityStarted, stopLocalRuntime, prepareLocalRuntime } from "../modules/local-runtime";
import { clearDataDirEnv, getLocalRuntimeDataDirInfo, relocateLocalRuntimeDataDir, LocalRuntimeDataDirRelocationError } from "../modules/local-runtime/data-dir-relocation";
import { resolveLocalRuntimeDataDir } from "../modules/local-runtime/data-dir";
import { queueFileOpenWithRegistration } from "../modules/file-open-with";
import { takeDataDirRollbackNotice, setDataDirRelocationGuardRelaunch } from "../modules/local-runtime/data-dir-relocation-guard";
import { getIsEn } from "../utils/tool";
import { getArchonMiniChatWindow } from "../windows/archonMiniChatWindow";
import { registerCaptureShortcut, unregisterCaptureShortcut } from "../modules/screenshot/shortcut";
import { createStorageUsageScanner, StorageUsageError, measureDirectories } from "../modules/storage-usage";
function screenshotBindings(overrides = {}) {
    return resolveShortcutBindings('composer.screenshot', overrides, process.platform === 'darwin' ? 'mac' : 'windows');
}
function registerScreenshotShortcut(bindings) {
    if (windowManager.getWindowType() !== 'archon')
        return true;
    return registerCaptureShortcut(() => [windowManager.getWindowByType('archon'), getArchonMiniChatWindow()], bindings);
}
let localRuntimeDataDirRelocationInProgress = false;
/** One scanner per process: repeated refreshes join the walk already running. */
const storageUsageScanner = createStorageUsageScanner({
    resolveDataDir: () => resolveLocalRuntimeDataDir(),
    // Embedded browser profiles live in Electron userData, outside the data directory.
    resolveUserDataDir: () => app.getPath('userData'),
});
/** Only installed Windows builds own the registry entries this setting changes. */
function supportsFileOpenWithEnhanced() {
    return process.platform === 'win32' && app.isPackaged;
}
/** Re-applies the saved preference; installs and upgrades remove the candidates. */
function syncFileOpenWithEnhanced(enabled) {
    if (!supportsFileOpenWithEnhanced())
        return;
    queueFileOpenWithRegistration({ enabled, exePath: app.getPath('exe') })
        .then((status) => {
        if (status === 'not-registered') {
            logger.info('[Desktop Settings] Open With registration skipped: no installer handler');
        }
    })
        .catch((error) => {
        logger.warn(`[Desktop Settings] Failed to sync Open With registration: ${String(error)}`);
    });
}
function createTrayWithLifecycleQuit(options) {
    createTray({
        onQuit: () => {
            if (options.requestQuit) {
                void options.requestQuit({ kind: 'normal', source: 'tray-menu' });
                return;
            }
            app.quit();
        },
    });
}
/**
 * 注册所有全局快捷键
 * 这是全局快捷键，即使应用不在前台也能触发
 * globalAccessShortcut 格式: { miniChatCreate: 'Alt+A' } (功能名 → 快捷键)
 * 注意：调用前需要先调用 unregisterGlobalShortcuts() 取消旧的快捷键
 */
export function registerGlobalShortcuts() {
    const config = getDesktopConfig();
    if (config.shortcutsEnabled === false)
        return true;
    const globalAccessShortcut = config.globalAccessShortcut || {};
    const windowType = windowManager.getWindowType();
    let allSuccess = true;
    const miniChatShortcut = globalAccessShortcut[SHORTCUT_KEYS.MINI_CHAT_CREATE];
    if (miniChatShortcut) {
        const callback = toggleArchonMiniChatWindow;
        const registered = globalShortcut.register(miniChatShortcut, callback);
        if (!registered) {
            console.error(`[Desktop Settings] Failed to register MiniChat shortcut: ${miniChatShortcut}`);
            allSuccess = false;
        }
        else {
            logger.info(`[Desktop Settings] Registered MiniChat shortcut: ${miniChatShortcut} (${windowType} mode)`);
        }
    }
    if (!registerScreenshotShortcut(screenshotBindings(config.shortcutOverrides))) {
        logger.warn('[Desktop Settings] Screenshot shortcut is unavailable');
        allSuccess = false;
    }
    return allSuccess;
}
/**
 * 取消注册所有全局快捷键
 *
 * 跳过空字符串：renderer 端发送空 shortcut 表示"禁用",该 key 在写入前
 * 会被 delete 掉，但旧版本配置可能残留 ''，Electron globalShortcut.isRegistered('')
 * 行为未定义,显式跳过更稳。
 */
export function unregisterGlobalShortcuts() {
    unregisterCaptureShortcut();
    const globalAccessShortcut = getDesktopConfig().globalAccessShortcut || {};
    Object.values(globalAccessShortcut).forEach((shortcutKey) => {
        if (!shortcutKey)
            return;
        try {
            if (globalShortcut.isRegistered(shortcutKey)) {
                globalShortcut.unregister(shortcutKey);
                logger.info(`[Desktop Settings] Unregistered shortcut: ${shortcutKey}`);
            }
        }
        catch (error) {
            console.error(`[Desktop Settings] Failed to unregister shortcut ${shortcutKey}:`, error);
        }
    });
}
function unregisterShortcut(shortcut) {
    if (!shortcut)
        return;
    try {
        if (globalShortcut.isRegistered(shortcut)) {
            globalShortcut.unregister(shortcut);
            logger.info(`[Desktop Settings] Unregistered shortcut: ${shortcut}`);
        }
    }
    catch (error) {
        console.error(`[Desktop Settings] Failed to unregister shortcut ${shortcut}:`, error);
    }
}
function registerMiniChatShortcut(shortcut) {
    if (!shortcut)
        return true;
    try {
        const registered = globalShortcut.register(shortcut, toggleArchonMiniChatWindow);
        if (!registered) {
            console.error(`[Desktop Settings] Failed to register MiniChat shortcut: ${shortcut}`);
        }
        return registered;
    }
    catch (error) {
        console.error(`[Desktop Settings] Failed to register MiniChat shortcut: ${shortcut}`, error);
        return false;
    }
}
/**
 * Per-binding overrides store arrays; legacy values are plain strings. The
 * OS-level globalShortcut for Mini Chat stays a single key on purpose — we
 * register only the first binding instead of multi-registering, so the
 * global-shortcut surface keeps its one-key behavior.
 */
function firstOverrideBinding(value) {
    if (Array.isArray(value)) {
        return value.find((entry) => typeof entry === 'string' && entry.length > 0) ?? null;
    }
    return value || null;
}
export function applyShortcutOverrides(overrides, enabled) {
    const currentConfig = getDesktopConfig();
    const nextEnabled = enabled ?? currentConfig.shortcutsEnabled !== false;
    const previousOverrides = currentConfig.shortcutOverrides || {};
    const previousGlobalAccess = currentConfig.globalAccessShortcut || {};
    const previousMiniChat = currentConfig.shortcutsEnabled === false
        ? null
        : previousGlobalAccess[SHORTCUT_KEYS.MINI_CHAT_CREATE] || null;
    const nextMiniChat = nextEnabled
        ? firstOverrideBinding(overrides[SHORTCUT_KEYS.MINI_CHAT_TOGGLE])
        : null;
    if (previousMiniChat !== nextMiniChat) {
        unregisterShortcut(previousMiniChat);
        if (!registerMiniChatShortcut(nextMiniChat)) {
            registerMiniChatShortcut(previousMiniChat);
            return {
                success: false,
                error: 'global_registration_failed',
                overrides: previousOverrides,
            };
        }
    }
    const nextBindings = screenshotBindings(overrides);
    const previousBindings = screenshotBindings(previousOverrides);
    const captureChanged = currentConfig.shortcutsEnabled === false ||
        nextBindings.length !== previousBindings.length ||
        nextBindings.some((key, i) => key !== previousBindings[i]);
    if (!nextEnabled) {
        unregisterCaptureShortcut();
    }
    else if (captureChanged && !registerScreenshotShortcut(nextBindings)) {
        if (previousMiniChat !== nextMiniChat) {
            unregisterShortcut(nextMiniChat);
            registerMiniChatShortcut(previousMiniChat);
        }
        return { success: false, error: 'global_registration_failed', overrides: previousOverrides };
    }
    const nextGlobalAccess = { ...previousGlobalAccess };
    if (nextMiniChat) {
        nextGlobalAccess[SHORTCUT_KEYS.MINI_CHAT_CREATE] = nextMiniChat;
    }
    else {
        delete nextGlobalAccess[SHORTCUT_KEYS.MINI_CHAT_CREATE];
    }
    setDesktopConfig({
        shortcutOverrides: overrides,
        shortcutsEnabled: nextEnabled,
        globalAccessShortcut: nextGlobalAccess,
    });
    for (const window of BrowserWindow.getAllWindows()) {
        try {
            if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
                window.webContents.send(IPC_CHANNELS.DESKTOP_SHORTCUTS_CHANGED, {
                    overrides,
                    enabled: nextEnabled,
                });
            }
        }
        catch {
            // A closing renderer must not turn a committed preference into a failed save.
            logger.warn('[Desktop Settings] Could not notify a closing window of shortcut changes');
        }
    }
    return { success: true, overrides };
}
function setLoginItemSettings(enabled) {
    app.setLoginItemSettings({
        // Unpackaged dev apps use a per-worktree bundle identity. Registering one
        // would leave a separate macOS login item for every worktree.
        openAtLogin: app.isPackaged && enabled,
        // macOS 专用：在登录时隐藏窗口
        openAsHidden: false,
    });
}
function getLoginItemSettings() {
    if (!app.isPackaged)
        return false;
    const settings = app.getLoginItemSettings();
    return settings.openAtLogin;
}
export const openSystemNotificationSettings = async () => {
    if (process.platform === 'darwin') {
        const release = os.release();
        const majorVersion = parseInt(release.split('.')[0]);
        if (majorVersion >= 22) {
            const settingsUrl = 'x-apple.systempreferences:com.apple.Notifications-Settings.extension';
            let bundleId = '';
            try {
                // Read the running bundle identity, including worktree-specific development apps.
                const { stdout } = await promisify(execFile)('/usr/bin/plutil', [
                    '-extract',
                    'CFBundleIdentifier',
                    'raw',
                    '-o',
                    '-',
                    path.resolve(process.execPath, '../../Info.plist'),
                ], { encoding: 'utf8', timeout: 2000, maxBuffer: 4096 });
                bundleId = stdout.trim();
            }
            catch {
                logger.warn('[DesktopSettings] Could not read notification bundle identity; opening general settings');
            }
            await shell.openExternal(bundleId ? `${settingsUrl}?id=${encodeURIComponent(bundleId)}` : settingsUrl);
        }
        else {
            await shell.openExternal('x-apple.systempreferences:com.apple.preference.notifications');
        }
    }
    else if (process.platform === 'win32') {
        await shell.openExternal('ms-settings:notifications');
    }
    else {
        throw new Error('System notification settings are not supported on this platform');
    }
};

/**
 * 初始化桌面设置
 * 在应用启动时调用，根据保存的配置初始化各项功能
 */
export function initDesktopSettings(options = {}) {
    const config = getDesktopConfig();
    if (config.menuBarVisible !== false) {
        createTrayWithLifecycleQuit(options);
    }
    // 开发版不拥有系统登录项，并在启动时清理当前 worktree 的历史残留。
    if (!app.isPackaged) {
        try {
            setLoginItemSettings(false);
        }
        catch (error) {
            logger.warn('[Desktop Settings] Failed to remove development login item', error);
        }
    }
    else if (!config?.loginItemInitialized) {
        // 正式安装包仅首次运行时设置，后续由用户手动切换。
        setLoginItemSettings(config.runOnStartup !== false);
        setDesktopConfig({ loginItemInitialized: true });
    }
    // 初始化保持唤醒：先读取并监听 AC/电池状态，再恢复用户偏好。
    // 是否存在 RC producer binding 由 remote-control bridge 的状态订阅同步。
    startPowerSourceMonitoring();
    setKeepAwakeEnabled(!!config.keepAwake);
    // The installer drops Open With candidates on install/upgrade; restore the
    // opt-in. A disabled preference needs no work because nothing re-adds them.
    if (config.fileOpenWithEnhancedEnabled === true) {
        syncFileOpenWithEnhanced(true);
    }
    // 全局快捷键（MiniChat 等）延迟到 AppWindow 打开时注册，
    // 由 WindowManager 的 windowConfig.main.onSwitch 触发。
    const rollbackNotice = takeDataDirRollbackNotice(config, setDesktopConfig);
    if (rollbackNotice)
        void showDataDirRollbackNotice(rollbackNotice);
}
async function showDataDirRollbackNotice(notice) {
    const isEnglish = getIsEn();
    try {
        await dialog.showMessageBox({
            type: 'warning',
            message: isEnglish
                ? 'The new data directory could not start, so the previous one was restored'
                : '新数据目录无法正常启动，已自动切回原数据目录',
            detail: isEnglish
                ? `The local service did not start from the new data directory (${notice.reasonCode ?? notice.reason}). Your data in the previous directory was not changed. The new directory is kept in the history list; you can upload logs from Settings and try again later.`
                : `本地服务无法在新数据目录中启动（${notice.reasonCode ?? notice.reason}）。原目录中的数据没有被改动；新目录保留在历史列表中，可在设置中上传日志后再试。`,
            buttons: [isEnglish ? 'OK' : '知道了'],
        });
    }
    catch {
        logger.warn('[DataDirGuard] Failed to show data directory rollback notice');
    }
}
export function setupDesktopSettingsIPC(options = {}) {
    const requestQuit = options.requestQuit;
    if (requestQuit) {
        setDataDirRelocationGuardRelaunch(async () => {
            // The inherited env still points at the directory that failed.
            clearDataDirEnv();
            await requestRendererRelaunch({ requestQuit }, 'data-dir-relocation');
        });
    }
    ipcMain.handle(IPC_CHANNELS.DESKTOP_SET_TRAY_VISIBLE, (_, visible) => {
        try {
            if (visible) {
                if (!getTray()) {
                    createTrayWithLifecycleQuit(options);
                }
            }
            else {
                destroyTray();
            }
            setDesktopConfig({ menuBarVisible: visible });
            return { success: true };
        }
        catch (error) {
            return { success: false, error: String(error) };
        }
    });
    ipcMain.handle(IPC_CHANNELS.DESKTOP_GET_TRAY_VISIBLE, () => {
        return !!getTray();
    });
    ipcMain.handle(IPC_CHANNELS.DESKTOP_SET_RUN_ON_STARTUP, (_, enabled) => {
        try {
            setLoginItemSettings(enabled);
            if (app.isPackaged) {
                setDesktopConfig({ runOnStartup: enabled });
            }
            return { success: true };
        }
        catch (error) {
            return { success: false, error: String(error) };
        }
    });
    ipcMain.handle(IPC_CHANNELS.DESKTOP_GET_RUN_ON_STARTUP, () => {
        return getLoginItemSettings();
    });
    // 保持唤醒（用户偏好）— mode 状态机会结合 RC、本地任务、供电和 CU 状态选择 blocker type:
    //   keepAwake=true & (RC=on 或有本地任务) & AC=on & CU=off → 'prevent-app-suspension'（屏幕可休眠）
    //   keepAwake=false / (RC=off 且无本地任务) / AC=off & CU=off → 'off'
    //   CU=on → 'prevent-display-sleep'（CU 优先级高于用户偏好、RC 和供电状态）
    ipcMain.handle(IPC_CHANNELS.DESKTOP_SET_KEEP_AWAKE, (_, enabled) => {
        try {
            setKeepAwakeEnabled(enabled);
            setDesktopConfig({ keepAwake: enabled });
            return { success: true };
        }
        catch (error) {
            return { success: false, error: String(error) };
        }
    });
    // Windows-only opt-in that lists MCode for text-like types like VS Code does.
    ipcMain.handle(IPC_CHANNELS.DESKTOP_SET_FILE_OPEN_WITH_ENHANCED, async (_, enabled) => {
        if (typeof enabled !== 'boolean') {
            return { success: false, error: 'Invalid Open With state' };
        }
        if (!supportsFileOpenWithEnhanced()) {
            return { success: false, error: 'unsupported' };
        }
        try {
            const status = await queueFileOpenWithRegistration({
                enabled,
                exePath: app.getPath('exe'),
            });
            if (status === 'not-registered') {
                return { success: false, error: 'not_registered' };
            }
            setDesktopConfig({ fileOpenWithEnhancedEnabled: enabled });
            return { success: true };
        }
        catch (error) {
            logger.warn(`[Desktop Settings] Failed to update Open With registration: ${String(error)}`);
            return { success: false, error: String(error) };
        }
    });
    ipcMain.handle(IPC_CHANNELS.DESKTOP_GET_FILE_OPEN_WITH_ENHANCED, () => {
        return getDesktopConfig().fileOpenWithEnhancedEnabled === true;
    });
    ipcMain.handle(IPC_CHANNELS.DESKTOP_START_COMPUTER_USE_RUNTIME, async () => {
        try {
            const success = await ensureComputerUseUtilityStarted();
            return { success, ...(success ? {} : { error: 'computer_utility_unavailable' }) };
        }
        catch (error) {
            return { success: false, error: String(error) };
        }
    });
    ipcMain.handle(IPC_CHANNELS.DESKTOP_SET_GLOBAL_ACCESS_SHORTCUT, (_, globalAccessShortcut) => {
        try {
            const currentOverrides = getDesktopConfig().shortcutOverrides || {};
            const nextOverrides = {
                ...currentOverrides,
                [SHORTCUT_KEYS.MINI_CHAT_TOGGLE]: Object.prototype.hasOwnProperty.call(globalAccessShortcut, SHORTCUT_KEYS.MINI_CHAT_CREATE)
                    ? globalAccessShortcut[SHORTCUT_KEYS.MINI_CHAT_CREATE]
                    : null,
            };
            const result = applyShortcutOverrides(nextOverrides);
            return { success: result.success, error: result.error };
        }
        catch (error) {
            return { success: false, error: String(error) };
        }
    });
    // 获取快捷键状态（返回用户偏好设置）
    ipcMain.handle(IPC_CHANNELS.DESKTOP_GET_GLOBAL_ACCESS_SHORTCUT, () => {
        const config = getDesktopConfig();
        return config.globalAccessShortcut;
    });
    ipcMain.handle(IPC_CHANNELS.DESKTOP_SET_SHORTCUT_OVERRIDES, (_, overrides, enabled) => {
        try {
            if (enabled !== undefined && typeof enabled !== 'boolean') {
                throw new Error('Invalid shortcuts enabled state');
            }
            return applyShortcutOverrides(overrides, enabled);
        }
        catch (error) {
            return {
                success: false,
                error: String(error),
                overrides: getDesktopConfig().shortcutOverrides || {},
            };
        }
    });
    ipcMain.handle(IPC_CHANNELS.DESKTOP_OPEN_NOTIFICATION_SETTINGS, async () => {
        try {
            await (0, openSystemNotificationSettings)();
            return { success: true };
        }
        catch (error) {
            logger.error('[DesktopSettings] Failed to open system notification settings:', error);
            return { success: false };
        }
    });
    ipcMain.handle(IPC_CHANNELS.DESKTOP_SET_LANGUAGE, (_, language) => {
        if (language !== 'en' && language !== 'zh') {
            return { success: false, error: `Unsupported language: ${String(language)}` };
        }
        try {
            setDesktopConfig({ language });
            process.env.MAVIS_ELECTRON_LOCALE = language;
            try {
                setupArchonMenu();
            }
            catch (menuError) {
                logger.warn('[DesktopSettings] Failed to refresh application menu after language change:', menuError);
            }
            try {
                refreshTrayMenu();
            }
            catch (trayError) {
                logger.warn('[DesktopSettings] Failed to refresh tray menu after language change:', trayError);
            }
            return { success: true, requiresRestart: false };
        }
        catch (error) {
            return { success: false, error: String(error) };
        }
    });
    ipcMain.handle(IPC_CHANNELS.DESKTOP_GET_LOCAL_RUNTIME_DATA_DIR_INFO, () => {
        const config = getDesktopConfig();
        return {
            success: true,
            ...getLocalRuntimeDataDirInfo(config),
        };
    });
    ipcMain.handle(IPC_CHANNELS.DESKTOP_STORAGE_USAGE_GET_DATA_DIR, () => ({
        success: true,
        dataDir: path.resolve(resolveLocalRuntimeDataDir()),
    }));
    ipcMain.handle(IPC_CHANNELS.DESKTOP_STORAGE_USAGE_SCAN, async (_, options) => {
        const excludePaths = options !== null && typeof options === 'object'
            ? Reflect.get(options, 'excludePaths')
            : undefined;
        try {
            const scan = await storageUsageScanner.scan({
                ...(Array.isArray(excludePaths) ? { excludePaths } : {}),
                fresh: options !== null && typeof options === 'object' && Reflect.get(options, 'fresh') === true,
            });
            const installerCache = await getInstalledUpdateCache().usage(scan.dataDir);
            return {
                success: true,
                result: { ...scan, installerCache },
            };
        }
        catch (error) {
            logger.warn(`[Desktop Settings] Storage usage scan failed: ${String(error)}`);
            return {
                success: false,
                errorCode: error instanceof StorageUsageError ? error.code : 'scan_failed',
                error: error instanceof Error ? error.message : String(error),
            };
        }
    });
    ipcMain.handle(IPC_CHANNELS.DESKTOP_STORAGE_USAGE_MEASURE_PATHS, async (_, paths) => {
        if (!Array.isArray(paths)) {
            return { success: false, errorCode: 'invalid_paths', error: 'paths must be an array' };
        }
        try {
            return { success: true, results: await measureDirectories(paths) };
        }
        catch (error) {
            return {
                success: false,
                errorCode: 'measure_failed',
                error: error instanceof Error ? error.message : String(error),
            };
        }
    });
    ipcMain.handle(IPC_CHANNELS.DESKTOP_RELOCATE_LOCAL_RUNTIME_DATA_DIR, async (_, parentDir, relocateOptions) => {
        if (process.platform !== 'win32') {
            return {
                success: false,
                errorCode: 'WINDOWS_ONLY',
                error: 'Local runtime data directory changes are only supported on Windows',
            };
        }
        if (typeof parentDir !== 'string' || !parentDir.trim()) {
            return { success: false, errorCode: 'INVALID_PARENT', error: 'Invalid parent directory' };
        }
        if (localRuntimeDataDirRelocationInProgress) {
            return {
                success: false,
                errorCode: 'MIGRATION_FAILED',
                error: 'A data directory migration is already in progress',
            };
        }
        localRuntimeDataDirRelocationInProgress = true;
        try {
            const config = getDesktopConfig();
            const acknowledged = typeof relocateOptions === 'object' && relocateOptions !== null
                ? relocateOptions
                : {};
            const hotPlugRiskAcknowledged = acknowledged.hotPlugRiskAcknowledged === true;
            if (hotPlugRiskAcknowledged) {
                logger.info('[Desktop Settings] Relocating local runtime data dir with hot-plug disk risk acknowledged');
            }
            const runningInstallDir = process.platform === 'win32' ? path.dirname(app.getPath('exe')) : undefined;
            const registeredInstallDirs = process.platform === 'win32' ? await readWindowsRegisteredInstallDirs() : [];
            const result = await relocateLocalRuntimeDataDir({
                targetParentDir: parentDir,
                cloudSyncRiskAcknowledged: acknowledged.cloudSyncRiskAcknowledged === true,
                hotPlugRiskAcknowledged,
                appInstallDir: runningInstallDir,
                appInstallDirs: runningInstallDir
                    ? [runningInstallDir, ...registeredInstallDirs]
                    : registeredInstallDirs,
                previousParentDirs: Array.isArray(config.localRuntimePreviousDataParentDirs)
                    ? config.localRuntimePreviousDataParentDirs.filter((dir) => typeof dir === 'string')
                    : [],
                previousConfig: {
                    localRuntimeDataParentDir: config.localRuntimeDataParentDir,
                    localRuntimePreviousDataParentDirs: config.localRuntimePreviousDataParentDirs,
                },
                stopLocalRuntime: stopLocalRuntime,
                prepareLocalRuntime: prepareLocalRuntime,
                saveConfig: (patch) => {
                    setDesktopConfig(patch);
                },
                relaunch: async () => {
                    if (!options.requestQuit) {
                        throw new Error('requestQuit is required to relaunch after data directory relocation');
                    }
                    await requestRendererRelaunch({ requestQuit: options.requestQuit }, 'data-dir-relocation');
                },
            });
            return result;
        }
        catch (error) {
            logger.error(`[Desktop Settings] Failed to relocate local runtime data dir: ${String(error)}`);
            if (error instanceof LocalRuntimeDataDirRelocationError) {
                return {
                    success: false,
                    errorCode: error.code,
                    error: error.message,
                    ...(error.diskCheck ? { diskCheck: error.diskCheck } : {}),
                };
            }
            return { success: false, errorCode: 'MIGRATION_FAILED', error: String(error) };
        }
        finally {
            localRuntimeDataDirRelocationInProgress = false;
        }
    });
}
/**
 * 清理桌面设置（应用退出时调用）
 */
// NSIS UUID.v5(appId, ELECTRON_BUILDER_NS_UUID) values across all electron-builder.*.json configs.
const WINDOWS_INSTALL_REGISTRY_GUIDS = [
    'c9d5a92e-4595-51c2-9cc1-d569fe2511ed', // com.minimax.agent.cn
    '4ace23a8-b33c-5017-a9a7-4663ac5c0fc9', // com.minimax.agent
    '82264004-dad8-53df-8a78-75145031a8a4', // com.minimax.agent.cn.staging
    '731ff73f-a17f-53c9-af3d-570a4c422d45', // com.minimax.agent.staging
    '4a556b02-21ae-580b-904f-c2ba6b4444a1', // com.minimax.agent.cn.test
    'de416d6f-6272-5f84-8b96-d0f1cfa54d49', // com.minimax.agent.test
    '289a397e-5bbf-5d22-bf0b-2b92b11fc736', // com.minimax.agent.cn.inside
    '3609f5aa-50b9-5db2-a127-97eebd09bab1', // com.minimax.agent.inside
    '891df8b2-cb9d-5afa-ac1f-8929b639e661', // com.minimax.agent.cn.internal
    '7c540205-3f65-5631-b1b4-792c0c02ee7e', // com.minimax.agent.internal
];
async function readWindowsRegisteredInstallDirs() {
    const results = await Promise.all(WINDOWS_INSTALL_REGISTRY_GUIDS.map(async (guid) => {
        const raw = await readWindowsRegistryValue(`HKCU\\Software\\${guid}`, 'InstallLocation');
        const trimmed = raw?.trim().replace(/^"|"$/gu, '') ?? '';
        return trimmed ? expandEnvVars(trimmed, process.env) : '';
    }));
    return results.filter((dir) => dir.length > 0);
}
export function cleanupDesktopSettings() {
    unregisterGlobalShortcuts();
}
