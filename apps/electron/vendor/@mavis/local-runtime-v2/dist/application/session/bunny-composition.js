import { isBunnyVerdictGateEnabledInConfig } from '@mavis/config';
import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';
import { assignmentTaskId, createMainSessionIndex, sweepSessionOrphans, } from '../../service/session-system/index.js';
import { assistantReplyProgress, isUserSourcedWakeReason, } from '../../service/turn-system/index.js';
import { bunnyEventTelemetry } from './bunny-event-telemetry.js';
import { composeMainConversations, composeOwnersInbox, composeOwnersOutbox, } from './bunny-event-stores-composition.js';
import { initializeBunny, hasSavedBunnyTaskModel, createBunnyRoundBudgetObserver, recordingBunnyTraceSink, BunnyTelemetry, BunnyTraceStore, bunnyTraceJournalFromEnv, BunnyWorklineService, markBunnyFirstUse, } from '../../service/bunny/index.js';
import { createRuntimeGlobalEventWriter } from '../events.js';
import { initializeAssignments, createAssignmentFacts, ownContextState, ownGoalState, readAssignmentAssets, refuseSend, resolveApprovalProject, spaceContextKey, } from '../../service/assignment/index.js';
import { buildSshBunnyServices, composeExternalAssignmentExecutor, composeRemoteCoordinator, } from './bunny-ssh-composition.js';
import { toAssignmentStateView } from './wire.js';
import { BunnyTurnSilenceObserver } from './bunny-turn-silence.js';
import { createEffectiveTurnSource } from './effective-turn-source.js';
import { bindBunnyArtifactRoles } from './bunny-artifact-roles.js';
import { createBunnyLifecycle } from './bunny-composition-lifecycle.js';
import { scopeCoordinatorTurnObservers, scopeCoordinatorTurnTiming, } from './coordinator-turn-scope.js';
import { bindLateBunnyState, composeBunnyStateDelivery, } from './assignment-snapshot-product.js';
import { closeQuestionsOnDispatchInTx, reopenQuestionsOnFailedDispatch, } from '../../service/working-state/index.js';
import { bindBunnyReplyChannels, bindClosedTaskBackground, composeBunnyFeedback, composeBunnyResetData, } from './bunny-composition-assignments.js';
import { readLocalPermissionMode } from '../../service/permission/index.js';
import { resolvePluginServiceLogger } from './plugin-service-logger.js';
import { spaceTools, wireBunnySpaceEventsAndRefresher, worklineTools, } from './bunny-space-ops-composition.js';
import { createBunnyModelPlans } from './bunny-model-plans.js';
import { bunnyCallerCheck, bunnyRootParticipant } from './bunny-root-participant.js';
import { createBunnySteerTiming } from './bunny-steer-timing.js';
import { bunnyDispatchModelOverride, bunnyTaskModel, withTaskModelCheck, } from './bunny-task-model-selection.js';
import { taskModelTools } from './bunny-task-model-tools.js';
import { assignmentTools, spaceContextTools } from './bunny-assignment-tools.js';
/** Records Bunny's own context.md writes and goal changes in the delivery baseline (spec 9.2). */
function lateAbsorb() {
    let absorb;
    return {
        bind: (value) => {
            absorb = value;
        },
        context: (spaceId, written) => absorb?.(spaceContextKey(spaceId), (delivered) => ownContextState(delivered, written)),
        goal: (spaceId, goal) => absorb?.(spaceContextKey(spaceId), (delivered) => ownGoalState(delivered, goal)),
        drop: (spaceId) => absorb?.(spaceContextKey(spaceId), null),
    };
}
/** Bunny's delta-block delivery, and the rewind that clears its baseline (spec 9.4). */
function composeBunnyState(options, sessionSystem, owners, input) {
    if (!options.bunnyState)
        return undefined;
    const telemetry = options.telemetry;
    const composed = composeBunnyStateDelivery({
        ...input,
        bunnyDb: options.bunnyDb,
        dataDir: options.dataDir,
        sessionSystem,
        inspection: owners.turnSystem.inspection,
        prefixes: options.bunnyState.prefixes,
        ...(options.workingState ? { workingState: options.workingState } : {}),
        ...(options.bunnyState.conversationSearch
            ? { conversationSearch: options.bunnyState.conversationSearch }
            : {}),
        ...(telemetry
            ? {
                trace: telemetry.stateTrace,
                failure: (error) => telemetry.failure({ scope: 'delivery_baseline', error }),
            }
            : {}),
        ...(options.bunnyState.getBunnyContextConfig
            ? { getBunnyContextConfig: options.bunnyState.getBunnyContextConfig }
            : {}),
        ...(options.bunnyState.memoryUnreadable
            ? { memoryUnreadable: options.bunnyState.memoryUnreadable }
            : {}),
        ...(options.bunnyState.emergencyTrace
            ? { emergencyTrace: options.bunnyState.emergencyTrace }
            : {}),
        ...(options.bunnyState.resolveFullLedgerBudgetTokens
            ? { resolveFullLedgerBudgetTokens: options.bunnyState.resolveFullLedgerBudgetTokens }
            : {}),
    });
    const unsubscribe = options.eventBus.subscribe({
        next: (event) => {
            if (event.type !== 'message.rewind')
                return;
            if (options.mayCoordinate?.(event.payload.sessionId) === false)
                return;
            composed.delivery.clear(event.payload.sessionId);
        },
    });
    return { ...composed, unsubscribe };
}
/**
 * Local reconciliation in ready(), before startup recovery resumes any task: each space's
 * meta.json is rewritten from its database row. A failure only defers the repair to the next
 * startup; it never blocks Bunny from starting.
 */
async function reconcileSpaceMirrors(sessionSystem, logger, sessionLinks) {
    try {
        await sessionSystem.artifactCatalog.library.reconcileSpaceMirrors({ sessionLinks });
    }
    catch (error) {
        logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'Space meta.json reconciliation failed; it runs again at the next startup');
    }
}
function sessionOrphanGuard(options) {
    return {
        mainDatabaseSafeMode: options.mainDatabaseSafeMode === true,
        persistedStateRecovered: options.recoverPersistedState !== false,
    };
}
/**
 * Startup backstop for C1: assignment tasks whose Session is gone from the main database are
 * deleted before assignment recovery resumes any of them. A failure is logged and only defers
 * the sweep; reads already filter such tasks out.
 */
async function sweepAssignmentOrphans(options, sessionSystem, logger, signal) {
    if (signal.aborted)
        return;
    try {
        const outcome = await sweepSessionOrphans({
            guard: sessionOrphanGuard(options),
            sessions: createMainSessionIndex(options.db),
            rows: sessionSystem.repositories.assignmentCleanup,
        });
        if (outcome.status === 'skipped')
            logger.info({ reason: outcome.reason }, 'Assignment orphan sweep skipped');
        else if (outcome.deleted > 0)
            logger.info(outcome, 'Removed tasks of deleted Sessions');
    }
    catch (error) {
        logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'Assignment orphan sweep failed; it runs again at the next startup');
    }
}
/** How many recent Turns are remembered; a dispatch runs in the Turn itself. */
const USER_INPUT_TURN_LIMIT = 64;
/**
 * The recent Bunny Turns that took the user's own input, newest last, and what woke each
 * recent Turn, for the trigger of the tasks it dispatches.
 */
export class UserInputTurns {
    turns = new Set();
    wakes = new Map();
    record(turnId) {
        this.turns.delete(turnId);
        this.turns.add(turnId);
        if (this.turns.size > USER_INPUT_TURN_LIMIT) {
            const oldest = this.turns.values().next().value;
            if (oldest !== undefined)
                this.turns.delete(oldest);
        }
    }
    /** A Turn was prepared with these wake reasons. */
    woke(turnId, reasons) {
        this.wakes.delete(turnId);
        this.wakes.set(turnId, dispatchTriggerOf(reasons));
        if (this.wakes.size > USER_INPUT_TURN_LIMIT) {
            const oldest = this.wakes.keys().next().value;
            if (oldest !== undefined)
                this.wakes.delete(oldest);
        }
    }
    /** What woke the Turn that dispatched a task; the user's input counts first. */
    trigger(turnId) {
        if (!turnId)
            return 'unknown';
        if (this.turns.has(turnId))
            return 'user';
        return this.wakes.get(turnId) ?? 'unknown';
    }
}
/**
 * A dispatching Turn's trigger: the user's input, then a task report it followed up on, then a
 * cron run; any other wake reads as other.
 * @internal Exported only for focused tests.
 */
export function dispatchTriggerOf(reasons) {
    if (reasons.some(isUserSourcedWakeReason))
        return 'user';
    if (reasons.includes('task_report'))
        return 'task_report';
    if (reasons.includes('cron'))
        return 'cron';
    return 'other';
}
/**
 * Bunny's Turn state port, also recording each Turn that takes the user's own
 * input: woken by a message or a questionnaire answer, or given a steered
 * user message while it runs.
 */
function recordingUserInputTurns(port, turns) {
    return {
        ...port,
        prepare: (input) => {
            turns.woke(input.turnId, input.wakeReasons);
            if (input.wakeReasons.some(isUserSourcedWakeReason))
                turns.record(input.turnId);
            return port.prepare(input);
        },
        steeredRecallPointers: (input) => {
            turns.record(input.turnId);
            return port.steeredRecallPointers?.(input) ?? '';
        },
    };
}
/**
 * Bunny owners are composed after the Turn System, which reads them per call.
 * Bunny's Turn observers are reached for Bunny's own Sessions only.
 */
export function bindLateBunnyOwners(ownership, timing = {}) {
    let owners;
    const get = () => {
        if (!owners)
            throw new Error('Bunny owners are not bound');
        return owners;
    };
    // A Bunny shadow run (dev/test only) also appends the trace to disk so it outlives the process.
    const traceStore = new BunnyTraceStore(Date.now, bunnyTraceJournalFromEnv());
    const telemetry = new BunnyTelemetry({
        trace: recordingBunnyTraceSink(traceStore, timing.trajectory),
        ...(timing.metrics ? { metrics: timing.metrics } : {}),
        ...(timing.logger ? { logger: timing.logger } : {}),
        taskIdOf: assignmentTaskId,
    });
    const state = bindLateBunnyState({ traceStore, telemetry });
    const userInputTurns = new UserInputTurns();
    const userSteeringListeners = new Set();
    const steeredTurnKeys = new Set();
    const noteUserSteering = (turn) => {
        const key = `${turn.sessionId}\0${turn.turnId}`;
        steeredTurnKeys.delete(key);
        steeredTurnKeys.add(key);
        if (steeredTurnKeys.size > USER_INPUT_TURN_LIMIT) {
            const oldest = steeredTurnKeys.values().next().value;
            if (oldest !== undefined)
                steeredTurnKeys.delete(oldest);
        }
        owners?.assignments.noteUserSteering(turn);
        for (const listener of userSteeringListeners)
            listener(turn);
    };
    const observers = scopeCoordinatorTurnObservers(ownership, {
        silence: new BunnyTurnSilenceObserver({
            turnEnded: state.turnEnded,
            userSteeringConsumed: noteUserSteering,
        }),
        state: state.observer,
    });
    return {
        bind: (value) => {
            owners = value;
            if (value.bunnyState)
                state.bind(value.bunnyState);
        },
        /**
         * Bunny's delta block, frozen prefix and trace (spec 8, 9, 17.1). Its Turn state port also
         * records each Turn that takes the user's own input.
         */
        state: { ...state, port: recordingUserInputTurns(state.port, userInputTurns) },
        userInputTurns,
        /** False for a Session whose Agent does not coordinate, or that does not exist. */
        mayCoordinate: observers.mayCoordinate,
        ports: {
            bunnyPermissionMode: () => get().bunny.permissionMode(),
            resolveAssignmentProject: (caller, toolName, args) => resolveApprovalProject(get().assignments, caller, toolName, args),
            // A Turn can settle before the owners are bound; nothing is published then.
            assignmentTurnSettled: (sessionId, turnId) => owners?.assignments.turnSettled(sessionId, turnId),
            /** A context reset of a main conversation ended and released it (event-driven spec 3.7). */
            bunnyContextResetEnded: (reset) => owners?.contextResetEnded?.(reset),
            bunnyStateObserver: observers.state,
            bunnyTurnSilence: observers.silence,
            /**
             * Bunny's Turn timing: the steering metrics, and the main request that lets the state
             * trace run after it.
             */
            bunnyTurnTiming: scopeCoordinatorTurnTiming(withRequestSent(createBunnySteerTiming(timing), telemetry), observers.mayCoordinate),
            /** The round budget's per-Turn summary: log and trace. */
            bunnyRoundBudgetSummary: createBunnyRoundBudgetObserver(telemetry),
            /**
             * Whether a Turn checks a task report, from the task graph; unbound owners record no review.
             * `bunnyReferencedSessionRead` is not supplied: until its probe is wired every Turn records
             * `unavailable`, never `not_read`.
             */
            bunnyReviewRound: async (turn) => owners?.assignments.reviewRoundCounts(turn.sessionId, turn.turnId),
            externalTaskMarks: (ids) => owners?.externalTasks?.sessionMarks(ids),
            externalAssignmentTasks: {
                hasSync: (sessionId) => owners?.externalTasks?.hasSync(sessionId) === true,
                has: async (sessionId) => (await owners?.externalTasks?.has(sessionId)) === true,
                get: async (sessionId) => owners?.externalTasks?.get(sessionId),
            },
            sshAssignmentGate: {
                isEnabled: async (sessionId) => (await owners?.sshAssignmentGate?.isEnabled(sessionId)) === true,
                listSshProjectsForCaller: async (sessionId) => owners?.sshAssignmentGate?.listSshProjectsForCaller(sessionId),
            },
            bunnySubscribeUserSteering: (listener) => {
                userSteeringListeners.add(listener);
                return () => {
                    userSteeringListeners.delete(listener);
                };
            },
            bunnyHasConsumedUserSteering: (turn) => steeredTurnKeys.has(`${turn.sessionId}\0${turn.turnId}`),
        },
    };
}
/**
 * Bunny's Turn timing port, also telling the state trace when the main request went out:
 * at the Turn's first streamed reply event, which arrives only after the provider took the
 * request. A prepared request may still wait for model access and credentials, so the trace is
 * never built before the request is on its way. Only a Turn whose trace still waits reads the
 * event, so a streaming Turn parses nothing more after its first reply event.
 * @internal Exported only for focused tests.
 */
export function withRequestSent(timing, telemetry) {
    if (!telemetry)
        return timing;
    return {
        hostStarted: (turn) => timing.hostStarted(turn),
        mainRequestPrepared: (turn) => timing.mainRequestPrepared(turn),
        steeringPreemption: (turn, result) => timing.steeringPreemption?.(turn, result),
        steeringAdmitted: (input) => timing.steeringAdmitted?.(input),
        steeringConsumed: (input) => timing.steeringConsumed?.(input),
        steeringDiscarded: (input) => timing.steeringDiscarded?.(input),
        observeRuntimeEvent: (input) => {
            const turn = { sessionId: input.context.sessionId, turnId: input.context.turnId };
            if (telemetry.awaitsRequest(turn) && assistantReplyProgress(input.event))
                telemetry.requestSent(turn);
            return timing.observeRuntimeEvent?.(input);
        },
    };
}
function readBunnyVerdictGate(config) {
    return isBunnyVerdictGateEnabledInConfig(config);
}
function assignmentComputerUseGrants(options) {
    if (!options.computerUseGrants)
        return {};
    const verify = options.verifyCoordinatorChannelCreator;
    const sender = verify ? { verifyChannelSender: verify } : {};
    return { computerUseGrants: { ...options.computerUseGrants, ...sender } };
}
/** Bunny's assignment tools (worklines, spaces, task model, ledger, dispatch), refused to others. */
function bindBunnyAssignmentTools(input) {
    const { options, sessionSystem, owners, bunny, worklines, assignments, assignmentExecutor, peerRegistry, absorbed, logger, nowMs, } = input;
    const requireBunnyCaller = bunnyCallerCheck(sessionSystem);
    options.compatibility.bindAssignmentTools?.({
        ...worklineTools(worklines, requireBunnyCaller, absorbed),
        ...spaceTools(sessionSystem, worklines, assignments.service, requireBunnyCaller),
        ...taskModelTools({
            bunny,
            ...(owners.listModels ? { listModels: owners.listModels } : {}),
            ...(owners.modelConfig ? { modelConfig: owners.modelConfig } : {}),
            ...(peerRegistry ? { peerRegistry } : {}),
            requireCaller: requireBunnyCaller,
            logger,
        }),
        ...spaceContextTools({
            written: absorbed.context,
            worklines,
            assignments: assignments.service,
            requireCaller: requireBunnyCaller,
            logger,
        }),
        ...assignmentTools(assignments.service, {
            dispatched: ({ callerSessionId }) => {
                try {
                    markBunnyFirstUse(options.bunnyDb, 'dispatch', nowMs());
                }
                catch (error) {
                    options.telemetry?.failure({ scope: 'first_use', error, sessionId: callerSessionId });
                }
            },
            called: (action, reason) => options.telemetry?.assignmentCalled(action, reason),
            triggerOf: (turnId) => options.userInputTurns?.trigger?.(turnId) ?? 'unknown',
            summarized: ({ callerSessionId }) => {
                try {
                    markBunnyFirstUse(options.bunnyDb, 'report', nowMs());
                }
                catch (error) {
                    options.telemetry?.failure({ scope: 'first_use', error, sessionId: callerSessionId });
                }
            },
        }),
        isBunnyTask: (sessionId) => sessionSystem.repositories.assignmentTasks.assignerOf(sessionId) === BUNNY_AGENT_NAME ||
            assignmentExecutor?.tasks.hasSync(sessionId) === true,
        confirmBunnyTask: (sessionId) => sessionSystem.repositories.assignmentTasks.storedAssignerOf(sessionId) === BUNNY_AGENT_NAME ||
            assignmentExecutor?.tasks.hasSync(sessionId) === true,
        isDeletedBunnyTask: (sessionId) => worklines.isDeletedSpaceTask(sessionId),
        refuseTaskSend: async (sessionId) => refuseSend(await sessionSystem.repositories.assignmentTasks.get(sessionId)),
        screenTaskMessages: assignments.screenTaskMessages,
        isRemoteTask: async (sessionId) => {
            const task = await sessionSystem.repositories.assignmentTasks.get(sessionId);
            return Boolean(task?.executorRuntimeId && task.executorRuntimeId !== 'local');
        },
        sendRemoteAssignment: async (req, signal) => {
            const sent = await assignments.service.sendRemote({
                callerSessionId: req.callerSessionId ?? '',
                sessionId: req.sessionId,
                content: req.content,
                delivery: req.forceQueue === true ? 'queue' : 'steer',
                signal,
                idempotencyKey: req.callerTurnId
                    ? `${req.callerTurnId}:${req.sessionId}:${String(nowMs())}`
                    : `send:${req.sessionId}:${String(nowMs())}`,
                ...(req.reason ? { reason: req.reason } : {}),
                ...(req.callerTurnId ? { callerTurnId: req.callerTurnId } : {}),
                computerUse: req.computerUse,
                ...(req.originChannel ? { originChannel: req.originChannel } : {}),
                ...(req.attachments?.length ? { attachmentPaths: req.attachments.map(String) } : {}),
            });
            return {
                sessionId: req.sessionId,
                status: sent.mode === 'queued' ? 'queued' : 'started',
                ...(sent.turnId ? { turnId: sent.turnId } : {}),
                title: sent.title,
                reportBack: true,
            };
        },
    });
}
/**
 * Bunny's main conversation. One without a model of its own, fresh or created by initialization,
 * gets Apollo's `agent_config.bunny.default_model` when it sent a usable one, else the Runtime
 * default, at Bunny's default effort, before Bunny uses it (requirement 5.1); a restored backup
 * keeps the model it had.
 *
 * None of that is materialized here. `getRootSessionByAgent` reads through the Root application,
 * whose single participant carries the default for every Root it hands out — the ones `replaceRoot`
 * and `adoptRoot` adopt, and the ones a read has the invariant service repair or create, including
 * a Root a product reads through the shared application without ever passing through this port.
 * See {@link bunnyRootParticipant}.
 */
function bunnyRoots(sessionSystem, owners) {
    return {
        hasRoot: async (name) => (await sessionSystem.repositories.sessions.list({
            agentName: name,
            runtime: 'pi-agent',
            sessionType: 'root',
            includeSessionKinds: ['conversation'],
            archived: false,
            includeHidden: true,
        })).length > 0,
        getRootSessionByAgent: (name) => owners.applications.session.root.getRootSessionByAgent(name),
        replaceRoot: async (name) => {
            const next = await sessionSystem.sessions.records.createRootSession({ agentName: name });
            return owners.applications.session.root.replaceRootSessionByAgent(name, next.sessionId, {
                inheritModelPlan: false,
            });
        },
        adoptRoot: (name, sessionId) => owners.applications.session.root.replaceRootSessionByAgent(name, sessionId, {
            inheritModelPlan: false,
        }),
    };
}
function composeBunnyService(options, sessionSystem, owners, { publish, stopRemoteTasks, }) {
    const logger = resolvePluginServiceLogger(options.logger);
    const taskModelCheck = withTaskModelCheck(owners, logger);
    const roots = bunnyRoots(sessionSystem, owners);
    return initializeBunny({
        bunnyDb: options.bunnyDb,
        dataDir: options.dataDir,
        globalPermissionMode: () => owners.modelConfig
            ? readLocalPermissionMode(owners.modelConfig()?.permissionMode)
            : undefined,
        ...(options.accountOnHold ? { accountOnHold: options.accountOnHold } : {}),
        agents: {
            requireBuiltin: async (name) => {
                const agent = await options.agentService.getPersistedOwner(name);
                if (agent?.creationSource !== 'builtin')
                    throw new Error('Bunny requires its built-in Agent; remove the conflicting custom Agent first.');
            },
        },
        roots,
        modelPlans: createBunnyModelPlans({
            config: () => owners.modelConfig?.(),
            policy: () => options.getBunnyModelDefaults?.(),
            activeRoot: async () => {
                if (!(await roots.hasRoot(BUNNY_AGENT_NAME)))
                    return undefined;
                const root = await roots.getRootSessionByAgent(BUNNY_AGENT_NAME);
                return sessionSystem.sessions.records.requireSession(root.sessionId);
            },
            records: sessionSystem.sessions.records,
            validate: taskModelCheck.validateTaskModel,
            publish,
        }),
        withMemoryLock: options.withMemoryLock,
        resetData: { ...composeBunnyResetData(options, sessionSystem, owners), stopRemoteTasks },
        logger,
        ...taskModelCheck,
    });
}
function assignmentQuestionHooks(options) {
    return {
        reviewCloseQuestionsNote: async (note) => {
            await options.workingState?.reviewDispatchCloseNote(note);
        },
        closeQuestionsInTx: (tx, { questionIds, closeNote, nowMs: closedAtMs }) => closeQuestionsOnDispatchInTx(tx, {
            questionIds,
            closeNote,
            nowMs: closedAtMs,
        }),
        reopenQuestionsOnFailedCreate: ({ questionIds, expectedCloseNote, closedAtMs }) => {
            reopenQuestionsOnFailedDispatch(options.bunnyDb, {
                questionIds,
                expectedCloseNote,
                closedAtMs,
            });
        },
    };
}
function composeBunnyAssignmentOwners(options, sessionSystem, owners, context) {
    const { bunny, worklines, logger, nowMs, publish, remoteModelDefaults } = context;
    const sharedFacts = createAssignmentFacts({
        sessions: sessionSystem,
        inspection: owners.turnSystem.inspection,
        permissions: options.compatibility.peripherals.permissions,
        questionnaires: options.compatibility.peripherals.questionnaires,
        ...(options.backgroundTasks ? { backgroundTasks: options.backgroundTasks } : {}),
    });
    const sharedAssets = async (sessionId, turnId) => readAssignmentAssets(options.db, sessionId, turnId);
    const sharedTaskAgent = async (named) => {
        const requested = named?.trim() || options.agentService.defaultExecutionAgentName;
        const primary = await options.agentService.resolvePrimaryExecutionIdentity(requested);
        return primary?.executionOwnerName ?? requested;
    };
    const assignmentExecutor = composeExternalAssignmentExecutor({
        runtimeOwnerKind: options.runtimeOwnerKind,
        bunnyDb: options.bunnyDb,
        bunnyStore: options.bunnyStore,
        sessionSystem,
        conversation: owners.rawRuntimeConversation ?? owners.runtimeConversation,
        eventBus: options.eventBus,
        facts: sharedFacts,
        assets: sharedAssets,
        taskAgent: sharedTaskAgent,
        taskModelCheck: owners.taskModelCheck,
        listAvailableSkills: options.listAvailableSkills,
        logger,
        nowMs,
    });
    let assignmentRoutes;
    const questions = assignmentQuestionHooks(options);
    const { peerRegistry, remoteCoordinator, facts: routedFacts, assets: routedAssets, } = composeRemoteCoordinator({
        peerRuntimeHost: options.peerRuntimeHost,
        questions,
        permission: {
            bunnyMode: () => bunny.permissionMode(),
            globalMode: () => {
                const config = owners.modelConfig?.();
                if (!config)
                    return 'default';
                return config.permissionMode === undefined
                    ? readLocalPermissionMode(undefined)
                    : config.permissionMode;
            },
        },
        bunnyDb: options.bunnyDb,
        sessionSystem,
        worklines,
        agentService: options.agentService,
        localFacts: sharedFacts,
        localAssets: sharedAssets,
        logger,
        nowMs,
        onRemoteReport: async (signal) => {
            await assignmentRoutes?.ingestRemote(signal);
        },
        onTaskChanged: (sessionId) => {
            assignmentRoutes?.mark(sessionId);
        },
        onRemoteSlotReleased: async (sessionId, state) => {
            await assignmentRoutes?.remoteSlotReleased(sessionId, state);
        },
        onRemoteTurnStarted: async (sessionId, startedAtMs, turnId) => {
            await assignmentRoutes?.remoteTurnStarted(sessionId, startedAtMs, turnId);
        },
        onClosedBackgroundTasks: async (sessionId, tasks) => {
            const delivery = await assignmentRoutes?.closedTaskBackground.deliver(sessionId, tasks.map(({ endedAt: _remoteClock, ...task }) => task));
            if (!delivery || delivery === 'busy' || delivery === 'deferred') {
                throw new Error('SSH background result delivery will be retried');
            }
        },
    });
    const telemetry = options.telemetry && bunnyEventTelemetry(options.telemetry, nowMs);
    const mainConversations = composeMainConversations(options, sessionSystem);
    const stores = { nowMs, logger, telemetry, mainConversations };
    const inbox = composeOwnersInbox(options, owners, sessionSystem, stores);
    const outbox = composeOwnersOutbox(options, owners, sessionSystem, stores);
    // One resolver for every Bunny surface that has to know which chat a Turn answers
    // in: a resumed Turn writes no user row, so the durable source alone cannot say.
    const turnSource = createEffectiveTurnSource(owners.turnSystem.inspection, sessionSystem.repositories.messages);
    const assignments = initializeAssignments({
        sessions: sessionSystem.repositories.sessions,
        tasks: sessionSystem.repositories.assignmentTasks,
        externalTasks: assignmentExecutor?.tasks,
        remote: remoteCoordinator,
        coordinators: sessionSystem.coordinatorOwnership.roster,
        projects: sessionSystem.repositories.projects,
        records: sessionSystem.sessions.records,
        taskModel: bunnyTaskModel(bunny, owners, logger, remoteModelDefaults),
        resolveToolModel: bunnyDispatchModelOverride({
            taskModel: bunnyTaskModel(bunny, owners, logger, remoteModelDefaults),
            ...(owners.listModels ? { listModels: owners.listModels } : {}),
            ...(owners.modelConfig ? { modelConfig: owners.modelConfig } : {}),
            logger,
        }),
        ...(owners.taskModelCheck ? { checkModel: owners.taskModelCheck } : {}),
        worklines,
        ...(options.compatibility.sessionV2
            ? { workingDirectory: options.compatibility.sessionV2.workspace.defaultDirectory }
            : {}),
        internalDirectories: () => [options.dataDir],
        assets: routedAssets,
        stream: sessionSystem.stream,
        messages: sessionSystem.repositories.messages,
        conversation: owners.runtimeConversation,
        continueTurn: (sessionId) => owners.turnSystem.turns.continueTurn({ sessionId, unattended: true }),
        agents: {
            displayName: async (name) => (await options.agentService.get(name)).displayName,
            currentRoot: async (name) => (await sessionSystem.sessions.root.getRootSessionByAgent(name)).sessionId,
            // `mavis`, or `main` on an install upgraded from a version that never seeded `mavis`
            // (MCT-202611-A95KOAXJ). Any other Agent is used as named.
            taskAgent: sharedTaskAgent,
        },
        facts: routedFacts,
        events: options.eventBus,
        inbox: inbox.inbox,
        inboxHand: inbox.hand,
        turnSources: { resolveTurnSource: turnSource },
        closedTaskWakeReceipts: owners.turnSystem.receipts,
        logger,
        nowMs,
        // Off unless config.yaml sets bunny.verdictGate: true: a task Bunny dispatched a review for
        // may only be concluded once that review reported a verdict and Bunny read it.
        verdictGate: () => readBunnyVerdictGate(owners.modelConfig?.()),
        // On unless bunny.reviewChecks: false; a hint block only (see assignment/review-checks/).
        reviewChecks: () => owners.modelConfig?.()?.bunny
            ?.reviewChecks !== false,
        ...assignmentComputerUseGrants(options),
        ...(options.writeReview ? { writeReview: options.writeReview } : {}),
        ...questions,
        onReviewConcluded: ({ coordinatorSessionId }) => {
            try {
                markBunnyFirstUse(options.bunnyDb, 'report', nowMs());
            }
            catch (error) {
                options.telemetry?.failure({
                    scope: 'first_use',
                    error,
                    sessionId: coordinatorSessionId,
                });
            }
        },
    }, (status) => publish({
        type: 'assignment.updated',
        payload: { assignment: toAssignmentStateView(status) },
    }));
    assignmentRoutes = assignments;
    remoteCoordinator?.start();
    return {
        assignments,
        assignmentExecutor,
        peerRegistry,
        remoteCoordinator,
        inbox,
        outbox,
        mainConversations,
        turnSource,
    };
}
export function composeBunnyOwners(options, sessionSystem, owners, nowMs) {
    const logger = resolvePluginServiceLogger(options.logger);
    const remoteModelDefaults = () => options.getBunnyModelDefaults?.();
    let closed = false;
    const publish = createRuntimeGlobalEventWriter({
        isClosed: () => closed,
        nowMs,
        write: (event) => options.eventBus.write(event),
    });
    owners.applications.session.root.bindRootParticipant(bunnyRootParticipant({
        records: sessionSystem.sessions.records,
        modelConfig: () => owners.modelConfig?.(),
        logger,
        publish,
        remote: () => {
            const remote = remoteModelDefaults();
            if ((remote?.defaultModelPresetId || remote?.defaultModelPresetPending) &&
                hasSavedBunnyTaskModel(options.bunnyDb))
                return {
                    ...remote,
                    defaultModelPresetId: undefined,
                    defaultModelPresetPending: undefined,
                };
            return remote;
        },
    }));
    let stopRemoteTasks;
    const bunny = composeBunnyService(options, sessionSystem, owners, {
        publish,
        stopRemoteTasks: async () => {
            await stopRemoteTasks?.();
        },
    });
    const worklines = new BunnyWorklineService(sessionSystem.artifactCatalog.library, (workline) => publish({
        type: 'workline.updated',
        payload: { workline: sessionSystem.artifactCatalog.library.getSpace(workline.id).space },
    }));
    const absorbed = lateAbsorb();
    const { assignments, assignmentExecutor, peerRegistry, remoteCoordinator, inbox, outbox, mainConversations, turnSource, } = composeBunnyAssignmentOwners(options, sessionSystem, owners, {
        bunny,
        worklines,
        logger,
        nowMs,
        publish,
        remoteModelDefaults,
    });
    stopRemoteTasks = () => remoteCoordinator?.stopForBunnyReset() ?? Promise.resolve();
    bindClosedTaskBackground(options, { assignments, assignmentExecutor, handDelivery: inbox.backgroundDelivery }, sessionSystem, { resolveTurnSource: turnSource, inspection: owners.turnSystem.inspection });
    bindBunnyReplyChannels(options, sessionSystem, turnSource, logger);
    bindBunnyArtifactRoles((sessionId) => readAssignmentAssets(options.db, sessionId), sessionSystem, (ids) => assignmentExecutor?.tasks.sessionMarks(ids));
    const bunnyState = composeBunnyState(options, sessionSystem, owners, {
        stateView: assignments.stateView,
        viewState: () => bunny.viewState(),
        nowMs,
    });
    if (bunnyState)
        absorbed.bind(bunnyState.absorb);
    const spaceWiring = wireBunnySpaceEventsAndRefresher({
        options,
        sessionSystem,
        owners,
        bunny,
        worklines,
        assignments,
        absorbed,
        publishWorklineUpdated: (spaceId) => {
            try {
                publish({
                    type: 'workline.updated',
                    payload: { workline: sessionSystem.artifactCatalog.library.getSpace(spaceId).space },
                });
            }
            catch {
                /* ignore if space vanished concurrently */
            }
        },
        publishWorklineDeleted: (_spaceId, spaceRow) => {
            if (!spaceRow)
                return;
            publish({
                type: 'workline.updated',
                payload: {
                    workline: {
                        id: spaceRow.id,
                        name: spaceRow.name,
                        color: spaceRow.color,
                        objective: spaceRow.objective,
                        context: spaceRow.context,
                        projects: spaceRow.projects,
                        createdAtMs: spaceRow.createdAtMs,
                        updatedAtMs: spaceRow.updatedAtMs,
                        count: 0,
                    },
                    deleted: true,
                },
            });
        },
        isMainSession: (id) => mainConversations.isMain(id),
        logger,
        nowMs,
    });
    bindBunnyAssignmentTools({
        options,
        sessionSystem,
        owners,
        bunny,
        worklines,
        assignments,
        assignmentExecutor,
        peerRegistry,
        absorbed,
        logger,
        nowMs,
    });
    const sshBunnyServices = buildSshBunnyServices({
        sessionSystem,
        assignmentExecutor,
        peerRegistry,
        remoteCoordinator,
    });
    options.compatibility.bindBunnySshTools?.({
        taskFileAdapter: {
            readTaskFile: (input) => sshBunnyServices.taskFiles.read(input),
            searchTaskFiles: (input) => sshBunnyServices.taskFiles.search(input),
        },
        isSshAssignmentEnabled: (sessionId) => sshBunnyServices.sshAssignmentGate.isEnabled(sessionId),
    });
    return {
        services: {
            ...sshBunnyServices,
            bunny,
            worklines,
            assignments: assignments.service,
            /** The materialized task state Bunny's handoff headers read (spec 9.6, 12.9). */
            stateView: assignments.stateView,
            contextResetEnded: inbox.contextResetEnded,
            bunnyFeedback: composeBunnyFeedback(options, sessionSystem, owners, nowMs),
            ...(bunnyState ? { bunnyState: { delivery: bunnyState.delivery } } : {}),
        },
        /** A startup recovery step; the runtime skips it when persisted state is not recovered. */
        recoverAssignments: async (signal) => {
            if (!options.bunnyStore.hasData())
                return;
            await sweepAssignmentOrphans(options, sessionSystem, logger, signal);
            await assignments.recover(signal);
            if (!signal.aborted)
                await assignmentExecutor?.recover();
        },
        lifecycle: (ready, close) => createBunnyLifecycle({
            hasData: () => options.bunnyStore.hasData(),
            startStores: async () => {
                await mainConversations.load(BUNNY_AGENT_NAME);
                inbox.ready(options.bunnyStore.hasData() ? {} : { storeEmpty: true });
                if (options.bunnyStore.hasData())
                    await outbox.start();
            },
            closeStores: async () => {
                assignmentExecutor?.closeService();
                remoteCoordinator?.close();
                peerRegistry?.close();
                await spaceWiring.close();
                mainConversations.close();
                await inbox.close();
                await outbox.close();
            },
            worklines,
            reconcileMirrors: () => reconcileSpaceMirrors(sessionSystem, logger, sessionOrphanGuard(options)),
            closeAssignments: () => assignments.close(),
            unsubscribeState: () => bunnyState?.unsubscribe(),
            logger,
            markClosed: () => {
                closed = true;
            },
            ready,
            close,
        }),
    };
}
//# sourceMappingURL=bunny-composition.js.map