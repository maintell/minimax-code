import { settleInBackground } from '../../infra/async/settle.js';
import { logger } from '../../infra/logging/logger.js';
import { LocalQuestionnaireService, questionnaireState, } from '../../service/questionnaire/index.js';
import { questionnaireReplyTargetOf } from '../../service/channel-system/index.js';
export function createChannelQuestionnaireStatePort(host) {
    const readRecord = (requestId) => host.questionnaireServiceDeps().store.get(requestId);
    return {
        async getQuestionnaireFacts(requestId) {
            const record = await readRecord(requestId);
            return record ? factsOf(record) : undefined;
        },
        async findLatestQuestionnaireForRequest(requestId) {
            const anchor = await readRecord(requestId);
            // A desktop ask (or a row already deleted) has no IM reply target, so
            // there is no "newest for this chat" question to answer.
            const channelContext = replyTargetOf(anchor);
            if (!anchor || !channelContext)
                return undefined;
            const latest = await new LocalQuestionnaireService(host.questionnaireServiceDeps()).findLatestChannelQuestionnaireForRequest({ requestId, channelContext });
            return latest ? factsOf(latest) : undefined;
        },
        subscribeQuestionnaireState(handler) {
            const subscribe = host.subscribeQuestionnaireStates;
            if (!subscribe)
                return () => undefined;
            return subscribe((notification) => {
                // Fire-and-forget: the committed state must never wait on a chat lookup,
                // and a projection failure must not surface as a state error.
                const project = async () => {
                    try {
                        await projectStateNotification(host, notification, handler);
                    }
                    catch (err) {
                        logger.warn({ err, requestId: notification.record.requestId }, 'Questionnaire state projection failed');
                    }
                };
                settleInBackground(project());
            });
        },
    };
}
async function projectStateNotification(host, notification, handler) {
    const { record, state, dismissReason } = notification;
    const wasDelivered = !record.originChannelContext && host.wasDeliveredToTaskChannel?.(record.requestId) === true;
    if (!record.originChannelContext &&
        !wasDelivered &&
        !(await renderedToTaskChannel(host, record))) {
        // A desktop ask: no IM surface rendered it, so nothing may be projected.
        logger.info({ requestId: record.requestId, reason: 'no_origin_channel_context' }, 'Questionnaire state notification skipped: row has no IM reply target');
        return;
    }
    if (wasDelivered && state.status !== 'pending') {
        host.forgetDeliveredTaskChannel?.(record.requestId);
    }
    handler(factsOf(record, state, dismissReason));
}
/**
 * Whether this row was delivered to an IM chat that its own columns do not name.
 *
 * A Bunny task ask, and a system-woken Bunny main conversation ask, carry no
 * `originChannelContext`: their chat is resolved at delivery time from the task or
 * the asking Turn's source. The adapter that rendered the card tracks it by request
 * id, so the projection itself needs no address — only the fact that a surface
 * exists. Without this check such a card keeps its pending appearance after the
 * user answered it on the desktop or it timed out.
 */
async function renderedToTaskChannel(host, record) {
    const resolve = host.resolveTaskChannel;
    if (!resolve)
        return false;
    try {
        return Boolean(await resolve(record.sessionId, record.request.requester?.runId));
    }
    catch (err) {
        logger.warn({ err, requestId: record.requestId, reason: 'task_channel_lookup_failed' }, 'Questionnaire state notification could not resolve the ask chat; not projected');
        return false;
    }
}
function factsOf(record, state, dismissReason) {
    // Provenance of the persisted reply, read off the row this port already
    // loads. Only the automatic Goal selection is a fact the IM copy has to
    // distinguish; everything else stays "a human answered it".
    const answeredAutomatically = record.replyPayload?.source === 'automatic_timeout';
    const originChatId = record.originChannelContext?.chatId?.trim();
    const originChatType = record.originChannelContext?.chatType?.trim();
    return {
        requestId: record.requestId,
        // The session the row belongs to. A card that outlived its render has no
        // in-memory pending left to name it, and authorization has to resolve the
        // session from the persisted row instead of trusting the click.
        sessionId: record.sessionId,
        ...(originChatId ? { chatId: originChatId } : {}),
        ...(originChatType ? { chatType: originChatType } : {}),
        createdAt: record.createdAt,
        // The committed state wins when present: it is what the service just
        // wrote, while a plain row read here is a point-in-time snapshot.
        state: state ?? questionnaireState(record),
        ...(answeredAutomatically ? { answeredAutomatically: true } : {}),
        // Notification-only fact, so it is passed in rather than read off the row:
        // a plain row read has no reason to report and must not invent one.
        ...(dismissReason ? { dismissReason } : {}),
    };
}
/**
 * The IM chat this ask was created for, from the persisted origin context.
 *
 * The normalization (a blank thread id and an absent one are the same target)
 * belongs to the channel layer's `questionnaireReplyTargetOf`, which this
 * reuses; the persisted lookup applies the same rule in SQL
 * (`ORIGIN_CHANNEL_TARGET_MATCH_SQL`).
 *
 * The row stores `platform` as a plain string, but it was written from a
 * `LocalChannelContext` whose platform is a `ChannelPlatform`.
 */
function replyTargetOf(record) {
    const ctx = record?.originChannelContext;
    if (!ctx)
        return undefined;
    return questionnaireReplyTargetOf({ ...ctx, platform: ctx.platform });
}
//# sourceMappingURL=questionnaire-state-port.js.map