import { logger } from '@mavis/shared/local-runtime-logging';
export function createSharedClose(state) {
    let closePromise;
    return () => {
        if (!closePromise) {
            // Fence admission before stopping background tasks releases sibling capacity.
            state.ownerRuntime?.services.processLifecycle.beginDrain();
            state.ownerRuntime?.services.stopStartupRecovery(); // no recovery step starts once close begins
            state.v1?.apiHost.beginShutdown();
            closePromise = closeRuntime(state);
        }
        return closePromise;
    };
}
async function closeRuntime({ ownerRuntime, closeV1, agentOwner, agentTelemetry, v1, database, bunnyStore, }) {
    let firstError;
    await stopV1Producers(v1, (error) => {
        firstError ??= error;
    });
    await closeOwnerResources(ownerRuntime?.background, ownerRuntime?.services, 'close', (error) => {
        firstError ??= error;
    });
    try {
        agentTelemetry.close();
    }
    catch (error) {
        firstError ??= error;
    }
    try {
        agentOwner?.close();
    }
    catch (error) {
        firstError ??= error;
    }
    try {
        await closeV1?.();
    }
    catch (error) {
        firstError ??= error;
    }
    closeDatabases(bunnyStore, database, (_cleanupStep, error) => {
        firstError ??= error;
    });
    if (firstError !== undefined)
        throw firstError;
}
/** Closes the Bunny store before the shared database; each failure is reported and the other still closes. */
function closeDatabases(bunnyStore, database, recordError) {
    const clients = [
        ['close_bunny_store', bunnyStore],
        ['close_database', database],
    ];
    for (const [cleanupStep, client] of clients) {
        try {
            client?.close();
        }
        catch (error) {
            recordError(cleanupStep, error);
        }
    }
}
export async function closeOwnerResources(background, services, operation, recordError) {
    const steps = [
        ['stop_background', () => background?.stop()],
        ['close_services', () => services?.close()],
        ['close_background', () => background?.close()],
    ];
    for (const [cleanupStep, step] of steps) {
        try {
            await step();
        }
        catch (err) {
            recordError?.(err);
            try {
                logger.warn({ cleanupStep, err }, `local-runtime-v2 ${operation} failed`);
            }
            catch {
                // Resource cleanup and the original runtime failure remain primary.
            }
        }
    }
}
/**
 * Startup failed after some resources were created: stop and close every one of them, reporting each
 * failure without masking the original startup error. `cleanupFailedV1` is the v1-specific cleanup
 * runtime.ts owns, because Application may not import the HTTP composition root.
 */
export async function cleanupFailedStartup({ ownerRuntime, v1, agentOwner, agentTelemetry, database, bunnyStore }, cleanupFailedV1) {
    await stopV1Producers(v1, (error) => {
        try {
            logger.warn({ cleanupStep: 'stop_v1_producers', err: error }, 'local-runtime-v2 startup cleanup failed');
        }
        catch {
            // Continue cleanup.
        }
    });
    await closeOwnerResources(ownerRuntime?.background, ownerRuntime?.services, 'startup cleanup');
    try {
        agentTelemetry.close();
    }
    catch (error) {
        try {
            logger.warn({ cleanupStep: 'close_agent_telemetry', err: error }, 'local-runtime-v2 startup cleanup failed');
        }
        catch {
            // Continue cleanup.
        }
    }
    try {
        agentOwner?.close();
    }
    catch (error) {
        try {
            logger.warn({ cleanupStep: 'close_agent_owner', err: error }, 'local-runtime-v2 startup cleanup failed');
        }
        catch {
            // Keep running cleanup even when reporting the owner failure fails.
        }
    }
    await cleanupFailedV1((cleanupStep, err) => {
        try {
            logger.warn({ cleanupStep, err }, 'local-runtime-v2 startup cleanup failed');
        }
        catch {
            // Continue cleanup even when reporting itself fails.
        }
    });
    closeDatabases(bunnyStore, database, (cleanupStep, err) => {
        try {
            logger.warn({ cleanupStep, err }, 'local-runtime-v2 startup cleanup failed');
        }
        catch {
            // Continue cleanup.
        }
    });
}
async function stopV1Producers(v1, recordError) {
    const steps = [
        () => v1?.apiHost.cronRuntime.stop(),
        () => v1?.apiHost.shutdownChannelSubsystem(),
    ];
    for (const step of steps) {
        try {
            await step();
        }
        catch (error) {
            recordError(error);
        }
    }
}
//# sourceMappingURL=runtime-resource-teardown.js.map