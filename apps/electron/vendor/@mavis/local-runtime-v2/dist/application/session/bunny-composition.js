import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';
import { isBunnyVerdictGateEnabledInConfig } from '@mavis/config';
import { assignmentTaskId, createMainSessionIndex, sweepSessionOrphans, } from '../../service/session-system/index.js';
import { assistantReplyProgress, isUserSourcedWakeReason, } from '../../service/turn-system/index.js';
import { bunnyEventTelemetry } from './bunny-event-telemetry.js';
import { composeMainConversations, composeOwnersInbox, composeOwnersOutbox, } from './bunny-event-stores-composition.js';
import { initializeBunny, hasSavedBunnyTaskModel, createBunnyResetData, bunnyMessageReactionResetOwner, bunnyReadStateResetOwner, createBunnyFeedbackReport, createBunnyRoundBudgetObserver, recordingBunnyTraceSink, BunnyTelemetry, BunnyTraceStore, bunnyTraceJournalFromEnv, BunnyWorklineService, markBunnyFirstUse, } from '../../service/bunny/index.js';
import { createRuntimeGlobalEventWriter } from '../events.js';
import { initializeAssignments, clearDeliveryBaselines, createAssignmentFacts, exportDeliveryBaselines, ownContextState, ownGoalState, readAssignmentAssets, refuseSend, resolveApprovalProject, sessionCreateProject, spaceContextKey, } from '../../service/assignment/index.js';
import { resolveSpaceContextNoticeHint } from '../../service/coordinator-text/index.js';
import { toAssignmentStateView } from './wire.js';
import { BunnyTurnSilenceObserver } from './bunny-turn-silence.js';
import { createBunnyBackgroundReplyChannel } from './bunny-background-reply-channel.js';
import { continuedFromTurnIdOf, createEffectiveTurnSource } from './effective-turn-source.js';
import { bindBunnyArtifactRoles } from './bunny-artifact-roles.js';
import { createBunnyLifecycle } from './bunny-composition-lifecycle.js';
import { createBunnyTaskAskChannel, } from './bunny-task-ask-channel.js';
import { createBunnyPermissionAskOrigin, } from './bunny-permission-ask-origin.js';
import { scopeCoordinatorTurnObservers, scopeCoordinatorTurnTiming, } from './coordinator-turn-scope.js';
import { bindLateBunnyState, composeBunnyStateDelivery, isBunnyMainConversation, } from './assignment-snapshot-product.js';
import { clearWorkingStateLedger, exportWorkingStateLedger, } from '../../service/working-state/index.js';
import { resolvePluginServiceLogger } from './plugin-service-logger.js';
import { createBunnyModelPlans } from './bunny-model-plans.js';
import { bunnyCallerCheck, bunnyRootParticipant } from './bunny-root-participant.js';
import { createBunnySteerTiming } from './bunny-steer-timing.js';
import { bunnyDispatchModelOverride, bunnyTaskModel, withTaskModelCheck, } from './bunny-task-model-selection.js';
import { taskModelTools } from './bunny-task-model-tools.js';
/**
 * Binds where a closed task's late background results go, plus the two reads that keep
 * a completion notice inside its own chat: the chat the work was started from, and the
 * source of the Turn Bunny's main conversation is currently running.
 */
function bindClosedTaskBackground(options, route, sessionSystem, turns) {
    const { assignments, handDelivery } = route;
    const { resolveTurnSource, inspection } = turns;
    options.bindClosedTaskBackgroundRoute?.({
        deliver: (ownerSessionId, tasks, onDelivered, readEligible) => assignments.closedTaskBackground.deliver(ownerSessionId, tasks, onDelivered, readEligible),
        continuedFromTurnId: (sessionId, turnId) => inspection?.activeTurnId(sessionId) === turnId
            ? continuedFromTurnIdOf(inspection.activeTurnProvenance?.(sessionId))
            : undefined,
        ownsUnreportedDelivery: (sessionId) => assignments.closedTaskBackground.ownsUnreportedDelivery(sessionId),
        recordedWakePage: (afterSeq, limit) => assignments.closedTaskBackground.recordedWakePage(afterSeq, limit),
        ...(handDelivery ? { handDelivery } : {}),
        // A wake for background tasks Bunny started from an IM chat also replies there.
        replyChannel: createBunnyBackgroundReplyChannel({
            sessions: sessionSystem.repositories.sessions,
            root: sessionSystem.sessions.root,
            messages: { resolveTurnSource },
        }),
        // The same read answers 'which chat is Bunny's running Turn in', so a completion
        // notice for one chat is never merged into another chat's Turn.
        turnSource: async (sessionId, turnId) => (await isBunnyMainConversation(sessionSystem, sessionId))
            ? resolveTurnSource(sessionId, turnId)
            : undefined,
    });
}
/**
 * Binds the two IM surfaces a Bunny Turn reaches without an inbound message of its
 * own: where an ask_user goes, and where a tool-permission ask goes.
 *
 * Both answer from the same trusted addresses — the chat a task was dispatched from,
 * or the chat a system-woken Turn of Bunny's own main conversation answers in, found
 * through that Turn's persisted source. Neither ever approves anything: the user still
 * decides, and the outbound gate still verifies a coordinator chat's creator.
 */
function bindBunnyReplyChannels(options, sessionSystem, turnSource, logger) {
    const ports = {
        tasks: sessionSystem.repositories.assignmentTasks,
        sessions: sessionSystem.repositories.sessions,
        root: sessionSystem.sessions.root,
        // The effective source, so a resumed Turn still names the chat it answers in.
        messages: { resolveTurnSource: turnSource },
        logger,
    };
    options.compatibility.bindQuestionnaireTaskChannel?.(createBunnyTaskAskChannel(ports));
    options.compatibility.bindPermissionAskOrigin?.(createBunnyPermissionAskOrigin(ports));
}
function spaceTools(system, worklines, assignments, requireCaller) {
    return {
        listWorklines: async ({ callerSessionId }) => {
            await requireCaller(callerSessionId);
            const tasks = await assignments.list(BUNNY_AGENT_NAME, 10000);
            return {
                spaces: (await worklines.list()).map((space) => ({
                    ...space,
                    unfinishedTasks: tasks.filter((task) => task.worklineId === space.id && !task.assignment?.completion).length,
                })),
            };
        },
        getWorkline: async ({ callerSessionId, spaceId }) => {
            await requireCaller(callerSessionId);
            const detail = await worklines.get(spaceId);
            const tasks = (await assignments.list(BUNNY_AGENT_NAME, 10000)).filter((task) => task.worklineId === spaceId && !task.assignment?.completion);
            const { artifacts } = await system.artifactCatalog.list({ spaceId, limit: 10 });
            return { ...detail, tasks: tasks.map(toAssignmentStateView), assets: artifacts };
        },
    };
}
/**
 * The assignment lifecycle tools bound for Bunny's mavis commands. `called` hears a send once its
 * message was admitted (a rejected one is rolled back) and a stop that took effect.
 * @internal Exported only for focused tests.
 */
export function assignmentTools(service, callbacks = {}) {
    const { dispatched = () => undefined, called = () => undefined, triggerOf = () => 'unknown', summarized = () => undefined, } = callbacks;
    return {
        summarizeAssignments: async (input) => {
            const result = await service.summarize(input);
            summarized(input);
            return result;
        },
        claimAssignmentVerdict: (input) => service.claimVerdict(input),
        cancelAssignment: async ({ reason, ...input }) => ({
            assignment: toAssignmentStateView(await service.setCompletion({
                ...input,
                summary: reason,
                state: 'cancelled',
                by: 'assigner',
            })),
        }),
        stopAssignment: async (input) => {
            const stopped = await service.stop(input);
            called('stop');
            return { assignment: toAssignmentStateView(stopped) };
        },
        resolveAssignmentProject: (caller, toolName, args) => resolveApprovalProject(service, caller, toolName, args),
        // Not a Bunny tool: session_create of any Agent names its project through it.
        resolveSessionProject: (project) => sessionCreateProject(service, project),
        createAssignment: async (input, signal) => {
            signal?.throwIfAborted();
            const accepted = await service.createFromTool({
                ...input,
                trigger: triggerOf(input.callerTurnId),
            });
            if (!accepted.reused)
                dispatched(input);
            return accepted;
        },
        prepareAssignment: async (input, signal) => {
            signal?.throwIfAborted();
            const prepared = await service.prepareSend(input);
            // The session adapter calls this once the message was admitted.
            const admitted = () => called('send', input.reason);
            return Object.assign(prepared, { admitted });
        },
    };
}
/**
 * Bunny creates a space whenever a task it dispatches belongs to none, in any Turn: a Turn woken
 * by a task report or a schedule creates one too. A goal it changes is absorbed.
 */
function worklineTools(worklines, requireCaller, goalChanged) {
    return {
        createWorkline: async ({ callerSessionId, ...input }) => {
            await requireCaller(callerSessionId);
            return { space: await worklines.create(input) };
        },
        updateWorkline: async ({ callerSessionId, workline_id, ...input }) => {
            await requireCaller(callerSessionId);
            const space = await worklines.update(workline_id, input);
            if (input.goal !== undefined)
                goalChanged(space.id, space.goal ?? '');
            return { space };
        },
    };
}
/** A changed summary lists the space's open tasks so Bunny notifies each one itself (S9). */
async function openSpaceTasks(assignments, spaceId) {
    return (await assignments.list('bunny', 10000))
        .filter((task) => task.worklineId === spaceId && !task.assignment?.completion)
        .map((task) => ({
        sessionId: task.session.sessionId,
        title: task.session.title,
        state: task.state,
    }));
}
/** context.md's `<summary>` is Bunny's to write; a stale revision is a conflict, never an overwrite. */
function spaceContextTools(options) {
    const { worklines, requireCaller } = options;
    const space = async (callerSessionId, spaceId) => {
        await requireCaller(callerSessionId);
        return (await worklines.get(spaceId)).space.id;
    };
    return {
        readSpaceContext: async ({ callerSessionId, spaceId }) => {
            const { goal, summary, revision, directory } = worklines.readContext(await space(callerSessionId, spaceId));
            return { goal, summary, revision, directory };
        },
        writeSpaceContext: async ({ callerSessionId, spaceId, signal, ...input }) => {
            const id = await space(callerSessionId, spaceId);
            const { summary, sections, revision } = input;
            const written = await worklines.writeContext(id, {
                ...(sections ? { sections, revision } : { summary: summary ?? '', revision }),
                ...(signal ? { signal } : {}),
                callerSessionId,
            });
            options.written(id, { summary: written.summary, revision: written.revision });
            if (!written.changed)
                return { revision: written.revision, changed: false };
            let openTasks = [];
            try {
                openTasks = await openSpaceTasks(options.assignments, id);
            }
            catch (error) {
                options.logger?.warn({ spaceId: id, error: error instanceof Error ? error.message : String(error) }, 'Failed to list open tasks after writing space context; returning written revision');
            }
            return openTasks.length
                ? {
                    revision: written.revision,
                    changed: true,
                    openTasks,
                    hint: resolveSpaceContextNoticeHint(),
                }
                : { revision: written.revision, changed: true, openTasks };
        },
    };
}
/** Records Bunny's own context.md writes and goal changes in the delivery baseline (spec 9.2). */
function lateAbsorb() {
    let absorb;
    return {
        bind: (value) => {
            absorb = value;
        },
        context: (spaceId, written) => absorb?.(spaceContextKey(spaceId), (delivered) => ownContextState(delivered, written)),
        goal: (spaceId, goal) => absorb?.(spaceContextKey(spaceId), (delivered) => ownGoalState(delivered, goal)),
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
    const observers = scopeCoordinatorTurnObservers(ownership, {
        silence: new BunnyTurnSilenceObserver({ turnEnded: state.turnEnded }),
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
function composeBunnyFeedback(options, sessionSystem, owners, nowMs) {
    return createBunnyFeedbackReport({
        db: options.db,
        bunnyDb: options.bunnyDb,
        dataDir: options.dataDir,
        system: sessionSystem,
        latestTurnActivity: (sessionId) => owners.turnSystem.inspection?.latestTurnActivity?.(sessionId) ?? Promise.resolve(undefined),
        handoffHeader: options.handoffHeader,
        ...(options.trace ? { trace: options.trace } : {}),
        nowMs,
    });
}
/**
 * The saved task model as a create selection. A model its official route no
 * longer lists becomes that provider's delivered default (parameters reset),
 * so a retired MiniMax model never silently turns into another provider's
 * Runtime default.
 */
/**
 * Whether config.yaml turns the async review gate on, read from the runtime config.
 * The `bunny` section is not part of that view, so the value is widened in here; the rule itself
 * lives in `@mavis/config` with the two other readers, so the three cannot drift. A host that
 * injects no runtime config keeps the gate off, because only an explicit
 * `bunny.verdictGate: true` turns it on.
 */
function readBunnyVerdictGate(config) {
    return isBunnyVerdictGateEnabledInConfig(config);
}
/** What Bunny initialization stops, backs up and clears (spec 2.3). */
function composeBunnyResetData(options, sessionSystem, owners) {
    return createBunnyResetData({ db: options.db, bunnyStore: options.bunnyStore, dataDir: options.dataDir }, sessionSystem, async (sessionId) => {
        const result = await owners.turnSystem.turns.abort({ sessionId, reason: 'bunny-reset' });
        if (result.status === 'abort-timeout' || result.status === 'turn-mismatch')
            throw new Error(`Bunny reset could not stop session: ${sessionId} (${result.status})`);
    }, {
        deleteRoutine: owners.cron
            ? async (cronId) => owners.cron.service.deleteDefinition({ cronId }, { mutationSource: 'system' })
            : undefined,
        restoreRoutine: owners.cron
            ? (command) => owners.cron.service.createDefinition(command, { mutationSource: 'system' })
            : undefined,
        owners: [
            ...(options.workingState
                ? [
                    {
                        name: 'workingState',
                        snapshot: () => exportWorkingStateLedger(options.bunnyDb),
                        clear: clearWorkingStateLedger,
                    },
                ]
                : []),
            // Bunny initialization starts every main conversation over with a full state (spec 2.3).
            {
                name: 'deliveryBaseline',
                snapshot: () => exportDeliveryBaselines(options.bunnyDb),
                clear: clearDeliveryBaselines,
            },
            // The emoji belong to the main conversation the reset archives; a restore copies them back.
            bunnyMessageReactionResetOwner(options.bunnyDb),
            // Read states belong to the main conversation the reset archives, like its emoji.
            bunnyReadStateResetOwner(options.bunnyDb),
        ],
    });
}
/** Bunny's assignment tools (worklines, spaces, task model, ledger, dispatch), refused to others. */
function bindBunnyAssignmentTools(input) {
    const { options, sessionSystem, owners, bunny, worklines, assignments, absorbed, logger, nowMs } = input;
    const requireBunnyCaller = bunnyCallerCheck(sessionSystem);
    options.compatibility.bindAssignmentTools?.({
        ...worklineTools(worklines, requireBunnyCaller, absorbed.goal),
        ...spaceTools(sessionSystem, worklines, assignments.service, requireBunnyCaller),
        ...taskModelTools({
            bunny,
            ...(owners.listModels ? { listModels: owners.listModels } : {}),
            ...(owners.modelConfig ? { modelConfig: owners.modelConfig } : {}),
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
        isBunnyTask: (sessionId) => sessionSystem.repositories.assignmentTasks.assignerOf(sessionId) === BUNNY_AGENT_NAME,
        confirmBunnyTask: (sessionId) => sessionSystem.repositories.assignmentTasks.storedAssignerOf(sessionId) === BUNNY_AGENT_NAME,
        refuseTaskSend: async (sessionId) => refuseSend(await sessionSystem.repositories.assignmentTasks.get(sessionId)),
        screenTaskMessages: assignments.screenTaskMessages,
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
/** Task grant ports: the selection store, with the channel creator check for IM grants. */
function assignmentComputerUseGrants(options) {
    if (!options.computerUseGrants)
        return {};
    const verify = options.verifyCoordinatorChannelCreator;
    const sender = verify ? { verifyChannelSender: verify } : {};
    return { computerUseGrants: { ...options.computerUseGrants, ...sender } };
}
function composeBunnyService(options, sessionSystem, owners, publish) {
    const logger = resolvePluginServiceLogger(options.logger);
    const taskModelCheck = withTaskModelCheck(owners, logger);
    const roots = bunnyRoots(sessionSystem, owners);
    return initializeBunny({
        bunnyDb: options.bunnyDb,
        dataDir: options.dataDir,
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
        resetData: composeBunnyResetData(options, sessionSystem, owners),
        logger,
        ...taskModelCheck,
    });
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
    const bunny = composeBunnyService(options, sessionSystem, owners, publish);
    const worklines = new BunnyWorklineService(sessionSystem.artifactCatalog.library, (workline) => publish({
        type: 'workline.updated',
        payload: { workline: sessionSystem.artifactCatalog.library.getSpace(workline.id).space },
    }));
    // Writes Bunny makes itself never come back as news (spec 9.2).
    const absorbed = lateAbsorb();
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
        assets: async (sessionId, turnId) => readAssignmentAssets(options.db, sessionId, turnId),
        stream: sessionSystem.stream,
        messages: sessionSystem.repositories.messages,
        conversation: owners.runtimeConversation,
        continueTurn: (sessionId) => owners.turnSystem.turns.continueTurn({ sessionId, unattended: true }),
        agents: {
            displayName: async (name) => (await options.agentService.get(name)).displayName,
            currentRoot: async (name) => (await sessionSystem.sessions.root.getRootSessionByAgent(name)).sessionId,
            // `mavis`, or `main` on an install upgraded from a version that never seeded `mavis`
            // (MCT-202611-A95KOAXJ). Any other Agent is used as named.
            taskAgent: async (named) => {
                const requested = named?.trim() || options.agentService.defaultExecutionAgentName;
                const primary = await options.agentService.resolvePrimaryExecutionIdentity(requested);
                return primary?.executionOwnerName ?? requested;
            },
        },
        facts: createAssignmentFacts({
            sessions: sessionSystem,
            inspection: owners.turnSystem.inspection,
            permissions: options.compatibility.peripherals.permissions,
            questionnaires: options.compatibility.peripherals.questionnaires,
            ...(options.backgroundTasks ? { backgroundTasks: options.backgroundTasks } : {}),
        }),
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
    bindClosedTaskBackground(options, { assignments, handDelivery: inbox.backgroundDelivery }, sessionSystem, { resolveTurnSource: turnSource, inspection: owners.turnSystem.inspection });
    bindBunnyReplyChannels(options, sessionSystem, turnSource, logger);
    bindBunnyArtifactRoles((sessionId) => readAssignmentAssets(options.db, sessionId), sessionSystem);
    const bunnyState = composeBunnyState(options, sessionSystem, owners, {
        stateView: assignments.stateView,
        viewState: () => bunny.viewState(),
        nowMs,
    });
    if (bunnyState)
        absorbed.bind(bunnyState.absorb);
    bindBunnyAssignmentTools({
        options,
        sessionSystem,
        owners,
        bunny,
        worklines,
        assignments,
        absorbed,
        logger,
        nowMs,
    });
    return {
        services: {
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
            // A store that holds nothing has no task to sweep or resume; reading it would create it.
            if (!options.bunnyStore.hasData())
                return;
            // Before recover(), whose service.ready() would resume a task of a deleted Session.
            await sweepAssignmentOrphans(options, sessionSystem, logger, signal);
            await assignments.recover(signal);
        },
        lifecycle: (ready, close) => createBunnyLifecycle({
            hasData: () => options.bunnyStore.hasData(),
            startStores: async () => {
                // The main conversation is known before the inbox takes anything up.
                await mainConversations.load(BUNNY_AGENT_NAME);
                inbox.ready(options.bunnyStore.hasData() ? {} : { storeEmpty: true });
                // A store that holds nothing has no record for an outlet to read; reading would create it.
                if (options.bunnyStore.hasData())
                    await outbox.start();
            },
            closeStores: async () => {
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