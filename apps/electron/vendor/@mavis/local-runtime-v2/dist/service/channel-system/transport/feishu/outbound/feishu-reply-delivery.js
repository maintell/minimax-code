import { questionnaireReplyTargetOf } from '../../../interaction/questionnaire-answer-entry.js';
import { resolveQuestionnaireDisplayLanguage, } from '../../../interaction/questionnaire-display.js';
import { buildQuestionnaireCard, buildReplyCard } from '../cards/feishu-card.js';
import { isCoordinatorFeishuChannel, resolveFeishuCardBotName, } from '../cards/feishu-card-header.js';
import { errorMessage } from '../feishu-adapter-utils.js';
import { markFeishuReactionQueued, removeAckReaction, } from './feishu-reactions.js';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
import { isChannelEnglishLocale } from '../../../delivery/receipt-locale.js';
/** Written over a superseded placeholder card once its reply went out below. */
function supersededCardText() {
    return isChannelEnglishLocale() ? '✅ Replied below' : '✅ 已回复，见下方';
}
/** Written over a placeholder card whose message never got any reply at all. */
function unansweredCardText() {
    return isChannelEnglishLocale() ? 'Finished with no reply content' : '已结束，本轮没有回复内容';
}
/** Written over the placeholder card of a message consumed as a permission/questionnaire answer. */
function answerReceivedCardText() {
    return isChannelEnglishLocale() ? '✅ Answer received' : '✅ 已收到你的回答';
}
/** Reply card body for a turn that answered with media and no text. */
function mediaOnlyReplyText() {
    return isChannelEnglishLocale() ? '[Media sent]' : '[已发送媒体]';
}
/**
 * Elapsed threshold (3 min) after which an in-place placeholder PATCH sends a
 * follow-up text reminder.
 * @public Exercised directly by focused unit tests.
 */
export const FEISHU_PATCH_REMINDER_THRESHOLD_MS = 3 * 60_000;
const FEISHU_OPEN_ID_PATTERN = /^ou_[A-Za-z0-9_-]+$/u;
/**
 * Thread-reply option for a card that must land inside a Feishu thread/topic
 * (permission asks). Normal replies decide quoting and `reply_in_thread` from
 * the same ctx inside {@link deliverFeishuReply}.
 *
 * The anchor is the message the card answers (`ctx.sourceMessageId`). A
 * permission ask has none — its ctx comes from the permission bridge, which only
 * knows the chat and the thread the turn started in — so it falls back to the
 * newest inbound message of THAT thread, which is what keeps the card inside the
 * originating topic instead of the top-level conversation. No threadId, or
 * neither anchor available → `undefined` (top-level send).
 *
 * Lives with the delivery because that is what it decides: where a card lands.
 */
export function resolveFeishuThreadReply(input) {
    const threadId = input.ctx.threadId;
    if (!threadId)
        return undefined;
    const anchorId = input.ctx.sourceMessageId?.trim() ||
        // Same client namespace as the WS writer: it keys on the envelope's
        // `clientName`, which `normalizeInbound` stamps from the adapter's own.
        input.pendingThinkingStore?.getLatestInboundMessageId(input.clientName, input.ctx.chatId, threadId);
    if (!anchorId)
        return undefined;
    return { replyToMessageId: anchorId, inThread: true };
}
/**
 * Assemble the shared-delivery deps for one Feishu outbound surface.
 *
 * Both surfaces namespace the shared stores by their own client name and both
 * have to forward a rendered card to the host with the reply target the card
 * landed in, so this is the single place that builds the deps object. The
 * reply-target guard lives here too: the delivery reports the target only when
 * the input carried one, and a caller that runs no AskUser v2 answer entry must
 * not have a card forwarded with a re-derived key.
 */
export function buildFeishuReplyDeliveryDeps(input) {
    const { onQuestionnaireRendered } = input;
    return {
        sender: input.sender,
        clientName: input.clientName,
        ...(input.botName ? { botName: input.botName } : {}),
        ...(input.nowMs ? { nowMs: input.nowMs } : {}),
        ...(input.pendingThinkingStore ? { pendingThinkingStore: input.pendingThinkingStore } : {}),
        ...(input.pendingReactionStore ? { pendingReactionStore: input.pendingReactionStore } : {}),
        ...(input.resolvePatchReminderEnabled
            ? { resolvePatchReminderEnabled: input.resolvePatchReminderEnabled }
            : {}),
        ...(onQuestionnaireRendered
            ? {
                onQuestionnaireRendered: (event) => {
                    // Always supplied by buildFeishuReplyDeliveryInput; absent only for
                    // a caller that does not run the AskUser v2 answer entry.
                    if (!event.replyTarget)
                        return undefined;
                    return onQuestionnaireRendered({
                        chatId: event.chatId,
                        ...(event.chatType ? { chatType: event.chatType } : {}),
                        request: event.request,
                        messageId: event.messageId,
                        replyTarget: event.replyTarget,
                    });
                },
            }
            : {}),
    };
}
/**
 * Project one prepared outbound onto the shared-delivery input.
 *
 * The reply target is derived here rather than by each surface, so a
 * card-action click can never validate against a key that differs from the one
 * the host claimed the IM answer entry for.
 */
export function buildFeishuReplyDeliveryInput(outbound) {
    const questionnaire = outbound.questionnaire;
    return {
        ctx: outbound.ctx,
        text: outbound.text,
        ...(outbound.media ? { media: outbound.media } : {}),
        ...(questionnaire ? { questionnaire } : {}),
        ...(questionnaire
            ? { questionnaireReplyTarget: questionnaireReplyTargetOf(outbound.ctx) }
            : {}),
        ...(outbound.noticeKind ? { noticeKind: outbound.noticeKind } : {}),
        ...(outbound.replyScope ? { replyScope: outbound.replyScope } : {}),
    };
}
/**
 * Deliver one outbound message: questionnaire card, media, then the reply
 * card, then the inbound reaction transition. Never throws — the first
 * failure is reported on the result so each caller keeps its own contract.
 */
export async function deliverFeishuReply(deps, input) {
    const anchor = resolveReplyAnchor(input.ctx);
    const plan = planCardDelivery(deps, input, anchor);
    const result = { lastMessageId: '' };
    if (input.questionnaire) {
        logger.info({
            requestId: input.questionnaire.id,
            clientName: deps.clientName,
            chatId: input.ctx.chatId,
            inboundMessageId: anchor?.replyToMessageId ?? null,
            pendingThinkingMsgId: plan.mode === 'patch' ? plan.messageId : null,
        }, 'Feishu questionnaire delivery started');
        result.questionnaireDelivered = await deliverCardPart({
            deps,
            input,
            anchor,
            plan,
            card: buildQuestionnaireCard(input.questionnaire, deliveryCardBotName(deps, input.questionnaire.requester?.agentName)),
            request: input.questionnaire,
            result,
            kind: 'questionnaire',
        });
    }
    const mediaDelivered = await deliverMediaParts(deps, input, anchor, result);
    // A media-only reply still has to close out its placeholder card, or the grey
    // "🤔 思考中…" bubble stays in the chat forever. Only when at least one media
    // actually went out: an all-failed send leaves the card and the reaction alone.
    const cardText = input.text.trim() || (mediaDelivered ? mediaOnlyReplyText() : '');
    if (cardText && !input.questionnaire) {
        result.replyCardDelivered = await deliverCardPart({
            deps,
            input,
            anchor,
            plan,
            card: buildReplyCard(cardText, { botName: deliveryCardBotName(deps) }),
            result,
            kind: 'reply',
        });
    }
    // Nothing reached the chat (every part failed) → the turn is not answered,
    // so its ack reaction must stay exactly as the user last saw it.
    if (result.lastMessageId)
        await settleInboundReaction(deps, input);
    return result;
}
/**
 * Quote the inbound message this send answers; `undefined` when it has none.
 * Shared with the WS dispatcher so an inbound-side card and an outbound reply
 * can never disagree on where they anchor.
 */
export function resolveReplyAnchor(ctx) {
    const sourceMessageId = ctx.sourceMessageId?.trim();
    if (!sourceMessageId)
        return undefined;
    return { replyToMessageId: sourceMessageId, inThread: Boolean(ctx.threadId) };
}
/**
 * Which placeholder card — if any — this send may rewrite.
 *
 *   - notice for M      → M's own card, patched in place (or a fresh quoted card);
 *   - final reply for M → M's own card patched in place while M is still the
 *     newest inbound message of the chat, otherwise a fresh quoted card (so the
 *     user gets a new-message notification) plus a settled old card.
 */
function planCardDelivery(deps, input, anchor) {
    const inboundMessageId = anchor?.replyToMessageId;
    if (!inboundMessageId || input.replyScope === 'background')
        return { mode: 'none' };
    const store = deps.pendingThinkingStore;
    const card = store?.getCard(deps.clientName, inboundMessageId);
    if (!card)
        return { mode: 'fresh', inboundMessageId };
    if (input.noticeKind) {
        return {
            mode: 'patch',
            inboundMessageId,
            messageId: card.messageId,
            cardCreatedAtMs: card.createdAtMs,
        };
    }
    // Scoped to this message's own topic: a newer message in a SIBLING topic of
    // the same chat must not force a fresh quoted card here.
    const latest = store?.getLatestInboundMessageId(deps.clientName, input.ctx.chatId, input.ctx.threadId);
    // An unknown newest message is treated as "still the newest": only a KNOWN
    // newer inbound forces the fresh quoted card, so a chat that never recorded
    // one keeps today's single-bubble behaviour.
    if (latest === undefined || latest === inboundMessageId) {
        return {
            mode: 'patch',
            inboundMessageId,
            messageId: card.messageId,
            cardCreatedAtMs: card.createdAtMs,
        };
    }
    return { mode: 'fresh', inboundMessageId, settleMessageId: card.messageId };
}
/** Patch the owned card, else send a fresh quoted card and settle the old one. */
async function deliverCardPart(part) {
    const { deps, input, anchor, card, result } = part;
    const plan = claimPlaceholder(deps, part.plan);
    try {
        if (plan.mode === 'patch' && (await patchOwnCard(deps, plan, card))) {
            result.lastMessageId = plan.messageId;
            if (part.request) {
                logger.info({ clientName: deps.clientName, messageId: plan.messageId }, 'Feishu questionnaire patched thinking card');
            }
            await notifyQuestionnaireRendered(deps, part, plan.messageId);
            await maybeSendLongTurnPatchReminder({ deps, input, plan, kind: part.kind });
            return true;
        }
        const sent = await deps.sender.sendCard(input.ctx.chatId, card, 'chat_id', anchor);
        if (sent?.messageId)
            result.lastMessageId = sent.messageId;
        await notifyQuestionnaireRendered(deps, part, sent?.messageId);
        logCardSent(deps, input, anchor, sent?.messageId);
        if (plan.mode === 'fresh')
            await settleSupersededCard(deps, plan);
        return Boolean(sent?.messageId);
    }
    catch (err) {
        result.firstError ??= errorMessage(err);
        return false;
    }
}
/** One line per card send, so a later "which card went where" is answerable. */
function logCardSent(deps, input, anchor, cardMessageId) {
    logger.info({
        decision: anchor ? 'fresh_quoted_card' : 'plain_send',
        clientName: deps.clientName,
        chatId: input.ctx.chatId,
        inboundMessageId: anchor?.replyToMessageId ?? null,
        noticeKind: input.noticeKind ?? null,
        cardMessageId: cardMessageId ?? null,
    }, 'Feishu outbound card sent');
}
/**
 * Take the placeholder card before the first await of a card write.
 *
 * Two deliveries for the same message can overlap: ask_user sends its
 * questionnaire while the Turn is still running, and the Turn's text reply
 * follows as soon as it ends — often before Feishu has answered the
 * questionnaire PATCH. Planning only reads the store, so both would patch the
 * same card and the later one would erase the other. Removing the entry here
 * (synchronously) makes the first writer the owner; a later one finds the card
 * gone and sends a fresh quoted card instead.
 */
function claimPlaceholder(deps, plan) {
    const store = deps.pendingThinkingStore;
    if (plan.mode === 'none' || !store)
        return plan;
    const owned = plan.mode === 'patch' ? plan.messageId : plan.settleMessageId;
    if (!owned)
        return plan;
    if (store.getCard(deps.clientName, plan.inboundMessageId)?.messageId === owned) {
        store.deleteCard(deps.clientName, plan.inboundMessageId);
        return plan;
    }
    return { mode: 'fresh', inboundMessageId: plan.inboundMessageId };
}
/** The entry was claimed already; a failed PATCH falls back to a fresh card. */
async function patchOwnCard(deps, plan, card) {
    try {
        await deps.sender.patchCard(plan.messageId, card);
    }
    catch (err) {
        logger.warn({
            clientName: deps.clientName,
            inboundMessageId: plan.inboundMessageId,
            cardMessageId: plan.messageId,
            err: errorMessage(err),
        }, 'Feishu placeholder card patch failed; sending a fresh quoted card');
        return false;
    }
    logger.info({
        decision: 'patch_in_place',
        clientName: deps.clientName,
        inboundMessageId: plan.inboundMessageId,
        cardMessageId: plan.messageId,
    }, 'Feishu outbound rewrote its own placeholder card');
    return true;
}
/** Point a superseded placeholder card at the reply that replaced it. */
async function settleSupersededCard(deps, plan) {
    const settleMessageId = plan.settleMessageId;
    if (!settleMessageId)
        return;
    try {
        await deps.sender.patchCard(settleMessageId, buildReplyCard(supersededCardText(), { botName: deliveryCardBotName(deps) }));
        logger.info({
            decision: 'settled_superseded_card',
            clientName: deps.clientName,
            inboundMessageId: plan.inboundMessageId,
            cardMessageId: settleMessageId,
        }, 'Feishu superseded placeholder card settled');
    }
    catch (err) {
        logger.warn({
            clientName: deps.clientName,
            inboundMessageId: plan.inboundMessageId,
            cardMessageId: settleMessageId,
            err: errorMessage(err),
        }, 'Feishu superseded placeholder card could not be settled');
    }
}
/**
 * Close out the placeholder card of an inbound message that gets no reply of
 * its own — its Turn ended without output, it never became a Turn, or it was
 * consumed as an answer to a pending ask.
 *
 * `kind` picks the terminal text: `'unanswered'` (default) for a message that
 * got nothing at all, `'answered'` for one whose text WAS accepted as a
 * permission / questionnaire reply. Both close the card the same way; only the
 * wording differs, because "no reply content" would misreport an accepted
 * answer as a dropped one.
 *
 * The store is the source of truth, so this is a no-op the moment a reply or a
 * notice already consumed the card. That is what keeps it from racing a
 * delivery that is still to come: callers only reach it once nothing else will
 * be sent for that message. Best-effort — the entry is dropped either way,
 * because nothing will retry a card that is already stale.
 */
function deliveryCardBotName(deps, agentName) {
    return resolveFeishuCardBotName({
        botName: deps.botName,
        clientName: deps.clientName,
        agentName,
    });
}
export async function settleUnansweredFeishuCard(deps, ctx, kind = 'unanswered') {
    const inboundMessageId = ctx.sourceMessageId?.trim();
    const store = deps.pendingThinkingStore;
    if (!inboundMessageId || !store)
        return;
    const card = store.getCard(deps.clientName, inboundMessageId);
    if (!card)
        return;
    store.deleteCard(deps.clientName, inboundMessageId);
    const cardText = kind === 'answered' ? answerReceivedCardText() : unansweredCardText();
    try {
        await deps.sender.patchCard(card.messageId, buildReplyCard(cardText, { botName: deliveryCardBotName(deps) }));
        logger.info({
            decision: 'settled_unanswered_card',
            settleKind: kind,
            clientName: deps.clientName,
            inboundMessageId,
            cardMessageId: card.messageId,
        }, 'Feishu unanswered placeholder card closed out');
    }
    catch (err) {
        logger.warn({
            clientName: deps.clientName,
            inboundMessageId,
            cardMessageId: card.messageId,
            err: errorMessage(err),
        }, 'Feishu unanswered placeholder card could not be closed out');
    }
}
/**
 * Media is sent in order; each failure records the first error only. Returns
 * whether at least one attachment actually reached the chat.
 */
async function deliverMediaParts(deps, input, anchor, result) {
    let delivered = false;
    for (const ref of input.media ?? []) {
        try {
            const sent = await deps.sender.sendMedia(input.ctx.chatId, ref, 'chat_id', anchor);
            if (sent?.messageId)
                result.lastMessageId = sent.messageId;
            delivered = true;
        }
        catch (err) {
            result.firstError ??= errorMessage(err);
        }
    }
    return delivered;
}
/**
 * Settle the inbound ack reaction for this send:
 *   - queued notice  → `OnIt` becomes `OneSecond` (never removed);
 *   - steered notice → removed, the "已补充" card is the confirmation;
 *   - final reply    → removed;
 *   - wake reply     → untouched.
 */
async function settleInboundReaction(deps, input) {
    const inboundMessageId = input.ctx.sourceMessageId;
    if (!inboundMessageId || input.replyScope === 'background')
        return;
    const sender = deps.sender;
    if (input.noticeKind === 'queued') {
        await markFeishuReactionQueued({
            store: deps.pendingReactionStore,
            inboundMessageId,
            add: (messageId, emojiType) => sender.addReaction(messageId, emojiType),
            remove: (messageId, reactionId) => sender.removeReaction(messageId, reactionId),
        });
        return;
    }
    await removeAckReaction({
        store: deps.pendingReactionStore,
        inboundMessageId,
        remove: (messageId, reactionId) => sender.removeReaction(messageId, reactionId),
    });
}
async function notifyQuestionnaireRendered(deps, part, messageId) {
    const request = part.request;
    if (!request || !messageId)
        return;
    const replyTarget = part.input.questionnaireReplyTarget;
    // Awaited: the host claims the IM answer entry here, and a click that raced
    // an unsettled claim would be rejected as "not the newest".
    await deps.onQuestionnaireRendered?.({
        chatId: part.input.ctx.chatId,
        ...(part.input.ctx.chatType ? { chatType: part.input.ctx.chatType } : {}),
        request,
        messageId,
        ...(replyTarget ? { replyTarget } : {}),
    });
}
function patchReminderBodyText(kind, language) {
    if (kind === 'questionnaire') {
        return language === 'zh' ? '任务待确认，请查看卡片。' : 'Action needed. Please check the card.';
    }
    return language === 'zh'
        ? '任务已完成，请查看结果。'
        : 'Task completed. Please check the result.';
}
function buildPatchReminderText(ctx, kind) {
    const bodyText = patchReminderBodyText(kind, resolveQuestionnaireDisplayLanguage());
    const rawOpenId = (ctx.feishuSenderOpenId ?? ctx.senderId)?.trim();
    if (rawOpenId && FEISHU_OPEN_ID_PATTERN.test(rawOpenId)) {
        return `<at user_id="${rawOpenId}"></at> ${bodyText}`;
    }
    return bodyText;
}
function resolveDeliveryNowMs(deps) {
    if (deps.nowMs)
        return deps.nowMs();
    if (deps.pendingThinkingStore)
        return deps.pendingThinkingStore.currentTimeMs();
    return Date.now();
}
/**
 * Feishu card PATCHes trigger no OS notification. When an original thinking
 * placeholder card is patched in place after >= 3 min for a real reply or
 * questionnaire (never notices or empty/superseded settles), send one best-effort
 * text ping in-thread under the patched card so main chat streams stay uncluttered.
 *
 * The switch itself is resolved by {@link resolvePatchReminderEnabled}: an
 * explicit user choice wins, and only an unset one falls back to the per-agent
 * default (coordinator off, everyone else on).
 */
async function maybeSendLongTurnPatchReminder(scope) {
    const { deps, input, plan, kind } = scope;
    if (input.noticeKind)
        return;
    const elapsedMs = resolveDeliveryNowMs(deps) - plan.cardCreatedAtMs;
    if (elapsedMs < FEISHU_PATCH_REMINDER_THRESHOLD_MS)
        return;
    let explicit;
    try {
        explicit = await deps.resolvePatchReminderEnabled?.();
    }
    catch {
        explicit = undefined;
    }
    const enabled = typeof explicit === 'boolean'
        ? explicit
        : !isCoordinatorFeishuChannel({
            botName: deps.botName,
            clientName: deps.clientName,
            agentName: input.questionnaire?.requester?.agentName,
        });
    if (!enabled) {
        logger.info({
            clientName: deps.clientName,
            chatId: input.ctx.chatId,
            cardMessageId: plan.messageId,
            kind,
            elapsedMs,
        }, 'Feishu long-turn patch reminder skipped (disabled)');
        return;
    }
    const reminderText = buildPatchReminderText(input.ctx, kind);
    const thread = { replyToMessageId: plan.messageId, inThread: true };
    try {
        const reminder = await deps.sender.sendText(input.ctx.chatId, reminderText, 'chat_id', thread);
        logger.info({
            clientName: deps.clientName,
            chatId: input.ctx.chatId,
            cardMessageId: plan.messageId,
            reminderMessageId: reminder?.messageId ?? null,
            kind,
            elapsedMs,
        }, 'Feishu long-turn patch reminder sent');
    }
    catch (err) {
        logger.warn({
            clientName: deps.clientName,
            chatId: input.ctx.chatId,
            cardMessageId: plan.messageId,
            kind,
            elapsedMs,
            err: errorMessage(err),
        }, 'Feishu long-turn patch reminder failed');
    }
}
//# sourceMappingURL=feishu-reply-delivery.js.map