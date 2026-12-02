/**
 * Plugin appearance IPC (spec: .harness/docs/specs/plugin-page-slots/spec.md, design §3).
 * Renderer entry: `window.pluginAppearanceAPI` in the main window.
 */
import { protocol, ipcMain, nativeTheme, systemPreferences, BrowserWindow, app } from "electron";
import { IPC_CHANNELS } from "../config/constants";
import { isRegisteredMainRenderer } from "../windows/desktopRendererWindow";
import { getDesktopAppearanceState } from "../modules/desktop-appearance";
import { createPluginAppearanceService } from "../modules/plugin-appearance";
import { setupPluginAppearancePages } from "../modules/plugin-appearance/pages";
import { registerPluginAppearanceDefaultProtocol } from "../modules/plugin-appearance/protocol";
import { forwardWindowVisibility } from "../modules/plugin-appearance/window-visibility";
import { listSystemFonts, UNAVAILABLE_SYSTEM_FONTS } from "../modules/plugin-appearance/system-fonts";
import { getStoredPluginAppearance, setStoredPluginAppearance, getDesktopConfig, setDesktopConfig, broadcastDesktopAppearanceSnapshot, setDesktopAppearancePluginBridge } from "./storage.ipc";
const FORBIDDEN = { ok: false, code: 'forbidden' };
const EMPTY_VIEW = {
    ready: false,
    revision: -1,
    plugins: [],
    selections: {},
};
function fromMainWindow(event) {
    return isRegisteredMainRenderer(event.sender);
}
export function setupPluginAppearanceIPC() {
    const service = createPluginAppearanceService({
        readConfig: getStoredPluginAppearance,
        writeConfig: setStoredPluginAppearance,
        getAppearanceState: () => getDesktopAppearanceState(getDesktopConfig()),
        commitAppearance: (patch) => {
            setDesktopConfig({ appearance: patch });
        },
        broadcastAppearance: () => {
            broadcastDesktopAppearanceSnapshot();
        },
    });
    setDesktopAppearancePluginBridge({
        reconcile: (previous, next) => service.reconcileAppearance(previous, next),
        snapshot: (state) => service.getSnapshotSection(state),
    });
    // Product windows read plugin wallpapers and fonts through this scheme in every build mode.
    const disposeProtocol = registerPluginAppearanceDefaultProtocol(protocol, () => {
        try {
            return service.getCacheRoot();
        }
        catch {
            return null;
        }
    });
    service.start();
    const disposePages = setupPluginAppearancePages(service);
    ipcMain.handle(IPC_CHANNELS.PLUGIN_APPEARANCE_LIST, (event) => fromMainWindow(event) ? service.list() : EMPTY_VIEW);
    ipcMain.handle(IPC_CHANNELS.PLUGIN_APPEARANCE_REFRESH, (event) => fromMainWindow(event) ? service.refresh() : EMPTY_VIEW);
    ipcMain.handle(IPC_CHANNELS.PLUGIN_APPEARANCE_SELECT, (event, kind, ref) => fromMainWindow(event) ? service.select(kind, ref) : FORBIDDEN);
    ipcMain.handle(IPC_CHANNELS.PLUGIN_APPEARANCE_SET_SETTINGS, (event, pluginKey, values) => fromMainWindow(event) ? service.setSettings(pluginKey, values) : FORBIDDEN);
    ipcMain.handle(IPC_CHANNELS.PLUGIN_APPEARANCE_SET_WALLPAPER_ADJUSTMENTS, (event, pluginKey, values) => fromMainWindow(event) ? service.setWallpaperAdjustments(pluginKey, values) : FORBIDDEN);
    // A video wallpaper shows only its poster while the system reduces motion (spec 2.14).
    const onReducedMotionMaybeChanged = () => service.notifyReducedMotionChanged();
    nativeTheme.on('updated', onReducedMotionMaybeChanged);
    const accessibilitySubscription = process.platform === 'darwin'
        ? systemPreferences.subscribeNotification('NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification', onReducedMotionMaybeChanged)
        : null;
    // Minimize and close-to-tray reach the renderer even where page visibility stays "visible".
    const visibilityForwarders = new Map();
    const forwardVisibility = (window) => {
        if (visibilityForwarders.has(window.id))
            return;
        const id = window.id;
        visibilityForwarders.set(id, forwardWindowVisibility(window, IPC_CHANNELS.PLUGIN_APPEARANCE_WINDOW_VISIBILITY, (contents) => isRegisteredMainRenderer(contents)));
        window.once('closed', () => visibilityForwarders.delete(id));
    };
    const onWindowCreated = (_event, window) => forwardVisibility(window);
    BrowserWindow.getAllWindows().forEach(forwardVisibility);
    app.on('browser-window-created', onWindowCreated);
    ipcMain.handle(IPC_CHANNELS.PLUGIN_APPEARANCE_RESET_PET_POSITION, (event) => {
        if (fromMainWindow(event))
            service.resetPetPosition();
    });
    // System fonts for the font menus (spec 2.5b): listed on first request, answered within 3 s.
    ipcMain.handle(IPC_CHANNELS.PLUGIN_APPEARANCE_LIST_SYSTEM_FONTS, (event) => fromMainWindow(event) ? listSystemFonts() : UNAVAILABLE_SYSTEM_FONTS);
    // Plugin fonts drawn in their own glyphs in the font menus (spec 2.5c), copied on request.
    ipcMain.handle(IPC_CHANNELS.PLUGIN_APPEARANCE_LIST_FONT_PREVIEWS, (event) => fromMainWindow(event) ? service.listFontPreviews() : []);
    const onFirstRender = (event) => {
        if (fromMainWindow(event))
            service.notifyFirstRender();
    };
    const onAuthFailed = (event) => {
        if (fromMainWindow(event))
            service.notifyAuthFailed();
    };
    ipcMain.on(IPC_CHANNELS.PLUGIN_APPEARANCE_NOTIFY_FIRST_RENDER, onFirstRender);
    ipcMain.on(IPC_CHANNELS.PLUGIN_APPEARANCE_NOTIFY_AUTH_FAILED, onAuthFailed);
    return () => {
        disposeProtocol();
        disposePages();
        app.removeListener('browser-window-created', onWindowCreated);
        for (const dispose of visibilityForwarders.values())
            dispose();
        visibilityForwarders.clear();
        nativeTheme.removeListener('updated', onReducedMotionMaybeChanged);
        if (accessibilitySubscription !== null) {
            systemPreferences.unsubscribeNotification(accessibilitySubscription);
        }
        service.dispose();
        setDesktopAppearancePluginBridge(null);
        for (const channel of [
            IPC_CHANNELS.PLUGIN_APPEARANCE_LIST,
            IPC_CHANNELS.PLUGIN_APPEARANCE_REFRESH,
            IPC_CHANNELS.PLUGIN_APPEARANCE_SELECT,
            IPC_CHANNELS.PLUGIN_APPEARANCE_SET_SETTINGS,
            IPC_CHANNELS.PLUGIN_APPEARANCE_SET_WALLPAPER_ADJUSTMENTS,
            IPC_CHANNELS.PLUGIN_APPEARANCE_RESET_PET_POSITION,
            IPC_CHANNELS.PLUGIN_APPEARANCE_LIST_SYSTEM_FONTS,
            IPC_CHANNELS.PLUGIN_APPEARANCE_LIST_FONT_PREVIEWS,
        ]) {
            ipcMain.removeHandler(channel);
        }
        ipcMain.removeListener(IPC_CHANNELS.PLUGIN_APPEARANCE_NOTIFY_FIRST_RENDER, onFirstRender);
        ipcMain.removeListener(IPC_CHANNELS.PLUGIN_APPEARANCE_NOTIFY_AUTH_FAILED, onAuthFailed);
    };
}
