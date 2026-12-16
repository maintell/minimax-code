import { ipcMain } from "electron";
import { requiresLocalCredentialReset, AuthLoginCancelledError } from "@mavis/oauth-core";
import { classifyDesktopLoginError } from "@mavis/shared/desktop-login-diagnostics";
import { IPC_CHANNELS } from "../config/constants";
import { windowManager } from "../windows";
import { resolveSharedOAuthAuthState } from "../windows/initial-auth";
import { isOffline } from "../modules/connectivity/offline-mode";
import { logger } from "../utils";
import { isMainDocumentNavigation } from "../modules/browser/embedded-browser-manager-helpers";
import { stopLocalRuntime, prepareLocalRuntime } from "../modules/local-runtime";
import { clearSharedRuntimeProjection, refreshSharedRuntimeProjection } from "../modules/auth/runtime-projection";
import { pluginAppearanceAccountInitDelay, pluginAppearanceAccountInitFault } from "../modules/plugin-appearance/startup-fault";
import { clearUserInfo } from "./storage.ipc";
export function setupAuthIPC(options) {
    ipcMain.handle(IPC_CHANNELS.AUTH_LOGOUT, async () => {
        try {
            await options.sharedAuthSession.logout(true);
            await clearSharedRuntimeProjection();
            clearUserInfo();
            // Token 已失效，等下次登录再初始化 Runtime。
            await stopLocalRuntime({ holdUntilExplicitStart: true });
            await windowManager.switchToLoginWindow();
            return { success: true };
        }
        catch (error) {
            return { success: false, error: String(error) };
        }
    });
    ipcMain.handle(IPC_CHANNELS.AUTH_CHECK_STATUS, async () => {
        // Test-only (ignored in production builds): hold or fail account initialization (verify G6).
        await pluginAppearanceAccountInitDelay();
        if (pluginAppearanceAccountInitFault())
            throw new Error('injected account init failure');
        const status = await options.sharedAuthSession.getStatus().catch((error) => {
            if (requiresLocalCredentialReset(error))
                return undefined;
            throw error;
        });
        // Only the login page offers Reset sign-in; the app surface can only retry.
        if (!status)
            return { isLoggedIn: false, mode: 'shared-local' };
        const isLoggedIn = await resolveSharedOAuthAuthState(options.sharedAuthSession);
        // Offline diagnosis: a second check within a second of startup means
        // useInitFetch.d() failed and called ensureLoggedIn; this line plus the
        // absence of '[Auth] navigateToLogin suppressed' pinpoints it from logs
        // alone, without the user having to look at the window.
        logger.info(`[Auth] checkAuthStatus offline=${await isOffline()} isLoggedIn=${isLoggedIn}`);
        return {
            isLoggedIn,
            mode: status.mode === 'legacy-compatible' ? 'legacy-compatible' : 'shared-local',
        };
    });
    // 登录日志只记阶段、耗时和白名单诊断字段，不记授权链接、用户码或原始错误文本。
    ipcMain.handle(IPC_CHANNELS.AUTH_LOGIN, async (event) => {
        const startedAtMs = Date.now();
        logger.info('[Auth] Login started');
        const sender = event?.sender;
        let senderExited = false;
        const cancelForSenderExit = () => {
            if (senderExited)
                return;
            senderExited = true;
            void options.sharedAuthSession.cancelLogin().catch(() => undefined);
        };
        const onDidStartNavigation = (...args) => {
            if (isMainDocumentNavigation(args))
                cancelForSenderExit();
        };
        try {
            if (sender?.isDestroyed?.()) {
                throw new AuthLoginCancelledError();
            }
            sender?.on?.('destroyed', cancelForSenderExit);
            sender?.on?.('did-start-navigation', onDidStartNavigation);
            await options.sharedAuthSession.login((prompt) => {
                if (senderExited || sender?.isDestroyed?.())
                    return;
                logger.info({
                    msg: '[Auth] Device authorization received',
                    elapsedMs: Date.now() - startedAtMs,
                });
                sender?.send(IPC_CHANNELS.AUTH_DEVICE_AUTHORIZATION, prompt);
            });
            logger.info({ msg: '[Auth] Login succeeded', elapsedMs: Date.now() - startedAtMs });
            return { success: true };
        }
        catch (error) {
            const diagnostics = classifyDesktopLoginError(error, 'login_failed', process.platform);
            const entry = { ...diagnostics, elapsedMs: Date.now() - startedAtMs };
            if (diagnostics.errorCode === 'cancelled') {
                logger.info({ msg: '[Auth] Login cancelled', ...entry });
            }
            else {
                logger.warn({ msg: '[Auth] Login failed', ...entry });
            }
            return { success: false, error: String(error), diagnostics };
        }
        finally {
            sender?.removeListener?.('destroyed', cancelForSenderExit);
            sender?.removeListener?.('did-start-navigation', onDidStartNavigation);
        }
    });
    ipcMain.handle(IPC_CHANNELS.AUTH_CANCEL_LOGIN, async () => {
        logger.info('[Auth] Login cancel requested');
        try {
            await options.sharedAuthSession.cancelLogin();
            return { success: true };
        }
        catch (error) {
            return {
                success: false,
                error: String(error),
                diagnostics: classifyDesktopLoginError(error, 'cancel_failed', process.platform),
            };
        }
    });
    // 重置登录：凭据文件权限无法改回或内容损坏时，清除本机登录信息，由登录页重新发起登录。
    ipcMain.handle(IPC_CHANNELS.AUTH_RESET_CREDENTIALS, async () => {
        logger.info('[Auth] Credential reset requested');
        try {
            await options.sharedAuthSession.resetLocalCredentials();
        }
        catch (error) {
            const diagnostics = {
                ...classifyDesktopLoginError(error, 'reset_failed', process.platform),
                errorCode: 'reset_failed',
            };
            logger.warn({ msg: '[Auth] Credential reset failed', ...diagnostics });
            // 不提供终端修复命令：各平台的权限与锁定情况差异大，登录页只提示重试「重置登录」。
            return { success: false, error: String(error), diagnostics };
        }
        // 凭据已清除；下面只清理缓存，失败不影响重新登录，登录完成后会重新投影。
        try {
            await clearSharedRuntimeProjection();
        }
        catch (error) {
            logger.warn(`[Auth] Failed to clear runtime auth after credential reset: ${String(error)}`);
        }
        try {
            clearUserInfo();
        }
        catch {
            logger.warn('[Auth] Failed to clear cached user info after credential reset');
        }
        logger.info('[Auth] Credential reset succeeded');
        return { success: true };
    });
    // 切换到登录窗口（用于 Electron 环境中需要重新登录时，如 token 过期）
    // 会销毁当前主窗口，创建新的登录窗口
    // source: 触发来源，用于日志追踪异常退出
    ipcMain.handle(IPC_CHANNELS.AUTH_NAVIGATE_TO_LOGIN, async (_, source) => {
        try {
            // 记录退出来源日志，便于排查异常退出问题
            logger.info(`[Auth] navigateToLogin triggered, source: ${source || 'unknown'}`);
            // All renderer login-navigation paths (startup init, 401 interceptor,
            // sign-in-again, background re-checks) converge on this handler.
            // Offline the login window can never succeed, so stay on the main
            // surface instead of bouncing the user out after a few seconds.
            if (await isOffline()) {
                logger.info('[Auth] navigateToLogin suppressed: cloud unreachable');
                return { success: true };
            }
            await windowManager.switchToLoginWindow();
            return { success: true };
        }
        catch (error) {
            console.error(`[Auth] navigateToLogin failed, source: ${source || 'unknown'}`, error);
            return { success: false, error: String(error) };
        }
    });
    // 登录成功后切换到 Archon Chat 窗口（新版默认主窗口）
    // 会销毁登录窗口
    ipcMain.handle(IPC_CHANNELS.AUTH_LOGIN_COMPLETE, async (_, user) => {
        try {
            if (hasRendererCredentialFields(user)) {
                return {
                    success: false,
                    error: 'Renderer-provided tokens are rejected while Shared MCode OAuth is enabled.',
                };
            }
            let runtimeWarmupStarted = false;
            const startRuntimeWarmup = () => {
                if (runtimeWarmupStarted)
                    return;
                runtimeWarmupStarted = true;
                void prepareLocalRuntime()
                    .then((ready) => {
                    if (!ready)
                        logger.warn('[LocalRuntime] Warmup after login did not become ready');
                })
                    .catch((error) => logger.warn(`[LocalRuntime] Warmup after login failed: ${String(error)}`));
            };
            await refreshSharedRuntimeProjection(options.sharedAuthSession);
            startRuntimeWarmup();
            await windowManager.switchToArchonWindow();
            return { success: true };
        }
        catch (error) {
            const diagnostics = classifyDesktopLoginError(error, 'login_failed', process.platform);
            logger.warn({ msg: '[Auth] Failed to complete login', ...diagnostics });
            return { success: false, error: String(error), diagnostics };
        }
    });
}
function hasRendererCredentialFields(user) {
    if (!user)
        return false;
    return Object.entries(user).some(([key, value]) => {
        if (value === undefined || value === null || value === '')
            return false;
        const normalized = key.toLowerCase().replace(/[^a-z0-9]/gu, '');
        return (normalized === 'authorization' ||
            normalized === 'cookie' ||
            normalized.endsWith('token') ||
            normalized.endsWith('credential') ||
            normalized.endsWith('secret'));
    });
}
