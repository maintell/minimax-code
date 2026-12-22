import * as path from "path";
import { app, BrowserWindow, session } from "electron";
import { isGenUiSandboxSrc, GEN_UI_SANDBOX_SCHEME } from "@mavis/shared/gen-ui-sandbox";
import { registerDefaultSessionBeforeRequestGuard } from "../protocol/default-session-request-guard";
import { decideGenUiRequest } from "./sandbox-policy";
import { createGenUiProtocolHandler } from "./sandbox-protocol";
import { GenUiSandboxRegistry } from "./sandbox-registry";
import { loadGenUiVendorManifest } from "./vendor-manifest";
import { getCategoryLogger } from "../../utils/logger";
import { isGenUiExportCaptureWindow, createGenUiCardExporter, hasActiveGenUiExportCapture } from "./card-export";
export { isGenUiExportCaptureWindow };
import { GENUI_SANDBOX_CRASH_EVENT } from "../observability/gen-ui-sandbox";
import { isElectronObservabilityShuttingDown, enqueueElectronObservabilityEvent, markElectronObservabilityExpectedRendererExit } from "../observability/outbox";
/** 构建产物：dist/gen-ui-sandbox（见 scripts/build-gen-ui-sandbox.mjs）。 */
const ASSET_ROOT = path.join(__dirname, '..', '..', '..', 'gen-ui-sandbox');
const RUNTIME_ASSETS = new Map([
    ['/runtime/runtime.js', { file: 'runtime.js', mimeType: 'text/javascript; charset=utf-8' }],
    ['/runtime/visualize.css', { file: 'visualize.css', mimeType: 'text/css; charset=utf-8' }],
]);
let vendors = null;
const vendorEntries = () => (vendors ?? (vendors = loadGenUiVendorManifest(ASSET_ROOT)));
function isGenUiSandboxOrigin(value) {
    return isGenUiSandboxSrc(value);
}
export let genUiSandboxRegistry = new GenUiSandboxRegistry({
    logger: getCategoryLogger('main'),
    onSandboxCrash: (event) => {
        if (isElectronObservabilityShuttingDown())
            return;
        enqueueElectronObservabilityEvent(GENUI_SANDBOX_CRASH_EVENT, {
            reason: event.reason,
            active_sandboxes: event.activeSandboxes,
            host_active_sandboxes: event.hostActiveSandboxes,
            loaded: event.loaded,
        }, 'error');
    },
    liveProcessIds: () => new Set(app.getAppMetrics().map((metric) => metric.pid)),
    contentOrigin: (host) => {
        const win = BrowserWindow.fromWebContents(host);
        if (!win || win.isDestroyed())
            return null;
        const bounds = win.getContentBounds();
        return { x: bounds.x, y: bounds.y };
    },
});
export let genUiCardExporter = createGenUiCardExporter({
    assetRoot: ASSET_ROOT,
    vendors: vendorEntries,
    windowOf: (host) => BrowserWindow.fromWebContents(host),
    onBeforeDestroyCaptureWindow: (windowId) => markElectronObservabilityExpectedRendererExit(windowId),
});
/** 供主进程 crash / 卡死探针附加有界 GenUI 归因上下文；无活跃沙箱且无在途导出时返回 undefined。 */
export function getGenUiCrashContext(window) {
    let host;
    try {
        host = window && !window.isDestroyed() ? window.webContents : undefined;
    }
    catch {
        host = undefined;
    }
    const snapshot = genUiSandboxRegistry.getActiveSnapshot(host);
    const exportActive = hasActiveGenUiExportCapture();
    if (snapshot.activeSandboxes <= 0 && snapshot.hostActiveSandboxes <= 0 && !exportActive) {
        return undefined;
    }
    return {
        ...(snapshot.activeSandboxes > 0 ? { genui_active_sandboxes: snapshot.activeSandboxes } : {}),
        ...(snapshot.hostActiveSandboxes > 0
            ? { genui_host_sandboxes: snapshot.hostActiveSandboxes }
            : {}),
        ...(exportActive ? { genui_export_active: true } : {}),
    };
}
let protocolRegistered = false;
let sessionGuardsRegistered = false;
function installDefaultSessionGuards() {
    const defaultSession = session.defaultSession;
    if (!protocolRegistered && !defaultSession.protocol.isProtocolHandled(GEN_UI_SANDBOX_SCHEME)) {
        defaultSession.protocol.handle(GEN_UI_SANDBOX_SCHEME, createGenUiProtocolHandler({
            hasSandbox: (id) => genUiSandboxRegistry.hasSandbox(id),
            assetRoot: ASSET_ROOT,
            runtimeAssets: RUNTIME_ASSETS,
            vendors: vendorEntries,
        }));
        protocolRegistered = true;
    }
    if (sessionGuardsRegistered)
        return;
    sessionGuardsRegistered = true;
    // 只按 minimax-sandbox:// 来源拒绝，绝不安装无差别 setPermissionCheckHandler 误伤宿主。
    defaultSession.setPermissionRequestHandler((_contents, _permission, callback, details) => {
        const securityOrigin = details?.securityOrigin;
        if (isGenUiSandboxOrigin(details?.requestingUrl) || isGenUiSandboxOrigin(securityOrigin)) {
            callback(false);
            return;
        }
        callback(true);
    });
    defaultSession.setDevicePermissionHandler((details) => !isGenUiSandboxOrigin(details?.origin));
    defaultSession.on('select-hid-device', (event, details, callback) => {
        if (isGenUiSandboxOrigin(details?.frame?.origin) || isGenUiSandboxOrigin(details?.frame?.url)) {
            event.preventDefault();
            callback();
        }
    });
    defaultSession.on('select-usb-device', (event, details, callback) => {
        if (isGenUiSandboxOrigin(details?.frame?.origin) || isGenUiSandboxOrigin(details?.frame?.url)) {
            event.preventDefault();
            callback();
        }
    });
}
export function installGenUiSandbox() {
    const register = () => installDefaultSessionGuards();
    if (app.isReady())
        register();
    else
        void app.whenReady().then(register);
    const unregisterBeforeRequest = registerDefaultSessionBeforeRequestGuard('gen-ui-sandbox', (details) => {
        const frameUrl = details.frame?.url;
        if (!isGenUiSandboxOrigin(details.url) && !isGenUiSandboxOrigin(frameUrl))
            return null;
        const decision = decideGenUiRequest({
            url: details.url,
            resourceType: details.resourceType,
            webContentsId: details.webContentsId,
            frameUrl,
        }, {
            hasHostSandbox: (id, webContentsId) => genUiSandboxRegistry.hasHostSandbox(id, webContentsId),
            vendors: vendorEntries(),
        });
        if (decision.action === 'cancel')
            return { cancel: true };
        if (decision.action === 'redirect')
            return { redirectURL: decision.url };
        return {};
    });
    return () => {
        unregisterBeforeRequest();
        genUiSandboxRegistry.dispose();
    };
}
