import { totalmem } from 'node:os';
import { composeMiniAppRuntimeCapability, deviceMiniAppCapacity, } from '../../service/miniapp/index.js';
import { initializeMiniAppAutostart, } from '../../service/miniapp-autostart/index.js';
import { publishBestEffort } from '../events.js';
import { createMainAgentMiniAppToolCallObserver } from './miniapp-agent-wiring.js';
import { miniAppAccountId } from './miniapp-launchpad-application.js';
import { miniAppToolHostPorts } from './runtime-service-ports.js';
/** The Supervisor and memory manager; main-Agent MCP calls hold their plugin for the turn. */
export async function composeRuntimeMiniApp(input, owners) {
    const composition = await composeMiniAppRuntimeCapability({
        options: owners.options,
        db: input.options.db,
        dataDir: input.options.dataDir,
        nowMs: input.nowMs,
        plugin: owners.plugin,
        agentGateway: owners.agentGateway,
        surface: input.options.compatibility.miniAppSurface,
        tools: miniAppToolHostPorts(input.options.compatibility, owners.mcpRuntime),
        logger: owners.logger,
        readyOwners: input.readyOwners,
        closeOwners: input.closeOwners,
    });
    const memory = composition.services.miniAppMemory;
    if (memory) {
        owners.plugin.observeManagedMiniAppToolCalls(createMainAgentMiniAppToolCallObserver({
            repository: input.sessionSystem.sessions.repository,
            logger: owners.logger,
            memory,
        }));
    }
    return composition;
}
/**
 * The user's start-with-app switches. A switch counts only while its plugin provides a Mini App,
 * and at most as many may be on as the device runs Mini Apps at once. The switched-on list reads
 * as not ready while the Runtime has no signed-in account, without waiting on any barrier.
 * Official Mini Apps can be published after sign-in, so every change of the published Mini App
 * set tells the signed-in account's main window to read the list again
 * (`miniapp.launchpad.updated`); the subscription ends with the Plugin system, which publishes
 * nothing once disposed.
 */
export function composeRuntimeMiniAppAutostart({ options, writeGlobalEvent, }, plugin, miniAppMemory) {
    plugin.subscribeMiniAppCatalogChanges(() => {
        const accountId = miniAppAccountId(options.compatibility.plugin.authContextGetter());
        if (accountId)
            publishBestEffort(writeGlobalEvent, {
                type: 'miniapp.launchpad.updated',
                payload: { accountId },
            });
    });
    return initializeMiniAppAutostart({
        db: options.db,
        ports: {
            listAvailableIds: async () => (await plugin.listAvailableMiniAppDefinitions()).map((definition) => definition.candidate.pluginId),
            capacityLimit: () => miniAppMemory ? miniAppMemory.view().capacity.limit : deviceMiniAppCapacity(totalmem()),
            isAccountReady: () => Boolean(miniAppAccountId(options.compatibility.plugin.authContextGetter())),
        },
    });
}
/** A Launchpad host binds the reconcile bridge to its Launchpad; a host without one has no bridge. */
export function bindMiniAppCreationReconcile(bridge, launchpad) {
    if (!bridge)
        return;
    if (!launchpad)
        throw new Error('Electron Runtime composed without the Mini App Launchpad application');
    bridge.bind((sessionId) => launchpad.reconcileSession(sessionId));
}
/** Best-effort cleanup of a Mini App's quota auto-resume plans on stop, disable or uninstall. */
async function releaseInactiveMiniAppQuotaAutoResume(input, logger, pluginName, reason) {
    try {
        if (reason === 'miniapp-uninstalled') {
            await input.quotaAutoResume?.service.forgetMiniApp(pluginName);
        }
        else {
            await input.quotaAutoResume?.service.forgetMiniApp(pluginName, reason);
        }
    }
    catch (error) {
        logger.warn({ pluginName, reason, error: error instanceof Error ? error.message : String(error) }, 'Mini App release could not stop quota auto-resume');
    }
}
/** Plugin service callbacks that release Mini App state on uninstall, disable and explicit stop. */
export function createMiniAppLifecycleCallbacks(input, logger, getAutostart) {
    return {
        onMiniAppUninstalled: (pluginName) => releaseUninstalledMiniApp(input, logger, pluginName, getAutostart()),
        onMiniAppDisabled: (pluginName) => releaseInactiveMiniAppQuotaAutoResume(input, logger, pluginName, 'miniapp-disabled'),
        onMiniAppStopped: (pluginName) => releaseInactiveMiniAppQuotaAutoResume(input, logger, pluginName, 'miniapp-stopped'),
    };
}
/** The uninstall is already committed: every cleanup runs and logs its own failure. */
async function releaseUninstalledMiniApp(input, logger, pluginName, autostart) {
    await releaseInactiveMiniAppQuotaAutoResume(input, logger, pluginName, 'miniapp-uninstalled');
    try {
        autostart?.forget(pluginName);
    }
    catch (error) {
        logger.warn({ pluginName, error: error instanceof Error ? error.message : String(error) }, 'Mini App uninstall could not clear its start-with-app switch');
    }
}
//# sourceMappingURL=runtime-miniapp-composition.js.map