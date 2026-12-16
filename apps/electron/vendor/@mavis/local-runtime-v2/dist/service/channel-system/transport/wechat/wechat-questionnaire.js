/**
 * Migration copy (MR1) of v1 `channels/adapters/wechat/wechat-questionnaire.ts`.
 */
/**
 * WeChat numbered-text questionnaire helpers — split out from
 * `wechat-adapter.ts` so the adapter file stays within the 500-line layout
 * budget. WeChat has no rich card SDK, so the questionnaire surface is plain
 * text: render a numbered list, and accept an inbound reply ONLY when it is
 * a pure numbered answer.
 *
 * Anything else (`parseNumberedReply` → `null`) is not a questionnaire
 * answer: the adapter drops its pending entry for that chat and the runner
 * forwards the text to the agent as an ordinary message — parity with
 * Feishu, where chat text is never consumed by an open questionnaire card.
 */
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
import { pendingShellRequest } from '../../interaction/numbered-questionnaire.js';
export { formatQuestionnaireText, parseNumberedReply, } from '../../interaction/numbered-questionnaire.js';
/**
 * Record (or refuse) the per-chat pending a bare numbered reply is parsed
 * against, for the RENDER path.
 *
 * Lives here rather than on the adapter so `wechat-adapter.ts` stays inside
 * the layout line budget; the adapter owns the map and passes it in, exactly
 * as the Feishu recovery module takes the composition-owned interaction.
 *
 * A denied decision records NOTHING: a bare number must never be parsed
 * against an ask that lost the entry, while its row stays untouched and
 * answerable on desktop for the rest of its TTL.
 *
 * Restart recovery does NOT come through here: it shares one flow with Feishu
 * and Telegram (see `restoreAnswerEntryFromRow`), which owns its own kept /
 * denied / restored lines and calls {@link rememberWeChatPending} for the write.
 */
export function applyWeChatPendingDecision(scope) {
    const { input, createdAt, decision } = scope;
    if (decision.kind === 'denied') {
        logger.info({
            requestId: input.renderable.requestId,
            chatId: input.ctx.chatId,
            createdAt,
            reason: decision.reason,
        }, 'WeChat questionnaire delivered without an IM answer entry');
        return;
    }
    rememberWeChatPending({ ...scope, decision });
}
/**
 * Write the per-chat pending for a GRANTED decision.
 *
 * The one place the WeChat pending is built, so the render path and restart
 * recovery cannot disagree about the shape a bare numbered reply is parsed
 * against. Logging the displacement stays here because it is a property of the
 * write, not of the flow that asked for it.
 */
export function rememberWeChatPending(scope) {
    const { input, target, createdAt, decision } = scope;
    const pending = {
        requestId: input.renderable.requestId,
        platform: 'wechat',
        clientName: scope.clientName,
        chatId: input.ctx.chatId,
        ...(target.threadId ? { threadId: target.threadId } : {}),
        ...(scope.outboundMessageId ? { outboundMessageId: scope.outboundMessageId } : {}),
        request: pendingShellRequest(input.renderable),
        createdAt,
    };
    if (decision.supersededRequestId) {
        logger.info({
            requestId: pending.requestId,
            supersededRequestId: decision.supersededRequestId,
            chatId: pending.chatId,
        }, 'WeChat questionnaire superseded an older IM answer entry');
    }
    scope.pendingByChat.set(input.ctx.chatId, pending);
}
//# sourceMappingURL=wechat-questionnaire.js.map