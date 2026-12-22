import path from "path";
import fs from "fs";
import { app, BrowserWindow, session, ipcMain } from "electron";
import electronStore from "electron-store";
import { isProd, isStaging, isTest, isDev, isZh, LOCALE, isEn } from "../config/env";
import { IPC_CHANNELS, SHORTCUT_KEYS } from "../config/constants";
import { setLocalRuntimeAuthContext, setLocalRuntimeContextWindowUsageEnabled, setLocalRuntimeLocale, syncLocalRuntimeAuthContext } from "../modules/local-runtime";
import { logger } from "../utils";
import { scheduleMcodeToolsAuthorization, clearMcodeToolsAuthorization } from "../modules/mcode-tools";
import { resolveAccountOnboardingInstallCohort, resolveDesktopOnboardingMode } from "../windows/accountOnboardingEligibility";
import { DEFAULT_DESKTOP_TYPOGRAPHY, getDesktopTypographySnapshot, desktopTypographyEquals } from "../modules/desktop-typography";
import { DEFAULT_DESKTOP_APPEARANCE_STATE, getDesktopAppearanceState, emitDesktopAppearanceCommitted, desktopAppearanceStatesEqual, mergeDesktopAppearancePatch } from "../modules/desktop-appearance";
import { emitDesktopLanguageCommitted } from "../modules/desktop-language";
import { setComputerUseForegroundOverlayEnabled } from "../modules/desktop-computer-use-overlay";
import { OFFLINE_USER_ID, buildOfflineUser, configureOfflineIdentity, isOffline } from "../modules/connectivity/offline-mode";
/**
 * 根据国内/海外版本和环境区分存储配置名称
 * 这样不同版本和环境可以共存而不互相影响
 *
 * 国内版:
 *   - 开发: minimax-agent-cn-config-dev
 *   - 测试: minimax-agent-cn-config-test
 *   - 预发: minimax-agent-cn-config-staging
 *   - 线上: minimax-agent-cn-config
 *
 * 海外版:
 *   - 开发: minimax-agent-config-dev
 *   - 测试: minimax-agent-config-test
 *   - 预发: minimax-agent-config-staging
 *   - 线上: minimax-agent-config
 */
function getEnvSuffix() {
    if (isProd)
        return '';
    if (isStaging)
        return '-staging';
    if (isTest)
        return '-test';
    if (isDev)
        return '-dev';
    return '';
}
const ENV_SUFFIX = getEnvSuffix();
const STORE_NAME = isZh
    ? `minimax-agent-cn-config${ENV_SUFFIX}`
    : `minimax-agent-config${ENV_SUFFIX}`;
const HAD_EXISTING_DESKTOP_STORE = fs.existsSync(path.join(app.getPath('userData'), `${STORE_NAME}.json`));
/**
 * 获取默认语言
 * 优先级：系统语言 > 构建时语言环境
 * 只支持 'en' 和 'zh' 两种语言
 */
function getDefaultLanguage() {
    // 获取系统语言（如 'en-US', 'zh-CN', 'zh-TW' 等）
    const systemLocale = app.getLocale();
    if (systemLocale?.toLowerCase().startsWith('zh')) {
        return 'zh';
    }
    if (systemLocale?.toLowerCase().startsWith('en')) {
        return 'en';
    }
    return LOCALE;
}
const LEGACY_MINI_CHAT_SHORTCUT = 'Alt+A';
export function getDefaultShortcut() {
    return {};
}
const defaultConfig = {
    language: getDefaultLanguage(),
    workingDirectory: '',
    menuBarVisible: true,
    runOnStartup: true,
    appModePreference: null,
    earlyAccessUpdateEnabled: false,
    disableAutoUpdateCheck: false,
    webLinkOpenDestination: 'embedded',
    localLinkOpenDestination: 'embedded',
    mergeRequestLinkOpenDestination: 'panel',
    fileLineWrapEnabled: true,
    fileOpenInNewTabEnabled: true,
    fileOpenWithEnhancedEnabled: false,
    contextWindowUsageEnabled: true,
    shareLinkClipboardDetectionEnabled: true,
    uiBaseFontSize: DEFAULT_DESKTOP_TYPOGRAPHY.uiBaseFontSize,
    codeFontSize: DEFAULT_DESKTOP_TYPOGRAPHY.codeFontSize,
    appearance: DEFAULT_DESKTOP_APPEARANCE_STATE,
    plainTextEditorEnabled: true,
    sessionHandoffCommandEnabled: true,
    computerUseForegroundOverlayEnabled: true,
    activityGroupsExpandedByDefault: false,
    globalAccessShortcut: getDefaultShortcut(),
    shortcutOverrides: {},
    shortcutsEnabled: true,
    developerOptions: {
        enabled: true,
        autoOpenNativeDevTools: false,
    },
    recentWorkspaces: [],
    maxRecentWorkspaces: 3,
    swimLaneName: '',
    chatPermissions: {},
    maxChatPermissions: 50,
    scheduleNotification: true,
};
const defaultLocalStorageConfig = {
    showWebChatHistoryTips: true,
    isOnboardingCompleted: false,
    accountOnboardingInstallCohort: resolveAccountOnboardingInstallCohort({
        persistedCohort: undefined,
        hadExistingDesktopStore: HAD_EXISTING_DESKTOP_STORE,
    }),
};
const store = new electronStore({
    name: STORE_NAME,
    defaults: {
        user: {},
        sharedUser: {},
        config: defaultConfig,
        localStorageConfig: defaultLocalStorageConfig,
        tokens: {},
        mainWindowState: null,
        bunnyIslandDock: null,
        miniAppWindowBounds: {},
        pluginAppearance: null,
    },
});
let appearanceSyncRevision = 0;
// Stores created before the cohort existed keep a localStorageConfig without it. Persist the
// cohort once, before later user/config writes make the store look pre-existing.
// This runs while the main entry is still being required (before the single-instance lock), so
// it must not write on every launch and must not abort startup: on Windows the atomic rename
// fails with EPERM while another process holds the config file.
const initialLocalStorageConfig = store.get('localStorageConfig') || {};
if (initialLocalStorageConfig.accountOnboardingInstallCohort === undefined) {
    try {
        store.set('localStorageConfig', {
            ...initialLocalStorageConfig,
            accountOnboardingInstallCohort: defaultLocalStorageConfig.accountOnboardingInstallCohort,
        });
    }
    catch (error) {
        logger.warn(`[Storage] install cohort write failed: ${String(error)}`);
    }
}
/**
 * 读取上次退出时的主窗口几何状态（未记录时为 null）。
 * 返回原始值，由调用方负责校验与越界兜底。
 */
export function getStoredMainWindowState() {
    return store.get('mainWindowState') ?? null;
}
export function setStoredMainWindowState(state) {
    store.set('mainWindowState', state);
}
export function getStoredBunnyIslandDock() {
    return store.get('bunnyIslandDock') ?? null;
}
export function setStoredBunnyIslandDock(dock) {
    store.set('bunnyIslandDock', dock);
}
/**
 * 读取某个 pluginId 上次弹出窗口的屏幕 bounds（未记录时为 null）。
 * 返回原始值，由调用方负责校验与"是否落在可见屏幕内"的兜底。
 */
export function getStoredMiniAppWindowBounds(pluginId) {
    const all = store.get('miniAppWindowBounds') || {};
    return all[pluginId] ?? null;
}
/**
 * 记录某个 pluginId 上次弹出窗口的屏幕 bounds。按 pluginId 覆盖写入，
 * 不影响其它 pluginId 的记忆。
 */
export function setStoredMiniAppWindowBounds(pluginId, bounds) {
    const all = store.get('miniAppWindowBounds') || {};
    store.set('miniAppWindowBounds', { ...all, [pluginId]: bounds });
}
/** 插件外观配置的原始值（由 plugin-appearance 模块规范化）。 */
export function getStoredPluginAppearance() {
    return store.get('pluginAppearance') ?? null;
}
export function setStoredPluginAppearance(value) {
    store.set('pluginAppearance', value);
}
let desktopAppearancePluginBridge = null;
export function setDesktopAppearancePluginBridge(bridge) {
    desktopAppearancePluginBridge = bridge;
}
function buildDesktopAppearanceSnapshot(config, syncRevision) {
    const appearance = getDesktopAppearanceState(config);
    let plugin;
    try {
        plugin = desktopAppearancePluginBridge?.snapshot(appearance);
    }
    catch (error) {
        logger.warn(`[Storage] plugin appearance snapshot failed: ${String(error)}`);
    }
    return {
        ...appearance,
        typography: getDesktopTypographySnapshot(config),
        syncRevision,
        ...(plugin ? { plugin } : {}),
    };
}
/** 插件外观的生效内容变化时（启用、停用、更新），向所有窗口重新广播外观快照。 */
export function broadcastDesktopAppearanceSnapshot() {
    const snapshot = buildDesktopAppearanceSnapshot(getDesktopConfig(), ++appearanceSyncRevision);
    emitDesktopAppearanceCommitted(snapshot);
    return snapshot;
}
export function getTokens() {
    return store.get('tokens') || {};
}
export function setTokens(tokens) {
    store.set('tokens', tokens);
}
function readInjectedAccessToken() {
    return (process.env.__MAVIS_PARENT_ACCESS_TOKEN?.trim() ||
        process.env.MAVIS_ACCESS_TOKEN?.trim() ||
        null);
}
export function bootstrapTokensFromManagedRuntimeEnv() {
    const tokens = getTokens();
    if (tokens.accessToken)
        return tokens;
    const accessToken = readInjectedAccessToken();
    if (!accessToken)
        return tokens;
    const nextTokens = { ...tokens, accessToken };
    setTokens(nextTokens);
    logger.info('[Storage] Bootstrapped access token from managed runtime env');
    return nextTokens;
}
export function clearTokens() {
    store.set('tokens', {});
}
export function getUserInfo() {
    return store.get(sharedAuthStorageEnabled ? 'sharedUser' : 'user') || {};
}
// The offline answers for getCurrentUser / STORAGE_GET_USER are built in
// `connectivity/offline-mode`; they must reuse the identity already persisted
// here, or the renderer's startup identity check rejects them.
configureOfflineIdentity(() => getUserInfo());
let sharedAuthStorageEnabled = false;
function isCredentialFieldName(key) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/gu, '');
    return (normalized === 'authorization' ||
        normalized === 'cookie' ||
        normalized.endsWith('token') ||
        normalized.endsWith('credential') ||
        normalized.endsWith('secret'));
}
function hasCredentialFields(value) {
    return Object.entries(value).some(([key, fieldValue]) => isCredentialFieldName(key) &&
        fieldValue !== undefined &&
        fieldValue !== null &&
        String(fieldValue).trim().length > 0);
}
function withoutCredentialFields(user) {
    return Object.fromEntries(Object.entries(user).filter(([key]) => !isCredentialFieldName(key)));
}
const userInfoChangedListeners = new Set();
const swimLaneNameChangedListeners = new Set();
function effectiveSwimLaneName(value) {
    return typeof value === 'string' ? value.trim() : '';
}
export function onSwimLaneNameChanged(listener) {
    swimLaneNameChangedListeners.add(listener);
    return () => {
        swimLaneNameChangedListeners.delete(listener);
    };
}
export function onUserInfoChanged(listener) {
    userInfoChangedListeners.add(listener);
    return () => {
        userInfoChangedListeners.delete(listener);
    };
}
function emitUserInfoChanged() {
    for (const listener of userInfoChangedListeners) {
        try {
            listener();
        }
        catch (err) {
            logger.warn(`[Storage] user-info listener threw: ${String(err)}`);
        }
    }
}
function emitSwimLaneNameChanged(nextLane, previousLane) {
    for (const listener of swimLaneNameChangedListeners) {
        try {
            listener(nextLane, previousLane);
        }
        catch (err) {
            logger.warn(`[Storage] swim-lane listener threw: ${String(err)}`);
        }
    }
}
export function setUserInfo(user) {
    store.set(sharedAuthStorageEnabled ? 'sharedUser' : 'user', {
        ...(getUserInfo() || {}),
        ...user,
    });
    emitUserInfoChanged();
}
/** Replace account fields after Main verifies them with the current OAuth bearer. */
export function replaceSharedUserInfo(user) {
    const current = getUserInfo();
    const next = {
        ...(current.realUserID === user.realUserID ? current : { deviceID: current.deviceID }),
        ...user,
    };
    if (JSON.stringify(current) === JSON.stringify(next))
        return;
    store.set('sharedUser', next);
    emitUserInfoChanged();
    if (user.realUserID && user.realUserID !== current.realUserID) {
        // Only Main-verified account adoption emits this event. No credentials cross IPC.
        for (const window of BrowserWindow.getAllWindows()) {
            if (window.isDestroyed() || window.webContents.isDestroyed())
                continue;
            try {
                window.webContents.send(IPC_CHANNELS.STORAGE_ACCOUNT_CHANGED, {
                    realUserID: user.realUserID,
                });
            }
            catch {
                // A window may close between enumeration and send; adoption must still complete.
                logger.warn('[Storage] account-change notification could not reach a window');
            }
        }
    }
}
export function clearUserInfo() {
    store.set(sharedAuthStorageEnabled ? 'sharedUser' : 'user', {});
    emitUserInfoChanged();
}
export async function syncStoredLocalRuntimeAuthContext(options = {}) {
    const tokens = getTokens();
    const user = getUserInfo();
    void scheduleMcodeToolsAuthorization({
        accessToken: tokens.accessToken,
        subject: user.realUserID ?? user.userID,
    }).catch(() => logger.warn('[Storage] mcode-tools authorization scheduling failed'));
    await setLocalRuntimeAuthContext({
        accessToken: tokens.accessToken ?? null,
        realUserID: user.realUserID ?? user.userID ?? null,
        userEmail: user.userMail ?? user.email ?? null,
        userName: user.userName ?? user.username ?? null,
        subUserName: user.subUserName ?? null,
    }, {
        prepare: options.prepare ?? false,
        deferPersistenceUntilPrepared: shouldDeferLocalRuntimeAuthPersistence(),
    });
}
function shouldDeferLocalRuntimeAuthPersistence() {
    return isTest;
}
/**
 * 获取应用配置
 * 确保返回的配置包含所有必要的默认值
 */
export function getDesktopConfig() {
    const config = store.get('config') || {};
    let changed = false;
    // Migrate the removed one-shot DevTools flag into the application-level
    // developer policy. Keep this in the existing config seam so the migration
    // is idempotent and runs before any consumer reads the policy.
    const legacyAutoOpenNativeDevTools = config.enableTabDevTools === true;
    const persistedDeveloperOptions = config.developerOptions;
    if (!persistedDeveloperOptions || typeof persistedDeveloperOptions !== 'object') {
        config.developerOptions = {
            enabled: true,
            autoOpenNativeDevTools: legacyAutoOpenNativeDevTools,
        };
        changed = true;
    }
    else {
        const developerOptions = persistedDeveloperOptions;
        const normalizedDeveloperOptions = {
            enabled: developerOptions.enabled !== false,
            autoOpenNativeDevTools: legacyAutoOpenNativeDevTools || developerOptions.autoOpenNativeDevTools === true,
        };
        if (developerOptions.enabled !== normalizedDeveloperOptions.enabled ||
            developerOptions.autoOpenNativeDevTools !== normalizedDeveloperOptions.autoOpenNativeDevTools) {
            config.developerOptions = normalizedDeveloperOptions;
            changed = true;
        }
    }
    if (Object.prototype.hasOwnProperty.call(config, 'enableTabDevTools')) {
        delete config.enableTabDevTools;
        changed = true;
    }
    if (!config.globalAccessShortcut) {
        config.globalAccessShortcut = getDefaultShortcut();
        changed = true;
    }
    if (config.shortcutOverrides === undefined) {
        const legacyShortcuts = config.globalAccessShortcut;
        const hasLegacyMiniChat = Object.prototype.hasOwnProperty.call(legacyShortcuts, SHORTCUT_KEYS.MINI_CHAT_CREATE);
        const legacyMiniChat = legacyShortcuts[SHORTCUT_KEYS.MINI_CHAT_CREATE];
        if (!hasLegacyMiniChat || !legacyMiniChat) {
            config.shortcutOverrides = {
                [SHORTCUT_KEYS.MINI_CHAT_TOGGLE]: null,
            };
        }
        else if (legacyMiniChat === LEGACY_MINI_CHAT_SHORTCUT) {
            config.shortcutOverrides = {};
        }
        else {
            config.shortcutOverrides = {
                [SHORTCUT_KEYS.MINI_CHAT_TOGGLE]: legacyMiniChat,
            };
        }
        changed = true;
    }
    // Retire the old default while retaining explicitly customized bindings.
    if (!Object.prototype.hasOwnProperty.call(config.shortcutOverrides, SHORTCUT_KEYS.MINI_CHAT_TOGGLE) &&
        config.globalAccessShortcut[SHORTCUT_KEYS.MINI_CHAT_CREATE] === LEGACY_MINI_CHAT_SHORTCUT) {
        delete config.globalAccessShortcut[SHORTCUT_KEYS.MINI_CHAT_CREATE];
        changed = true;
    }
    /** 确保 scheduleNotification 有默认值，或者目录不存在时重新创建 */
    if (config.scheduleNotification === undefined) {
        config.scheduleNotification = true;
        changed = true;
    }
    // 保持唤醒默认关闭；已写入磁盘的值保持不变。
    if (config.keepAwake === undefined) {
        config.keepAwake = false;
        changed = true;
    }
    if (config.webLinkOpenDestination !== 'embedded' && config.webLinkOpenDestination !== 'system') {
        config.webLinkOpenDestination = defaultConfig.webLinkOpenDestination;
        changed = true;
    }
    if (config.localLinkOpenDestination !== 'embedded' &&
        config.localLinkOpenDestination !== 'system') {
        config.localLinkOpenDestination = defaultConfig.localLinkOpenDestination;
        changed = true;
    }
    if (config.mergeRequestLinkOpenDestination !== 'panel' &&
        config.mergeRequestLinkOpenDestination !== 'browser') {
        config.mergeRequestLinkOpenDestination = defaultConfig.mergeRequestLinkOpenDestination;
        changed = true;
    }
    if (typeof config.fileOpenInNewTabEnabled !== 'boolean') {
        config.fileOpenInNewTabEnabled = defaultConfig.fileOpenInNewTabEnabled;
        changed = true;
    }
    if (typeof config.plainTextEditorEnabled !== 'boolean') {
        config.plainTextEditorEnabled = true;
    }
    if (typeof config.sessionHandoffCommandEnabled !== 'boolean') {
        config.sessionHandoffCommandEnabled = defaultConfig.sessionHandoffCommandEnabled;
    }
    if (typeof config.computerUseForegroundOverlayEnabled !== 'boolean') {
        config.computerUseForegroundOverlayEnabled = defaultConfig.computerUseForegroundOverlayEnabled;
    }
    setComputerUseForegroundOverlayEnabled(config.computerUseForegroundOverlayEnabled);
    if (typeof config.activityGroupsExpandedByDefault !== 'boolean') {
        config.activityGroupsExpandedByDefault = defaultConfig.activityGroupsExpandedByDefault;
        changed = true;
    }
    if (typeof config.fileLineWrapEnabled !== 'boolean') {
        config.fileLineWrapEnabled = defaultConfig.fileLineWrapEnabled;
        changed = true;
    }
    // Context-window usage is enabled by default. Preserve an explicit false
    // opt-out, while migrating missing or invalid legacy values to true.
    if (config.contextWindowUsageEnabled !== true && config.contextWindowUsageEnabled !== false) {
        config.contextWindowUsageEnabled = defaultConfig.contextWindowUsageEnabled;
        changed = true;
    }
    if (typeof config.shareLinkClipboardDetectionEnabled !== 'boolean') {
        config.shareLinkClipboardDetectionEnabled = defaultConfig.shareLinkClipboardDetectionEnabled;
        changed = true;
    }
    const typography = getDesktopTypographySnapshot(config);
    if (config.uiBaseFontSize !== typography.uiBaseFontSize ||
        config.codeFontSize !== typography.codeFontSize) {
        config.uiBaseFontSize = typography.uiBaseFontSize;
        config.codeFontSize = typography.codeFontSize;
        changed = true;
    }
    const appearance = getDesktopAppearanceState(config);
    if (!config.appearance ||
        !desktopAppearanceStatesEqual(appearance, getDesktopAppearanceState({ appearance: config.appearance }))) {
        config.appearance = appearance;
        changed = true;
    }
    if (changed) {
        store.set('config', config);
    }
    return config;
}
function effectiveDesktopLanguage(value) {
    if (value === 'en' || value === 'zh')
        return value;
    return defaultConfig.language === 'en' ? 'en' : 'zh';
}
export function setDesktopConfig(config) {
    const current = getDesktopConfig();
    const previousLanguage = effectiveDesktopLanguage(current.language);
    const previousLane = effectiveSwimLaneName(current.swimLaneName);
    const previousTypography = getDesktopTypographySnapshot(current);
    const previousAppearance = getDesktopAppearanceState(current);
    const mergedConfig = { ...current, ...config };
    const nextTypography = getDesktopTypographySnapshot(mergedConfig);
    const nextAppearance = config.appearance === undefined
        ? previousAppearance
        : mergeDesktopAppearancePatch(previousAppearance, config.appearance);
    const nextConfig = { ...mergedConfig, ...nextTypography, appearance: nextAppearance };
    store.set('config', nextConfig);
    setComputerUseForegroundOverlayEnabled(nextConfig.computerUseForegroundOverlayEnabled !== false);
    const appearanceStateChanged = !desktopAppearanceStatesEqual(previousAppearance, nextAppearance);
    const appearanceChanged = !desktopTypographyEquals(previousTypography, nextTypography) || appearanceStateChanged;
    if (appearanceStateChanged && desktopAppearancePluginBridge) {
        try {
            desktopAppearancePluginBridge.reconcile(previousAppearance, nextAppearance);
        }
        catch (error) {
            logger.warn(`[Storage] plugin appearance reconcile failed: ${String(error)}`);
        }
    }
    const appearanceSnapshot = buildDesktopAppearanceSnapshot(nextConfig, appearanceChanged ? ++appearanceSyncRevision : appearanceSyncRevision);
    if (appearanceChanged) {
        emitDesktopAppearanceCommitted(appearanceSnapshot);
    }
    const nextLanguage = effectiveDesktopLanguage(nextConfig.language);
    if (nextLanguage !== previousLanguage) {
        emitDesktopLanguageCommitted(nextLanguage, previousLanguage);
    }
    const nextLane = effectiveSwimLaneName(nextConfig.swimLaneName);
    if (nextLane !== previousLane) {
        emitSwimLaneNameChanged(nextLane, previousLane);
    }
    if (config.contextWindowUsageEnabled !== undefined &&
        nextConfig.contextWindowUsageEnabled !== current.contextWindowUsageEnabled) {
        setLocalRuntimeContextWindowUsageEnabled(nextConfig.contextWindowUsageEnabled !== false);
    }
    if (config.language !== undefined &&
        nextConfig.language !== current.language &&
        (nextConfig.language === 'en' || nextConfig.language === 'zh')) {
        setLocalRuntimeLocale(nextConfig.language);
    }
    return appearanceSnapshot;
}
/**
 * 清除应用配置
 * 保留系统级设置（开机启动、托盘、语言、快捷键等），这些是应用级偏好，不应随登出被重置
 */
export function clearDesktopConfig() {
    const current = getDesktopConfig();
    store.set('config', {
        ...defaultConfig,
        runOnStartup: current.runOnStartup ?? defaultConfig.runOnStartup,
        menuBarVisible: current.menuBarVisible ?? defaultConfig.menuBarVisible,
        language: current.language ?? defaultConfig.language,
        appModePreference: current.appModePreference ?? defaultConfig.appModePreference,
        earlyAccessUpdateEnabled: current.earlyAccessUpdateEnabled ?? defaultConfig.earlyAccessUpdateEnabled,
        disableAutoUpdateCheck: current.disableAutoUpdateCheck ?? defaultConfig.disableAutoUpdateCheck,
        webLinkOpenDestination: current.webLinkOpenDestination ?? defaultConfig.webLinkOpenDestination,
        localLinkOpenDestination: current.localLinkOpenDestination ?? defaultConfig.localLinkOpenDestination,
        mergeRequestLinkOpenDestination: current.mergeRequestLinkOpenDestination ?? defaultConfig.mergeRequestLinkOpenDestination,
        fileLineWrapEnabled: current.fileLineWrapEnabled ?? defaultConfig.fileLineWrapEnabled,
        shareLinkClipboardDetectionEnabled: current.shareLinkClipboardDetectionEnabled ??
            defaultConfig.shareLinkClipboardDetectionEnabled,
        uiBaseFontSize: current.uiBaseFontSize ?? defaultConfig.uiBaseFontSize,
        codeFontSize: current.codeFontSize ?? defaultConfig.codeFontSize,
        appearance: current.appearance ?? defaultConfig.appearance,
        plainTextEditorEnabled: current.plainTextEditorEnabled ?? true,
        sessionHandoffCommandEnabled: current.sessionHandoffCommandEnabled ?? defaultConfig.sessionHandoffCommandEnabled,
        computerUseForegroundOverlayEnabled: current.computerUseForegroundOverlayEnabled ??
            defaultConfig.computerUseForegroundOverlayEnabled,
        activityGroupsExpandedByDefault: current.activityGroupsExpandedByDefault ?? defaultConfig.activityGroupsExpandedByDefault,
        fileOpenInNewTabEnabled: current.fileOpenInNewTabEnabled ?? defaultConfig.fileOpenInNewTabEnabled,
        sidePanelEntryLayout: current.sidePanelEntryLayout,
        // Mirrors registry state that outlives the signed-in account.
        fileOpenWithEnhancedEnabled: current.fileOpenWithEnhancedEnabled ?? defaultConfig.fileOpenWithEnhancedEnabled,
        globalAccessShortcut: current.globalAccessShortcut ?? defaultConfig.globalAccessShortcut,
        shortcutOverrides: current.shortcutOverrides ?? defaultConfig.shortcutOverrides,
        shortcutsEnabled: current.shortcutsEnabled ?? defaultConfig.shortcutsEnabled,
        loginItemInitialized: current.loginItemInitialized,
        workingDirectory: current.workingDirectory ?? defaultConfig.workingDirectory,
        swimLaneName: current.swimLaneName ?? defaultConfig.swimLaneName,
        scheduleNotification: current.scheduleNotification ?? defaultConfig.scheduleNotification,
        localRuntimeDataParentDir: current.localRuntimeDataParentDir,
        localRuntimePreviousDataParentDirs: current.localRuntimePreviousDataParentDirs,
        // Sign-out must not end the post-relocation health check or drop its pending notice.
        localRuntimeDataDirPendingVerification: current.localRuntimeDataDirPendingVerification,
        localRuntimeDataDirRollbackNotice: current.localRuntimeDataDirRollbackNotice,
        developerOptions: current.developerOptions ?? defaultConfig.developerOptions,
        // Remote collection policy, not user data. Dropping it on sign-out would
        // silently re-open collection until Apollo is reachable again.
        collectionPolicy: current.collectionPolicy,
        // Per-device window budget, not account data.
        sessionWindowLimit: current.sessionWindowLimit,
    });
}
export function getLocalStorageConfig() {
    return store.get('localStorageConfig') || {};
}
export function setLocalStorageConfig(config) {
    const current = getLocalStorageConfig();
    store.set('localStorageConfig', { ...current, ...config });
}
export function getAccountOnboardingInstallCohort() {
    return resolveAccountOnboardingInstallCohort({
        persistedCohort: getLocalStorageConfig().accountOnboardingInstallCohort,
        hadExistingDesktopStore: HAD_EXISTING_DESKTOP_STORE,
    });
}
/**
 * 清除 localStorage 配置
 * 保留应用级标记（不随登出清除），与 clearDesktopConfig 策略对齐
 */
export function clearLocalStorageConfig() {
    const current = store.get('localStorageConfig') || {};
    store.set('localStorageConfig', {
        ...defaultLocalStorageConfig,
        isOnboardingCompleted: current.isOnboardingCompleted ?? defaultLocalStorageConfig.isOnboardingCompleted,
        accountOnboardingInstallCohort: current.accountOnboardingInstallCohort ??
            defaultLocalStorageConfig.accountOnboardingInstallCohort,
    });
}
/**
 * 根据当前环境和语言获取需要种 cookie 的域名配置
 * 国内版和海外版使用不同域名，只种对应版本的 cookie
 */
function getTokenCookieDomains() {
    if (isTest || isDev) {
        return isZh
            ? [{ url: 'https://openplatform-test.xaminim.com/', domain: 'openplatform-test.xaminim.com' }]
            : [{ url: 'https://mmx-test.xaminim.com/', domain: 'mmx-test.xaminim.com' }];
    }
    if (isStaging) {
        return isZh
            ? [
                {
                    url: 'https://open-platform-for-online-test.xaminim.com/',
                    domain: 'open-platform-for-online-test.xaminim.com',
                },
            ]
            : [{ url: 'https://mmx-pre.xaminim.com/', domain: 'mmx-pre.xaminim.com' }];
    }
    return isZh
        ? [{ url: 'https://www.minimaxi.com/', domain: 'www.minimaxi.com' }]
        : [{ url: 'https://platform.minimax.io/', domain: 'platform.minimax.io' }];
}
/**
 * 登录成功后，将 accessToken 同步种到开平域名的 cookie 中
 * 与安卓 CookieManager.setCookie 对齐，但使用全域名而非通配符域名
 */
export async function syncTokenToCookies(accessToken) {
    const domains = getTokenCookieDomains();
    console.log('[Storage] syncTokenToCookies called, domains:', domains.map((d) => d.url));
    for (const { url, domain } of domains) {
        try {
            await session.defaultSession.cookies.set({
                url,
                domain,
                name: '_token',
                value: accessToken,
                path: '/',
                secure: true,
                sameSite: 'no_restriction',
                expirationDate: Math.floor(Date.now() / 1000) + 39 * 24 * 60 * 60, // 39天，服务端有效期40天
            });
            console.log(`[Storage] Cookie set for ${url}`);
        }
        catch (error) {
            console.error(`[Storage] Failed to set cookie for ${url}:`, error);
        }
    }
}
/**
 * 登出时清除开平域名上的 _token cookie
 */
export async function clearTokenCookies() {
    const domains = getTokenCookieDomains();
    for (const { url } of domains) {
        try {
            await session.defaultSession.cookies.remove(url, '_token');
            console.log(`[Storage] Cookie cleared for ${url}`);
        }
        catch (error) {
            console.error(`[Storage] Failed to clear cookie for ${url}:`, error);
        }
    }
}
async function clearLocalRuntimeAuthContext() {
    try {
        await setLocalRuntimeAuthContext({
            accessToken: null,
            realUserID: null,
            userEmail: null,
            userName: null,
            subUserName: null,
        }, {
            prepare: false,
            deferPersistenceUntilPrepared: shouldDeferLocalRuntimeAuthPersistence(),
        });
    }
    catch {
        // Local runtime may already be stopped during logout / app shutdown.
    }
}
/**
 * 清除所有数据（登出时调用）
 */
export async function clearAll(options = {}) {
    clearTokens();
    clearUserInfo();
    const mcodeToolsCleanup = options.skipMcodeToolsAuthorizationCleanup
        ? Promise.resolve()
        : clearMcodeToolsAuthorization().catch(() => logger.warn('[Storage] mcode-tools logout cleanup failed'));
    try {
        await clearLocalRuntimeAuthContext();
        clearLocalStorageConfig();
        clearDesktopConfig();
        await clearTokenCookies();
    }
    finally {
        await mcodeToolsCleanup;
    }
}
export function setupStorageIPC(options = {}) {
    sharedAuthStorageEnabled = options.sharedAuthEnabled === true;
    const sharedCredentialError = {
        success: false,
        error: 'Legacy credential IPC is disabled while Shared MCode OAuth is enabled.',
    };
    ipcMain.on(IPC_CHANNELS.STORAGE_GET_LANGUAGE_SYNC, (event) => {
        const config = getDesktopConfig();
        event.returnValue = config.language || (isEn ? 'en' : 'zh');
    });
    ipcMain.on(IPC_CHANNELS.STORAGE_GET_DESKTOP_APPEARANCE_SYNC, (event) => {
        event.returnValue = buildDesktopAppearanceSnapshot(getDesktopConfig(), appearanceSyncRevision);
    });
    ipcMain.handle(IPC_CHANNELS.STORAGE_GET_TOKENS, () => {
        return options.sharedAuthEnabled ? {} : getTokens();
    });
    ipcMain.handle(IPC_CHANNELS.STORAGE_SET_TOKENS, async (_, tokens) => {
        if (options.sharedAuthEnabled)
            return sharedCredentialError;
        setTokens(tokens);
        await syncStoredLocalRuntimeAuthContext();
        return { success: true };
    });
    ipcMain.handle(IPC_CHANNELS.STORAGE_CLEAR_TOKENS, async () => {
        if (options.sharedAuthEnabled)
            return sharedCredentialError;
        clearTokens();
        const mcodeToolsCleanup = clearMcodeToolsAuthorization().catch(() => logger.warn('[Storage] mcode-tools token cleanup failed'));
        try {
            await clearLocalRuntimeAuthContext();
        }
        finally {
            await mcodeToolsCleanup;
        }
        return { success: true };
    });
    ipcMain.handle(IPC_CHANNELS.STORAGE_GET_USER, async () => {
        const user = getUserInfo();
        // Offline: the account backend cannot be reached, so a real user is
        // never populated. Return a COMPLETE synthetic user at read time (never
        // written to the store) so useInitFetch can finish and the main UI
        // renders instead of dereferencing missing identity fields (white
        // screen). Online, or when a real user already exists, behave as before.
        if (await isOffline()) {
            const hasIdentity = Boolean(user && (user.userID || user.realUserID));
            if (!hasIdentity) {
                return options.sharedAuthEnabled ? withoutCredentialFields(buildOfflineUser()) : buildOfflineUser();
            }
        }
        return options.sharedAuthEnabled ? withoutCredentialFields(user) : user;
    });
    ipcMain.handle(IPC_CHANNELS.STORAGE_SET_USER, async (_, user) => {
        if (options.sharedAuthEnabled && hasCredentialFields(user))
            return sharedCredentialError;
        const offline = await isOffline();
        if (!offline) {
            const currentAccount = getUserInfo().realUserID;
            // An offline session leaves the OFFLINE_USER_ID sentinel in the store.
            // It is not a real account, so it must never block a later real login
            // ("Desktop account changed" would otherwise reject it).
            const currentIsOfflineSentinel = currentAccount === OFFLINE_USER_ID;
            if (options.sharedAuthEnabled &&
                currentAccount &&
                !currentIsOfflineSentinel &&
                user.realUserID &&
                user.realUserID !== currentAccount) {
                return { success: false, error: 'Desktop account changed. Refresh account information.' };
            }
        }
        logger.info(`[Storage] setUser offline=${offline} realUserID=${user.realUserID ?? ""}`);
        setUserInfo(user);
        if (offline) {
            // The shared identity projection calls refreshSharedRuntimeProjection
            // WITHOUT allowAnonymous; offline its getAccessToken throws
            // AuthRequiredError, which would reject this IPC and make
            // useInitFetch.d() set authInitFailed (the account-unavailable card).
            // Skip all cloud projection while offline; the local runtime was
            // already warmed up anonymously at startup.
            logger.info('[Storage] setUser: offline, skipping shared identity projection');
        }
        else if (options.sharedAuthEnabled) {
            await options.onSharedIdentityChanged?.(getUserInfo());
        }
        else {
            await syncStoredLocalRuntimeAuthContext();
        }
        return { success: true };
    });
    ipcMain.handle(IPC_CHANNELS.STORAGE_CLEAR_USER, async () => {
        clearUserInfo();
        if (options.sharedAuthEnabled) {
            await options.onSharedIdentityChanged?.({});
        }
        else {
            await clearMcodeToolsAuthorization().catch(() => logger.warn('[Storage] mcode-tools user cleanup failed'));
        }
        return { success: true };
    });
    ipcMain.handle(IPC_CHANNELS.STORAGE_GET_DESKTOP_CONFIG, () => {
        return getDesktopConfig();
    });
    ipcMain.handle(IPC_CHANNELS.STORAGE_SET_DESKTOP_CONFIG, (_, config) => {
        const appearanceSnapshot = setDesktopConfig(config);
        return config.appearance === undefined
            ? { success: true }
            : { success: true, appearanceSnapshot };
    });
    ipcMain.handle(IPC_CHANNELS.STORAGE_CLEAR_ALL, async () => {
        if (options.sharedAuthEnabled)
            return sharedCredentialError;
        await clearAll();
        return { success: true };
    });
    ipcMain.handle(IPC_CHANNELS.STORAGE_GET_LOCAL_STORAGE_CONFIG, () => {
        return getLocalStorageConfig();
    });
    ipcMain.handle(IPC_CHANNELS.STORAGE_GET_DESKTOP_ONBOARDING_MODE, async () => {
        // Offline the account-onboarding flow cannot complete: it fetches
        // agent_desktop_onboarding_config from the cloud and throws
        // "Invalid desktop onboarding config" when the offline stub has no such
        // key (observed on a fresh no-network install). Skip the flow entirely.
        if (await isOffline()) {
            logger.info('[Storage] onboarding mode: offline, using main');
            return 'main';
        }
        return resolveDesktopOnboardingMode({
            installCohort: getAccountOnboardingInstallCohort(),
        });
    });
    ipcMain.handle(IPC_CHANNELS.STORAGE_SET_LOCAL_STORAGE_CONFIG, (_, config) => {
        setLocalStorageConfig(config);
        return { success: true };
    });
    ipcMain.handle(IPC_CHANNELS.STORAGE_CLEAR_LOCAL_STORAGE_CONFIG, () => {
        clearLocalStorageConfig();
        return { success: true };
    });
    // 保留历史 IPC channel 名称，主进程内改为直接同步给 local runtime。
    ipcMain.handle(IPC_CHANNELS.STORAGE_SYNC_DAEMON_AUTH, async (_, data) => {
        try {
            const realUserID = data.realUserID?.trim() || undefined;
            const userID = data.userID?.trim() || undefined;
            const subject = realUserID || userID;
            if (options.sharedAuthEnabled) {
                if (hasCredentialFields(data))
                    return sharedCredentialError;
                const currentAccount = getUserInfo().realUserID;
                if (realUserID && currentAccount && realUserID !== currentAccount) {
                    return {
                        success: false,
                        error: 'Desktop account changed. Refresh account information.',
                    };
                }
                if (subject) {
                    setUserInfo({
                        userID,
                        realUserID,
                        userMail: data.userMail,
                        email: data.email,
                        userName: data.userName,
                        subUserName: data.subUserName,
                    });
                    await options.onSharedIdentityChanged?.(getUserInfo());
                }
                return { success: true };
            }
            if (subject) {
                setUserInfo({
                    userID,
                    realUserID,
                    userMail: data.userMail,
                    email: data.email,
                    userName: data.userName,
                    subUserName: data.subUserName,
                });
            }
            void scheduleMcodeToolsAuthorization({
                accessToken: data.accessToken,
                subject,
            }).catch(() => logger.warn('[Storage] mcode-tools authorization scheduling failed'));
            await syncLocalRuntimeAuthContext({
                accessToken: data.accessToken ?? null,
                realUserID: subject ?? null,
                userEmail: data.userMail ?? data.email ?? null,
                userName: data.userName ?? null,
                subUserName: data.subUserName ?? null,
            }, {
                deferPersistenceUntilPrepared: shouldDeferLocalRuntimeAuthPersistence(),
            });
            return { success: true };
        }
        catch (err) {
            logger.warn(`[Storage] local runtime auth-context sync threw: ${String(err)}`);
            return { success: false, error: String(err) };
        }
    });
}
