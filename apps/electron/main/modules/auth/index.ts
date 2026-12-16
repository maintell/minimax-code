import { resolveMCodeOAuthEndpointConfig, createMCodeAuthManager, captureAuthTransportObserver } from "@mavis/oauth-core";
import { powerMonitor, net } from "electron";
import { DesktopAuthSession } from "./desktop-auth-session.js";
import { resolveElectronNetFetch } from "../local-runtime/electron-net-fetch.js";
import { createAuthRefreshDiagnosticsSink } from "./refresh-diagnostics.js";
import logger from "../../utils/logger.js";
/**
 * 登录时申请设备码、轮询授权结果的单次请求上限。请求挂起时登录页会一直停在连接中，
 * 超过该时长就按超时失败，让用户看到原因并重试。网络慢时一次登录可能要等一分多钟，
 * 所以留出余量，不设得更短。
 */
const DESKTOP_LOGIN_REQUEST_TIMEOUT_MS = 100000;
/** 休眠唤醒后短暂等待网卡重建完成，避免 0ms 瞬时发刷新触发断连丢响应。 */
const DESKTOP_WAKE_REFRESH_COOLDOWN_MS = 4000;
// Wall time can jump on resume. Keep the diagnostic Unix timestamps out of this deadline.
let wakeCooldownUntilMs = 0;
let resumeListenerBound = false;
function ensureWakeCooldownListener() {
    if (resumeListenerBound)
        return;
    if (typeof powerMonitor?.on !== 'function')
        return;
    resumeListenerBound = true;
    powerMonitor.on('resume', () => {
        wakeCooldownUntilMs = performance.now() + DESKTOP_WAKE_REFRESH_COOLDOWN_MS;
    });
}
export function createDesktopAuthSession(options, createSession = createDesktopAuthSessionFromCore) {
    return createSession({
        ...options,
        buildEnv: normalizeDesktopOAuthBuildEnv(options.buildEnv),
    });
}
function normalizeDesktopOAuthBuildEnv(buildEnv) {
    return buildEnv === 'dev' ? 'test' : buildEnv;
}
function createDesktopAuthSessionFromCore(options) {
    const endpoints = resolveMCodeOAuthEndpointConfig(options.endpointEnvironment, {
        buildEnv: options.buildEnv,
        region: options.region,
    });
    ensureWakeCooldownListener();
    const core = createMCodeAuthManager({
        dataDir: options.dataDir,
        buildEnv: options.buildEnv,
        region: options.region,
        endpoints,
        loginRequestTimeoutMs: DESKTOP_LOGIN_REQUEST_TIMEOUT_MS,
        refreshGuard: {
            isOnline: () => {
                try {
                    return typeof net?.isOnline === 'function' ? net.isOnline() : true;
                }
                catch {
                    return true;
                }
            },
            getWakeCooldownRemainingMs: () => Math.max(0, wakeCooldownUntilMs - performance.now()),
        },
        // The observer only reports lifecycle metadata of OAuth refresh requests;
        // requests outside a refresh capture nothing and keep the same transport.
        fetchImpl: resolveElectronNetFetch(undefined, {
            captureTransportObserver: captureAuthTransportObserver,
        }),
        onDiagnostic: (event) => {
            const message = `[OAuth] ${JSON.stringify(event)}`;
            if (event.outcome === 'success')
                logger.info(message);
            else
                logger.warn(message);
        },
        onRefreshDiagnostic: createAuthRefreshDiagnosticsSink(),
    });
    return new DesktopAuthSession(core, options.legacySource, undefined, options.identitySource);
}
export { DesktopAuthSession } from "./desktop-auth-session.js";

export { startDesktopAuthLeaseBroker } from "./lease-broker.js";

