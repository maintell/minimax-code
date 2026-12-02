import { prepareChannelOutboundMessage } from '../../delivery/outbound-message.js';
import { appendLostEntryNotice } from '../../interaction/questionnaire-display.js';
export class LocalWeChatChannelClient {
    outboundStore;
    adapter;
    id;
    platform = 'wechat';
    /**
     * ALL delivery goes through the exact bound iLink adapter. The adapter writes
     * the outbound audit store after the platform send result; there is no
     * unbound append-only fallback.
     */
    constructor(outboundStore, adapter) {
        this.outboundStore = outboundStore;
        this.adapter = adapter;
        this.id = adapter.clientName;
    }
    sendText(input) {
        return this.sendMessage(input);
    }
    async sendMessage(input) {
        return (await this.deliverOutbound(input, undefined)).message;
    }
    /**
     * Restart recovery: rebuild the numbered-reply capture and the IM answer
     * entry for an ask this chat already saw. No message is sent — a cold start
     * must never re-ask a question the user already has on screen.
     */
    async restoreQuestionnaireAnswerEntry(input) {
        const { toRenderableQuestionnaire } = await import('../../interaction/questionnaire-bridge.js');
        await this.adapter.restoreQuestionnaireAnswerEntry({
            ctx: input.ctx,
            renderable: toRenderableQuestionnaire(input.questionnaire),
        });
    }
    /**
     * Deliver an outbound that must carry a reserved lost-entry notice.
     *
     * The adapter owns the platform edge, so the notice is handed to it rather
     * than reserved here: a render that fails BEFORE the send must leave the
     * notice owed, and only the outbound boundary can release it on that path.
     */
    async sendMessageCarryingLostEntryNotice(input, notice) {
        return this.deliverOutbound(input, notice);
    }
    async deliverOutbound(input, notice) {
        const outbound = prepareChannelOutboundMessage(input);
        // Questionnaire branch — render via the adapter's WeChat questionnaire
        // helper (numbered-text fallback; WeChat has no native interactive
        // form). When the adapter is wired, prefer its renderQuestionnaire so
        // the pending submit-resolver bookkeeping (per-chat) stays correct.
        if (outbound.questionnaire) {
            const { toRenderableQuestionnaire } = await import('../../interaction/questionnaire-bridge.js');
            const renderable = toRenderableQuestionnaire(outbound.questionnaire);
            // Throws on any pre-send failure (unusable binding, missing context
            // token), which the outbound boundary turns into a released notice.
            await this.adapter.renderQuestionnaire({
                ctx: outbound.ctx,
                renderable,
                ...(notice ? { notice: notice.text } : {}),
            });
            return {
                message: await this.requireRecordedOutbound({ ctx: outbound.ctx }),
                noticeDelivered: true,
            };
        }
        await this.adapter.sendMessage({
            ctx: outbound.ctx,
            text: notice ? appendLostEntryNotice(outbound.text, notice.text) : outbound.text,
            ...(outbound.media ? { media: outbound.media } : {}),
            ...(outbound.sessionId ? { sessionId: outbound.sessionId } : {}),
            ...(outbound.queueItemId ? { queueItemId: outbound.queueItemId } : {}),
            ...(outbound.error ? { error: outbound.error } : {}),
        });
        const message = await this.requireRecordedOutbound(outbound);
        // The adapter records a failed platform send as an error row instead of
        // throwing, so the audit status is what says whether the body went out.
        return { message, noticeDelivered: message.status !== 'error' };
    }
    async requireRecordedOutbound(input) {
        const list = await this.outboundStore.list();
        const matched = [...list]
            .reverse()
            .find((message) => message.platform === 'wechat' &&
            message.clientName === this.id &&
            message.chatId === input.ctx.chatId &&
            (input.queueItemId ? message.queueItemId === input.queueItemId : true));
        if (matched)
            return matched;
        throw new Error('CHANNEL_OUTBOUND_RECORD_MISSING: wechat adapter completed without audit record');
    }
}
//# sourceMappingURL=wechat-outbound-client.js.map