export function miniAppSendOrigin(pluginId) {
    return { kind: 'miniapp-send', pluginId };
}
/** Lenient on extra fields so a newer writer never makes an older reader drop the label. */
export function isMiniAppSendOrigin(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return false;
    const origin = value;
    return (origin.kind === 'miniapp-send' &&
        typeof origin.pluginId === 'string' &&
        origin.pluginId.length > 0);
}
//# sourceMappingURL=miniapp-send-origin.js.map