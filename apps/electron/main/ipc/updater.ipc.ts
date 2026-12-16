/**
 * 具体实现请参考 modules/updater/
 */
import { ipcMain } from "electron";
import { autoUpdater } from "electron-updater";
import fs from "node:fs";
import { isDev } from "../config/env";
import { IPC_CHANNELS } from "../config/constants";
import { isVersionLower } from "../utils";
import { getCategoryLogger } from "../utils/logger";
import { windowManager } from "../windows/manager";
import { isNativeUpdateReady, hasUpdateReady, isAutoUpdateEnabled, getDownloadedFilePath, resetUpdateCache, setUpdateStatus, getUpdateStatus, getCachedUpdateInfo, setUserTriggeredCheck, getCachedProgress, setAutoUpdateEnabled, initUpdater, ensurePublicReleaseFeed } from "../modules/updater";
import { checkPendingUpdate, isPendingUpdateCheck, waitForPendingUpdateCheck } from "../modules/updater/pending-check";
import { triggerNativeUpdaterFetch, isNativeUpdaterFetchInFlight } from "../modules/updater/native-fetch";
import { isTestBranchUpdateBuild, readTestBuild, isNewerTestBuild } from "../modules/updater/test-branch";
import { isSwitchingTestBranch, getTestBranchInfo, queryTestBranch, testBranchErrorCode, switchTestBranch } from "../modules/updater/test-branch-switch";
const logger = getCategoryLogger('update');
/**
 * 轮询等待 macOS Squirrel.Mac 原生更新就绪。
 * @param timeoutMs 超时时间（毫秒）
 * @returns 是否在超时前就绪
 */
function waitForNativeReady(timeoutMs) {
    if (isNativeUpdateReady())
        return Promise.resolve(true);
    return new Promise((resolve) => {
        const POLL_MS = 300;
        const start = Date.now();
        const timer = setInterval(() => {
            if (isNativeUpdateReady()) {
                clearInterval(timer);
                resolve(true);
            }
            else if (Date.now() - start >= timeoutMs) {
                clearInterval(timer);
                resolve(false);
            }
        }, POLL_MS);
    });
}
/** 已有待安装包时，远端候选是否更新：普通 test 包比较分支构建开始时间，其他包比较版本号。 */
function isNewerThanPending(remote, pending) {
    const remoteBuild = isTestBranchUpdateBuild() ? readTestBuild(remote) : null;
    const pendingBuild = remoteBuild ? readTestBuild(pending) : null;
    return remoteBuild && pendingBuild
        ? isNewerTestBuild(remoteBuild, pendingBuild)
        : isVersionLower(pending?.version, remote.version);
}
/** Resolve the normal application-quit plan without claiming lifecycle ownership. */
export function resolveNormalUpdatePlan() {
    // 切换测试分支未完成时，普通退出不安装目标分支的包。
    if (!hasUpdateReady() || !isAutoUpdateEnabled() || isSwitchingTestBranch())
        return { kind: 'exit', code: 0 };
    const installerPath = getDownloadedFilePath();
    if (installerPath && !fs.existsSync(installerPath)) {
        logger.error(`[Updater] 待安装文件不存在: ${installerPath}，跳过自动安装`);
        return { kind: 'exit', code: 0 };
    }
    // Squirrel.Mac can report `update-downloaded` before its native package is
    // ready. Keep the update pending and perform a normal exit rather than
    // handing an ineligible installer to quitAndInstall during external quit.
    //
    // This path is synchronous (it must not block shutdown), so we cannot wait
    // for the native fetch here. We normally prime the native fetch right after
    // the download completes (see `primeNativeUpdateAfterDownload`), so by the time the
    // user quits `nativeUpdateReady` is usually already true. As a defensive
    // fallback — e.g. auto-update toggled on after the download, or a missed
    // prime — kick off the native fetch now so the *next* quit can install
    // instead of silently skipping forever.
    if (process.platform === 'darwin' && !isNativeUpdateReady()) {
        logger.warn('[Updater] Squirrel.Mac 原生更新尚未就绪，本次延后自动安装并预热下次安装');
        triggerNativeUpdaterFetch('normal_quit');
        return { kind: 'exit', code: 0 };
    }
    return {
        kind: 'install',
        installerPath: installerPath ?? undefined,
        isSilent: true,
        isForceRunAfter: false,
    };
}
/** Validate an explicit install request without invoking a terminal action. */
export async function resolveExplicitInstallPlan() {
    if (isDev)
        return { status: 'invalid', error: new Error('dev mode') };
    if (!hasUpdateReady()) {
        return { status: 'invalid', error: new Error('UPDATE_NOT_READY') };
    }
    const filePath = getDownloadedFilePath();
    if (filePath && !fs.existsSync(filePath)) {
        logger.error(`[Updater] 待安装文件不存在: ${filePath}，触发重新下载`);
        resetUpdateCache();
        setUpdateStatus('error');
        autoUpdater.checkForUpdates().catch((err) => {
            logger.error(`[Updater] 重新检查更新失败: ${err.message}`);
        });
        return { status: 'invalid', error: new Error('INSTALLER_FILE_MISSING') };
    }
    if (process.platform === 'darwin' && !isNativeUpdateReady()) {
        logger.info('[Updater] 触发 Squirrel.Mac 拉取本地更新包...');
        const triggerResult = triggerNativeUpdaterFetch('explicit_install');
        if (!triggerResult.success) {
            return { status: 'invalid', error: new Error(triggerResult.error) };
        }
        logger.info('[Updater] 等待 Squirrel.Mac 原生更新就绪...');
        const ready = await waitForNativeReady(30000);
        if (!ready) {
            logger.error('[Updater] Squirrel.Mac 30s 内未就绪，放弃安装');
            return { status: 'invalid', error: new Error('NATIVE_UPDATER_NOT_READY') };
        }
        logger.info('[Updater] Squirrel.Mac 原生更新已就绪');
    }
    return {
        status: 'valid',
        plan: {
            kind: 'install',
            installerPath: filePath ?? undefined,
            isSilent: false,
            isForceRunAfter: true,
        },
    };
}
function setupUpdaterIPCHandlers(options) {
    ipcMain.handle(IPC_CHANNELS.UPDATER_CHECK, async (_event, checkOptions) => {
        if (isDev) {
            return { success: true, status: 'not-available' };
        }
        // Metadata-only: report whether a newer build exists and stop there.
        // `checkPendingUpdate` reads the remote feed with autoDownload off and
        // restores it afterwards, so nothing is fetched or installed and the
        // updater's own state machine is left exactly as it was.
        if (checkOptions?.metadataOnly === true) {
            // A probe must not race whatever already owns the updater: the test
            // branch switch, a check in progress, or a download. Report what the
            // updater already knows instead of starting a second `checkForUpdates`,
            // which would drop that path's events and, with autoDownload off, never
            // download anything.
            const busyStatus = getUpdateStatus();
            if (isSwitchingTestBranch() || busyStatus === 'checking' || busyStatus === 'downloading') {
                logger.info(`[Updater] 元数据检查跳过，更新器占用中 (status: ${busyStatus})`);
                return {
                    success: true,
                    status: busyStatus,
                    updateInfo: getCachedUpdateInfo() || undefined,
                };
            }
            try {
                const result = await checkPendingUpdate();
                const remoteVersion = result?.updateInfo?.version;
                logger.info(`[Updater] 元数据检查完成: remote=${remoteVersion}`);
                return {
                    success: true,
                    status: result?.isUpdateAvailable === true ? 'available' : 'not-available',
                    ...(remoteVersion ? { updateInfo: { version: remoteVersion } } : {}),
                };
            }
            catch (error) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                logger.error(`[Updater] 元数据检查失败: ${errorMessage}`);
                return { success: false, status: 'error', error: errorMessage };
            }
        }
        // 切换测试分支期间由切换流程独占更新器。
        if (isSwitchingTestBranch()) {
            return {
                success: true,
                status: getUpdateStatus(),
                updateInfo: getCachedUpdateInfo() || undefined,
            };
        }
        const userTriggered = checkOptions?.userTriggered ?? true;
        if (!userTriggered && options.isAutoUpdateCheckDisabled?.()) {
            const current = getUpdateStatus();
            logger.info(`[Updater] 已开启不自动检查更新，跳过后台更新检查 (status: ${current})`);
            return {
                success: true,
                status: hasUpdateReady() ? 'downloaded' : current === 'idle' ? 'not-available' : current,
                updateInfo: getCachedUpdateInfo() || undefined,
            };
        }
        logger.info(`[Updater] 收到检查更新请求 (userTriggered: ${userTriggered}, ` +
            `status: ${getUpdateStatus()}, cachedVersion: ${getCachedUpdateInfo()?.version})`);
        setUserTriggeredCheck(userTriggered);
        // 元数据检查不发布临时状态，所以并发请求不能靠它判断有没有包；只有真的
        // 下载好了才直接返回待安装版本，否则照常走下面的状态机。
        if (isPendingUpdateCheck() && hasUpdateReady()) {
            return {
                success: true,
                status: 'downloaded',
                updateInfo: getCachedUpdateInfo() || undefined,
            };
        }
        // 探测进行中时 electron-updater 会把并发的 checkForUpdates 合并成同一个
        // promise，而探测期间发出的结果事件又会被事件层丢掉，于是这次检查读到的状态
        // 会永远停在 checking，之后所有检查都直接返回 checking。先等探测结束，再照常
        // 走下面的状态机，发起一次属于自己的检查。
        if (isPendingUpdateCheck()) {
            logger.info('[Updater] 元数据探测进行中，等待其结束后再检查更新');
            await waitForPendingUpdateCheck();
        }
        // 公开包先定位本仓库最新的 release，再交给 electron-updater。检查入口
        // 必须先等 feed 解析完成，不能让检查落到安装包内 app-update.yml 的
        // 回退地址（那是上游 CDN，会提示安装官方构建）。
        try {
            await ensurePublicReleaseFeed();
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.error(`[Updater] 解析发布源失败: ${message}`);
            setUpdateStatus('error');
            return {
                success: false,
                status: 'error',
                error: message,
            };
        }
        const currentStatus = getUpdateStatus();
        const cachedInfo = getCachedUpdateInfo();
        // 1. 如果正在检查中，直接返回（避免重复检查）
        if (currentStatus === 'checking') {
            logger.info('[Updater] 已有检查更新任务在进行中');
            return {
                success: true,
                status: 'checking',
            };
        }
        if (currentStatus === 'available') {
            logger.info('[Updater] 已发现新版本，即将开始下载');
            return {
                success: true,
                status: 'available',
                updateInfo: {
                    version: cachedInfo?.version,
                },
            };
        }
        // 3. 如果正在下载中，直接返回当前进度（避免中断下载）
        if (currentStatus === 'downloading') {
            logger.info('[Updater] 更新正在下载中');
            const cachedProgress = getCachedProgress();
            return {
                success: true,
                status: 'downloading',
                updateInfo: {
                    version: cachedInfo?.version,
                    progress: cachedProgress || undefined,
                },
            };
        }
        // 已下载后，手动和后台检查都先比较远端版本；检查本身不覆盖待安装包。
        if (currentStatus === 'downloaded' || hasUpdateReady()) {
            try {
                logger.info('[Updater] 已有待安装版本，检查远端是否有更新');
                const result = await checkPendingUpdate();
                const latestVersion = result?.updateInfo?.version;
                logger.info(`[Updater] 待安装版本检查完成: downloaded=${cachedInfo?.version}, remote=${latestVersion}, ` +
                    `nativeFetchInFlight=${isNativeUpdaterFetchInFlight()}`);
                if (!windowManager.isAppQuitting() &&
                    !isNativeUpdaterFetchInFlight() &&
                    result?.isUpdateAvailable &&
                    latestVersion &&
                    isNewerThanPending(result.updateInfo, cachedInfo)) {
                    // 必须在启动下载前清理，避免覆盖快速完成的下载事件。
                    resetUpdateCache();
                    autoUpdater.emit('update-available', result.updateInfo);
                    void autoUpdater.downloadUpdate().catch((error) => {
                        logger.error(`[Updater] 下载更新版本失败: ${error.message}`);
                    });
                    return {
                        success: true,
                        status: getUpdateStatus(),
                        updateInfo: getCachedUpdateInfo() || { version: latestVersion },
                    };
                }
            }
            catch (error) {
                logger.error(`[Updater] 检查更新版本失败，保留待安装版本: ${error}`);
            }
            return {
                success: true,
                status: 'downloaded',
                updateInfo: cachedInfo || undefined,
            };
        }
        if (userTriggered) {
            try {
                logger.info('[Updater] 用户主动触发，检查服务端最新版本');
                setUpdateStatus('checking');
                const result = await autoUpdater.checkForUpdates();
                // checkForUpdates 完成后，状态已通过事件更新，返回当前最新状态
                const updatedStatus = getUpdateStatus();
                const updatedInfo = getCachedUpdateInfo();
                const updatedProgress = getCachedProgress();
                return {
                    success: true,
                    status: updatedStatus,
                    updateInfo: {
                        version: updatedInfo?.version || result?.updateInfo?.version,
                        progress: updatedProgress || undefined,
                    },
                };
            }
            catch (error) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                logger.error(`[Updater] 检查更新失败: ${errorMessage}`);
                setUpdateStatus('error');
                return {
                    success: false,
                    status: 'error',
                    error: errorMessage,
                };
            }
        }
        // 后台定时检查沿用相同的远端检查流程。
        try {
            logger.info(`[Updater] 静默检查更新 (当前状态: ${currentStatus})`);
            setUpdateStatus('checking');
            await autoUpdater.checkForUpdates();
            const updatedStatus = getUpdateStatus();
            const updatedInfo = getCachedUpdateInfo();
            return {
                success: true,
                status: updatedStatus,
                updateInfo: updatedInfo || undefined,
            };
        }
        catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            logger.error(`[Updater] 检查更新失败: ${errorMessage}`);
            setUpdateStatus('error');
            return {
                success: false,
                status: 'error',
                error: errorMessage,
            };
        }
    });
    // 用户确认后手动触发下载
    ipcMain.handle(IPC_CHANNELS.UPDATER_DOWNLOAD, async () => {
        if (isDev)
            return { success: false, error: 'dev mode' };
        if (isSwitchingTestBranch())
            return { success: false, error: 'TEST_BRANCH_BUSY' };
        logger.info('[Updater] 用户触发下载更新');
        try {
            await autoUpdater.downloadUpdate();
            return { success: true };
        }
        catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            logger.error(`[Updater] 下载更新失败: ${msg}`);
            return { success: false, error: msg };
        }
    });
    // 安装更新并重启
    const requestInstall = async () => {
        if (isDev)
            return { success: false, error: 'dev mode' };
        if (!options.requestQuit) {
            logger.error('[Updater] lifecycle quit coordinator is unavailable');
            return { success: false, error: 'LIFECYCLE_UNAVAILABLE' };
        }
        const result = await options.requestQuit({ kind: 'install-update', source: 'updater-install' });
        if (result.status === 'rejected') {
            const error = result.error;
            return {
                success: false,
                error: error instanceof Error ? error.message : String(error ?? 'INSTALL_REJECTED'),
            };
        }
        // A concurrent quit intent may have already claimed the single TerminalPlan
        // ownership before this install request arrived. In that case requestQuit
        // resolves with the *pre-existing* owner's plan (e.g. a plain exit-0 quit),
        // not our install plan — the installer never runs. Only report success when
        // the accepted terminal action is actually an install; otherwise surface
        // that the install was superseded so the caller does not falsely believe
        // the update was applied.
        if (result.plan.kind !== 'install') {
            logger.warn(`[Updater] install intent was superseded by a concurrent '${result.plan.kind}' quit; installer not executed`);
            return { success: false, error: 'INSTALL_SUPERSEDED' };
        }
        if (result.terminalOutcome !== 'dispatched') {
            logger.error('[Updater] installer terminal action failed');
            return { success: false, error: 'INSTALL_FAILED' };
        }
        logger.info('[Updater] installer terminal action dispatched by lifecycle coordinator');
        return { success: true };
    };
    ipcMain.handle(IPC_CHANNELS.UPDATER_INSTALL, async () => isSwitchingTestBranch() ? { success: false, error: 'TEST_BRANCH_BUSY' } : requestInstall());
    // 普通 test 包：查看当前分支、查询目标分支、确认切换（下载后走同一安装流程）
    ipcMain.handle(IPC_CHANNELS.UPDATER_BRANCH_INFO, () => getTestBranchInfo());
    ipcMain.handle(IPC_CHANNELS.UPDATER_BRANCH_QUERY, async (_event, branch) => {
        try {
            return { success: true, target: await queryTestBranch(branch) };
        }
        catch (error) {
            return { success: false, error: testBranchErrorCode(error) };
        }
    });
    ipcMain.handle(IPC_CHANNELS.UPDATER_BRANCH_SWITCH, async (_event, branch) => {
        if (isDev || windowManager.isAppQuitting())
            return { success: false, error: 'TEST_BRANCH_BUSY' };
        try {
            return await switchTestBranch(branch, requestInstall);
        }
        catch (error) {
            return { success: false, error: testBranchErrorCode(error) };
        }
    });
    // 设置是否自动安装更新（由渲染进程从 Apollo agentConfig 推送）
    ipcMain.handle(IPC_CHANNELS.UPDATER_SET_AUTO_UPDATE, (_event, enabled) => {
        logger.info(`[Updater] setAutoUpdateEnabled: ${enabled}`);
        setAutoUpdateEnabled(enabled === true);
    });
    ipcMain.handle(IPC_CHANNELS.UPDATER_GET_VERSION, () => {
        return autoUpdater.currentVersion.version;
    });
}
export function setupUpdaterIPC(options = {}) {
    // 开发环境不启用自动更新，但仍需注册 IPC handlers
    if (isDev) {
        logger.info('[Updater] 开发环境，仅注册 IPC handlers');
        setupUpdaterIPCHandlers(options);
        return;
    }
    // 初始化更新模块（配置、事件监听、启动检查）
    initUpdater();
    setupUpdaterIPCHandlers(options);
}
