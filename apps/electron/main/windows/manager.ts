import { flushDockFileQueue } from "../modules/dock";
import { createOnboardingWindow } from "./onboardingWindow";
import { createLoginWindow } from "./loginWindow";
import { createArchonChatWindow } from "./archonChatWindow";
import { destroyWindow } from "./utils";
import { registerGlobalShortcuts, unregisterGlobalShortcuts } from "../ipc/settings.ipc";
import { closeArchonMiniChatWindow } from "./archonMiniChatWindow";
import { closeAllSessionWindows } from "./sessionWindows";
import { logger } from "../utils";
import { setElectronStartupInitialSurface } from "../modules/observability/startup-performance";
import { resolveInitialAuthState } from "./initial-auth";
const ALL_WINDOW_TYPES = ['onboarding', 'login', 'archon'];
class WindowManager {
    constructor() {
        this.currentWindow = null;
        this.currentWindowType = null;
        this.windowsByType = new Map();
        this.windowIdToType = new Map();
        /** 是否正在创建窗口（防止重复调用） */
        this.isCreatingWindow = false;
        /** 是否强制退出（渲染进程确认后设为 true） */
        this.forceQuit = false;
        /** 是否正在退出应用（before-quit 事件设为 true，区分关闭窗口 vs 退出应用） */
        this.appQuitting = false;
        this.windowConfig = {
            archon: {
                create: () => createArchonChatWindow(this.context),
                onEnter: () => {
                    registerGlobalShortcuts();
                },
                onLeave: () => {
                    unregisterGlobalShortcuts();
                    closeArchonMiniChatWindow();
                },
            },
            login: {
                create: () => createLoginWindow(this.context),
                onEnter: () => { },
                onLeave: () => { },
            },
            onboarding: {
                create: () => createOnboardingWindow(this.context),
                onEnter: () => { },
                onLeave: () => { },
            },
        };
        this.context = {
            getWindow: () => this.currentWindow,
            setWindow: (window) => {
                this.currentWindow = window;
            },
            setWindowType: (type) => {
                this.currentWindowType = type;
                if (type && this.currentWindow) {
                    this.registerWindow(type, this.currentWindow);
                }
            },
            isForceQuit: () => this.forceQuit,
            setForceQuit: (value) => {
                this.forceQuit = value;
            },
            isAppQuitting: () => this.appQuitting,
        };
    }
    static getInstance() {
        if (!WindowManager.instance) {
            WindowManager.instance = new WindowManager();
        }
        return WindowManager.instance;
    }
    // ==================== 窗口注册与映射 ====================
    registerWindow(type, window) {
        const oldWindow = this.windowsByType.get(type);
        if (oldWindow && oldWindow !== window) {
            this.windowIdToType.delete(oldWindow.id);
        }
        this.windowsByType.set(type, window);
        this.windowIdToType.set(window.id, type);
        window.once('closed', () => {
            this.unregisterWindow(type, window.id);
        });
        logger.info(`[WindowManager] Registered window: type=${type}, id=${window.id}`);
    }
    unregisterWindow(type, windowId) {
        this.windowsByType.delete(type);
        this.windowIdToType.delete(windowId);
        if (this.currentWindowType === type) {
            this.currentWindow = null;
            this.currentWindowType = null;
        }
        logger.info(`[WindowManager] Unregistered window: type=${type}, id=${windowId}`);
    }
    hasValidWindow(type) {
        const window = this.windowsByType.get(type);
        return !!window && !window.isDestroyed();
    }
    /** 获取当前窗口（如果已销毁则返回 null 并清理） */
    getWindow() {
        if (this.currentWindow?.isDestroyed()) {
            if (this.currentWindowType) {
                this.windowsByType.delete(this.currentWindowType);
            }
            this.currentWindow = null;
            this.currentWindowType = null;
        }
        return this.currentWindow;
    }
    getWindowType() {
        return this.currentWindowType;
    }
    getWindowByType(type) {
        const window = this.windowsByType.get(type);
        if (window && !window.isDestroyed()) {
            return window;
        }
        if (window) {
            this.windowIdToType.delete(window.id);
            this.windowsByType.delete(type);
        }
        return null;
    }
    getTypeByWindowId(windowId) {
        return this.windowIdToType.get(windowId) || null;
    }
    getWindowById(windowId) {
        const type = this.windowIdToType.get(windowId);
        return type ? this.getWindowByType(type) : null;
    }
    destroyWindowByType(type) {
        const window = this.windowsByType.get(type);
        if (window && !window.isDestroyed()) {
            destroyWindow(window);
        }
    }
    destroyWindowsExcept(keepType) {
        for (const type of ALL_WINDOW_TYPES) {
            if (type !== keepType) {
                this.destroyWindowByType(type);
            }
        }
    }
    destroyCurrentWindow() {
        if (this.currentWindow && !this.currentWindow.isDestroyed()) {
            destroyWindow(this.currentWindow);
        }
        this.currentWindow = null;
        this.currentWindowType = null;
    }
    /**
     * 通用窗口切换方法
     * @param targetType 目标窗口类型
     * @param waitEvent 等待的事件（用于延迟销毁旧窗口）
     */
    async switchToWindow(targetType, waitEvent = 'ready-to-show') {
        const targetConfig = this.windowConfig[targetType];
        const sourceConfig = this.currentWindowType ? this.windowConfig[this.currentWindowType] : null;
        // Session windows belong to the signed-in product surface. Leaving it
        // (logout, account switch) must not leave them behind; re-entering archon
        // while already there keeps them open.
        if (targetType !== 'archon')
            closeAllSessionWindows();
        if (this.hasValidWindow(targetType)) {
            logger.info(`[WindowManager] ${targetType} window already exists, focusing`);
            sourceConfig?.onLeave();
            this.focusWindowByType(targetType);
            this.destroyWindowsExcept(targetType);
            targetConfig.onEnter();
            return;
        }
        sourceConfig?.onLeave();
        const oldWindow = this.currentWindow;
        this.currentWindow = null;
        this.currentWindowType = null;
        try {
            await targetConfig.create();
            const newWindow = this.getWindowByType(targetType);
            const destroyOthers = () => this.destroyWindowsExcept(targetType);
            // 等待新窗口准备好后再销毁旧窗口，避免闪烁
            if (newWindow && oldWindow && !oldWindow.isDestroyed()) {
                const handler = () => {
                    // 对于 main/archon 窗口，额外延迟让 React 完成渲染
                    if (targetType === 'archon') {
                        setTimeout(destroyOthers, 300);
                    }
                    else {
                        destroyOthers();
                    }
                };
                if (waitEvent === 'did-finish-load') {
                    newWindow.webContents.once('did-finish-load', handler);
                }
                else {
                    newWindow.once('ready-to-show', handler);
                }
            }
            else {
                destroyOthers();
            }
            targetConfig.onEnter();
            if (targetType === 'archon' && newWindow) {
                flushDockFileQueue(newWindow);
            }
        }
        catch (error) {
            logger.error(`[WindowManager] Failed to create ${targetType} window: ${String(error)}`);
            if (oldWindow && !oldWindow.isDestroyed()) {
                this.currentWindow = oldWindow;
                this.currentWindowType = this.windowIdToType.get(oldWindow.id) || null;
            }
            throw error;
        }
    }
    /** 创建初始窗口（根据引导状态和登录状态决定） */
    async createInitialWindow() {
        if (this.isCreatingWindow) {
            logger.info('[WindowManager] createInitialWindow already in progress, skipping');
            return;
        }
        if (this.currentWindow && !this.currentWindow.isDestroyed()) {
            logger.info('[WindowManager] Window already exists, skipping createInitialWindow');
            return;
        }
        this.isCreatingWindow = true;
        try {
            const initiallyLoggedIn = await resolveInitialAuthState();
            setElectronStartupInitialSurface(initiallyLoggedIn === false ? 'login' : 'app');
            if (initiallyLoggedIn !== false) {
                await this.switchToWindow('archon', 'did-finish-load');
            }
            else {
                await this.switchToWindow('login', 'ready-to-show');
            }
        }
        finally {
            this.isCreatingWindow = false;
        }
    }
    /** 切换到 Archon Chat 窗口（新版默认主窗口） */
    async switchToArchonWindow() {
        await this.switchToWindow('archon', 'did-finish-load');
    }
    /** 切换到登录窗口（登出或 token 过期时调用） */
    async switchToLoginWindow() {
        await this.switchToWindow('login', 'ready-to-show');
    }
    async switchToOnboardingWindow() {
        if (this.hasValidWindow('onboarding')) {
            logger.info('[WindowManager] Onboarding window already exists, focusing');
            this.focusWindowByType('onboarding');
            return;
        }
        closeAllSessionWindows();
        this.destroyCurrentWindow();
        await createOnboardingWindow(this.context);
    }
    focusWindowByType(type) {
        const window = this.getWindowByType(type);
        if (window && !window.isDestroyed()) {
            if (window.isMinimized())
                window.restore();
            window.show();
            window.focus();
            this.currentWindow = window;
            this.currentWindowType = type;
            if (type === 'archon') {
                flushDockFileQueue(window);
            }
        }
    }
    focusWindow() {
        if (this.isWindowValid()) {
            if (this.currentWindow?.isMinimized())
                this.currentWindow?.restore();
            this.currentWindow?.show();
            this.currentWindow?.focus();
        }
    }
    showWindow() {
        if (this.isWindowValid())
            this.currentWindow?.show();
    }
    hideWindow() {
        if (this.isWindowValid())
            this.currentWindow?.hide();
    }
    minimizeWindow() {
        if (this.isWindowValid())
            this.currentWindow?.minimize();
    }
    toggleMaximize() {
        if (this.isWindowValid()) {
            if (this.currentWindow?.isMaximized()) {
                this.currentWindow?.unmaximize();
            }
            else {
                this.currentWindow?.maximize();
            }
        }
    }
    closeWindow() {
        if (this.isWindowValid())
            this.currentWindow?.close();
    }
    isWindowValid() {
        return !!this.currentWindow && !this.currentWindow?.isDestroyed();
    }
    isWindowVisible() {
        if (!this.isWindowValid() || !this.currentWindow)
            return false;
        return this.currentWindow?.isVisible();
    }
    isWindowFocused() {
        if (!this.isWindowValid() || !this.currentWindow)
            return false;
        return this.currentWindow?.isFocused();
    }
    isWindowMaximized() {
        if (!this.isWindowValid() || !this.currentWindow)
            return false;
        return this.currentWindow?.isMaximized();
    }
    isWindowFullScreen() {
        if (!this.isWindowValid() || !this.currentWindow)
            return false;
        return this.currentWindow?.isFullScreen();
    }
    sendToWindow(channel, ...args) {
        if (this.isWindowValid()) {
            this.currentWindow?.webContents.send(channel, ...args);
        }
    }
    getRegisteredWindows() {
        return Array.from(this.windowsByType.entries()).map(([type, window]) => ({
            type,
            id: window.id,
            isDestroyed: window.isDestroyed(),
        }));
    }
    setForceQuit(value) {
        this.forceQuit = value;
    }
    isForceQuit() {
        return this.forceQuit;
    }
    /** 设置应用退出中标志（before-quit 事件调用） */
    setAppQuitting(value) {
        this.appQuitting = value;
    }
    isAppQuitting() {
        return this.appQuitting;
    }
}
WindowManager.instance = null;
export let windowManager = WindowManager.getInstance();
