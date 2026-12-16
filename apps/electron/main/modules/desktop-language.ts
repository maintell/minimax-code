const desktopLanguageCommittedListeners = new Set();
export function onDesktopLanguageCommitted(listener) {
    desktopLanguageCommittedListeners.add(listener);
    return () => {
        desktopLanguageCommittedListeners.delete(listener);
    };
}
export function emitDesktopLanguageCommitted(nextLanguage, previousLanguage) {
    for (const listener of desktopLanguageCommittedListeners) {
        try {
            listener(nextLanguage, previousLanguage);
        }
        catch (error) {
            console.warn('[DesktopLanguage] Commit listener failed:', error);
        }
    }
}
