import { join } from 'node:path';
import { createMiniAppGrantWaits, } from './grant/index.js';
import { createMiniAppHostRequestActivityTracker, createMiniAppMemoryCoordinator, } from './memory/index.js';
import { createMiniAppToolGateway } from './tool-gateway.js';
import { initializeMiniAppSupervisor, } from './initialize.js';
/**
 * Only the Electron Runtime hosts the Mini App Launchpad; `createMiniAppLaunchpadService` and the
 * reconcile bridge must agree. The Mini App runtime itself is gated separately by `resolveRuntimeMiniAppOptions` below.
 */
export function ownsMiniAppLaunchpad(runtimeOwnerKind) {
    return runtimeOwnerKind === 'electron';
}
export function resolveRuntimeMiniAppOptions(input) {
    if (input.runtimeOwnerKind !== undefined && input.runtimeOwnerKind !== 'electron') {
        return undefined;
    }
    if (input.miniApp)
        return input.miniApp;
    return input.runtimeOwnerKind === 'electron' ? {} : undefined;
}
export function createDeferredRuntimeOwnersLifecycle() {
    let lifecycle;
    const requireLifecycle = () => {
        if (!lifecycle)
            throw new Error('Runtime owner lifecycle is not bound');
        return lifecycle;
    };
    return {
        ready: () => requireLifecycle().ready(),
        close: () => requireLifecycle().close(),
        bind(next) {
            if (lifecycle)
                throw new Error('Runtime owner lifecycle is already bound');
            lifecycle = next;
        },
    };
}
/**
 * Lets the Turn lifecycle observer, built before the Launchpad, settle a
 * Session's creation once the Launchpad exists. Like the owner lifecycle
 * above it fails closed: invoking before `bind` throws, and the observer
 * treats that like any other reconcile failure.
 */
export function createMiniAppCreationReconcileBridge() {
    let target;
    return {
        invoke: async (sessionId) => {
            if (!target)
                throw new Error('Mini App creation reconcile is not bound');
            await target(sessionId);
        },
        bind(next) {
            if (target)
                throw new Error('Mini App creation reconcile is already bound');
            target = next;
        },
    };
}
/** Owns optional Supervisor initialization and ordered shutdown at the Host composition boundary. */
export async function composeMiniAppRuntimeCapability(input) {
    let miniApp;
    let miniAppTools;
    let miniAppMemory;
    let miniAppGrantWaits;
    try {
        if (input.options) {
            miniAppGrantWaits = createMiniAppGrantWaits({ grants: input.plugin.miniAppGrants });
            miniAppTools = composeMiniAppToolGateway({
                ...input,
                servingGrant: (pluginId) => miniApp?.servingToolGrant(pluginId),
            });
            // One tracker: the Host connector sessions report into it, the memory manager reads it.
            const activity = createMiniAppHostRequestActivityTracker();
            const supervisor = initializeMiniAppSupervisor({
                ...input.options,
                db: input.db,
                connectorGateway: input.plugin.hostConnectorGateway,
                grants: input.plugin.miniAppGrants,
                grantWaits: miniAppGrantWaits,
                toolGateway: miniAppTools,
                hostRequestActivity: activity,
                ...(input.agentGateway ? { agentGateway: input.agentGateway } : {}),
                ...(input.logger ? { logger: input.logger } : {}),
                verifyCandidate: (candidate) => input.plugin.verifyMiniAppCandidate(candidate),
                materializePackage: (materialization) => input.plugin.materializeMiniAppRuntimePackage(materialization),
                // Plugin-authored context.dataDir is persistent state. Keep the shipped physical root.
                resolvePluginDataDir: (pluginId) => join(input.dataDir, 'v2', 'plugin-data', 'liveboards', encodeURIComponent(pluginId)),
                nowMs: input.nowMs,
            });
            miniApp = supervisor;
            // This-run grants end with the last backend; a replacement generation keeps them.
            supervisor.onRunEnded(({ pluginId }) => input.plugin.miniAppGrants.runEnded(pluginId));
            input.plugin.attachMiniAppPublication({
                supervisor,
                onRuntimeExit: (listener) => supervisor.onRuntimeExit(listener),
            });
            miniAppMemory = composeMiniAppMemory(input, supervisor, activity);
            input.plugin.bindMiniAppMemory(miniAppMemory);
        }
    }
    catch (error) {
        miniAppMemory?.close();
        miniAppGrantWaits?.close();
        await closeAfterInitializationFailure(miniApp, input.closeOwners);
        throw error;
    }
    return {
        services: miniApp
            ? {
                miniApp,
                ...(miniAppTools ? { miniAppTools } : {}),
                ...(miniAppMemory ? { miniAppMemory } : {}),
                ...(miniAppGrantWaits ? { miniAppGrantWaits } : {}),
            }
            : {},
        ready: createCombinedReady(miniApp, input.readyOwners),
        close: createCombinedClose(input.closeOwners, miniApp, miniAppMemory, miniAppGrantWaits),
    };
}
function composeMiniAppMemory(input, supervisor, activity) {
    const { plugin, logger } = input;
    const sleep = input.surface?.sleep;
    return createMiniAppMemoryCoordinator({
        supervisor,
        stopMiniApp: (stop) => plugin.stopMiniApp(stop),
        ...(sleep ? { surface: { sleep } } : {}),
        activity,
        ...(logger ? { logger } : {}),
    });
}
function composeMiniAppToolGateway(input) {
    const { tools, logger } = input;
    return createMiniAppToolGateway({
        connectorGateway: input.plugin.hostConnectorGateway,
        servingGrant: input.servingGrant,
        pluginMcp: input.plugin.miniAppPluginMcp,
        ...(tools?.localMcp ? { localMcp: tools.localMcp } : {}),
        ...(tools?.permissions ? { permissions: tools.permissions } : {}),
        ...(tools?.approvals ? { approvals: tools.approvals } : {}),
        // The same grants the Connector and Agent gateways judge (`tool:call`).
        grants: input.plugin.miniAppGrants,
        audit: {
            // Audit is log-only; a logger without `info` still records it as a warning.
            record: (event) => {
                const write = logger?.info ?? logger?.warn;
                write?.call(logger, { ...event }, 'Mini App tool audit');
            },
        },
    });
}
function createCombinedReady(miniApp, readyOwners) {
    let readyPromise;
    return () => {
        readyPromise ??= readyMiniAppAfterOwners(miniApp, readyOwners);
        return readyPromise;
    };
}
async function readyMiniAppAfterOwners(miniApp, readyOwners) {
    await readyOwners();
    await miniApp?.ready();
}
async function closeAfterInitializationFailure(miniApp, closeOwners) {
    for (const close of [closeOwners, () => miniApp?.close()]) {
        try {
            await close();
        }
        catch {
            // Preserve the initialization error after best-effort cleanup of acquired owners.
        }
    }
}
function createCombinedClose(closeOwners, miniApp, miniAppMemory, miniAppGrantWaits) {
    let closePromise;
    return () => {
        closePromise ??= closeOwnersAndMiniApp(closeOwners, miniApp, miniAppMemory, miniAppGrantWaits);
        return closePromise;
    };
}
async function closeOwnersAndMiniApp(closeOwners, miniApp, miniAppMemory, miniAppGrantWaits) {
    let firstError;
    try {
        // First: no pressure sleep or admission may stop a backend while the owners shut down.
        miniAppMemory?.close();
        // Nobody is asked any more: waiting calls end unanswered instead of holding shutdown.
        miniAppGrantWaits?.close();
    }
    catch (error) {
        firstError = error;
    }
    try {
        await closeOwners();
    }
    catch (error) {
        firstError ??= error;
    }
    try {
        await miniApp?.close();
    }
    catch (error) {
        firstError ??= error;
    }
    if (firstError)
        throw firstError;
}
//# sourceMappingURL=composition.js.map