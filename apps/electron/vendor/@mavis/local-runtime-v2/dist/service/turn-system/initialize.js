import { AsyncLocalStorage } from 'node:async_hooks';
import { createExecutionCoordinator, } from './execution/execution.coordinator.js';
import { hasUserQueueInputSince } from './execution/message-query-authorship.js';
import { createSteerSessionService } from './execution/steering/steer-session.service.js';
import { createSideMessageDelivery } from './execution/steering/side-message/delivery.js';
import { createTurnController } from './execution/turn-controller/turn.controller.js';
import { createTurnExecutionService } from './execution/turn-execution.service.js';
import { createSessionOperationGate } from './lifecycle/session-operation-gate.js';
import { createSessionTurnDeletionService } from './lifecycle/session-turn-deletion.js';
import { createTurnReleasedSignal, } from './lifecycle/turn-released-signal.js';
import { createTurnFactProjector } from './persistence/turn-fact-projector.js';
import { createTurnRepository } from './persistence/turn.repository.js';
import { createQueueDispatcher } from './queue.dispatcher.js';
import { createQueuedTurnCompletionRegistry } from './queued-turn-completion.js';
import { createSteeringRequeue, } from './execution/steering/steering-requeue.js';
import { createSteeringTeardownCommit } from './execution/steering/steering-teardown-commit.js';
import { createTurnSubmissionService } from './turn-submission.service.js';
import { createHistoryMutationCapability } from './lifecycle/history-mutation-capability.js';
import { createCoordinatorExtensionSlot } from './lifecycle/coordinator-extension.js';
import { createUserMessageId, SessionMaintenanceService } from '../session-system/index.js';
import { createTurnContinuationService } from './execution/turn-continuation.service.js';
function createTurnInspection(repository, execution, controller, sessions) {
    return {
        backgroundTaskWait: (sessionId) => controller.backgroundTaskWait(sessionId),
        activeTurnId: (sessionId) => execution.activeTurnId(sessionId),
        activeTurnProvenance: (sessionId) => controller.activeTurnProvenance(sessionId),
        hasPendingUserSteering: (sessionId) => controller.hasPendingUserSteering(sessionId),
        hasQueuedUserInputSince: async (sessionId, sinceMs) => hasUserQueueInputSince(await sessions.queue.submission.list(sessionId), sinceMs),
        activeTurn: async (sessionId) => {
            const active = await repository.findActiveTurn(sessionId);
            return active
                ? { ...active, locallyOwned: execution.activeTurnId(sessionId) === active.turnId }
                : undefined;
        },
        latestTurnActivity: (sessionId) => repository.findLatestTurnActivity(sessionId),
        latestExecutionTurn: (sessionId) => repository.findLatestExecutionTurn(sessionId),
        continuedFromTurnId: (sessionId, turnId) => repository.findTurnContinuedFrom(sessionId, turnId),
        previousTurnStartedAt: (sessionId, turnId) => repository.findPreviousTurnStartedAt(sessionId, turnId),
    };
}
function hostPluginHookSessionOwnership(repository) {
    return {
        prepare: (input) => repository.preparePluginHookSessionOwnership(input),
        activate: (input) => repository.activatePluginHookSessionOwnership(input),
    };
}
/** Initializes one production Turn graph over the SessionSystem persistence owner. */
export async function initializeTurnSystem(options) {
    const coordinatorExtension = createCoordinatorExtensionSlot();
    const repository = createRuntimeTurnRepository(options);
    const released = createTurnReleasedSignal();
    const steeringRequeue = createRuntimeSteeringRequeue(options, released);
    const { controller, completions } = createQueuedTurnControl(options, repository, steeringRequeue);
    const prepareQueuedExecution = createQueuedExecutionPreparation(options, completions);
    const operations = createSessionOperationGate();
    // A Session lifecycle fence owns the in-process admission gate, but its archive commit still
    // needs the persistent maintenance lease. Async context makes that re-entry owner-scoped while
    // unrelated Turns and mutations remain blocked.
    const exclusiveSession = new AsyncLocalStorage();
    const maintenance = createOperationGatedMaintenance(repository, operations, released, (sessionId) => exclusiveSession.getStore() === sessionId);
    const sessionEndMaintenance = new SessionMaintenanceService(maintenance);
    const host = await options.createHost({
        coordinatorExtension: coordinatorExtension.read,
        turnControl: controller,
        turnFacts: createTurnFactProjector(repository),
        pluginHookSessionOwnership: hostPluginHookSessionOwnership(repository),
    });
    const queue = options.sessions.queue.createDispatch(repository);
    const subagentSiblingWake = createSubagentSiblingWake(options.subagentConcurrency);
    const onBeginSettlement = beginTurnSettlement(completions, options.onTurnSettling);
    const coordinator = createExecutionCoordinator({
        host,
        repository,
        controller,
        preparation: options.sessions.agentProjection.preparation,
        failures: options.sessions.agentProjection.failures,
        onBeginSettlement,
        released,
        ...(subagentSiblingWake.afterSettlement
            ? { afterSettlement: subagentSiblingWake.afterSettlement }
            : {}),
        ...(options.beforeStart ? { beforeStart: options.beforeStart } : {}),
        // Decision v5: fallen steering commits before the Turn releases Session
        // ownership, so a stop-then-send Turn reads the rows (TS-75).
        steeringTeardown: steeringRequeue,
        ...(options.turnSettlement ? { turnSettlement: options.turnSettlement } : {}),
        wakesQueueWhileWaitingForUser: options.wakesQueueWhileWaitingForUser,
        ...(options.logger ? { logger: options.logger } : {}),
    });
    const execution = createTurnExecutionService({
        repository,
        controller,
        coordinator,
        preparation: options.sessions.agentProjection.preparation,
        failures: options.sessions.agentProjection.failures,
        operations,
        onBeginSettlement,
        onInterruptSendReleased: (sessionId) => released.publish(sessionId),
        sessions: {
            has: (sessionId) => options.sessions.sessions.repository.has(sessionId),
        },
        ...turnExecutionOverrides(options),
    });
    const continuation = createRuntimeTurnContinuation(options, execution);
    const messageDelivery = options.createMessageDelivery({
        execution: { execute: (input) => execution.submit(input) },
    });
    const trustedMessageDelivery = options.createMessageDelivery({
        execution: { execute: (input) => execution.submitTrusted(input) },
    });
    const recovery = createRuntimeRecoveryCoordinator(options, repository, subagentSiblingWake);
    const dispatcher = createQueueDispatcher({
        queue,
        executor: messageDelivery.queue,
        onPreparing: prepareQueuedExecution,
        onExecution: completions.observe,
        isCancellationRequested: (item) => item.requestedTurnId !== undefined &&
            completions.cancellationReason(item.sessionId, item.requestedTurnId) !== undefined,
        ...queueSelectionOverrides(options),
        ...(options.classifyQueuedItem ? { classifyQueuedItem: options.classifyQueuedItem } : {}),
        recoverState: recovery.recoverState,
    });
    subagentSiblingWake.bind(queue, dispatcher, recovery.requestSubagentRetry, recovery.recoverSubagentTaskOwners);
    recovery.bind(dispatcher);
    const unsubscribeQueueFacts = options.sessions.queue.facts.subscribe(completions.handleFacts);
    const unsubscribeSubagentQueueFacts = options.subagentConcurrency
        ? options.sessions.queue.facts.subscribe(subagentSiblingWake.handleFacts)
        : () => undefined;
    const unsubscribeReleased = released.subscribe((sessionId) => dispatcher.dispatch(sessionId));
    const deletion = createSessionTurnDeletionService({
        repository,
        controller,
        dispatcher,
        operations,
        beginProcessDeletion: (sessionId) => options.sessions.sessions.deletion.begin(sessionId),
        completeProcessDeletion: (sessionId) => options.sessions.sessions.deletion.complete(sessionId),
        disposeRuntimeSession: options.disposeRuntimeSession,
    });
    const steer = createSteerSessionService({
        turns: execution,
        activation: messageDelivery.activation,
        receipts: repository,
        ...(options.sessionClio ? { sessionClio: options.sessionClio } : {}),
        ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    });
    const submissionOptions = turnSubmissionOptions(options);
    const createSubmission = (activation) => createTurnSubmissionService({
        activation,
        queue: options.sessions.queue.submission,
        dispatcher,
        completions,
        activeTurnId: (sessionId) => execution.activeTurnId(sessionId),
        ...submissionOptions,
    });
    const submission = createSubmission(messageDelivery.activation);
    const trustedSubmission = createSubmission(trustedMessageDelivery.activation);
    const historyMutation = createHistoryMutationCapability({
        sessions: options.sessions.sessions.historyMutation,
        harnessHistory: options.harnessHistory,
        forkProjections: options.forkProjections,
        rewindProjections: options.rewindProjections,
        activeTurnId: (sessionId) => execution.activeTurnId(sessionId),
        ...(options.onTurnDiffRewindSkipped
            ? { onTurnDiffRewindSkipped: options.onTurnDiffRewindSkipped }
            : {}),
    });
    const turns = createTurnFacade({
        execution,
        completions,
        historyMutation,
        submission,
        dispatcher,
        steer,
        continuation,
        deletion,
        receipts: repository,
        options,
    });
    let readyPromise;
    let closed = false;
    let closePromise;
    return {
        bindCoordinatorExtension: coordinatorExtension.bind,
        turns,
        ...subagentCapabilities(options.subagentConcurrency, recovery),
        sessionLifecycle: {
            runExclusive: async (sessionId, operation) => {
                const lease = operations.tryAcquireExclusive(sessionId);
                if (!lease)
                    throw new Error(`Session lifecycle operation is already active: ${sessionId}`);
                try {
                    return await exclusiveSession.run(sessionId, operation);
                }
                finally {
                    lease.release();
                }
            },
            tryRunExclusive: (sessionId, operation) => sessionEndMaintenance.tryRunExclusive(sessionId, operation),
        },
        pluginHookSessionOwnership: pluginHookSessionOwnership(repository),
        queueSteer: createRuntimeQueueSteer(queue, completions, prepareQueuedExecution),
        inspection: createTurnInspection(repository, execution, controller, options.sessions),
        processLifecycle: createProcessLifecycle(controller),
        maintenance,
        receipts: receiptReader(repository),
        trustedEditSubmission: createTrustedEditSubmission(trustedSubmission),
        ready: () => {
            readyPromise ??= closed ? Promise.resolve() : recovery.recoverPending();
            return readyPromise;
        },
        close: () => {
            if (closePromise)
                return closePromise;
            closed = true;
            unsubscribeReleased();
            unsubscribeQueueFacts();
            unsubscribeSubagentQueueFacts();
            completions.close();
            // Quiesce active Turns within a bounded window so responsive Turns finish
            // appending their in-flight toolResult before steering teardown appends user
            // rows, while hung Turns that ignore abort persist their steering to the
            // queue well within the utility process drain grace window.
            closePromise = settleShutdown([
                recovery.close(),
                dispatcher.close(),
                controller.close(),
                ...(readyPromise ? [readyPromise] : []),
            ], steeringRequeue);
            return closePromise;
        },
    };
}
/** User side messages: steer, else the Queue fallback of the same message. */
function createRuntimeSideMessageDelivery(options, steer, submission, receipts) {
    return createSideMessageDelivery({
        steer,
        submission,
        queue: options.sessions.queue.submission,
        receipts,
        ...(options.sideMessages?.faults ? { faults: options.sideMessages.faults } : {}),
        ...(options.sideMessages?.observe ? { observe: options.sideMessages.observe } : {}),
        ...(options.sideMessages?.undelivered ? { undelivered: options.sideMessages.undelivered } : {}),
        ...(options.sideMessages?.nowMs ? { nowMs: options.sideMessages.nowMs } : {}),
    });
}
/**
 * Prepares a claimed queue item to run as `turnId` and tells the
 * `onQueuedTurnIdentity` owner when that id differs from the ids the item was
 * asked for or tried under before (a redelivery mints a fresh one).
 */
function createQueuedExecutionPreparation(options, completions) {
    return (claim, turnId) => {
        completions.prepareExecution(claim, turnId);
        const previousTurnIds = [
            ...(claim.item.requestedTurnId ? [claim.item.requestedTurnId] : []),
            ...(claim.item.deliveryAttempts ?? []).map((attempt) => attempt.turnId),
        ].filter((previous) => previous !== turnId);
        if (previousTurnIds.length === 0)
            return;
        options.onQueuedTurnIdentity?.({ sessionId: claim.sessionId, turnId, previousTurnIds });
    };
}
function createRuntimeQueueSteer(queue, completions, prepareExecution) {
    return {
        prepareDelivery: (claim, turnId) => {
            prepareExecution(claim, turnId);
            return queue.prepareDelivery({
                sessionId: claim.sessionId,
                claimId: claim.claimId,
                turnId,
            });
        },
        observe: (claim, result) => completions.observe(claim, result),
        claim: ({ sessionId, itemId }) => queue.claimNext({ sessionId, itemId }),
        consume: async (claim, outcome) => {
            await queue.consume({
                sessionId: claim.sessionId,
                claimId: claim.claimId,
                reason: outcome.mode === 'activated' ? 'accepted' : 'injected',
            });
        },
        release: (claim) => queue.release({ sessionId: claim.sessionId, claimId: claim.claimId }),
    };
}
function subagentCapabilities(subagentConcurrency, recovery) {
    return {
        recoverQueuedSubagents: recovery.recoverQueuedSubagents,
        ...(subagentConcurrency
            ? {
                subagentOccupancy: (parentSessionId) => subagentConcurrency.occupancy(parentSessionId),
            }
            : {}),
    };
}
function createSubagentSiblingWake(subagentConcurrency) {
    let wakeQueuedSiblings;
    let recoverQueuedTaskChildren;
    let requestRecovery;
    const afterSettlement = subagentConcurrency
        ? async ({ sessionId }) => {
            await wakeQueuedSiblings?.(sessionId);
        }
        : undefined;
    return {
        ...(afterSettlement ? { afterSettlement } : {}),
        bind: (queue, dispatcher, nextRequestRecovery, nextRecoverTaskOwners) => {
            if (!subagentConcurrency)
                return;
            requestRecovery = nextRequestRecovery;
            wakeQueuedSiblings = (releasedSessionId) => subagentConcurrency.wakeQueuedSiblings({
                releasedSessionId,
                queue,
                dispatch: (sessionId) => dispatcher.dispatch(sessionId),
            });
            recoverQueuedTaskChildren = (signal) => subagentConcurrency.recoverQueuedTaskChildren({
                ...(signal ? { signal } : {}),
                queue,
                dispatch: (sessionId) => dispatcher.dispatch(sessionId),
                recoverTaskOwners: nextRecoverTaskOwners,
            });
        },
        recoverQueuedTaskChildren: async (signal) => (await recoverQueuedTaskChildren?.(signal)) ?? false,
        handleFacts: (facts) => {
            if (facts.some((fact) => fact.kind === 'requeued' &&
                fact.admissionReason === 'policy:subagent:concurrency-limit')) {
                requestRecovery?.();
            }
        },
    };
}
/** Optional Queue-selection policies the product owner may leave unbound. */
function queueSelectionOverrides(options) {
    return {
        ...(options.classifyQueuedItem ? { classifyQueuedItem: options.classifyQueuedItem } : {}),
        ...(options.shouldYieldFifoPosition
            ? { shouldYieldFifoPosition: options.shouldYieldFifoPosition }
            : {}),
    };
}
function pluginHookSessionOwnership(repository) {
    return {
        latest: (sessionId) => repository.findLatestPluginHookSessionOwnership(sessionId),
        tryClaimSessionEnd: (input) => repository.tryClaimPluginHookSessionEnd(input),
        completeSessionEnd: (input) => repository.completePluginHookSessionEnd(input),
    };
}
function turnExecutionOverrides(options) {
    return {
        ...(options.submissionPreparation
            ? { submissionPreparation: options.submissionPreparation }
            : {}),
        ...(options.nowMs ? { nowMs: options.nowMs } : {}),
        ...(options.makeTurnId ? { makeTurnId: options.makeTurnId } : {}),
        ...(options.userStop ? { userStop: options.userStop } : {}),
        ...(options.contextReset ? { contextReset: options.contextReset } : {}),
        ...(options.turnSettlement ? { turnSettlement: options.turnSettlement } : {}),
        ...(options.logger ? { logger: options.logger } : {}),
    };
}
function createRuntimeSteeringRequeue(options, released) {
    const projectDisplay = options.commitSteeringTeardownProjection;
    return createSteeringRequeue({
        queue: options.sessions.queue.submission,
        released,
        ...(projectDisplay
            ? {
                teardown: createSteeringTeardownCommit({
                    projectDisplay,
                    canonicalHistory: options.sessions.canonicalHistory,
                    ...(options.receiverIsCoordinator
                        ? { receiverIsCoordinator: options.receiverIsCoordinator }
                        : {}),
                    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
                    ...(options.logger ? { logger: options.logger } : {}),
                    ...(options.onSteeringTeardownCommitted
                        ? { onMessageDurable: options.onSteeringTeardownCommitted }
                        : {}),
                }),
            }
            : {}),
        ...(options.logger ? { logger: options.logger } : {}),
    });
}
function createRuntimeTurnContinuation(options, execution) {
    return createTurnContinuationService({
        history: options.sessions.canonicalHistory,
        execution,
        harness: options.harnessHistory,
        previousTurn: {
            readTerminal: (sessionId) => options.sessions.sessions.repository.readAgentTurnTerminal(sessionId),
        },
        ...(options.logger ? { logger: options.logger } : {}),
    });
}
function turnSubmissionOptions(options) {
    return {
        ...(options.makeTurnId ? { makeTurnId: options.makeTurnId } : {}),
        ...(options.onQueueWakeFailure ? { onQueueWakeFailure: options.onQueueWakeFailure } : {}),
        ...(options.resolveChannelInputModel
            ? { resolveChannelInputModel: options.resolveChannelInputModel }
            : {}),
        ...(options.queueSubmissionRejections
            ? { queueSubmissionRejections: options.queueSubmissionRejections }
            : {}),
        ...(options.sessionClio ? { sessionClio: options.sessionClio } : {}),
    };
}
function createRuntimeTurnRepository(options) {
    return createTurnRepository({
        db: options.db,
        priorityFence: options.sessions.queue.priorityFence,
        sessionAdmission: options.sessions.sessions.deletion.turnAdmission,
        ...(options.admissionPolicy ? { admissionPolicy: options.admissionPolicy } : {}),
        ...(options.nowMs ? { nowMs: options.nowMs } : {}),
        ...(options.makeLeaseId ? { makeLeaseId: options.makeLeaseId } : {}),
        ...(options.makeDeletionOwnerId ? { makeDeletionOwnerId: options.makeDeletionOwnerId } : {}),
        ...(options.isLeaseOwnerAlive ? { isLeaseOwnerAlive: options.isLeaseOwnerAlive } : {}),
        ...(options.isLeaseOwnerCurrent ? { isLeaseOwnerCurrent: options.isLeaseOwnerCurrent } : {}),
    });
}
function createRuntimeRecoveryCoordinator(options, repository, subagentQueueWake) {
    const pendingDeletionSessionIds = new Set();
    let recoverDispatcher;
    let inFlightRecovery;
    let recoveryTimer;
    let liveSessionsRemain = false;
    let pendingTaskOwners = false;
    let retryDesktopSubagentQueue = false;
    // Queued Task children are dispatched only once startup recovery reached
    // them, or a wake of this process asked for a retry: a reconciliation retry
    // (a failed deletion, live Sessions) must not start them earlier, nor at all
    // under the quarantined startup policy.
    let subagentQueueReleased = false;
    let lastTaskRecoveryState;
    const pendingRecoveredTurnIds = new Set();
    let closed = false;
    const schedule = () => {
        if (closed || recoveryTimer)
            return;
        const delayMs = Math.max(1, Math.floor(options.runtimeRecoveryRetryMs ?? 10_000));
        recoveryTimer = setTimeout(() => void runScheduledRecovery(), delayMs);
        recoveryTimer.unref?.();
    };
    const resumePendingDeletions = async () => {
        for (const sessionId of [...pendingDeletionSessionIds]) {
            if (closed)
                return;
            if (!options.resumeSessionDeletion)
                continue;
            try {
                await options.resumeSessionDeletion(sessionId);
                pendingDeletionSessionIds.delete(sessionId);
            }
            catch (error) {
                options.onRuntimeRecoveryFailure?.({ sessionId, error });
            }
        }
    };
    const reconcileRecoveredTaskTurns = async (force) => {
        if (!force && pendingRecoveredTurnIds.size === 0)
            return;
        pendingTaskOwners = (await options.onRuntimeRecovery?.([...pendingRecoveredTurnIds])) === true;
        pendingRecoveredTurnIds.clear();
    };
    const recoverState = async () => {
        const restarted = await repository.recoverProcessRestart({
            processStartedAtMs: options.processStartedAtMs,
        });
        for (const fact of restarted.terminalFacts)
            pendingRecoveredTurnIds.add(fact.turnId);
        for (const sessionId of restarted.pendingDeletionSessionIds ?? []) {
            pendingDeletionSessionIds.add(sessionId);
        }
        const protectedSessionIds = [...(restarted.liveSessionIds ?? []), ...pendingDeletionSessionIds];
        await options.sessions.sessions.recovery.recoverPreviousProcess({
            processStartedAtMs: options.processStartedAtMs,
            ...(protectedSessionIds.length > 0 ? { protectedSessionIds } : {}),
            ...sessionRecoveryEvidence(restarted.terminalFacts),
        });
        const taskRecoveryState = JSON.stringify([...protectedSessionIds].sort());
        if (taskRecoveryState !== lastTaskRecoveryState || pendingRecoveredTurnIds.size > 0) {
            await reconcileRecoveredTaskTurns(true);
            lastTaskRecoveryState = taskRecoveryState;
        }
        else if (pendingTaskOwners) {
            pendingTaskOwners = (await options.pollRuntimeRecovery?.()) === true;
        }
        liveSessionsRemain = (restarted.liveSessionIds?.length ?? 0) > 0;
    };
    const runRecovery = async () => {
        if (!recoverDispatcher)
            throw new Error('Runtime recovery dispatcher is not bound');
        await recoverDispatcher();
        if (closed)
            return;
        if (subagentQueueReleased) {
            retryDesktopSubagentQueue = false;
            retryDesktopSubagentQueue ||= await subagentQueueWake.recoverQueuedTaskChildren();
        }
        await resumePendingDeletions();
        if (liveSessionsRemain ||
            pendingTaskOwners ||
            pendingDeletionSessionIds.size > 0 ||
            (retryDesktopSubagentQueue && subagentQueueReleased)) {
            schedule();
        }
    };
    const recoverPending = async () => {
        const recovery = runRecovery();
        inFlightRecovery = recovery;
        try {
            await recovery;
        }
        finally {
            inFlightRecovery = undefined;
        }
    };
    const runScheduledRecovery = async () => {
        recoveryTimer = undefined;
        if (closed)
            return;
        try {
            await recoverPending();
        }
        catch (error) {
            options.onRuntimeRecoveryFailure?.({ sessionId: '<runtime>', error });
            schedule();
        }
    };
    const recoverQueuedSubagents = async (signal) => {
        if (closed || signal?.aborted)
            return;
        subagentQueueReleased = true;
        const retry = await subagentQueueWake.recoverQueuedTaskChildren(signal);
        if (closed || signal?.aborted)
            return;
        retryDesktopSubagentQueue = retry;
        if (retryDesktopSubagentQueue)
            schedule();
    };
    const recoverSubagentTaskOwners = async (sessionIds) => {
        if (sessionIds.length === 0)
            return;
        const restarted = await repository.recoverProcessRestart({
            processStartedAtMs: currentRecoveryObservationMs(options),
            sessionIds,
        });
        for (const fact of restarted.terminalFacts)
            pendingRecoveredTurnIds.add(fact.turnId);
        await reconcileRecoveredTaskTurns(false);
    };
    return {
        recoverState,
        recoverPending,
        recoverQueuedSubagents,
        bind: (dispatcher) => {
            recoverDispatcher = () => dispatcher.recoverPending({ processStartedAtMs: options.processStartedAtMs });
        },
        requestSubagentRetry: () => {
            retryDesktopSubagentQueue = true;
            subagentQueueReleased = true;
            schedule();
        },
        recoverSubagentTaskOwners,
        close: async () => {
            closed = true;
            if (recoveryTimer)
                clearTimeout(recoveryTimer);
            recoveryTimer = undefined;
            if (inFlightRecovery)
                await inFlightRecovery;
        },
    };
}
function sessionRecoveryEvidence(terminalFacts) {
    return terminalFacts.length > 0 ? { terminalFacts } : {};
}
function currentRecoveryObservationMs(options) {
    const observedAtMs = options.nowMs?.() ?? Date.now();
    if (!Number.isFinite(observedAtMs)) {
        throw new TypeError('runtime recovery observation time must be finite');
    }
    return Math.max(options.processStartedAtMs, observedAtMs);
}
function createTrustedEditSubmission(trustedSubmission) {
    return {
        submit: async (request) => {
            const messageKey = `edit:${request.operationId}`;
            const userMessageId = createUserMessageId({ sessionId: request.sessionId, messageKey });
            const result = await trustedSubmission.submit({
                sessionId: request.sessionId,
                input: { text: request.content, attachments: request.attachments },
                allowQueue: false,
                provenance: {
                    source: 'conversation-mutation',
                    routingFingerprint: `conversation-edit:${request.operationId}`,
                    sourceContext: { clientRequestId: request.operationId },
                },
                clientRequestId: request.operationId,
                userMessageId,
                delivery: {
                    messageKey,
                    userMessageId,
                    ...(request.displayAttachments ? { displayAttachments: request.displayAttachments } : {}),
                },
            });
            return { ...result, userMessageId };
        },
    };
}
/** Keep pending Queue cancellation and future in-process ownership in one graph. */
function createQueuedTurnControl(options, repository, steeringRequeue) {
    const completions = createQueuedTurnCompletionRegistry();
    const controller = createTurnController({
        renew: repository.renew,
        onBackgroundTaskWaitChanged: options.onBackgroundTaskWaitChanged,
        ...(options.onActiveTurnCountChanged
            ? { onActiveTurnCountChanged: options.onActiveTurnCountChanged }
            : {}),
        onRegister: completions.beginExecution,
        onSteeringAdmitted: options.steeringObserver?.admitted,
        onSteeringDiscarded: (batch) => {
            try {
                options.steeringObserver?.discarded?.(batch);
            }
            catch {
                // Observation never changes where unconsumed steering goes.
            }
            steeringRequeue.discard(batch);
        },
        ...(options.logger ? { logger: options.logger } : {}),
    });
    return { controller, completions };
}
function createTurnFacade(input) {
    const sideMessages = createRuntimeSideMessageDelivery(input.options, input.steer, input.submission, input.receipts);
    return {
        prepareSideChat: (request) => input.historyMutation.prepareSideChat(request),
        fork: (request) => input.historyMutation.fork(request),
        inspectForkBoundary: (request) => input.historyMutation.inspectForkBoundary(request),
        rewind: (request) => input.historyMutation.rewind(request),
        submit: (request) => input.submission.submit(request),
        resumeUserInput: (request) => input.submission.resumeUserInput(request),
        inspectContinuation: (sessionId) => input.continuation.inspect(sessionId),
        continueTurn: (request) => input.continuation.continueTurn(request),
        requestCompaction: (request) => input.execution.requestCompaction(request),
        abort: async (request) => {
            const pending = request.turnId
                ? input.completions.requestCancellation(request.sessionId, request.turnId, request.reason)
                : false;
            if (pending)
                queueMicrotask(() => void wakeCancelledQueue(input.dispatcher, input.options, request.sessionId));
            const result = await abortQueuedExecution(input, request);
            if (pending &&
                request.turnId &&
                input.completions.isPending(request.sessionId, request.turnId) &&
                (result.status === 'not-running' || result.status === 'turn-mismatch')) {
                await request.onAccepted?.();
                return { status: 'aborted', turnId: request.turnId };
            }
            return result;
        },
        steer: (request) => input.steer.steer(request),
        deliverSideMessage: (request, callOptions) => sideMessages.deliver(request, callOptions),
        dispatchSessionQueue: (sessionId) => input.dispatcher.continuePaused(sessionId),
        dispatchQueue: (sessionId) => input.dispatcher.dispatch(sessionId),
        sessionDeletion: (sessionId, cleanup) => input.deletion.run(sessionId, cleanup),
    };
}
/** Retried Queue work keeps the original caller identity while its controller owns a new Turn. */
async function abortQueuedExecution(input, request) {
    const turnId = request.turnId
        ? input.completions.executionTurnId(request.sessionId, request.turnId)
        : undefined;
    const result = await input.execution.abort(turnId ? { ...request, turnId } : request);
    return turnId && request.turnId && 'turnId' in result
        ? { ...result, turnId: request.turnId }
        : result;
}
async function wakeCancelledQueue(dispatcher, options, sessionId) {
    // A cancellation can race the final await of claim release. Request another
    // drain now; the dispatcher's wake counter serializes it after that release.
    try {
        await dispatcher.dispatch(sessionId);
    }
    catch (error) {
        try {
            options.onQueueWakeFailure?.({ sessionId, error });
        }
        catch {
            // Diagnostics cannot turn a handled wake failure into an unhandled rejection.
        }
    }
}
function createOperationGatedMaintenance(repository, operations, released, isExclusiveSessionOwner) {
    const permits = new Map();
    const ownedFencePermit = { release: () => undefined };
    return {
        tryAcquireSessionMaintenance: async (sessionId) => {
            const ownsExclusiveSession = isExclusiveSessionOwner(sessionId);
            const permit = ownsExclusiveSession ? ownedFencePermit : operations.tryEnter(sessionId);
            if (!permit)
                return undefined;
            try {
                const lease = await repository.tryAcquireSessionMaintenance(sessionId);
                if (!lease) {
                    permit.release();
                    return undefined;
                }
                permits.set(maintenanceLeaseKey(lease), permit);
                return lease;
            }
            catch (error) {
                permit.release();
                throw error;
            }
        },
        renewSessionMaintenance: (lease) => repository.renewSessionMaintenance(lease),
        releaseSessionMaintenance: async (lease) => {
            const key = maintenanceLeaseKey(lease);
            const permit = permits.get(key);
            try {
                await repository.releaseSessionMaintenance(lease);
            }
            finally {
                permits.delete(key);
                permit?.release();
            }
            await released.publish(lease.sessionId);
        },
    };
}
function maintenanceLeaseKey(lease) {
    return `${lease.sessionId}\0${lease.leaseId}`;
}
const SHUTDOWN_STEERING_QUIESCE_MS = 1_500;
async function settleShutdown(operations, steeringRequeue) {
    const settledPromise = Promise.allSettled(operations);
    let quiescedInTime = false;
    if (steeringRequeue) {
        let timer;
        try {
            const settledFlag = async () => {
                await settledPromise;
                return true;
            };
            quiescedInTime = await Promise.race([
                settledFlag(),
                new Promise((resolve) => {
                    timer = setTimeout(() => resolve(false), SHUTDOWN_STEERING_QUIESCE_MS);
                    timer.unref?.();
                }),
            ]);
        }
        finally {
            if (timer)
                clearTimeout(timer);
        }
        if (!quiescedInTime) {
            await Promise.allSettled([steeringRequeue.drain({ unreleasedRoute: 'requeue' })]);
        }
    }
    const results = [...(await settledPromise)];
    if (steeringRequeue) {
        results.push(...(await Promise.allSettled([
            steeringRequeue.drain(quiescedInTime ? undefined : { unreleasedRoute: 'requeue' }),
        ])));
    }
    const failure = results.find((result) => result.status === 'rejected');
    if (failure)
        throw failure.reason;
}
function createProcessLifecycle(controller) {
    return {
        counts: () => controller.counts(),
        beginDrain: () => controller.beginDrain(),
        tryBeginDrainIfIdle: () => controller.tryBeginDrainIfIdle(),
    };
}
function receiptReader(repository) {
    return {
        findReceipt: (turnId) => repository.findReceipt(turnId),
        findClientRequestBindings: (input) => repository.findClientRequestBindings(input),
    };
}
const MAX_SETTLED_TURN_KEYS = 1024;
/**
 * Settlement first closes admission cancellation, then releases per-Turn holds
 * (Mini App memory, Workspace prewarm). Guarded so a force-released Turn and a
 * later late-unwinding Host promise cannot fire onTurnSettling twice.
 */
function beginTurnSettlement(completions, onTurnSettling) {
    const settledKeys = new Set();
    return (sessionId, turnId) => {
        const key = `${sessionId}\u0000${turnId}`;
        if (settledKeys.has(key))
            return;
        settledKeys.add(key);
        if (settledKeys.size > MAX_SETTLED_TURN_KEYS) {
            const oldest = settledKeys.values().next().value;
            if (oldest !== undefined)
                settledKeys.delete(oldest);
        }
        completions.beginSettlement(sessionId, turnId);
        try {
            onTurnSettling?.({ sessionId, turnId });
        }
        catch {
            // onTurnSettling is non-throwing by contract; never block settlement.
        }
    };
}
//# sourceMappingURL=initialize.js.map