/**
 * A confirmed uninstall drops the Mini App grants of every account (a reinstall starts afresh)
 * and releases what other owners keep for the Mini App.
 */
export async function releaseMiniAppAfterUninstall(options, input) {
    if (input.action !== 'uninstall' || input.installExists)
        return;
    const remaining = await installedMiniAppSources(options, input.pluginName, input.source);
    if (!(input.source === 'local' ? remaining.local : remaining.official)) {
        try {
            options.system.miniAppPublication.forgetPermissions(input.pluginName, input.source);
        }
        catch (error) {
            options.logger?.warn({
                pluginName: input.pluginName,
                error: error instanceof Error ? error.message : String(error),
            }, 'Mini App uninstall could not forget its permission switches');
        }
    }
    if (remaining.local || remaining.official)
        return;
    try {
        await options.onMiniAppUninstalled?.(input.pluginName);
    }
    catch {
        // The composition root logs the hook's own failures.
    }
}
export async function releaseMiniAppAfterDisable(options, input) {
    if (input.action !== 'disable' || input.enabled || !options.onMiniAppDisabled)
        return;
    try {
        const available = await options.system.miniAppPublication.listAvailableDefinitions();
        if (available.some((entry) => entry.candidate.pluginId === input.pluginName))
            return;
    }
    catch {
        // Fall through to release when definitions cannot be read.
    }
    try {
        await options.onMiniAppDisabled(input.pluginName);
    }
    catch {
        // The composition root logs the hook's own failures.
    }
}
/** Which sources still install a Mini App named `pluginName`; unread sources count as none. */
async function installedMiniAppSources(options, pluginName, source) {
    let local = false;
    try {
        const system = options.system;
        await system.waitUntilReady();
        local = system.currentSnapshot.localPlugins.some((entry) => entry.name === pluginName &&
            entry.unavailableReason !== 'SOURCE_MISSING' &&
            Boolean((entry.authoredPlugin ?? entry.plugin).miniapp));
        const official = (source === 'official' || !local) &&
            (await system.listOfficialPluginStates()).some((entry) => entry.installation.installed &&
                entry.installation.name === pluginName &&
                Boolean(entry.plugin?.miniapp));
        return { local, official };
    }
    catch (error) {
        options.logger?.warn({ pluginName, error: error instanceof Error ? error.message : String(error) }, 'Mini App uninstall could not read the remaining Mini Apps; releasing it');
        return { local, official: false };
    }
}
//# sourceMappingURL=miniapp-release.js.map