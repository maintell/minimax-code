import { parseMiniAppPermissionId, parseMiniAppPermissionSubmitRequest, } from '@mavis/shared/miniapp-surface';
import { classifyMiniAppCandidateChange, miniAppBusyReason, } from '../../service/miniapp/index.js';
import { MiniAppAutostartError, } from '../../service/miniapp-autostart/index.js';
import { PluginSystemError, } from '../../service/plugin-system/index.js';
export function createProcessLocalMiniAppApplication(plugins, supervisor, memory, options) {
    if (!supervisor)
        return undefined;
    const { grantWaits, autostart } = options ?? {};
    const applying = new Set();
    const projections = async () => {
        const accepted = new Map(plugins.listAcceptedMiniApps().map((item) => [item.candidate.pluginId, item]));
        return (await plugins.listAvailableMiniAppDefinitions()).map((available) => {
            const pluginId = available.candidate.pluginId;
            return {
                available,
                accepted: accepted.get(pluginId),
                running: plugins.isAcceptedMiniAppRunning(pluginId),
                applying: applying.has(pluginId),
            };
        });
    };
    const requireProjection = async (pluginId) => {
        const projection = (await projections()).find(({ available }) => available.candidate.pluginId === pluginId);
        if (!projection)
            throw applicationError('NOT_FOUND');
        return projection;
    };
    /** Coordinates of the accepting run serving `pluginId`, or undefined when none is. */
    const currentRun = (pluginId, status) => {
        const active = status?.active;
        const credential = supervisor.launchCredential(pluginId);
        if (status?.phase !== 'active' ||
            !active?.origin ||
            !active.processGeneration ||
            active.pluginId !== pluginId ||
            credential?.origin !== active.origin ||
            credential.processGeneration !== active.processGeneration) {
            return undefined;
        }
        return {
            origin: active.origin,
            surfacePath: active.surfacePath,
            runId: active.processGeneration,
            loopbackToken: credential.loopbackToken,
            ...(active.surfaceWindow ? { window: active.surfaceWindow } : {}),
        };
    };
    const launch = (projection, status) => {
        const pluginId = projection.available.candidate.pluginId;
        const run = currentRun(pluginId, status);
        if (!run)
            throw applicationError(status?.failureCode ?? 'RUNTIME_FAILED');
        return {
            miniApp: summary(projection, status, memory?.view().entries.find((entry) => entry.pluginId === pluginId)),
            launch: run,
        };
    };
    const runPluginAction = async (action) => {
        try {
            return await action();
        }
        catch (error) {
            const busyReason = miniAppBusyReason(error);
            if (!busyReason)
                throw error;
            throw Object.assign(applicationError('BUSY', { cause: error }), { busyReason });
        }
    };
    const open = async (pluginId, signal, initiator = 'user') => {
        signal?.throwIfAborted();
        await requireProjection(pluginId);
        if (initiator === 'user')
            memory?.recordAttention(pluginId);
        await runPluginAction(() => plugins.ensureMiniAppStarted({ pluginId, initiator, ...(signal ? { signal } : {}) }));
        signal?.throwIfAborted();
        return launch(await requireProjection(pluginId), supervisor.inspect(pluginId)[0]);
    };
    return {
        list: async () => {
            // Synchronously checks whether the Runtime has a signed-in account, without waiting on any
            // auth barrier; official Mini Apps arriving later wake the runner via `miniapp.launchpad.updated`.
            const autostartPluginIds = await autostart?.listEnabledAvailable();
            const statuses = new Map(supervisor.inspect().map((status) => [status.pluginId, status]));
            const listed = await projections();
            const view = memory?.view();
            const entries = new Map(view?.entries.map((entry) => [entry.pluginId, entry]));
            return {
                miniApps: listed.map((projection) => {
                    const pluginId = projection.available.candidate.pluginId;
                    return summary(projection, statuses.get(pluginId), entries.get(pluginId));
                }),
                ...(view ? { capacity: view.capacity } : {}),
                ...(autostartPluginIds !== undefined ? { autostartPluginIds } : {}),
            };
        },
        open: ({ pluginId, signal, initiator }) => open(pluginId, signal, initiator),
        // Starts only a stopped Mini App with a free slot; never records attention or evicts another.
        openForAutostart: async ({ pluginId, signal }) => {
            signal?.throwIfAborted();
            const current = await requireProjection(pluginId);
            if (current.applying)
                return { skipped: true };
            const started = await runPluginAction(() => plugins.startMiniAppIfIdle({ pluginId, ...(signal ? { signal } : {}) }));
            if (!started)
                return { skipped: true };
            signal?.throwIfAborted();
            return launch(await requireProjection(pluginId), supervisor.inspect(pluginId)[0]);
        },
        stop: async ({ pluginId, signal }) => {
            signal?.throwIfAborted();
            try {
                // Stop the accepted owner even when its package has disappeared from discovery.
                await plugins.stopMiniApp({ pluginId, ...(signal ? { signal } : {}) });
            }
            catch (error) {
                signal?.throwIfAborted();
                if (error instanceof PluginSystemError &&
                    error.code === 'MINIAPP_NOT_ACCEPTED' &&
                    !supervisor.hasRuntimeCustody(pluginId)) {
                    return;
                }
                throw error;
            }
        },
        // Read-only: unlike open, this never calls ensureMiniAppStarted.
        credential: async ({ pluginId, signal }) => {
            signal?.throwIfAborted();
            const run = currentRun(pluginId, supervisor.inspect(pluginId)[0]);
            return run
                ? {
                    credential: {
                        origin: run.origin,
                        runId: run.runId,
                        loopbackToken: run.loopbackToken,
                    },
                }
                : { running: false };
        },
        applyUpdate: async ({ pluginId, signal }) => {
            signal?.throwIfAborted();
            await requireProjection(pluginId);
            if (applying.has(pluginId)) {
                throw Object.assign(applicationError('BUSY'), { busyReason: 'operation_busy' });
            }
            applying.add(pluginId);
            try {
                await runPluginAction(() => plugins.applyUpdate({ pluginId, ...(signal ? { signal } : {}) }));
            }
            finally {
                applying.delete(pluginId);
            }
            // A cancellation that lands after the publication committed cannot undo it; report the
            // run that is now serving so Main re-syncs credentials and reopens the page.
            return launch(await requireProjection(pluginId), supervisor.inspect(pluginId)[0]);
        },
        ...createPermissionMethods(plugins, grantWaits),
        // The switch store answers for any id; only an installed Mini App has a switch to show.
        getAutostart: async ({ pluginId }) => {
            if (!autostart)
                throw applicationError('NOT_FOUND');
            await requireProjection(pluginId);
            return autostart.get(pluginId);
        },
        setAutostart: (input) => {
            if (!autostart)
                return Promise.reject(applicationError('NOT_FOUND'));
            return autostartCall(() => autostart.set(input));
        },
        reportAttention: (snapshot) => {
            memory?.reportSurfaces(snapshot);
            grantWaits?.reportPages(snapshot);
        },
    };
}
function createPermissionMethods(plugins, grantWaits) {
    /** Built after the read or write it follows, so an answer that released a call shows it gone. */
    const permissionList = async (operation) => markRequested(await permissionCall(operation), grantWaits);
    return {
        listPermissions: ({ pluginId }) => permissionList(() => plugins.listMiniAppPermissions(pluginId)),
        setPermission: async ({ pluginId, permission, state, resource }) => {
            const parsed = parseMiniAppPermissionId(permission);
            if (!parsed || !MINIAPP_SETTABLE_STATES.has(state)) {
                throw applicationError('PERMISSION_UNKNOWN');
            }
            if (resource !== undefined && typeof resource !== 'string') {
                throw applicationError('PERMISSION_UNKNOWN');
            }
            return permissionList(() => plugins.setMiniAppPermission({
                pluginId,
                permission: parsed.id,
                state,
                ...(resource === undefined ? {} : { resource }),
            }));
        },
        submitPermissions: async (input) => {
            const parsed = parseMiniAppPermissionSubmitRequest(input);
            if (!parsed)
                throw applicationError('PERMISSION_UNKNOWN');
            return permissionList(() => plugins.submitMiniAppPermissions(parsed));
        },
        subscribePermissions: (listener) => {
            const unsubscribeGrants = plugins.miniAppGrants.subscribe(({ pluginId }) => listener(pluginId === undefined ? {} : { pluginId }));
            const unsubscribeRequested = grantWaits?.subscribeRequested((pluginId) => listener({ pluginId }));
            return () => {
                unsubscribeGrants();
                unsubscribeRequested?.();
            };
        },
    };
}
/**
 * Marks `requested: true` on the items a call of the Mini App is waiting on right now, so the
 * Host asks for exactly those; the waiting area knows, plugin-system does not.
 */
function markRequested(list, pages) {
    const requested = pages?.requested(list.pluginId);
    if (!requested?.size)
        return list;
    return {
        ...list,
        items: list.items.map((item) => requested.has(item.id) ? { ...item, requested: true } : item),
    };
}
const MINIAPP_SETTABLE_STATES = new Set(['ask', 'allow', 'deny']);
/**
 * Maps a switch write for a plugin without an installed Mini App to `NOT_FOUND`, and one past the
 * device limit to `BUSY` / `capacity_busy`.
 */
async function autostartCall(operation) {
    try {
        return await operation();
    }
    catch (error) {
        if (!(error instanceof MiniAppAutostartError))
            throw error;
        if (error.code === 'LIMIT_REACHED') {
            throw Object.assign(applicationError('BUSY', { cause: error }), {
                busyReason: 'capacity_busy',
            });
        }
        throw applicationError('NOT_FOUND', { cause: error });
    }
}
const PERMISSION_ERROR_CODES = {
    MINIAPP_NOT_FOUND: 'NOT_FOUND',
    MINIAPP_PERMISSION_UNKNOWN: 'PERMISSION_UNKNOWN',
};
/** Maps the two caller mistakes to stable codes; any other failure keeps its own identity. */
async function permissionCall(operation) {
    try {
        return await operation();
    }
    catch (error) {
        const code = error instanceof PluginSystemError ? PERMISSION_ERROR_CODES[error.code] : undefined;
        throw code ? applicationError(code, { cause: error }) : error;
    }
}
/** The summary carries handlers only when the serving package declares some. */
function declaredFileHandlersField(projection) {
    const fileHandlers = declaredFileHandlers(projection);
    return fileHandlers?.length ? { fileHandlers } : {};
}
/** `memory` is given only while the backend runs; a stopped Mini App has nothing to protect. */
function summary(projection, status, memory) {
    const { available } = projection;
    const runtimeStatus = mapRuntimeStatus(status?.phase);
    const update = pendingUpdate(projection);
    const surfaceMemory = runtimeStatus === 'running' ? summaryMemory(memory) : undefined;
    return {
        pluginId: available.candidate.pluginId,
        ...(available.widget ? { widget: available.widget } : {}),
        ...(available.displayName ? { displayName: available.displayName } : {}),
        ...(available.description ? { description: available.description } : {}),
        ...(available.iconPath ? { iconUrl: localIconUrl(available.iconPath) } : {}),
        ...declaredFileHandlersField(projection),
        runtime: {
            kind: 'process',
            status: runtimeStatus,
            ...(runtimeStatus === 'failed' && status?.failureCode
                ? { errorCode: status.failureCode }
                : {}),
        },
        ...(update ? { update } : {}),
        ...(surfaceMemory ? { memory: surfaceMemory } : {}),
    };
}
/**
 * A running process serves the accepted package until it restarts, so files route to the pages
 * that process can show; a restart-class update's new handlers apply once it is applied.
 */
function declaredFileHandlers(projection) {
    const declaring = projection.running
        ? (projection.accepted ?? projection.available)
        : projection.available;
    return declaring.fileHandlers;
}
function summaryMemory(memory) {
    if (!memory)
        return undefined;
    return {
        ...(memory.lastAttendedAtMs !== undefined ? { lastAttendedAtMs: memory.lastAttendedAtMs } : {}),
        ...(memory.protection ? { protection: memory.protection } : {}),
    };
}
/** Derived, never stored: a running official package differs from the available one by a restart-class change. */
function pendingUpdate(projection) {
    const { available, accepted, running, applying } = projection;
    if (applying) {
        return { state: 'applying', ...(available.version ? { version: available.version } : {}) };
    }
    if (!running || accepted?.source !== 'official')
        return undefined;
    if (classifyMiniAppCandidateChange(accepted.candidate, available.candidate) !== 'restart') {
        return undefined;
    }
    return {
        state: 'available',
        ...(accepted.version ? { currentVersion: accepted.version } : {}),
        ...(available.version ? { version: available.version } : {}),
    };
}
function localIconUrl(iconPath) {
    return `/mavis/api/file/preview?path=${encodeURIComponent(iconPath)}`;
}
function mapRuntimeStatus(phase) {
    if (phase === 'active')
        return 'running';
    if (phase === 'preparing')
        return 'starting';
    if (phase === 'failed' || phase === 'quarantined')
        return 'failed';
    return 'stopped';
}
function applicationError(code, options) {
    return Object.assign(new Error('Mini App surface action failed', options), { code });
}
//# sourceMappingURL=process-local-miniapp-application.js.map