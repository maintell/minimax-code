import * as path from "node:path";
import { Menu, BrowserWindow, session, nativeTheme, WebContentsView, screen, ipcMain, app } from "electron";
import { LOCAL_DESKTOP_RUNTIME_ID } from "@mavis/shared/desktop-runtime";
import { IPC_CHANNELS } from "../../../config/constants";
import { LOCALE } from "../../../config/env";
import logger from "../../../utils/logger";
import { getMainWindow } from "../../../windows/mainWindow";
import { isRegisteredMainRenderer } from "../../../windows/desktopRendererWindow";
import { registerTransparentWindow } from "../../../windows/utils";
import { getDesktopConfig } from "../../../ipc/storage.ipc";
import { getDesktopAppearanceState, onDesktopAppearanceCommitted } from "../../desktop-appearance";
import { onDesktopLanguageCommitted } from "../../desktop-language";
import { isUtilityRuntimeReady } from "../../local-runtime/utility";
import { pluginBootLinks } from "../boot-link";
import { pluginDetailsLinks } from "../details-link";
import { readPluginAppearanceReducedMotion } from "../reduced-motion";
import { pluginAppearanceBootOverlaySkipped } from "../startup-fault";
import { BootOverlayController } from "./boot-overlay";
import { attachWindowsBootWindowControls } from "./boot-window-controls";
import { PageBridgeRouter } from "./bridge-router";
import { PAGE_CHANNELS } from "./contract";
import { pageWebPreferences, captureContents } from "./page-contents";
import { resolvePageAppearance } from "./page-appearance";
import { configurePageSession, pageSessionPartition } from "./page-session";
import { petBrowserWindowOptions, PetWindowController } from "./pet-window";
export { shouldCreateBootOverlay } from "./boot-overlay";

const PRELOAD_PATH = path.join(__dirname, 'page-preload.js');
let handle = null;
/** Called by the main window right after it is created (first load only shows anything). */
export function attachPluginBootOverlay(window, kind) {
    try {
        // Test-only control launch (verify G14): the same start without the plugin boot screen.
        if (kind === 'main' && pluginAppearanceBootOverlaySkipped())
            return;
        handle?.boot.attach(window, kind);
    }
    catch (error) {
        logger.warn(`[PluginBoot] attach failed: ${String(error)}`);
    }
}
/** Main's own view of the local runtime start (`waitForLocalRuntime`); no renderer involved. */
export function notifyPluginBootRuntimeResult(healthy) {
    handle?.boot.notifyRuntimeResult(healthy);
}
function focusMainWindow() {
    const window = getMainWindow();
    if (!window || window.isDestroyed())
        return null;
    if (window.isMinimized())
        window.restore();
    window.show();
    window.focus();
    return window;
}
function sendToMainWindow(channel, payload) {
    const window = focusMainWindow();
    if (!window || window.webContents.isDestroyed())
        return false;
    window.webContents.send(channel, payload);
    return true;
}
/** Tells the main window without showing or focusing it; dropped when there is none. */
function notifyMainWindow(channel, payload) {
    const window = getMainWindow();
    if (!window || window.isDestroyed() || window.webContents.isDestroyed())
        return;
    window.webContents.send(channel, payload);
}
const mainWindowPort = {
    focus: () => focusMainWindow() !== null,
    // Same message as a "task finished" notification click: the renderer opens the session.
    openSession: (sessionId) => sendToMainWindow(IPC_CHANNELS.NOTIFICATION_CLICK, {
        action: 'navigate_to_session',
        sessionId,
        source: LOCAL_DESKTOP_RUNTIME_ID,
    }),
    openPluginSettings: (payload) => sendToMainWindow(IPC_CHANNELS.PLUGIN_APPEARANCE_OPEN_SETTINGS, payload),
    fillDraft: (payload) => sendToMainWindow(IPC_CHANNELS.PLUGIN_APPEARANCE_FILL_DRAFT, payload),
    setSessionsWanted: (wanted) => notifyMainWindow(IPC_CHANNELS.PLUGIN_APPEARANCE_PET_SESSIONS_WANTED_CHANGED, wanted),
};
function popupNativeMenu(window, items) {
    return new Promise((resolve) => {
        let selected = null;
        const menu = Menu.buildFromTemplate(items.map((item) => ({
            label: item.label,
            enabled: item.enabled !== false,
            click: () => {
                selected = item.id;
            },
        })));
        menu.popup({
            window: window,
            // Click handlers run before the menu reports closing on every platform.
            callback: () => setTimeout(() => resolve(selected), 0),
        });
    });
}
/**
 * Creates the transparent desktop pet window and registers it so native theme background sync
 * never paints an opaque background over it (Electron drops alpha in `getBackgroundColor()`).
 */
export function createPetBrowserWindow(bounds, preloadPath = PRELOAD_PATH) {
    const window = new BrowserWindow(petBrowserWindowOptions(bounds, preloadPath));
    registerTransparentWindow(window);
    window.setAlwaysOnTop(true, 'floating');
    // macOS: keep the pet out of the Window menu (it never gets its own Dock entry).
    if (process.platform === 'darwin')
        window.excludedFromShownWindowsMenu = true;
    return window;
}
function sender(event) {
    return event.senderFrame && event.senderFrame === event.sender.mainFrame ? event.sender.id : null;
}
/**
 * Page slots of plugin appearance (spec 3–5): boot overlay on the main window's first load and
 * the pet window. Returns a disposer.
 */
export function setupPluginAppearancePages(service) {
    const router = new PageBridgeRouter((message) => logger.warn(message));
    const scopes = { boot: null, pet: null };
    const configured = new Set();
    const getCacheRoot = () => {
        try {
            return service.getCacheRoot();
        }
        catch {
            return null;
        }
    };
    const ensureSession = (slot) => {
        if (configured.has(slot))
            return;
        configurePageSession(session.fromPartition(pageSessionPartition(slot)), {
            getCacheRoot,
            resolveScope: () => scopes[slot],
        });
        configured.add(slot);
    };
    const appearance = () => {
        const state = getDesktopAppearanceState(getDesktopConfig());
        const lockedMode = service.getSnapshotSection(state)?.theme?.lockedMode;
        return resolvePageAppearance({
            state,
            ...(lockedMode ? { lockedMode } : {}),
            systemDark: nativeTheme.shouldUseDarkColors,
            reducedMotion: readPluginAppearanceReducedMotion(),
            language: getDesktopConfig().language ?? LOCALE,
        });
    };
    const timers = {
        setTimeout: (callback, ms) => setTimeout(callback, ms),
        clearTimeout: (timer) => clearTimeout(timer),
        now: () => Date.now(),
    };
    const boot = new BootOverlayController({
        service,
        router,
        createView: () => {
            ensureSession('boot');
            return new WebContentsView({
                webPreferences: pageWebPreferences('boot', PRELOAD_PATH),
            });
        },
        createWindowControls: process.platform === 'win32'
            ? (window, handlers) => attachWindowsBootWindowControls(window, () => new WebContentsView({
                webPreferences: {
                    sandbox: true,
                    contextIsolation: true,
                    nodeIntegration: false,
                    backgroundThrottling: false,
                },
            }), () => {
                const current = appearance();
                return { isDark: current.mode === 'dark', language: current.language };
            }, handlers)
            : undefined,
        setScope: (scope) => {
            scopes.boot = scope;
        },
        appearance,
        capture: (contents) => captureContents(contents),
        ...timers,
        log: (message) => logger.info(message),
    });
    const pet = new PetWindowController({
        service,
        router,
        createWindow: (bounds) => {
            ensureSession('pet');
            return createPetBrowserWindow(bounds, PRELOAD_PATH);
        },
        setScope: (scope) => {
            scopes.pet = scope;
        },
        screen: {
            getAllDisplays: () => screen.getAllDisplays(),
            getPrimaryDisplay: () => screen.getPrimaryDisplay(),
        },
        popupMenu: popupNativeMenu,
        main: mainWindowPort,
        appearance,
        capture: (contents) => captureContents(contents),
        ...timers,
        log: (message) => logger.info(message),
    });
    handle = { boot, pet };
    ipcMain.handle(PAGE_CHANNELS.init, (event) => {
        const id = sender(event);
        return id === null ? null : router.init(id);
    });
    ipcMain.handle(PAGE_CHANNELS.call, (event, method, args, meta) => {
        const id = sender(event);
        if (id === null)
            return { ok: false, code: 'unavailable' };
        const userActivated = !!meta &&
            typeof meta === 'object' &&
            meta.userActivated === true;
        return router.call(id, method, args, { userActivated });
    });
    const onReportSessions = (event, sessions) => {
        if (isRegisteredMainRenderer(event.sender))
            pet.reportSessions(sessions);
    };
    ipcMain.on(IPC_CHANNELS.PLUGIN_APPEARANCE_REPORT_PET_SESSIONS, onReportSessions);
    // A main window that starts or reloads asks once; later changes reach it as events.
    ipcMain.handle(IPC_CHANNELS.PLUGIN_APPEARANCE_PET_SESSIONS_WANTED, (event) => isRegisteredMainRenderer(event.sender) && pet.sessionsWanted);
    let lastAppearance = '';
    const broadcastAppearance = () => {
        let info;
        try {
            info = appearance();
        }
        catch {
            return;
        }
        const serialized = JSON.stringify(info);
        if (serialized === lastAppearance)
            return;
        lastAppearance = serialized;
        boot.sendEvent('appearance', info);
        pet.sendEvent('appearance', info);
    };
    const disposeAppearance = onDesktopAppearanceCommitted(broadcastAppearance);
    const disposeLanguage = onDesktopLanguageCommitted(broadcastAppearance);
    nativeTheme.on('updated', broadcastAppearance);
    // Plugin details deep link (spec 8.2): the pet's way in, once the main interface is up.
    pluginDetailsLinks.setLogger((message) => logger.info(message));
    const disposeDetailsLink = pluginDetailsLinks.connect({
        isMainInterfaceShown: () => service.getLifecycleState().mainRendererFirstRendered,
        onMainInterfaceShown: (listener) => service.onLifecycleChanged(() => listener()),
        main: mainWindowPort,
    });
    // Startup screen deep link (spec 8.2): the converter's way to turn on a plugin's boot page.
    pluginBootLinks.setLogger((message) => logger.info(message));
    const disposeBootLink = pluginBootLinks.connect({
        isRuntimeReady: () => isUtilityRuntimeReady(),
        refresh: () => service.refresh(),
        selectBoot: (ref) => service.select('boot', ref),
    });
    const disposeSlot = service.onPageSlotChanged((slot, page) => {
        if (slot === 'pet')
            pet.sync(page);
    });
    const disposeReset = service.onPetPositionReset(() => pet.resetPosition());
    void app.whenReady().then(() => {
        if (handle?.pet === pet)
            pet.sync(service.peekPageSlot('pet'));
    });
    return () => {
        disposeDetailsLink();
        disposeBootLink();
        disposeSlot();
        disposeReset();
        disposeAppearance();
        disposeLanguage();
        nativeTheme.removeListener('updated', broadcastAppearance);
        ipcMain.removeHandler(PAGE_CHANNELS.init);
        ipcMain.removeHandler(PAGE_CHANNELS.call);
        ipcMain.removeListener(IPC_CHANNELS.PLUGIN_APPEARANCE_REPORT_PET_SESSIONS, onReportSessions);
        ipcMain.removeHandler(IPC_CHANNELS.PLUGIN_APPEARANCE_PET_SESSIONS_WANTED);
        pet.dispose();
        if (handle?.pet === pet)
            handle = null;
    };
}
