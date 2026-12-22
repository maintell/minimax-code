const windowStates = new WeakMap();
function applyVisibility(window, visible) {
    if (window.isDestroyed() || typeof window.setWindowButtonVisibility !== 'function')
        return;
    window.setWindowButtonVisibility(visible);
}
/**
 * Restore macOS traffic lights when a window's renderer is torn down (full navigation
 * or crash recovery dispatched by RendererIncidentController.releaseRendererResources).
 */
export function resetMacWindowButtonVisibility(window) {
    if (process.platform !== 'darwin')
        return;
    const state = windowStates.get(window);
    if (!state || state.desiredVisible)
        return;
    state.desiredVisible = true;
    applyVisibility(window, true);
}
function ensureLifecycleGuards(window) {
    const existing = windowStates.get(window);
    if (existing)
        return existing;
    const state = { desiredVisible: true };
    windowStates.set(window, state);
    // Full main-frame navigation/reload tears down active overlays without running
    // React cleanup, so restore native traffic lights automatically. Crash cleanup
    // is dispatched via RendererIncidentController's releaseRendererResources hook.
    const webContents = window.webContents;
    if (webContents && !webContents.isDestroyed()) {
        webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
            if (isMainFrame && !isInPlace) {
                resetMacWindowButtonVisibility(window);
            }
        });
    }
    // Native macOS full-screen manages window buttons in the auto-hiding menu bar;
    // leave them intact while full-screen and re-sync when leaving full-screen.
    window.on('enter-full-screen', () => {
        if (!state.desiredVisible) {
            applyVisibility(window, true);
        }
    });
    window.on('leave-full-screen', () => {
        applyVisibility(window, state.desiredVisible);
    });
    window.once('closed', () => {
        windowStates.delete(window);
    });
    return state;
}
/**
 * Show or hide macOS native traffic-light window buttons for a BrowserWindow.
 * No-ops on non-macOS platforms and defers hiding while the window is in native
 * full-screen until it leaves full-screen.
 */
export function setMacWindowButtonVisibility(window, visible) {
    if (process.platform !== 'darwin')
        return;
    if (window.isDestroyed() || typeof window.setWindowButtonVisibility !== 'function')
        return;
    const state = ensureLifecycleGuards(window);
    state.desiredVisible = visible;
    if (window.isFullScreen?.()) {
        if (visible)
            applyVisibility(window, true);
        return;
    }
    applyVisibility(window, visible);
}
