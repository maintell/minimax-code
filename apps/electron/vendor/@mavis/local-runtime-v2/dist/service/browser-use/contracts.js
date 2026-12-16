export const OFFICIAL_BROWSER_USE_PLUGIN_NAME = 'browser-use';
export function isOfficialBrowserUseHostBinding(pluginName, capability) {
    return (pluginName.trim().normalize('NFKC').toLocaleLowerCase('en-US') ===
        OFFICIAL_BROWSER_USE_PLUGIN_NAME &&
        capability.id === 'browser.use' &&
        capability.version === 1);
}
//# sourceMappingURL=contracts.js.map