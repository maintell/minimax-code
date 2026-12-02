/**
 * Browser Controller
 * 控制嵌入式浏览器窗口的核心模块
 * 作为方法入口，调用 BrowserActions 子模块
 */
import path from "node:path";
import { cloneBrowserDevicePreviewState } from "@mavis/shared/browser-device-preview";
import { MINIAPP_SURFACE_ID_ARGUMENT_PREFIX } from "@mavis/shared/miniapp-surface";
import { matchesEmbeddedBrowserShortcutAction, forwardEmbeddedBrowserHostShortcut } from "./embedded-browser-host-shortcut";
import { WebviewBrowserView } from "./webview-browser-view.js";
import { opaqueWebviewCapture } from "./webview-capture.js";
import { BrowserActions } from "./browser-actions";
import { DevicePreviewController } from "./device-preview-controller";
import { AgentCursorController } from "./agent-cursor-controller";
import { AGENT_CURSOR_BRIDGE_SCRIPT, AGENT_CURSOR_WORLD_ID } from "./agent-cursor-bridge";
import { EMBEDDED_BROWSER_PARTITION, MINIAPP_BROWSER_PARTITION } from "./partitions";
export { EMBEDDED_BROWSER_PARTITION };
export { MINIAPP_BROWSER_PARTITION };
/** Upper bound for one Agent cursor/glow isolated-world script. */
const AGENT_SURFACE_EVALUATE_TIMEOUT_MS = 3000;
/** The app menu's reload accelerator (Cmd+R on macOS, Ctrl+R elsewhere); Shift bypasses the cache. */
export function isPageReloadShortcut(input, platform = process.platform) {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.alt)
        return false;
    const isR = input.code === 'KeyR' || input.key?.toLowerCase() === 'r';
    if (!isR)
        return false;
    return platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta;
}
/**
 * 浏览器控制器
 * 管理承载页面的 `<webview>` guest 并提供各种操作方法。
 *
 * guest 挂在宿主 BrowserWindow 的渲染层文档里，由 Main 下发布局；
 * 宿主切换（弹出 / 收回）需要重建 guest。
 */
export class BrowserController {
    constructor(options = {}) {
        this.options = options;
        this.guestView = null;
        this.guestCreation = null;
        this.backgroundPresentation = false;
        this.backgroundThrottlingAllowed = true;
        this.transparentWebview = false;
        this.shortcutHostOverride = null;
        this.previewLayout = null;
        this.parentWindow = null;
        /**
         * File Panel host that owns shortcut routing. Unlike parentWindow it does not
         * follow temporary reparenting into a background render or detached window.
         */
        this.shortcutHostWindow = null;
        /**
         * Wired by the manager while this Mini App page owns a detached window.
         * Cmd/Ctrl+W in that state closes the page and its window instead of
         * forwarding to the File Panel host or falling through to the app menu's
         * `role: 'close'`, which would otherwise close the main window.
         */
        this.onRequestCloseDetached = null;
        /**
         * Wired by the manager for Mini App pages. The page's own Cmd/Ctrl+R then
         * goes through the Mini App refresh, which re-reads the loopback credential
         * of the run serving the plugin before reloading.
         */
        this.onRequestPageReload = null;
        this.bounds = {
            x: 0,
            y: 0,
            width: 800,
            height: 600,
        };
        this.deferredInitialization = null;
        this.agentCursorEnabled = () => true;
        this.agentCursorIdentity = () => null;
        this.agentCursorVisible = () => false;
        this.agentCursorDiagnose = () => undefined;
        this.agentExecutionGlowActive = false;
        this.agentSurfaceBridgeReady = false;
        this.agentSurfacePaused = () => false;
        /** A main-document navigation started and has not committed yet (see evaluateAgentSurface). */
        this.agentSurfaceDocumentPending = false;
        this.browserActions = new BrowserActions();
        this.devicePreviewController = new DevicePreviewController(() => this.browserActions.getCDPHelper());
        this.browserActions.setInputCoordinateScaleProvider?.(() => this.devicePreviewController.getDisplayScale());
        this.agentCursorController = new AgentCursorController({
            evaluate: async (script) => {
                const installed = await this.ensureAgentSurfaceBridge();
                if (!installed) {
                    return { success: false, result: null, error: 'Agent surface bridge unavailable' };
                }
                return this.evaluateAgentSurface(script);
            },
            isEnabled: () => this.agentCursorEnabled(),
            isVisible: () => this.agentCursorVisible(),
            identity: () => this.agentCursorIdentity(),
            diagnose: (reason) => this.agentCursorDiagnose(reason),
        });
        this.browserActions.setAgentCursor?.(this.agentCursorController);
    }
    /**
     * 获取 WebContents
     */
    get webContents() {
        const wc = this.guestView?.webContents;
        if (!wc || wc.isDestroyed?.())
            return null;
        return wc;
    }
    /**
     * 创建浏览器视图。宿主必须是 BrowserWindow：guest 挂在它的渲染层文档里。
     */
    async create(parentWindow, bounds, options = {}) {
        try {
            if (this.guestView || this.guestCreation) {
                this.destroy();
            }
            this.devicePreviewController.reset();
            this.parentWindow = parentWindow;
            this.transparentWebview = options.transparentBackground === true;
            this.shortcutHostWindow = this.shortcutHostOverride ?? parentWindow;
            this.bounds = bounds;
            const partition = options.surfaceKind === 'miniapp' ? MINIAPP_BROWSER_PARTITION : EMBEDDED_BROWSER_PARTITION;
            const preferences = {
                partition,
                nodeIntegration: false,
                nodeIntegrationInSubFrames: false,
                contextIsolation: true,
                autoplayPolicy: 'user-gesture-required',
                sandbox: true,
                webSecurity: true,
                // Electron 暴露了 FedCM API，但没有 Chrome 的账号选择界面；关闭后让身份提供方
                // 在内嵌浏览器中回退到 popup / redirect 登录流程。
                disableBlinkFeatures: 'FedCm',
                // 允许隐藏/后台页面被 Chromium 节流；自动化操作期间由 manager 临时关闭。
                backgroundThrottling: true,
                preload: path.join(__dirname, options.surfaceKind === 'miniapp' ? 'miniapp-preload.bundle.js' : 'preload.js'),
                // Fixed at WebContents creation; the page reads them synchronously as
                // `window.miniapp.window.id` and decides which namespaces to expose. The logical id is
                // also passed to any replacement guest during a webview mode transfer.
                ...(options.surfaceKind === 'miniapp'
                    ? {
                        additionalArguments: [
                            ...(options.miniAppSurfaceId
                                ? [`${MINIAPP_SURFACE_ID_ARGUMENT_PREFIX}${options.miniAppSurfaceId}`]
                                : []),
                        ],
                    }
                    : {}),
            };
            if (!('webContents' in parentWindow))
                throw new Error('BROWSER_WEBVIEW_HOST_REQUIRED');
            const creation = new AbortController();
            this.guestCreation = creation;
            this.guestView = await WebviewBrowserView.create(parentWindow, preferences, options.signal ? AbortSignal.any([creation.signal, options.signal]) : creation.signal, options.transparentBackground, options.webviewAnchorKey);
            if (creation.signal.aborted) {
                this.guestView.destroy();
                this.guestView = null;
                throw new Error('BROWSER_WEBVIEW_CREATE_CANCELLED');
            }
            this.guestCreation = null;
            const contents = this.guestView.webContents;
            // Normal creation loads a blank page for Windows initialization.
            // NavigationHistory.restore() is only legal before the first load, so
            // cold-history restoration explicitly skips this bootstrap navigation.
            if (options.skipInitialLoad === true) {
                // Electron 42 RestoreHistory copies only the UA string into an override,
                // losing native UA-CH. Clear it before restore so both remain native.
                contents.setUserAgent('');
            }
            else {
                await contents.loadURL('about:blank');
            }
            // 默认静音
            contents.setAudioMuted(true);
            // A guest is usable once attached; the host applies its layout when it
            // can. Coordinate-dependent actions still wait for their own layout.
            // The registry already reports a layout timeout.
            void this.syncWebviewLayout().catch(() => undefined);
            // 设置事件监听
            this.setupEventListeners(options.onOpenTab, partition);
            const initialization = {
                mode: options.devicePreviewMode ?? 'responsive',
                ...(options.devicePreviewState
                    ? { previewState: cloneBrowserDevicePreviewState(options.devicePreviewState) }
                    : {}),
            };
            if (options.skipInitialLoad === true) {
                this.deferredInitialization = initialization;
            }
            else {
                // 初始化子模块；诊断监听在后台自愈，不阻塞 Browser Tab 创建。
                await this.initializeSubModules(initialization.mode, initialization.previewState);
            }
            return { success: true };
        }
        catch (error) {
            // create() can fail after the guest already allocated a renderer.
            // Always tear down the partial controller so failed initialization does
            // not leave an untracked renderer or compositor surface behind.
            this.destroy();
            return { success: false, error: String(error) };
        }
    }
    async completeDeferredInitialization() {
        if (!this.deferredInitialization)
            return;
        await this.initializeSubModules(this.deferredInitialization.mode, this.deferredInitialization.previewState);
        this.deferredInitialization = null;
    }
    /**
     * 初始化子模块
     */
    async initializeSubModules(devicePreviewMode, previewState) {
        const wc = this.webContents;
        if (!wc)
            return;
        // 初始化 Browser Actions（内部会创建 CDPHelper）
        this.browserActions.setWebContents(wc);
        this.browserActions.setBounds(this.bounds);
        // Ordinary pages and popups keep Electron/Chromium native UA and UA-CH.
        // Only explicit device preview may override them; about:blank has no UA-CH.
        const cdpHelper = this.browserActions.getCDPHelper();
        await this.devicePreviewController.setDisplayBounds(this.bounds);
        if (cdpHelper) {
            // Apply the initial viewport without reloading a restored history entry.
            if (!previewState?.enabled)
                await this.devicePreviewController.setMode(devicePreviewMode);
            if (previewState)
                await this.devicePreviewController.restorePreviewState(previewState);
            this.syncPreviewPresentation();
        }
        // DOM / Console / Network 属于可选诊断能力，不阻塞 Browser Tab 创建。
        this.browserActions.startDOMListener();
    }
    /**
     * 销毁浏览器视图
     */
    destroy() {
        try {
            this.guestCreation?.abort();
            this.guestCreation = null;
            // Detach CDP before the page closes: the guest registry closes it
            // synchronously, and a closed page skips its own debugger detach.
            this.browserActions.stopDOMListener();
            this.browserActions.getCDPHelper()?.detach();
            this.guestView?.destroy();
            this.guestView = null;
            this.backgroundPresentation = false;
            this.backgroundThrottlingAllowed = true;
            this.agentExecutionGlowActive = false;
            this.agentSurfaceBridgeReady = false;
            this.agentSurfaceDocumentPending = false;
            void this.agentCursorController.reset();
            this.devicePreviewController.reset();
            this.deferredInitialization = null;
            this.previewLayout = null;
            // 停止 DOM 监听
            this.browserActions.stopDOMListener();
            // 断开 CDP（通过 BrowserActions）
            const cdpHelper = this.browserActions.getCDPHelper();
            if (cdpHelper) {
                cdpHelper.detach();
            }
            // 清空元素映射
            this.browserActions.getElementMapManager().clear();
            // 清空 Browser Actions 的引用
            this.browserActions.setWebContents(null);
            return { success: true };
        }
        catch (error) {
            return { success: false, error: String(error) };
        }
    }
    /**
     * 更新边界
     */
    setBounds(bounds, previewLayout) {
        if (!this.guestView)
            return Promise.resolve();
        if (previewLayout !== undefined)
            this.previewLayout = previewLayout;
        const hidden = bounds.x < 0 || bounds.y < 0;
        this.bounds = hidden ? { ...this.bounds, x: bounds.x, y: bounds.y } : bounds;
        this.browserActions.setBounds(this.bounds);
        return (hidden
            ? Promise.resolve()
            : this.devicePreviewController.setDisplayBounds(this.previewLayout?.available ?? bounds, this.previewLayout?.hostZoomFactor ?? 1))
            .then(() => this.syncWebviewLayout())
            .catch((error) => {
            if (!hidden)
                throw error;
        });
    }
    /**
     * 隐藏 guest（不销毁）
     */
    removeFromParent() {
        if (!this.guestView)
            return;
        void this.guestView
            .layout(this.webviewBounds(), this.webviewPage(), false)
            .catch(() => undefined);
    }
    /**
     * 在当前宿主上恢复前台呈现。guest 不能跨窗口迁移：换宿主需要重建。
     */
    addToParent(parentWindow) {
        if (!this.guestView)
            return;
        if (parentWindow !== this.guestView.host)
            throw new Error('BROWSER_WEBVIEW_REQUIRES_REBUILD');
        this.parentWindow = parentWindow;
        this.backgroundPresentation = false;
    }
    /**
     * 设置缩放因子
     */
    async setZoomFactor(factor) {
        const wc = this.webContents;
        if (!wc) {
            return { success: false, error: 'Browser not created' };
        }
        const previousFactor = wc.getZoomFactor();
        try {
            wc.setZoomFactor(factor);
            await this.devicePreviewController.setPageScaleFactor(factor);
            return { success: true };
        }
        catch (error) {
            try {
                wc.setZoomFactor(previousFactor);
                await this.devicePreviewController.setPageScaleFactor(previousFactor);
            }
            catch {
                // Preserve the original zoom failure for the caller.
            }
            return { success: false, error: String(error) };
        }
    }
    /**
     * 获取缩放因子
     */
    getZoomFactor() {
        return this.webContents?.getZoomFactor() || 1;
    }
    /**
     * 控制当前 Browser tab 的音频输出。由 manager 按前台可见状态同步，
     * 防止隐藏或切换后的页面继续播放声音。
     */
    setAudioMuted(muted) {
        const wc = this.webContents;
        if (!wc) {
            return { success: false, error: 'Browser not created' };
        }
        try {
            wc.setAudioMuted(muted);
            return { success: true };
        }
        catch (error) {
            return { success: false, error: String(error) };
        }
    }
    /**
     * 控制 Chromium 是否可以节流后台页面。传入 false 仅用于需要可靠计时器/渲染调度的操作窗口。
     */
    setBackgroundThrottlingAllowed(allowed) {
        this.backgroundThrottlingAllowed = allowed;
        const wc = this.webContents;
        if (!wc)
            return;
        try {
            wc.setBackgroundThrottling(allowed);
            this.guestView?.setRendering(!allowed || this.backgroundPresentation);
        }
        catch {
            // Ignore races while the WebContents is closing.
        }
    }
    /**
     * Wired by the manager around a detach/attach round trip; see the field
     * comment on `onRequestCloseDetached` above.
     */
    setOnRequestCloseDetached(callback) {
        this.onRequestCloseDetached = callback;
    }
    /** Overrides the page reload shortcut; see the field comment on `onRequestPageReload`. */
    setOnRequestPageReload(callback) {
        this.onRequestPageReload = callback;
    }
    /**
     * 获取当前状态
     */
    getState() {
        const wc = this.webContents;
        return {
            isCreated: !!this.guestView,
            isLoading: wc?.isLoading() || false,
            url: wc?.getURL() || '',
            title: wc?.getTitle() || '',
            canGoBack: wc?.navigationHistory?.canGoBack() || false,
            canGoForward: wc?.navigationHistory?.canGoForward() || false,
        };
    }
    /**
     * 视图当前是否处于离屏隐藏态（负坐标 → guest 不再前台呈现，
     * 页面不再合成渲染帧）。截图等依赖 compositor 的操作需要据此降级。
     */
    isOffscreen() {
        return this.bounds.x < 0 || this.bounds.y < 0;
    }
    /**
     * 获取 ElementMapManager 实例
     */
    getElementMapManager() {
        return this.browserActions.getElementMapManager();
    }
    /**
     * Expose the CDP helper for broker-host features that need raw protocol
     * commands while still sharing this controller's debugger attachment.
     */
    getCDPHelper() {
        return this.browserActions.getCDPHelper();
    }
    getDevicePreviewMode() {
        return this.devicePreviewController.getMode();
    }
    getDevicePreviewState() {
        return this.devicePreviewController.getPreviewState();
    }
    async updateDevicePreview(request) {
        try {
            const result = await this.devicePreviewController.updatePreview(request);
            this.syncPreviewPresentation();
            // Apply emulation in place so switching devices preserves the current document.
            // Pages that detect identity only on load can still be refreshed explicitly.
            return {
                success: true,
                changed: result.changed,
                reloaded: false,
                devicePreviewState: this.getDevicePreviewState(),
            };
        }
        catch (error) {
            this.syncPreviewPresentation();
            return {
                success: false,
                error: error instanceof Error ? error.message : String(error),
                devicePreviewState: this.getDevicePreviewState(),
            };
        }
    }
    getInputCoordinateScale() {
        return this.browserActions.getCurrentInputCoordinateScale();
    }
    toCapturePageRect(clip) {
        const scale = this.devicePreviewController.getDisplayScale();
        const x = Math.floor(clip.x * scale);
        const y = Math.floor(clip.y * scale);
        const right = Math.ceil((clip.x + clip.width) * scale);
        const bottom = Math.ceil((clip.y + clip.height) * scale);
        return {
            x,
            y,
            width: Math.max(1, right - x),
            height: Math.max(1, bottom - y),
        };
    }
    getCapturePageOutputSize(params, capturedSize) {
        const preset = this.devicePreviewController.getPreset();
        if (!preset)
            return capturedSize;
        const logicalSize = params.scope === 'clip' && params.clip
            ? { width: params.clip.width, height: params.clip.height }
            : preset.viewport;
        return {
            width: Math.max(1, Math.round(logicalSize.width * preset.viewport.deviceScaleFactor)),
            height: Math.max(1, Math.round(logicalSize.height * preset.viewport.deviceScaleFactor)),
        };
    }
    configureAgentCursor(options) {
        this.agentCursorEnabled = options.isEnabled ?? (() => true);
        this.agentCursorIdentity = options.identity;
        this.agentCursorVisible = options.isVisible;
        this.agentCursorDiagnose = options.diagnose ?? (() => undefined);
    }
    /** Report whether the page is paused by a JavaScript dialog (Browser Core owns that state). */
    setAgentSurfacePausedProbe(probe) {
        this.agentSurfacePaused = probe;
    }
    async installAgentCursorBridge() {
        if (!this.agentCursorEnabled() && !this.agentExecutionGlowActive)
            return false;
        const installed = await this.ensureAgentSurfaceBridge();
        if (installed && this.agentExecutionGlowActive) {
            await this.dispatchAgentSurfaceCommand({ type: 'execution-start' });
        }
        return installed;
    }
    handleAgentSurfaceNavigationStarted() {
        this.agentSurfaceBridgeReady = false;
        this.agentSurfaceDocumentPending = true;
    }
    /** The main frame committed its new document; the overlay can be installed there. */
    handleAgentSurfaceNavigationCommitted() {
        this.agentSurfaceDocumentPending = false;
    }
    async ensureAgentSurfaceBridge() {
        if (this.agentSurfaceBridgeReady)
            return true;
        const result = await this.evaluateAgentSurface(AGENT_CURSOR_BRIDGE_SCRIPT);
        this.agentSurfaceBridgeReady = result.success && result.result === true;
        return this.agentSurfaceBridgeReady;
    }
    handleAgentCursorArrival(arrival) {
        return this.agentCursorController.handleArrival(arrival);
    }
    async prepareAgentCursorMove(point) {
        await this.agentCursorController.prepareMove(point, { animate: true });
    }
    async hideAgentCursor() {
        await this.agentCursorController.hide();
    }
    async resetAgentCursor() {
        await this.agentCursorController.reset();
    }
    async setAgentExecutionGlow(active) {
        this.agentExecutionGlowActive = active;
        await this.sendAgentSurfaceCommand({
            type: active ? 'execution-start' : 'execution-stop',
        });
    }
    async withAgentCursorHiddenForCapture(capture) {
        const hideGlow = this.agentExecutionGlowActive;
        if (hideGlow)
            await this.sendAgentSurfaceCommand({ type: 'capture-hide' });
        try {
            return await this.agentCursorController.withHiddenForCapture(capture);
        }
        finally {
            if (hideGlow && this.agentExecutionGlowActive) {
                await this.sendAgentSurfaceCommand({ type: 'capture-restore' });
            }
        }
    }
    async dispatchAgentSurfaceCommand(command) {
        const script = `globalThis.__mavisEmbeddedBrowserAgentCursorControl?.dispatch(${JSON.stringify(command)}) === true`;
        const result = await this.evaluateAgentSurface(script);
        return result.success && result.result === true;
    }
    /**
     * The Agent cursor and execution glow are presentation only. A page paused
     * by a JavaScript dialog runs no isolated-world script until the dialog is
     * answered, so skip them while one is known to be open and bound them
     * otherwise: a missing overlay must never hold the Browser action result.
     *
     * Skip them too while the main frame loads a new document it has not
     * committed: the isolated-world script waits for that commit, and the
     * overlay would be drawn on the page being replaced. Real Electron 42, a
     * submit whose next page answered after 14 s: the glow and cursor scripts
     * around one click each waited out the 3 s bound, so the click reported 3 s
     * after Browser Core had returned and the next action started 3 s late.
     * The new document gets the overlay from the next Agent action.
     */
    async evaluateAgentSurface(script) {
        if (this.agentSurfacePaused()) {
            return { success: false, result: null, error: 'Page is paused by a JavaScript dialog' };
        }
        // Loading ends without a commit too (a download, HTTP 204, a stopped load).
        if (this.agentSurfaceDocumentPending && this.webContents?.isLoadingMainFrame()) {
            return { success: false, result: null, error: 'A new document is loading' };
        }
        let timer;
        const timeout = new Promise((resolve) => {
            timer = setTimeout(() => resolve({ success: false, result: null, error: 'Agent surface script timed out' }), AGENT_SURFACE_EVALUATE_TIMEOUT_MS);
        });
        try {
            return await Promise.race([
                this.evaluateInIsolatedWorld(AGENT_CURSOR_WORLD_ID, script),
                timeout,
            ]);
        }
        finally {
            clearTimeout(timer);
        }
    }
    async sendAgentSurfaceCommand(command) {
        if (!(await this.ensureAgentSurfaceBridge()))
            return false;
        if (await this.dispatchAgentSurfaceCommand(command))
            return true;
        // A document can be replaced between the cached readiness check and the
        // dispatch. Reinstall once in the new isolated world and retry.
        this.agentSurfaceBridgeReady = false;
        if (!(await this.ensureAgentSurfaceBridge()))
            return false;
        return this.dispatchAgentSurfaceCommand(command);
    }
    async setDevicePreviewMode(mode) {
        try {
            const result = await this.devicePreviewController.setMode(mode);
            this.syncPreviewPresentation();
            const wc = this.webContents;
            const shouldReload = result.changed && Boolean(wc && wc.getURL() && wc.getURL() !== 'about:blank');
            if (!shouldReload) {
                return {
                    success: true,
                    ...result,
                    mode: this.devicePreviewController.getMode(),
                    reloaded: false,
                };
            }
            let reloadResult;
            try {
                reloadResult = await this.browserActions.reload();
            }
            catch (reloadError) {
                return await this.rollbackDevicePreviewAfterReloadFailure(reloadError instanceof Error ? reloadError.message : String(reloadError));
            }
            if (reloadResult.success !== false) {
                return {
                    success: true,
                    ...result,
                    mode: this.devicePreviewController.getMode(),
                    reloaded: true,
                };
            }
            const reloadError = typeof reloadResult.error === 'string' ? reloadResult.error : 'Browser reload failed';
            return await this.rollbackDevicePreviewAfterReloadFailure(reloadError);
        }
        catch (error) {
            this.syncPreviewPresentation();
            return {
                success: false,
                error: error instanceof Error ? error.message : String(error),
                mode: this.devicePreviewController.getMode(),
            };
        }
    }
    async rollbackDevicePreviewAfterReloadFailure(reloadError) {
        let recoverySuffix = '';
        try {
            await this.devicePreviewController.setMode('responsive');
            this.syncPreviewPresentation();
            const recoveryReload = await this.browserActions.reload();
            if (recoveryReload.success === false) {
                recoverySuffix = `; responsive reload: ${String(recoveryReload.error ?? 'failed')}`;
            }
        }
        catch (recoveryError) {
            recoverySuffix = `; responsive recovery: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`;
        }
        return {
            success: false,
            error: `DEVICE_PREVIEW_RELOAD_FAILED: ${reloadError}${recoverySuffix}`,
            mode: this.devicePreviewController.getMode(),
        };
    }
    /** Re-applies the guest layout after the preview viewport or scale changed. */
    syncPreviewPresentation() {
        void this.syncWebviewLayout().catch(() => undefined);
    }
    /**
     * Expose the underlying WebContents for Electron-only host integrations.
     */
    getWebContents() {
        return this.webContents;
    }
    normalizeCapturedImage(image) {
        return this.guestView && !this.transparentWebview ? opaqueWebviewCapture(image) : image;
    }
    cancelPendingCreation() {
        this.guestCreation?.abort();
    }
    setShortcutHost(host) {
        this.shortcutHostOverride = host;
        this.shortcutHostWindow = host;
    }
    async beginBackgroundRendering(bounds) {
        if (!this.guestView)
            throw new Error('BROWSER_WEBVIEW_NOT_CREATED');
        this.backgroundPresentation = true;
        this.bounds = bounds;
        this.browserActions.setBounds(bounds);
        this.guestView.setRendering(true);
        try {
            await this.syncWebviewLayout();
        }
        catch (error) {
            this.backgroundPresentation = false;
            this.guestView.setRendering(false);
            throw error;
        }
        return () => {
            this.backgroundPresentation = false;
            if (this.backgroundThrottlingAllowed)
                this.guestView?.setRendering(false);
        };
    }
    webviewBounds() {
        return {
            ...this.bounds,
            x: Math.max(0, this.bounds.x),
            y: Math.max(0, this.bounds.y),
            width: Math.max(1, this.bounds.width),
            height: Math.max(1, this.bounds.height),
        };
    }
    webviewPage() {
        const preview = this.getDevicePreviewState();
        const scale = this.devicePreviewController.getDisplayScale();
        return {
            x: this.previewLayout?.offset.x ?? 0,
            y: this.previewLayout?.offset.y ?? 0,
            width: preview.enabled && preview.viewport
                ? Math.round(preview.viewport.width * scale)
                : this.bounds.width,
            height: preview.enabled && preview.viewport
                ? Math.round(preview.viewport.height * scale)
                : this.bounds.height,
        };
    }
    syncWebviewLayout() {
        return (this.guestView?.layout(this.webviewBounds(), this.webviewPage(), !this.backgroundPresentation && !this.isOffscreen()) ?? Promise.resolve());
    }
    /**
     * Gives the page real keyboard focus. A newly opened pop-out window does
     * not otherwise pull it: without this, shortcuts like Cmd/Ctrl+W only
     * work once the user clicks inside the page (Bug 2).
     */
    focusPage() {
        const wc = this.webContents;
        if (!wc || wc.isDestroyed())
            return;
        wc.focus();
    }
    async updateElementMapAfterAction(options) {
        return this.browserActions.updateElementMapAfterAction(options);
    }
    /**
     * 安全发送消息到父窗口
     */
    safeSendToParent(channel, data) {
        const parentWindow = this.parentWindow;
        if (!parentWindow || parentWindow.isDestroyed() || !('webContents' in parentWindow))
            return;
        const parentWebContents = parentWindow.webContents;
        if (!parentWebContents || parentWebContents.isDestroyed())
            return;
        parentWebContents.send(channel, data);
    }
    /**
     * 设置事件监听
     */
    setupEventListeners(onOpenTab, partition = EMBEDDED_BROWSER_PARTITION) {
        const wc = this.webContents;
        if (!wc || wc?.isDestroyed?.()) {
            return;
        }
        wc.on('before-input-event', (event, input) => {
            if (isPageReloadShortcut(input)) {
                // Reload this page, never the app window behind it: the app menu's
                // reload would otherwise reset the host document and every webview.
                event.preventDefault();
                if (this.onRequestPageReload)
                    this.onRequestPageReload();
                else if (input.shift)
                    wc.reloadIgnoringCache();
                else
                    wc.reload();
                return;
            }
            if (input.type !== 'keyDown' || !(input.meta || input.control || input.alt || input.shift))
                return;
            const overrides = this.options.getShortcutOverrides?.() ?? {};
            const isDetached = this.parentWindow !== this.shortcutHostWindow;
            if (isDetached &&
                matchesEmbeddedBrowserShortcutAction(input, 'workspacePanel.closeCurrentTab', overrides)) {
                // Detached: handle the close shortcut ourselves instead of forwarding
                // it (nowhere useful to land) or leaving it to fall through to the
                // app menu's `role: 'close'`, which resolves to the main window, not
                // this Mini App's own pop-out.
                event.preventDefault();
                this.onRequestCloseDetached?.();
                return;
            }
            forwardEmbeddedBrowserHostShortcut(event, input, this.shortcutHostWindow,
            // Outside the File Panel host the close shortcut belongs to the page's
            // own window, whose close handler closes the page.
            isDetached ? { ...overrides, 'workspacePanel.closeCurrentTab': null } : overrides);
        });
        // 拦截新窗口打开请求
        wc.setWindowOpenHandler(({ url, features }) => {
            if (wc.isDestroyed()) {
                return { action: 'deny' };
            }
            const isPopup = features.includes('popup') ||
                features.includes('width=') ||
                features.includes('height=') ||
                features.includes('menubar=no') ||
                features.includes('toolbar=no');
            if (isPopup) {
                return {
                    action: 'allow',
                    overrideBrowserWindowOptions: {
                        width: 600,
                        height: 600,
                        center: true,
                        resizable: true,
                        minimizable: false,
                        maximizable: false,
                        webPreferences: {
                            partition,
                            nodeIntegration: false,
                            nodeIntegrationInSubFrames: false,
                            contextIsolation: true,
                            sandbox: true,
                            disableBlinkFeatures: 'FedCm',
                        },
                    },
                };
            }
            // Page-created windows belong to the same tab manager as toolbar tabs.
            // Without an owner, fail closed instead of replacing the source page.
            onOpenTab?.(url);
            return { action: 'deny' };
        });
    }
    // ============================================
    // 导航操作（委托给 BrowserActions）
    // ============================================
    async loadForPresentation(params, options) {
        return this.browserActions.loadForPresentation(params, options);
    }
    async navigate(params, options) {
        return this.browserActions.navigate(params, options);
    }
    async goBack() {
        return this.browserActions.goBack();
    }
    async goForward() {
        return this.browserActions.goForward();
    }
    async reload() {
        return this.browserActions.reload();
    }
    // ============================================
    // 交互操作（委托给 BrowserActions）
    // ============================================
    async click(params) {
        const result = await this.browserActions.click(params);
        // 点击后可能需要更新元素映射
        // 这里可以根据需要添加自动更新逻辑
        return result;
    }
    async type(params, options = {}) {
        return this.browserActions.type(params, options);
    }
    async pressKey(params) {
        return this.browserActions.pressKey(params);
    }
    async scroll(params) {
        const result = await this.browserActions.scroll(params);
        // 滚动后元素位置可能变化，可以考虑更新元素映射
        return result;
    }
    async hover(params) {
        return this.browserActions.hover(params);
    }
    async drag(params) {
        return this.browserActions.drag(params);
    }
    async setChecked(params) {
        return this.browserActions.setChecked(params);
    }
    async selectOption(params) {
        return this.browserActions.selectOption(params);
    }
    // ============================================
    // 获取信息（委托给 BrowserActions）
    // ============================================
    /**
     * 截图
     * 使用 CDP Page.captureScreenshot，支持窗口最小化/不可见时截图
     */
    async inspect(params = {}, options = {}) {
        return this.browserActions.inspect(params, options);
    }
    async screenshot(params = {}) {
        return this.browserActions.screenshot(params);
    }
    /**
     * 获取 DOM
     * 同时返回 HTML 和结构化数据
     */
    async getDOM(params = {}) {
        return this.browserActions.getDOM(params);
    }
    /**
     * 将 HTML 文件转换为 Markdown
     */
    async htmlToMarkdown(params) {
        return this.browserActions.htmlToMarkdown(params);
    }
    // ============================================
    // 高级操作（委托给 BrowserActions）
    // ============================================
    async waitFor(params) {
        return this.browserActions.waitFor(params);
    }
    async evaluate(params) {
        return this.browserActions.evaluate(params);
    }
    async evaluateInIsolatedWorld(worldId, script) {
        const wc = this.webContents;
        if (!wc)
            return { success: false, result: null, error: 'WebContents not available' };
        try {
            const result = await wc.executeJavaScriptInIsolatedWorld(worldId, [{ code: script }], false);
            return { success: true, result };
        }
        catch (error) {
            return {
                success: false,
                result: null,
                error: error instanceof Error ? error.message : String(error),
            };
        }
    }
    // ============================================
    // 配置方法
    // ============================================
    /**
     * 设置 ElementMap 缓存目录
     * @param dir 缓存目录路径
     */
    async setElementMapCacheDir(dir) {
        try {
            this.browserActions.getElementMapManager().setCacheDir(dir);
            return { success: true };
        }
        catch (error) {
            return {
                success: false,
                error: error instanceof Error ? error.message : 'Failed to set cache dir',
            };
        }
    }
    // ============================================
    // 工具方法
    // ============================================
    sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }
}

// 全局实例
let browserController = null;
/**
 * 获取或创建 BrowserController 实例
 */
export function getBrowserController() {
    if (!browserController) {
        browserController = new BrowserController();
    }
    return browserController;
}
