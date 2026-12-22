import { onLocalConfigUpdated } from './infra/config/update.js';
import { EventBus } from './infra/event-bus/index.js';
import { startHeapUsageMetrics } from './infra/observability/heap-usage-metrics.js';
import { createForkWorktreeAdapter } from './infra/git/fork-worktree-adapter.js';
import { createRuntimePowerDemand } from './infra/power-demand/index.js';
import { createProcessLocalRuntimeOwnerIdentity, createRuntimeOwnerIdentity, } from './infra/runtime-owner/index.js';
import { Scheduler } from './infra/scheduler/index.js';
import { createStorageSmartCleanupService, createSqliteBackupRetentionPolicy, } from './infra/storage-retention/sqlite-backup-expiry.js';
import { createLogRetentionPolicy, createStorageRetentionRunner, } from './infra/storage-retention/index.js';
export async function createBackgroundRuntime(options) {
    const runtimeOwnerIdentity = options.dataDir
        ? await createRuntimeOwnerIdentity({ dataDir: options.dataDir })
        : createProcessLocalRuntimeOwnerIdentity();
    let scheduler;
    let eventBus;
    let forkWorktree;
    const powerDemand = createRuntimePowerDemand(options.onPowerDemandChanged);
    try {
        scheduler =
            options.enableScheduler === false
                ? undefined
                : new Scheduler({
                    db: options.db,
                    ...(options.metrics ? { metrics: options.metrics } : {}),
                    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
                    ...(options.powerDemandSchedulerHandlerKey
                        ? {
                            activeJobObserver: {
                                handlerKey: options.powerDemandSchedulerHandlerKey,
                                onCountChanged: powerDemand.setActiveScheduledJobCount,
                            },
                        }
                        : {}),
                });
        eventBus = new EventBus();
        forkWorktree = createForkWorktreeAdapter({});
    }
    catch (error) {
        await runtimeOwnerIdentity.close();
        throw error;
    }
    let startPromise;
    let maintenancePromise;
    let stopPromise;
    let closePromise;
    let heapUsageMetrics;
    const maintenanceTasks = [];
    const retention = createRetentionRunner(options);
    const maintenanceStop = new AbortController();
    const close = () => {
        closePromise ??= closeBackgroundInfrastructure();
        return closePromise;
    };
    const stop = () => {
        stopPromise ??= stopBackgroundInfrastructure();
        return stopPromise;
    };
    const start = () => {
        startPromise ??= startInfrastructure();
        return startPromise;
    };
    const registerMaintenance = (name, task) => {
        if (maintenancePromise)
            throw new Error('Background maintenance already started');
        maintenanceTasks.push({ name, run: task });
    };
    const registerRetentionPolicy = (policy) => {
        if (maintenancePromise)
            throw new Error('Background maintenance already started');
        retention.register(policy);
    };
    const startMaintenance = () => {
        maintenancePromise ??= runDeferredMaintenance();
    };
    async function runDeferredMaintenance() {
        const delayed = await deferMaintenance(options.maintenanceDelayMs, maintenanceStop.signal);
        if (delayed && maintenanceStop.signal.aborted)
            return;
        await runMaintenanceTasks();
    }
    async function runMaintenanceTasks() {
        const smartCleanupOff = options.isStorageCleanupEnabled?.() === false;
        const tasks = [...maintenanceTasks];
        if (smartCleanupOff) {
            options.logger?.info({ maintenance: ['storage-retention'] }, 'local-runtime-v2 storage retention skipped: smart cleanup is off');
        }
        else {
            tasks.push({ name: 'storage-retention', run: () => retention.run(maintenanceStop.signal) });
        }
        await Promise.all(tasks.map(async ({ name, run }) => {
            try {
                await run();
            }
            catch (error) {
                options.logger?.warn({ error, maintenance: name }, 'local-runtime-v2 background maintenance failed');
            }
        }));
    }
    async function stopBackgroundInfrastructure() {
        maintenanceStop.abort();
        try {
            heapUsageMetrics?.stop();
            if (scheduler)
                scheduler.stop();
        }
        finally {
            eventBus.close();
            // Retention ends its current batch once aborted; every task logs its own failure.
            await maintenancePromise;
            await retention.drain();
        }
    }
    async function closeBackgroundInfrastructure() {
        let firstError;
        try {
            await stop();
        }
        catch (error) {
            firstError = error;
        }
        try {
            await maintenancePromise;
        }
        catch (error) {
            firstError ??= error;
        }
        try {
            await runtimeOwnerIdentity.close();
        }
        catch (error) {
            firstError ??= error;
        }
        if (firstError !== undefined)
            throw firstError;
    }
    async function startInfrastructure() {
        try {
            if (scheduler) {
                scheduler.start({
                    restorePersistedJobExecution: options.restorePersistedJobExecution !== false,
                });
            }
            if (options.enableHeapUsageMetrics && options.metrics) {
                heapUsageMetrics ??= startHeapUsageMetrics({ metrics: options.metrics });
            }
        }
        catch (error) {
            try {
                await close();
            }
            catch {
                // Startup cleanup is best effort; the Scheduler failure remains primary.
            }
            throw error;
        }
    }
    return {
        clients: {
            ...(scheduler ? { scheduler } : {}),
            eventBus,
            runtimeOwnerIdentity,
            forkWorktree,
            subscribeConfigChanges: onLocalConfigUpdated,
        },
        reportActiveTurnCount: (count) => powerDemand.setActiveTurnCount(count),
        start,
        registerMaintenance,
        registerRetentionPolicy,
        startMaintenance,
        ...dataDirSmartCleanup(options, retention, maintenanceStop.signal),
        stop,
        close,
    };
}
/** "Clean up now" exists only for a Runtime that owns a data directory. */
function dataDirSmartCleanup(options, retention, stopSignal) {
    if (!options.dataDir)
        return {};
    return {
        storageSmartCleanup: {
            ...createStorageSmartCleanupService({
                dataDir: options.dataDir,
                backupToKeep: options.backupToKeep,
                ...(options.logger ? { logger: options.logger } : {}),
            }),
            run: (signal, protectedSessionIds) => retention.run(signal ? AbortSignal.any([stopSignal, signal]) : stopSignal, 'manual', protectedSessionIds),
        },
    };
}
/** The single post-ready retention pass; diagnostic logs are always part of it. */
function createRetentionRunner(options) {
    const retention = createStorageRetentionRunner({
        ...(options.storageCleanupHost ? { hostCleanup: options.storageCleanupHost } : {}),
        ...(options.readStorageRetentionSettings
            ? { readSettings: options.readStorageRetentionSettings }
            : {}),
        ...(options.reclaimDatabaseSpace ? { reclaimSpace: options.reclaimDatabaseSpace } : {}),
        ...(options.metrics ? { metrics: options.metrics } : {}),
        ...(options.logger ? { logger: options.logger } : {}),
        ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    });
    if (options.dataDir) {
        retention.register(createLogRetentionPolicy(options.dataDir));
        retention.register(createSqliteBackupRetentionPolicy({
            dataDir: options.dataDir,
            backupToKeep: options.backupToKeep,
            ...(options.logger ? { logger: options.logger } : {}),
        }));
    }
    return retention;
}
/** Returns true when a positive delay timer was used; false for immediate next-tick scheduling. */
function deferMaintenance(delayMs, signal) {
    const normalizedDelay = typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs > 0
        ? Math.floor(delayMs)
        : 0;
    if (normalizedDelay === 0) {
        return new Promise((resolve) => setImmediate(() => resolve(false)));
    }
    if (signal.aborted)
        return Promise.resolve(true);
    return new Promise((resolve) => {
        const onAbort = () => {
            clearTimeout(timer);
            resolve(true);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve(true);
        }, normalizedDelay);
        timer.unref?.();
        signal.addEventListener('abort', onAbort, { once: true });
    });
}
//# sourceMappingURL=background-runtime.js.map