import { prepareChannelOutboundMessage } from '../../delivery/outbound-message.js';
import { assembleWeChatNotify } from '../../notify/notify-format.js';
import { appendLostEntryNotice } from '../../interaction/questionnaire-display.js';
/** A CDN upload that never answers would hang the whole notification round. */
const NOTIFY_UPLOAD_TIMEOUT_MS = 60_000;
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
    // ── Proactive notification edge (delivery/notify-sender.ts) ─────────────
    notifyContext(chatId) {
        return {
            platform: 'wechat',
            chatType: 'p2p',
            chatId,
            senderId: chatId,
            clientName: this.id,
        };
    }
    async deliveryChatId() {
        return undefined;
    }
    /** iLink refuses an outbound message without a context a user message opened. */
    hasPrivateContext(chatId) {
        return this.adapter.hasContextToken(chatId);
    }
    /** A refused context token is not the same as never having had one. */
    contextBlock(chatId) {
        return this.adapter.contextBlockFor(chatId);
    }
    /** Re-attach the structured facts the adapter recorded, so the notify layer can
     * classify the failure instead of parsing the audit row text. */
    notifyError(chatId, fallback) {
        const recorded = typeof this.adapter.notifyFailureFor === 'function'
            ? this.adapter.notifyFailureFor(chatId)
            : undefined;
        const error = new Error(fallback);
        if (recorded && typeof recorded === 'object') {
            for (const key of ['timedOut', 'ilinkRet', 'wechatInvalidation', 'httpStatus']) {
                if (key in recorded)
                    error[key] = recorded[key];
            }
            const cause = recorded.cause;
            if (cause !== undefined)
                error.cause = cause;
        }
        return error;
    }
    async botName() {
        return undefined;
    }
    /** WeChat has no group conversations on this transport. */
    async groupName() {
        return undefined;
    }
    /** The QR-authorized creator; their private chat is their own user id. */
    async verifiedCreator() {
        const creator = await this.adapter.getVerifiedCreator();
        if (!creator)
            return undefined;
        return { receiveId: creator.userId, receiveIdType: 'chat_id' };
    }
    async sendNotifyContent(input) {
        if (input.content.type !== 'text') {
            throw new Error(`WeChat notifications require text content, got ${input.content.type}`);
        }
        const result = await this.adapter.sendMessage({
            ctx: this.notifyContext(input.receiveId),
            text: assembleWeChatNotify(input.content.text ?? '', input.footer),
        });
        if (result.status === 'error') {
            throw this.notifyError(input.receiveId, result.error ?? 'WeChat delivery failed');
        }
    }
    async sendNotifyMedia(input) {
        const result = await this.adapter.sendMessage({
            ctx: this.notifyContext(input.receiveId),
            text: '',
            media: [input.ref],
            uploadTimeoutMs: NOTIFY_UPLOAD_TIMEOUT_MS,
        });
        // An adapter can report `status: 'sent'` and still carry the failure text it
        // got back; treating that as delivered would mark the file sent when the
        // platform never accepted it.
        if (result.status === 'error' || result.error) {
            throw this.notifyError(input.receiveId, result.error ?? 'WeChat delivery failed');
        }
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