import { LocalChannelClientUnavailableError, } from '../../../ingress/runner.js';
import { prepareChannelOutboundMessage } from '../../../delivery/outbound-message.js';
import { resolveFeishuCardBotName } from '../cards/feishu-card-header.js';
import { isUsableFeishuBinding } from '../feishu-adapter-utils.js';
import { FeishuSender } from './feishu-sender.js';
import { buildFeishuReplyDeliveryDeps, buildFeishuReplyDeliveryInput, deliverFeishuReply, } from './feishu-reply-delivery.js';
export class LocalFeishuChannelClient {
    id;
    platform = 'feishu';
    sender;
    senderFor;
    outboundStore;
    store;
    defaultAgentName;
    senderOptions;
    /**
     * Shared store of per-inbound-message "🤔 思考中…" cards. A send only ever
     * rewrites the card of the message it answers.
     */
    pendingThinkingStore;
    /**
     * Shared store of pending inbound ack reactions (keyed by inbound
     * messageId). Written by the WS dispatcher; consumed here to settle the
     * reaction once the final reply / questionnaire has been delivered.
     */
    pendingReactionStore;
    onQuestionnaireRendered;
    restoreAnswerEntry;
    resolvePatchReminderEnabled;
    constructor(options) {
        this.outboundStore = options.outboundStore;
        this.store = options.store;
        this.defaultAgentName = options.defaultAgentName;
        this.senderOptions = options.senderOptions ?? {};
        this.pendingThinkingStore = options.pendingThinkingStore;
        this.pendingReactionStore = options.pendingReactionStore;
        this.onQuestionnaireRendered = options.onQuestionnaireRendered;
        this.restoreAnswerEntry = options.restoreQuestionnaireAnswerEntry;
        this.resolvePatchReminderEnabled = options.resolvePatchReminderEnabled;
        this.id = options.clientName?.trim() || options.defaultAgentName.trim() || 'feishu-local';
    }
    /**
     * Restart recovery: rebuild the in-memory pending for a card this chat
     * already has on screen. No message is sent and no card is edited — a cold
     * start must never re-ask a question the user already has on screen.
     *
     * Absent seam → nothing to rebuild, which is the pre-existing behaviour for a
     * wiring that runs no Feishu questionnaire interaction at all.
     */
    async restoreQuestionnaireAnswerEntry(input) {
        if (!this.restoreAnswerEntry)
            return;
        await this.restoreAnswerEntry({ ctx: input.ctx, request: input.questionnaire });
    }
    sendText(input) {
        return this.sendMessage(input);
    }
    async sendMessage(input) {
        const outbound = prepareChannelOutboundMessage(input);
        try {
            const record = await this.requireRealBinding(outbound.ctx);
            await this.deliver(outbound, record);
            return await this.recordOutbound(outbound, 'sent');
        }
        catch (err) {
            // An audit failure is retained as an error, but the SDK/credential
            // failure remains observable to the runner. Never fabricate `sent` for
            // a missing exact edge or an unsuccessful platform call.
            await this.recordOutbound(outbound, 'error', 'CHANNEL_DELIVERY_FAILED');
            throw err;
        }
    }
    recordOutbound(input, status, error = input.error) {
        return this.outboundStore.append({
            ctx: input.ctx,
            text: input.text,
            status,
            ...(input.media && input.media.length > 0 ? { media: input.media } : {}),
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            ...(input.queueItemId ? { queueItemId: input.queueItemId } : {}),
            ...(error ? { error } : {}),
        });
    }
    async requireRealBinding(ctx) {
        const record = await this.store.get(agentNameFromContext(ctx, this.defaultAgentName));
        if (!isUsableFeishuBinding(record)) {
            throw new LocalChannelClientUnavailableError(ctx);
        }
        return record;
    }
    /**
     * Hand the message to the shared delivery so this client and
     * `FeishuPlatformAdapter` quote, patch and settle identically: a send only
     * ever rewrites the placeholder card of the inbound message it answers.
     */
    async deliver(input, record) {
        const result = await deliverFeishuReply(buildFeishuReplyDeliveryDeps({
            sender: this.ensureSender(record),
            clientName: this.id,
            botName: resolveFeishuCardBotName({
                agentName: record.agentName,
                clientName: this.id,
            }),
            ...(this.pendingThinkingStore ? { pendingThinkingStore: this.pendingThinkingStore } : {}),
            ...(this.pendingReactionStore ? { pendingReactionStore: this.pendingReactionStore } : {}),
            resolvePatchReminderEnabled: this.resolvePatchReminderEnabled,
            ...(this.onQuestionnaireRendered
                ? {
                    onQuestionnaireRendered: (event) => this.onQuestionnaireRendered?.({
                        chatId: event.chatId,
                        ...(event.chatType ? { chatType: event.chatType } : {}),
                        request: event.request,
                        messageId: event.messageId,
                        clientName: this.id,
                        replyTarget: event.replyTarget,
                    }),
                }
                : {}),
        }), buildFeishuReplyDeliveryInput(input));
        // A failed SDK call must reject the delivery so audit state cannot claim
        // a complete real-platform send.
        if (result.firstError)
            throw new Error(result.firstError);
    }
    ensureSender(record) {
        if (this.sender &&
            this.senderFor?.appId === record.appId &&
            this.senderFor.appSecret === record.appSecret) {
            return this.sender;
        }
        this.sender?.invalidateToken();
        this.sender = new FeishuSender(record.appId, record.appSecret, {
            ...this.senderOptions,
            clientName: this.id,
        });
        this.senderFor = { appId: record.appId, appSecret: record.appSecret };
        return this.sender;
    }
}
function agentNameFromContext(ctx, fallback) {
    const name = ctx.clientName.trim();
    if (!name || name.startsWith('platform:') || name === 'feishu-local')
        return fallback;
    return name;
}
//# sourceMappingURL=feishu-outbound-client.js.map