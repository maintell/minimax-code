import { KeyedOperationQueue } from '../../../infra/util/keyed-operation-queue.js';
import { logger } from '../../../infra/logging/logger.js';
import { questionnaireReplyTargetKey, questionnaireReplyTargetOf, } from '../../../service/channel-system/index.js';
/**
 * Per-reply-target FIFO for outbound asks.
 *
 * The model can emit several ask_user tool calls in one step. Each one persists
 * its row and then calls this delivery helper, and without a queue the sends
 * race — whichever finishes first is the one the chat shows on top, so the chat
 * order contradicts creation order. Telegram and Feishu only render the asks in
 * the wrong order (their replies name the questionnaire they belong to), but
 * WeChat answers the NEWEST ask of a target by bare number, so a reversed chat
 * order makes the user answer one questionnaire and land on another.
 *
 * The shared {@link KeyedOperationQueue} owns the semantics: the key is claimed
 * synchronously (so queue order is call order, and `emitQuestionnaireAsk` calls
 * this helper synchronously right after the row is persisted, so queue order is
 * creation order), a failed predecessor never blocks or poisons the next task,
 * and a key is dropped as soon as its chain drains.
 */
const deliveryQueue = new KeyedOperationQueue();
/**
 * Request ids of asks without persisted `originChannelContext` (e.g. Bunny task asks or
 * system-woken/continuation-turn asks) that were delivered to an IM chat. Retained across
 * turn completion so terminal state notifications still project to IM cards even after
 * the asking turn's active source is cleared (async `ask_user` answered later on desktop).
 */
const deliveredTaskChannelRequestIds = new Set();
export function hasDeliveredTaskChannelQuestionnaire(requestId) {
    return deliveredTaskChannelRequestIds.has(requestId);
}
export function forgetDeliveredTaskChannelQuestionnaire(requestId) {
    deliveredTaskChannelRequestIds.delete(requestId);
}
/**
 * Reply targets with an ask delivery in flight or queued.
 *
 * @internal Exported only for focused tests.
 */
export function pendingQuestionnaireDeliveryTargets() {
    return deliveryQueue.size;
}
/**
 * The reply-target key of a persisted origin context.
 *
 * The rule itself (platform + client + chat + normalized thread, where a blank
 * thread id and an absent one are the same target) belongs to the channel
 * layer's `questionnaireReplyTargetOf` / `questionnaireReplyTargetKey`, which
 * this reuses rather than rebuilding. The persisted lookup applies the same
 * rule in SQL — `ORIGIN_CHANNEL_TARGET_MATCH_SQL` in
 * `infra/legacy-db/questionnaire-request-queries.ts` — so the two cannot
 * disagree about whether two asks share a reply target.
 *
 * The row stores `platform` as a plain string, but it was written from a
 * `LocalChannelContext` whose platform is a `ChannelPlatform`.
 */
function replyTargetKey(ctx) {
    return questionnaireReplyTargetKey(questionnaireReplyTargetOf({ ...ctx, platform: ctx.platform }));
}
/**
 * The request as the IM transports must see it.
 *
 * `response_mode` and `createdAt` live on the ROW, not always on the stored
 * request payload, and the channel side needs both: `createdAt` is the only
 * ordering key for "which questionnaire may be answered from IM", and
 * `responseMode` decides whether the static behaviour copy is rendered at all.
 * `syncWaiting` is deliberately NOT synthesised here — missing means unknown,
 * and a later `questionnaire.state` is what makes it true.
 */
function questionnaireForChannel(record) {
    return {
        ...record.request,
        createdAt: record.request.createdAt ?? record.createdAt,
        status: record.status,
        ...(record.responseMode ? { responseMode: record.responseMode } : {}),
        ...(record.answeredAt !== undefined ? { answeredAt: record.answeredAt } : {}),
        ...(record.injectedAt !== undefined ? { injectedAt: record.injectedAt } : {}),
    };
}
async function sendQuestionnaireAsk(host, record, ctx) {
    try {
        // raised = the ask targeted an IM channel; delivered = message sent.
        host.metrics?.incr('channel_ask_user_total', { channel: ctx.platform, phase: 'raised' });
        const outcome = await host.sendQuestionnaireMessage({
            ctx,
            text: record.request.title ?? record.request.steps[0]?.question ?? '',
            questionnaire: questionnaireForChannel(record),
            sessionId: record.sessionId,
        });
        if (outcome !== 'sent')
            return;
        host.metrics?.incr('channel_ask_user_total', { channel: ctx.platform, phase: 'delivered' });
    }
    catch (err) {
        host.emitBusEvent('questionnaire.delivery_failed', {
            requestId: record.requestId,
            sessionId: record.sessionId,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
/**
 * Restart recovery: rebuild an IM answer entry WITHOUT sending a message.
 *
 * A cold start must never re-ask a question the user already saw, so NO
 * platform is sent anything here, and no lost-entry notice rides along (there
 * is no message to carry it).
 *
 * Every platform that renders a questionnaire needs its entry rebuilt, for a
 * different reason each: WeChat's bare numbered reply names no questionnaire at
 * all, while Feishu and Telegram do name theirs in the click but validate it
 * against an in-memory pending that a restart drops. Without a rebuilt entry an
 * old card / button on a still-open ask can only be told to answer on desktop.
 * A platform whose client does not implement the capability keeps that
 * read-only behaviour.
 *
 * WHICH row may reopen is the answer-entry registry's decision, from the
 * persisted order: the newest ask of the reply target that is still `pending`
 * with no recorded skip. A newer row that was answered, expired or skipped
 * therefore blocks an older pending row from inheriting the entry.
 */
async function restoreQuestionnaireAsk(host, record, ctx) {
    const restore = host.restoreQuestionnaireAnswerEntry;
    // Every branch below reports itself: a restart replay that rebuilds no entry
    // used to be completely silent, so "did recovery reach the platform at all"
    // could not be answered from logs.
    const base = { requestId: record.requestId, platform: ctx.platform };
    if (!restore) {
        logger.info({ ...base, reason: 'no_restore_capability' }, 'Questionnaire IM answer entry recovery skipped');
        return;
    }
    try {
        const outcome = await restore({
            ctx,
            questionnaire: questionnaireForChannel(record),
            sessionId: record.sessionId,
        });
        logger.info({ ...base, reason: outcome }, outcome === 'restored'
            ? 'Questionnaire IM answer entry recovery restored'
            : 'Questionnaire IM answer entry recovery unavailable');
    }
    catch (err) {
        logger.warn({ ...base, err, reason: 'restore_threw' }, 'Questionnaire IM answer entry recovery failed');
        host.emitBusEvent('questionnaire.delivery_failed', {
            requestId: record.requestId,
            sessionId: record.sessionId,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
export function deliverQuestionnaireAskToChannel(host, record, deliveryReason = 'created') {
    const ctx = record.originChannelContext;
    if (!ctx) {
        // A desktop ask has no IM surface, unless it belongs to a Bunny task
        // dispatched from a chat. Recovery sends nothing, so a task ask has no
        // entry to rebuild: the row keeps no chat and the answer stays desktop-side.
        if (deliveryReason === 'recovery' || !host.resolveTaskChannel)
            return Promise.resolve();
        // The task chat is looked up asynchronously, so the session slot is claimed
        // synchronously to keep call order among one task's asks.
        return deliveryQueue.run(`task:${record.sessionId}`, () => sendTaskQuestionnaireAsk(host, record));
    }
    return deliveryQueue.run(replyTargetKey(ctx), () => deliveryReason === 'recovery'
        ? restoreQuestionnaireAsk(host, record, ctx)
        : sendQuestionnaireAsk(host, record, ctx));
}
/**
 * A Bunny task ask goes to the chat the task was dispatched from. Only delivery
 * reads the task chat; the record keeps no chat, so the answer still resumes the
 * task as a desktop Turn and its replies stay on the desktop.
 */
async function sendTaskQuestionnaireAsk(host, record) {
    let ctx;
    try {
        ctx = await host.resolveTaskChannel?.(record.sessionId, record.request.requester?.runId);
    }
    catch (err) {
        host.emitBusEvent('questionnaire.delivery_failed', {
            requestId: record.requestId,
            sessionId: record.sessionId,
            error: err instanceof Error ? err.message : String(err),
        });
        return;
    }
    if (!ctx)
        return;
    deliveredTaskChannelRequestIds.add(record.requestId);
    const taskChat = ctx;
    await deliveryQueue.run(replyTargetKey(taskChat), () => sendQuestionnaireAsk(host, record, taskChat));
}
//# sourceMappingURL=host-questionnaire-delivery.js.map