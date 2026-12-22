import { settleInBackground } from '../../service/plugin-system/index.js';
import { initializeBackgroundTaskService, buildLocalBashAdapter, stopBackgroundLocalBashTask, createChildBashLifecycle, admitBackgroundTask, abortAdmittedBackgroundTask, getActiveBackgroundTaskCount, closeBackgroundTaskAdmission, beginBackgroundTaskShutdown, drainBackgroundTasks, openUserStopWindow, isTaskDeliverySuppressed, attributeTaskRowRound, } from '../../service/background-task/index.js';
import { bindClosedTaskBackgroundRoute, closeLocalBackgroundTaskDelivery, recoverClosedTaskBackgroundDelivery, scheduleLocalBackgroundTaskDelivery, } from './background-task-delivery.js';
import { createUserStopCascade, stopArchivedSessionBackgroundWork, } from './background-task-user-stop-cascade.js';
export function prepareBackgroundTasks(input) {
    let host;
    let admissionClosed = false;
    let abortChild;
    let publish;
    let closedTaskRoute;
    const requireHost = () => {
        if (!host)
            throw new Error('Background task runtime is not bound');
        return host;
    };
    const owner = initializeBackgroundTaskService({
        ...input,
        onChanged: (task) => publish?.(task),
        onTerminal: (task) => {
            const bound = requireHost();
            bound.wakeSessionQueueAfterDependencyRelease(task.ownerSessionId);
            if (task.status === 'lost') {
                settleInBackground(scheduleLostTaskDeliveryIfRequested(owner.service, bound, task.taskId));
            }
        },
        // Subagent task rows are created before their child round is submitted or
        // delivered, so the Goal owner learns the pairing before its first request.
        // The owner binds late, so it is read on every creation.
        onCreated: async (task) => {
            await attributeTaskRowRound(host?.subSessionRoundAttribution, task);
            const parentTurnId = task.metadata?.['parentTurnId'];
            if (typeof parentTurnId !== 'string')
                return;
            const continuedFromTurnId = closedTaskRoute?.continuedFromTurnId?.(task.ownerSessionId, parentTurnId);
            if (continuedFromTurnId) {
                await owner.service.patch(task.taskId, { metadata: { continuedFromTurnId } });
            }
        },
        stopRuntime: async (task, reason) => {
            const setupAborted = abortAdmittedBackgroundTask(requireHost(), task.taskId, reason ?? (task.kind === 'bash' ? 'Background bash stopped' : 'Background task stopped'));
            if (task.kind === 'bash') {
                await stopBackgroundLocalBashTask(task, reason);
                return;
            }
            await stopChildTurn(task, setupAborted, abortChild);
        },
    });
    return {
        ...owner,
        bindTurnAbort(abort) {
            abortChild = abort;
        },
        activeCount() {
            return host ? getActiveBackgroundTaskCount(host) : 0;
        },
        closeAdmission() {
            admissionClosed = true;
            if (host)
                closeBackgroundTaskAdmission(host);
        },
        async close() {
            if (!host)
                return;
            closeLocalBackgroundTaskDelivery(host);
            beginBackgroundTaskShutdown(host);
            await drainBackgroundTasks(host);
        },
        suppressDelivery(taskId, sessionId) {
            const bound = requireHost();
            const window = openUserStopWindow(bound, sessionId, bound.nowMs());
            window.registerTargets([taskId]);
            window.close();
        },
        stopSessionForArchive(sessionId) {
            if (!host)
                return;
            stopArchivedSessionBackgroundWork({ host }, sessionId);
        },
        bindPublisher(writer) {
            publish = writer;
        },
        /** Late results of closed tasks go to the task owner instead of a new round (Bunny 6.1). */
        bindClosedTaskRoute(route) {
            closedTaskRoute = route;
            if (host)
                bindClosedTaskBackgroundRoute(host, route);
        },
        async recoverClosedTaskDelivery(signal) {
            if (host)
                await recoverClosedTaskBackgroundDelivery(host, signal, owner.listRequestedDeliveries);
        },
        createRuntime(boundHost) {
            if (host)
                throw new Error('Background task runtime already bound');
            host = boundHost;
            if (admissionClosed)
                closeBackgroundTaskAdmission(boundHost);
            if (closedTaskRoute)
                bindClosedTaskBackgroundRoute(boundHost, closedTaskRoute);
            return {
                service: owner.service,
                buildBashAdapter: (session, executor) => buildLocalBashAdapter(boundHost, session, executor),
                admit: (abort) => admitBackgroundTask(boundHost, abort),
                scheduleDelivery: (taskId) => scheduleLocalBackgroundTaskDelivery(boundHost, taskId),
                isDeliverySuppressed: (taskId) => isTaskDeliverySuppressed(boundHost, taskId),
                beginShutdown: () => {
                    closeLocalBackgroundTaskDelivery(boundHost);
                    beginBackgroundTaskShutdown(boundHost);
                },
                drain: () => drainBackgroundTasks(boundHost),
                createChildBashLifecycle: (child) => createChildBashLifecycle(owner.service, child),
                createUserStopCascade: (pauseActiveGoal) => createUserStopCascade({ host: boundHost, pauseActiveGoal }),
            };
        },
    };
}
async function stopChildTurn(task, setupAborted, abortChild) {
    const childSessionId = task.metadata?.childSessionId;
    const subTurnId = task.metadata?.subTurnId;
    // Stopped before its child Session exists: the aborted setup was all that ran it.
    if (typeof childSessionId !== 'string' && setupAborted)
        return;
    if (typeof childSessionId !== 'string' || typeof subTurnId !== 'string')
        throw new Error('Background task execution owner is unknown');
    if (!abortChild)
        throw new Error('Background task Turn owner is unavailable');
    const result = await abortChild({
        sessionId: childSessionId,
        reason: 'lifecycle',
        turnId: subTurnId,
    });
    if (result.status === 'abort-timeout' || result.status === 'turn-mismatch')
        throw new Error(`Child task stop incomplete: ${result.status}`);
}
async function scheduleLostTaskDeliveryIfRequested(service, bound, taskId) {
    const full = await service.get(taskId);
    if (full?.metadata?.deliveryRequested === true) {
        scheduleLocalBackgroundTaskDelivery(bound, taskId);
    }
}
//# sourceMappingURL=background-task-composition.js.map