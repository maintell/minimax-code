let computerUseForegroundOverlayEnabled = true;
const listeners = new Set();
export function isComputerUseForegroundOverlayEnabled() {
    return computerUseForegroundOverlayEnabled;
}
export function setComputerUseForegroundOverlayEnabled(enabled) {
    if (computerUseForegroundOverlayEnabled === enabled)
        return;
    computerUseForegroundOverlayEnabled = enabled;
    for (const listener of listeners) {
        try {
            listener(enabled);
        }
        catch (error) {
            console.warn('[DesktopComputerUseOverlay] Listener failed:', error);
        }
    }
}
export function onComputerUseForegroundOverlayChanged(listener) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
