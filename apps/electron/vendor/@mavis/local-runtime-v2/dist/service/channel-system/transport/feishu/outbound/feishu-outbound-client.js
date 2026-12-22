import { LocalChannelClientUnavailableError, } from '../../../ingress/runner.js';
import { prepareChannelOutboundMessage } from '../../../delivery/outbound-message.js';
import { resolveFeishuCardBotName } from '../cards/feishu-card-header.js';
import { isUsableFeishuBinding, sameWsCredentials, } from '../feishu-adapter-utils.js';
import { FeishuSender } from './feishu-sender.js';
import { buildFeishuReplyDeliveryDeps, buildFeishuReplyDeliveryInput, deliverFeishuReply, } from './feishu-reply-delivery.js';
import { buildNotifyCards } from '../cards/feishu-notify-card.js';
import { notifyContinuationLabel, notifyTagText } from '../../../notify/notify-format.js';
import { NOTIFY_CONTENT_TIMEOUT_MS, NOTIFY_MEDIA_TIMEOUT_MS, withNotifyTimeout, } from '../../../notify/notify-failure.js';
import { ImNotifyPartialContentError, } from '../../../notify/notify-sender.js';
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
    // ── Proactive notification edge (delivery/notify-sender.ts) ─────────────
    notifyAgentName() {
        return agentNameFromContext({ clientName: this.id }, this.defaultAgentName);
    }
    async requireNotifySender() {
        const record = await this.store.get(this.notifyAgentName());
        if (!isUsableFeishuBinding(record)) {
            throw new LocalChannelClientUnavailableError({ platform: 'feishu', clientName: this.id });
        }
        return this.ensureSender(record);
    }
    /**
     * The recorded creator chat. Feishu addresses a private notification by
     * `open_id` while its creator gate compares chat ids, so the gate has to see
     * the chat the creator actually DMed from.
     */
    async deliveryChatId() {
        const record = await this.store.get(this.notifyAgentName());
        return record?.creatorChatId;
    }
    /** Feishu needs no per-chat context: any bound app can open a DM. */
    hasPrivateContext() {
        return true;
    }
    async botName() {
        return (await this.requireNotifySender()).getBotName();
    }
    async groupName(groupId) {
        return (await this.requireNotifySender()).getChatName(groupId);
    }
    /**
     * The verified app-registration creator. `activeRegistrationCreator` already
     * refuses a proof that is not `ou_`-prefixed, so the extra guard here only
     * documents the wire contract this edge depends on.
     */
    async verifiedCreator() {
        const creator = await this.store.getVerifiedCreator(this.id);
        if (!creator?.openId.startsWith('ou_'))
            return undefined;
        return {
            receiveId: creator.openId,
            receiveIdType: 'open_id',
            ...(creator.chatId ? { gateChatId: creator.chatId } : {}),
        };
    }
    async sendNotifyContent(input) {
        if (input.content.type !== 'feishu_card') {
            throw new Error(`Feishu notifications require feishu_card content, got ${input.content.type}`);
        }
        const sender = await this.requireNotifySender();
        const cards = buildNotifyCards({
            title: input.content.title ?? '',
            color: input.content.color ?? 'blue',
            markdown: input.content.markdown ?? '',
            footer: input.footer,
            continuationLabel: notifyContinuationLabel(input.locale),
            tagText: notifyTagText(input.locale),
        });
        let sent = 0;
        for (const card of cards) {
            try {
                await withNotifyTimeout(sender.sendCard(input.receiveId, card, input.receiveIdType), NOTIFY_CONTENT_TIMEOUT_MS, 'feishu card');
            }
            catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                if (sent === 0)
                    throw error;
                throw new ImNotifyPartialContentError(sent, message);
            }
            sent += 1;
        }
    }
    async sendNotifyMedia(input) {
        const sender = await this.requireNotifySender();
        // `kind: 'file'` covers both an ordinary document and an image the size
        // ceiling already downgraded; both must reach `/im/v1/files`, because the
        // image endpoint refuses an oversized image on size alone.
        if (input.ref.kind === 'file') {
            await withNotifyTimeout(sender.sendMediaAsFile(input.receiveId, input.ref, input.receiveIdType), NOTIFY_MEDIA_TIMEOUT_MS, 'feishu file');
            return;
        }
        await withNotifyTimeout(sender.sendMedia(input.receiveId, input.ref, input.receiveIdType), NOTIFY_MEDIA_TIMEOUT_MS, 'feishu media');
    }
    ensureSender(record) {
        if (this.sender && sameWsCredentials(this.senderFor, record)) {
            return this.sender;
        }
        this.sender?.invalidateToken();
        this.sender = new FeishuSender(record.appId, record.appSecret, {
            ...this.senderOptions,
            ...(record.brand ? { brand: record.brand } : {}),
            clientName: this.id,
        });
        this.senderFor = { appId: record.appId, appSecret: record.appSecret, brand: record.brand };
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