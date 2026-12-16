import { RuntimeEventStatus, RuntimeEventType, } from '@mavis/agent-core/protocol';
import { parseByokErrorStatus } from '../../service/model-system/index.js';
import { readNextStepCard } from '@mavis/shared/next-step';
/**
 * Several products' parts as one: their fields merge in order, and one part's failure
 * leaves the others' fields and calls in place.
 */
function combineTurnTerminalExtensions(...extensions) {
    const active = extensions.filter((extension) => extension !== undefined);
    if (active.length <= 1)
        return active[0];
    return {
        payload: async (turn) => {
            const answers = await Promise.allSettled(active.map(async (extension) => extension.payload(turn)));
            return answers.reduce((fields, answer) => answer.status === 'fulfilled' && answer.value ? { ...fields, ...answer.value } : fields, {});
        },
        published: (turn) => {
            for (const extension of active) {
                try {
                    extension.published(turn);
                }
                catch {
                    // A product's part never changes how the Turn ends.
                }
            }
        },
    };
}
export function createSessionTurnLifecycleEvents(input) {
    const { captureAfterTurn, evalCaptures, terminals = [], ...options } = input;
    const captureEvalTurn = evalCaptures ? bindEvalTurnCaptures(evalCaptures) : undefined;
    const terminal = combineTurnTerminalExtensions(...terminals);
    return new SessionTurnLifecycleEventObserver({
        ...options,
        ...(terminal ? { terminal } : {}),
        workspaceRevision: {
            captureAfterTurn: (sessionId) => captureAfterTurn(sessionId),
            ...(captureEvalTurn ? { captureEvalTurnEnded: captureEvalTurn } : {}),
        },
    });
}
/**
 * Internal-build eval captures: the baseline is taken in the background when a
 * Session is created, and the returned hook captures each ended Turn. Both are
 * detached by the indexing owner and are no-ops on other builds.
 */
function bindEvalTurnCaptures({ facts, indexing, }) {
    facts.bindSessionObserver((fact) => {
        if (fact.kind === 'created' ||
            (fact.kind === 'visibility-updated' && fact.session.visibility !== 'hidden')) {
            indexing.captureEvalTurn(fact.session.sessionId, { trigger: 'session_created' });
        }
    });
    return (sessionId, turn) => indexing.captureEvalTurn(sessionId, { trigger: 'turn_end', ...turn });
}
const MINIAPP_AUTHORING_PURPOSE = 'miniapp-authoring';
/**
 * Projects committed v2 AgentHost lifecycle facts to the product EventBus.
 *
 * Direct and detached Turns share this observer, so UI, CLI and remote clients
 * see one lifecycle regardless of which ingress admitted the Turn.
 */
export class SessionTurnLifecycleEventObserver {
    options;
    startedTurns = new Map();
    nextSteps = new Map();
    observeHistoryCommitted(input) {
        if (!this.options.nextStepEnabled?.())
            return;
        const tail = input.change.committedMessages.at(-1);
        const key = turnKey(input.context);
        if (tail?.role !== 'toolResult') {
            this.nextSteps.delete(key);
            return;
        }
        const card = readNextStepCard({ details: tail.details });
        const details = tail.details;
        // A card that asks something lets clients without this history still find the question.
        if (card)
            this.nextSteps.set(key, {
                waitingForUser: card.blocked,
                ...(card.ask ? { hasNextStepCard: true } : {}),
            });
        // The durable marker every waiting tool publishes (ask_user, Plan review, feature enable).
        else if (details?.waiting_for_user === true)
            this.nextSteps.set(key, { waitingForUser: true });
        else
            this.nextSteps.delete(key);
    }
    constructor(options) {
        this.options = options;
    }
    async observeRuntimeEvent(input) {
        const status = lifecycleStatus(input.event);
        if (!status)
            return;
        if (status !== 'running') {
            // Admit `turn_end` synchronously before the first `await`: `observeRuntimeEvent`
            // runs detached from `RequiredAgentEventDelivery`, so waiting behind terminal
            // memory/payload queries would let the next Turn's `beforeStart` (`turn_start`)
            // enter the Session lane before `turn_end` registered.
            this.captureEvalTurnEnded(input.context);
        }
        try {
            const identity = await this.ensureStarted(input.context);
            if (status === 'running')
                return;
            await this.recordTerminalMemory(input.context, identity, status, input.event);
            const turn = { context: input.context, agentName: identity.agentName, status };
            const extras = status === 'completed' ? await this.terminalPayload(turn) : undefined;
            this.publishTerminal(turn, identity, input.event, extras);
            this.notifyTerminal((terminal) => terminal.published(turn));
            await this.captureWorkspaceRevision(input.context);
            if (identity.purpose === MINIAPP_AUTHORING_PURPOSE) {
                await this.reconcileMiniAppCreation(input.context.sessionId);
            }
        }
        finally {
            if (status !== 'running') {
                this.startedTurns.delete(turnKey(input.context));
                this.nextSteps.delete(turnKey(input.context));
            }
        }
    }
    notifyTerminal(call) {
        const terminal = this.options.terminal;
        if (!terminal)
            return undefined;
        try {
            return call(terminal);
        }
        catch {
            // A product's part never changes how the Turn ends.
            return undefined;
        }
    }
    /** A product's fields for the finish; a failed or rejected answer adds none. */
    async terminalPayload(turn) {
        try {
            return await this.notifyTerminal((terminal) => terminal.payload(turn));
        }
        catch {
            return undefined;
        }
    }
    async ensureStarted(context) {
        const key = turnKey(context);
        const startedAgent = this.startedTurns.get(key);
        if (startedAgent)
            return startedAgent;
        // Read before the first await: settling the Turn drops its Goal binding,
        // so the terminal event reuses this answer instead of asking again, unless
        // the user's deletion of the Goal detached the Turn in the meantime.
        const goal = goalTurnIdentity(context, this.options.goals);
        const session = await this.options.sessions.get(context.sessionId);
        if (!session) {
            throw new Error(`Session lifecycle event Session not found: ${context.sessionId}`);
        }
        const queueItemIds = context.queueItemIds?.length ? [...context.queueItemIds] : undefined;
        const backgroundTask = backgroundTaskDeliveryIdentity(context);
        this.options.publish({
            type: 'session.start',
            payload: {
                sessionId: context.sessionId,
                agentName: session.agentName,
                turnId: context.turnId,
                turnSequence: context.turnSequence,
                ...(backgroundTask ??
                    (queueItemIds ? { source: 'queued-drain', queueItemIds } : {})),
                ...goal,
            },
        });
        const identity = {
            agentName: session.agentName,
            resourceAgentName: context.resourceAgentName ?? session.agentName,
            memoryWriteEnabled: session.memoryPolicy?.writeEnabled !== false,
            goal,
            ...(session.purpose ? { purpose: session.purpose } : {}),
        };
        this.startedTurns.set(key, identity);
        return identity;
    }
    async recordTerminalMemory(context, identity, status, event) {
        const record = this.options.terminalMemory?.record;
        if (!record || !identity.memoryWriteEnabled)
            return;
        const errorMessage = terminalErrorMessage(event);
        try {
            await record({
                sessionId: context.sessionId,
                turnId: context.turnId,
                agentName: identity.resourceAgentName,
                status: terminalMemoryStatus(status),
                ...(errorMessage ? { errorMessage } : {}),
            });
        }
        catch {
            // Memory bookkeeping is best-effort and cannot replace the terminal lifecycle event.
        }
    }
    async reconcileMiniAppCreation(sessionId) {
        const reconcile = this.options.reconcileMiniAppCreation;
        if (!reconcile)
            return;
        try {
            await reconcile(sessionId);
        }
        catch {
            // The creation is reconciled again on the next Launchpad read; the Turn outcome stands.
        }
    }
    captureEvalTurnEnded(context) {
        try {
            this.options.workspaceRevision?.captureEvalTurnEnded?.(context.sessionId, {
                turnId: context.turnId,
                turnSequence: context.turnSequence,
            });
        }
        catch {
            // Eval captures are best-effort and cannot affect the Turn outcome.
        }
    }
    async captureWorkspaceRevision(context) {
        const capture = this.options.workspaceRevision?.captureAfterTurn;
        if (!capture)
            return;
        try {
            await capture(context.sessionId, {
                turnId: context.turnId,
                turnSequence: context.turnSequence,
            });
        }
        catch {
            // Revision capture is best-effort and cannot affect the Turn outcome.
        }
    }
    nextStepPayload(context) {
        return this.options.nextStepEnabled?.() ? this.nextSteps.get(turnKey(context)) : undefined;
    }
    terminalCommon(context, identity) {
        return {
            sessionId: context.sessionId,
            agentName: identity.agentName,
            turnId: context.turnId,
            turnSequence: context.turnSequence,
            ...(cronRunIdentity(context) ?? {}),
            ...(backgroundTaskDeliveryIdentity(context) ?? {}),
            // A Turn whose Goal the user deleted ended as an ordinary Turn: clients
            // notify its end like any other Turn's.
            ...(this.options.goals.takeDetachedTurn(context.sessionId, context.turnId)
                ? {}
                : identity.goal),
        };
    }
    publishTerminal(turn, identity, event, extras) {
        const { context, status } = turn;
        const common = this.terminalCommon(context, identity);
        if (status === 'completed') {
            this.options.publish({
                type: 'session.finish',
                payload: {
                    ...common,
                    status: 'finished',
                    ...this.nextStepPayload(context),
                    ...(extras?.silent ? { silent: true } : {}),
                    ...(extras?.bunnyNotification ? { bunnyNotification: extras.bunnyNotification } : {}),
                    ...(extras?.backgroundProgress ? { backgroundProgress: true } : {}),
                },
            });
            return;
        }
        if (status === 'aborted') {
            this.options.publish({
                type: 'session.abort',
                payload: { ...common, status: 'aborted' },
            });
            return;
        }
        const message = terminalErrorMessage(event);
        this.options.publish({
            type: 'session.error',
            payload: {
                ...common,
                status: 'error',
                ...(message ? { error: message } : {}),
                ...terminalErrorFields(event.payload.error, message),
            },
        });
    }
}
function terminalMemoryStatus(status) {
    if (status === 'completed')
        return 'finished';
    if (status === 'failed')
        return 'error';
    return 'aborted';
}
/**
 * Code, source and detail of a failed Turn. A BYOK provider's own failure keeps
 * its attribution, so clients name the user's provider instead of reading it as
 * a MiniMax service error. Its code follows the BYOK payload first, as the
 * persisted Turn outcome does (`normalizeRuntimeErrorStatus` in turn-outcome.ts),
 * so the live event and the stored status agree.
 */
function terminalErrorFields(error, message) {
    const errorCode = typeof error?.code === 'number' ? error.code : undefined;
    const byok = parseByokErrorStatus(message, errorCode);
    if (byok) {
        return {
            errorCode: byok.errorCode,
            errorSource: byok.errorSource,
            errorDetail: byok.errorDetail,
            errorProviderId: byok.errorProviderId,
        };
    }
    return {
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...(error ? { errorSource: 'agent-runtime' } : {}),
        ...(error?.details ? { errorDetail: error.details } : {}),
    };
}
function terminalErrorMessage(event) {
    return event.payload.error?.message?.trim() || event.payload.stop_reason?.message?.trim();
}
function lifecycleStatus(event) {
    if (event.type !== RuntimeEventType.SESSION_STATUS &&
        event.type !== RuntimeEventType.TURN_TERMINAL) {
        return undefined;
    }
    if (event.payload.status === RuntimeEventStatus.RUNNING)
        return 'running';
    if (event.payload.status === RuntimeEventStatus.COMPLETED)
        return 'completed';
    if (event.payload.status === RuntimeEventStatus.FAILED)
        return 'failed';
    return event.payload.status === RuntimeEventStatus.ABORTED ? 'aborted' : undefined;
}
function turnKey(context) {
    return `${context.sessionId}\0${context.turnId}`;
}
function cronRunIdentity(context) {
    if (context.provenance?.source !== 'cron')
        return undefined;
    const sourceContext = context.provenance.sourceContext;
    const cronId = sourceContext?.cronId;
    const runId = sourceContext?.runId;
    if (typeof cronId !== 'string' || !cronId.trim() || typeof runId !== 'string' || !runId.trim()) {
        return undefined;
    }
    return { cronId, cronRunId: runId };
}
/** True for a Turn that a background Task's terminal report woke. */
export function isBackgroundTaskDeliveryTurn(context) {
    return backgroundTaskDeliveryIdentity(context) !== undefined;
}
function backgroundTaskDeliveryIdentity(context) {
    if (context.provenance?.source !== 'background-task')
        return undefined;
    const origin = context.provenance.sourceContext?.origin;
    if (!origin || typeof origin !== 'object')
        return undefined;
    if (Reflect.get(origin, 'kind') !== 'background-task-terminal')
        return undefined;
    const taskIds = Reflect.get(origin, 'taskIds');
    if (!Array.isArray(taskIds))
        return undefined;
    const taskId = taskIds.find((candidate) => typeof candidate === 'string' && candidate.trim().length > 0);
    return taskId ? { source: 'background-task-delivery', taskId } : undefined;
}
/**
 * The Goal a Goal Turn works for. Clients use it to tell a Goal Turn's
 * lifecycle apart from an ordinary Turn in the same Session: a Goal Turn
 * ending is not a notification of its own (spec §12).
 *
 * A Turn is a Goal Turn when admission bound it to the Goal, whatever source
 * queued it: a reply to the Goal's questionnaire is one, an ordinary reply or
 * a steering Turn is not.
 */
function goalTurnIdentity(context, goals) {
    const goalId = goals.goalIdForTurn(context.sessionId, context.turnId);
    return goalId ? { goalId } : {};
}
//# sourceMappingURL=turn-lifecycle-event-observer.js.map