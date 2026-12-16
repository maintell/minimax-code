import { ConversationTurnRejectedError, } from '@mavis/conversation-contract';
import { isOrdinaryQuestionnaireResponseOrigin, QUESTIONNAIRE_ANSWER_STEERING_PRODUCER, } from '@mavis/shared/questionnaire';
import { settleInBackground } from '../../../infra/async/settle.js';
import { logger } from '../../../infra/logging/logger.js';
import { isSameQuestionnaireReplyTarget } from '../channel-origin.js';
import { LocalQuestionnaireError } from '../../../infra/legacy-db/questionnaire-errors.js';
import { serializeQuestionnaireResponseMessage } from '@mavis/shared/questionnaire-response';
import { questionnaireImageEntries, recoverQuestionnaireImageAttachments, } from './context-images.js';
import { publishQuestionnaireState } from './v2-state.js';
import { reportStartedTurn } from '../../session-system/index.js';
/** Same identity as the legacy reply queue item, so the queue dedupes both paths. */
function v2AnswerIdentity(requestId) {
    return `questionnaire-reply:${requestId}`;
}
/** Rejections that mean "this session will never take the answer"; everything else queues. */
const TERMINAL_REJECTIONS = new Set(['invalid-session', 'invalid-input', 'session-deleting']);
/**
 * Hands a persisted v2 answer to the model:
 * 1. the sync ask_user call still waits for it: the answer becomes the tool
 *    result and `injected_at` is written now;
 * 2. otherwise steer: joins the running Turn, or starts one when idle. A
 *    questionnaire that came from IM only joins a Turn that replies to the
 *    same chat, and `preDelivery` re-checks the exact Turn at delivery time;
 *    every other case queues at the front instead of answering in the wrong
 *    chat (see planAnswerDelivery). A started Turn (activated) has the answer
 *    as its durable input, so it is injected now. A joined Turn (steered) only
 *    holds it in memory until the model consumes it; `injected_at` is written
 *    by the v2 Turn system at consumption, or when a Stopped Turn's teardown
 *    commits it into the conversation (it is never dropped: see
 *    isTeardownDurableSteeringProducer);
 * 3. the session is idle but cannot start a Turn (Plan card awaiting a
 *    decision, compaction, ...): queue at the front without failing;
 *    `injected_at` stays empty until the Turn that carries it is admitted
 *    (see `markV2AnswerAdmitted`).
 */
export async function deliverV2Answer(deps, record, reply, options) {
    const fields = {
        requestId: record.requestId,
        sessionId: record.sessionId,
        responseMode: record.responseMode,
        ...routeLogFields(record),
    };
    // Retries must not steer a second copy while the original call prepares images.
    if (deps.syncWaits?.isDeliveringAnswer(record.requestId))
        return 'tool_result';
    const settlement = options.allowToolResult
        ? deps.syncWaits?.settleAnswered(record.requestId, reply)
        : undefined;
    if (settlement === 'delivered') {
        // Image preparation can yield or fail: the adapter acknowledges only after it
        // has built the result, so Stop/restart can recover an undelivered answer.
        if (!questionnaireImageEntries(reply).length) {
            await markV2Injected(deps, record.requestId, 'tool_result');
        }
        logger.info({ ...fields, delivery: 'tool_result', routeReason: 'sync_waiter' }, 'Questionnaire v2 answer delivered');
        return 'tool_result';
    }
    if (settlement === 'buffered') {
        // The ask_user call has not started waiting yet; it takes the answer from
        // the buffer and records injected_at then (see the Desktop adapter).
        logger.info({
            ...fields,
            delivery: 'tool_result',
            reason: 'buffered_until_wait',
            routeReason: 'sync_waiter_buffered',
        }, 'Questionnaire v2 answer buffered for the sync ask_user call');
        return 'tool_result';
    }
    const conversation = deps.conversation;
    if (!conversation) {
        throw new LocalQuestionnaireError(503, 'CONVERSATION_UNAVAILABLE', 'Runtime Conversation is unavailable for questionnaire reply');
    }
    // A retry or restart must not deliver twice: an answer already parked in
    // the queue is delivered (and marked) when the queue admits its Turn.
    if (await hasQueuedAnswer(conversation, record)) {
        logger.info({
            ...fields,
            delivery: 'already_queued',
            reason: 'queue_item_exists',
            routeReason: 'queue_item_exists',
        }, 'Questionnaire v2 answer delivery skipped');
        return 'already_queued';
    }
    const message = await v2AnswerMessage(deps, record, reply);
    const plan = await planAnswerDelivery(deps, record, fields);
    if (plan.kind === 'queue') {
        logger.info({ ...fields, delivery: 'queued', reason: plan.reason, routeReason: plan.reason }, 'Questionnaire v2 answer must not join the active Turn; queueing it');
        return queueV2Answer(deps, conversation, record, message);
    }
    const steered = await steerV2Answer({ deps, conversation, record, message, fields, plan });
    return steered ?? queueV2Answer(deps, conversation, record, message);
}
/**
 * Origin facts for the delivery log. `originPlatform` is the transport name
 * only: chat ids, sender ids, thread ids, credentials and the answer text stay
 * out of the log.
 */
function routeLogFields(record) {
    const origin = record.originChannelContext;
    return {
        hasChannelContext: origin !== undefined,
        ...(origin ? { originPlatform: origin.platform } : {}),
    };
}
/** The route a completed steer took, for the success log lines. */
function steerRouteReason(plan) {
    if (plan.kind === 'unguarded')
        return 'non_im_record';
    return plan.expected.mode === 'activated' ? 'session_idle' : 'same_im_chat';
}
async function planAnswerDelivery(deps, record, fields) {
    const origin = record.originChannelContext;
    if (!origin)
        return { kind: 'unguarded' };
    const probe = deps.activeTurnChannelProbe;
    if (!probe)
        return { kind: 'queue', reason: 'probe_unavailable' };
    let active;
    try {
        active = await probe(record.sessionId);
    }
    catch (error) {
        logger.warn({ ...fields, reason: 'probe_failed', routeReason: 'probe_failed', err: error }, 'Questionnaire v2 answer routing probe failed; queueing the answer');
        return { kind: 'queue', reason: 'probe_failed' };
    }
    // Idle Session: a new Turn carrying this answer and its origin chat is the
    // only acceptable outcome. A Turn that started after the probe is not.
    if (!active)
        return { kind: 'guarded', expected: { mode: 'activated' } };
    if (!active.channelContext)
        return { kind: 'queue', reason: 'non_im_turn' };
    if (!isSameQuestionnaireReplyTarget(origin, active.channelContext)) {
        return { kind: 'queue', reason: 'other_im_chat' };
    }
    return { kind: 'guarded', expected: { mode: 'steered', turnId: active.turnId } };
}
/**
 * Rejection raised from `preDelivery` when the delivery would not land in the
 * Turn that was checked: no Turn was running any more (an idle check that now
 * joins someone else's Turn), or another Turn took the checked one's place. The
 * runtime delivers nothing and releases the reserved receipt, so the answer is
 * still free to queue.
 */
class QuestionnaireAnswerTurnMovedError extends Error {
    mode;
    turnId;
    constructor(mode, turnId) {
        super(`Questionnaire v2 answer no longer targets the checked Turn (${mode} ${turnId})`);
        this.mode = mode;
        this.turnId = turnId;
        this.name = 'QuestionnaireAnswerTurnMovedError';
    }
}
function steerPreDelivery(plan) {
    if (plan.kind !== 'guarded')
        return undefined;
    const expected = plan.expected;
    return {
        accept: ({ mode, turnId }) => {
            const matches = expected.mode === 'activated'
                ? mode === 'activated'
                : mode === 'steered' && turnId === expected.turnId;
            if (!matches)
                throw new QuestionnaireAnswerTurnMovedError(mode, turnId);
        },
    };
}
/** Joins or starts a Turn; undefined when the session cannot start one and the answer queues. */
async function steerV2Answer(input) {
    const { deps, conversation, record, message, fields, plan } = input;
    const preDelivery = steerPreDelivery(plan);
    try {
        const steered = await conversation.ingress.steer({
            sessionId: record.sessionId,
            source: 'questionnaire',
            message,
            producerId: QUESTIONNAIRE_ANSWER_STEERING_PRODUCER,
            idempotencyKey: record.requestId,
            ...(preDelivery ? { preDelivery } : {}),
        });
        if (steered.mode === 'activated') {
            reportStartedTurn(record.sessionId, steered.turnId);
            await markV2Injected(deps, record.requestId, 'steer_activated');
            logger.info({
                ...fields,
                delivery: steered.mode,
                turnId: steered.turnId,
                routeReason: steerRouteReason(plan),
            }, 'Questionnaire v2 answer delivered');
        }
        else {
            logger.info({
                ...fields,
                delivery: steered.mode,
                turnId: steered.turnId,
                reason: 'awaiting_steering_consumption',
                routeReason: steerRouteReason(plan),
            }, 'Questionnaire v2 answer joined the running Turn; injected_at waits for consumption');
        }
        return steered.mode;
    }
    catch (error) {
        if (error instanceof QuestionnaireAnswerTurnMovedError) {
            // Nothing was delivered and the reserved receipt was released, so the
            // answer is still undelivered: queue it instead of losing it.
            logger.info({
                ...fields,
                delivery: 'queued',
                reason: 'turn_moved',
                routeReason: 'turn_moved',
                steerMode: error.mode,
                steerTurnId: error.turnId,
            }, 'Questionnaire v2 answer queued: the checked Turn is gone');
            return undefined;
        }
        if (!(error instanceof ConversationTurnRejectedError) ||
            TERMINAL_REJECTIONS.has(error.reason)) {
            throw error;
        }
        logger.info({
            ...fields,
            delivery: 'queued',
            reason: error.reason,
            routeReason: 'session_cannot_start_turn',
        }, 'Questionnaire v2 answer queued: session cannot start a Turn now');
    }
    return undefined;
}
async function queueV2Answer(deps, conversation, record, message) {
    const fields = {
        requestId: record.requestId,
        sessionId: record.sessionId,
        responseMode: record.responseMode,
        ...routeLogFields(record),
    };
    const identity = v2AnswerIdentity(record.requestId);
    try {
        const accepted = await conversation.ingress.submit({
            sessionId: record.sessionId,
            source: 'questionnaire',
            allowQueue: true,
            queuePlacement: 'front',
            clientRequestId: identity,
            dedupeKey: identity,
            message,
        });
        reportStartedTurn(record.sessionId, accepted?.turnId);
        // Secondary signal for the rare case where the queue hands the item to a
        // running Turn instead of admitting a new one (no admission hook fires).
        settleInBackground(markQueuedAnswerSettled(deps, record, accepted.completion, fields));
        return 'queued';
    }
    catch (error) {
        if (error instanceof ConversationTurnRejectedError && error.reason === 'duplicate') {
            logger.info({
                ...fields,
                delivery: 'already_queued',
                reason: 'duplicate',
                routeReason: 'queue_duplicate',
            }, 'Questionnaire v2 answer delivery skipped');
            return 'already_queued';
        }
        throw error;
    }
}
async function markQueuedAnswerSettled(deps, record, completion, fields) {
    let result;
    try {
        result = await completion;
    }
    catch (error) {
        logger.warn({ ...fields, reason: 'queued_completion_failed', err: error }, 'Questionnaire v2 queued answer completion failed');
        return;
    }
    if (result.status !== 'completed' && result.messages.length === 0) {
        logger.info({ ...fields, reason: 'queued_turn_not_started', status: result.status }, 'Questionnaire v2 queued answer was not delivered');
        return;
    }
    try {
        await markV2Injected(deps, record.requestId, 'queued_turn_settled');
    }
    catch (error) {
        // Detached work: report the failed bookkeeping instead of leaving an unhandled rejection.
        logger.warn({ ...fields, reason: 'queued_mark_injected_failed', err: error }, 'Questionnaire v2 queued answer could not be marked injected');
    }
}
/**
 * Checks both queue identities an answer can have: the front-of-queue
 * delivery (`questionnaire-reply:<id>`) and a steer the Turn system returned
 * to the queue after its Turn closed (batch identity, answer origin kept).
 */
async function hasQueuedAnswer(conversation, record) {
    const identity = v2AnswerIdentity(record.requestId);
    if (await conversation.ingress.findQueuedByClientRequestId(record.sessionId, identity)) {
        return true;
    }
    const queued = await conversation.ingress.listQueued(record.sessionId);
    return queued.some((item) => [item.message.origin, ...(item.batchOrigins ?? [])].some((origin) => isOrdinaryQuestionnaireResponseOrigin(origin) && origin.requestId === record.requestId));
}
/**
 * Writes `injected_at` once and publishes `questionnaire.state`. The CAS makes
 * concurrent signals (steer ACK + admission hook, admission + completion)
 * publish a single transition.
 */
export async function markV2Injected(deps, requestId, reason) {
    const marked = await deps.store.markInjectedOnce(requestId, deps.nowMs());
    const record = await deps.store.get(requestId);
    if (!marked || !record) {
        logger.info({ requestId, sessionId: record?.sessionId, reason: `${reason}:already_injected` }, 'Questionnaire v2 injected_at already set');
        return false;
    }
    publishQuestionnaireState(deps, record, reason);
    return true;
}
async function v2AnswerMessage(deps, record, reply) {
    const images = await recoverQuestionnaireImageAttachments(deps, record.sessionId, reply);
    return {
        content: [
            serializeQuestionnaireResponseMessage(record.request, reply, deps.resolveLocale?.()),
            ...images.notes,
        ].join('\n\n'),
        attachments: images.attachments,
        // The ordinary-response origin lets the queued item bypass the legacy
        // questionnaire queue gate and lets the admission hook find this row.
        origin: {
            kind: 'questionnaire-response',
            requestId: record.requestId,
            mode: 'questionnaire',
            purpose: 'ordinary',
            ...(record.request.requester?.runId?.trim()
                ? { continuedFromTurnId: record.request.requester.runId.trim() }
                : {}),
        },
        // The chat the question was asked in. A late answer returns there, and the
        // queued or started Turn carries it as its own reply target. The stored
        // origin is authoritative: the answer body never names a target, and
        // answering from the desktop does not move the reply to the desktop.
        ...(record.originChannelContext ? { channelContext: record.originChannelContext } : {}),
    };
}
//# sourceMappingURL=v2-answer-delivery.js.map