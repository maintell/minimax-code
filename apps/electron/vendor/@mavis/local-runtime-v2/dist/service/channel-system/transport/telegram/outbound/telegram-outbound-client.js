/**
 * Telegram outbound client (runner-facing `LocalMultiChannelClient`).
 *
 * Migration copy (MR1): outbound-client half of v1 `channels/telegram.ts`
 * (proposal §4 splits that mixed file). The HTTP Api class stays with v1
 * until the MR3 delivery takeover.
 */
import { detach, settleQuietly } from '../../../settle.js';
import { LocalChannelClientUnavailableError, } from '../../../ingress/runner.js';
import { prepareChannelOutboundMessage } from '../../../delivery/outbound-message.js';
import { assembleTelegramNotify } from '../../../notify/notify-format.js';
import { NOTIFY_CONTENT_TIMEOUT_MS, NOTIFY_MEDIA_TIMEOUT_MS, withNotifyTimeout, } from '../../../notify/notify-failure.js';
import { ImNotifyPartialContentError, } from '../../../notify/notify-sender.js';
import { sendTelegramQuestionnaireFallback } from '../questionnaire/telegram-questionnaire-legacy-delivery.js';
import { SingleReplyQuote, toTelegramReplyAnchor } from './telegram-sender.js';
export class LocalTelegramChannelClient {
    outboundStore;
    resolveSend;
    adapter;
    id;
    platform = 'telegram';
    constructor(outboundStore, resolveSend, clientName, 
    /** Delegates questionnaire delivery so pending + callback decoding share one adapter. */
    adapter) {
        this.outboundStore = outboundStore;
        this.resolveSend = resolveSend;
        this.adapter = adapter;
        this.id = clientName.trim();
    }
    /**
     * Bot display name recorded at bind time. Set by the owner that constructed
     * this client so the constructor stays at four parameters.
     */
    setBotNameResolver(resolve) {
        this.resolveBotName = resolve;
    }
    resolveBotName;
    // ── Proactive notification edge (delivery/notify-sender.ts) ───────────────
    notifyContext(chatId) {
        return {
            platform: 'telegram',
            chatType: 'private',
            chatId,
            senderId: chatId,
            clientName: this.id,
        };
    }
    async deliveryChatId() {
        return undefined;
    }
    /** Telegram bots can open a DM at any time. */
    hasPrivateContext() {
        return true;
    }
    async botName() {
        return this.resolveBotName?.();
    }
    async groupName(groupId) {
        const resolved = await this.resolveSend(this.notifyContext(groupId));
        return resolved ? resolved.sender.getChatTitle(groupId) : undefined;
    }
    /**
     * Telegram records no registration creator, so a coordinator route has no
     * verified identity to notify. Inbound is refused for the same reason.
     */
    async verifiedCreator() {
        return undefined;
    }
    async sendNotifyContent(input) {
        if (input.content.type !== 'telegram_rich') {
            throw new Error(`Telegram notifications require telegram_rich content, got ${input.content.type}`);
        }
        const resolved = await this.resolveSend(this.notifyContext(input.receiveId));
        if (!resolved) {
            throw new LocalChannelClientUnavailableError({ platform: 'telegram', clientName: this.id });
        }
        const markdown = assembleTelegramNotify(input.content.markdown ?? '', input.footer);
        let sent = 0;
        try {
            // A proactive notification answers nothing, so it never quotes an
            // inbound message; only the chunk counter is passed.
            await withNotifyTimeout(resolved.sender.sendRichTextTracked(resolved.chatId, markdown, (count) => {
                sent = count;
            }), NOTIFY_CONTENT_TIMEOUT_MS, 'telegram body');
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (sent === 0)
                throw error;
            throw new ImNotifyPartialContentError(sent, message);
        }
    }
    async sendNotifyMedia(input) {
        const resolved = await this.resolveSend(this.notifyContext(input.receiveId));
        if (!resolved) {
            throw new LocalChannelClientUnavailableError({ platform: 'telegram', clientName: this.id });
        }
        await withNotifyTimeout(resolved.sender.sendMedia(resolved.chatId, input.ref), NOTIFY_MEDIA_TIMEOUT_MS, 'telegram media');
    }
    /** Per-chat typing-refresh timers; Telegram clears chat actions after ~5s. */
    typingTimers = new Map();
    async sendText(input) {
        return this.sendMessage(input);
    }
    async sendMessage(input) {
        const outbound = prepareChannelOutboundMessage(input);
        try {
            await this.deliver(outbound);
            return await this.recordOutbound(outbound, 'sent');
        }
        catch (err) {
            await this.recordOutbound(outbound, 'error', 'CHANNEL_DELIVERY_FAILED');
            throw err;
        }
    }
    /**
     * Restart recovery: rebuild the questionnaire pending for a message this chat
     * already has on screen. No message is sent and none is edited — a cold start
     * must never re-ask a question the user already has on screen.
     *
     * The pending map lives on the bound adapter (the same instance that decodes
     * `callback_data`), so an adapterless wiring has nothing to rebuild and this
     * is a no-op.
     */
    async restoreQuestionnaireAnswerEntry(input) {
        if (!this.adapter)
            return;
        await this.adapter.restoreQuestionnaireAnswerEntry({
            ctx: input.ctx,
            request: input.questionnaire,
        });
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
    /** Start best-effort Telegram typing refresh for a running turn. */
    async notifyTurnStart(ctx) {
        try {
            const resolved = await this.resolveSend(ctx);
            if (!resolved)
                return;
            const { sender, chatId } = resolved;
            await sender.sendChatAction(chatId, 'typing');
            if (!this.typingTimers.has(chatId)) {
                const timer = setInterval(() => {
                    // Best-effort UX signal; a failed chat action is non-actionable.
                    detach(settleQuietly(sender.sendChatAction(chatId, 'typing')));
                }, 4000);
                if (typeof timer.unref === 'function')
                    timer.unref();
                this.typingTimers.set(chatId, timer);
            }
        }
        catch {
            // Best-effort: typing must never surface to the turn.
        }
    }
    /** Stop the typing refresh timer; Telegram auto-expires the last action. */
    async notifyTurnEnd(ctx) {
        try {
            const resolved = await this.resolveSend(ctx);
            const chatId = resolved?.chatId ?? ctx.chatId;
            const timer = this.typingTimers.get(chatId);
            if (timer) {
                clearInterval(timer);
                this.typingTimers.delete(chatId);
            }
        }
        catch {
            // ignore
        }
    }
    /** Deliver through a real SDK sender; a missing or failed edge rejects. */
    async deliver(input) {
        const resolved = await this.resolveSend(input.ctx);
        if (!resolved)
            throw new LocalChannelClientUnavailableError(input.ctx);
        if (input.questionnaire) {
            await this.deliverQuestionnaire(input.ctx, input.text, input.questionnaire, resolved);
            return;
        }
        const { sender, chatId } = resolved;
        // Quote the inbound message this reply answers, so a burst of queued
        // messages stays matchable. One quote per reply: the first thing actually
        // sent carries it, the rest continue the same reply.
        const quote = new SingleReplyQuote(toTelegramReplyAnchor(input.ctx.sourceMessageId));
        const text = input.text?.trim() ?? '';
        if (text) {
            await sender.sendRichText(chatId, input.text, input.ctx.threadId, quote.take());
        }
        for (const att of input.media ?? []) {
            await sender.sendMedia(chatId, att, input.ctx.threadId, quote.take());
        }
    }
    /**
     * Questionnaire delivery: the bound adapter (pending tracking + callback
     * decoding) wins; the legacy keyboard fallback covers adapterless wiring.
     * The keyboard already carries the question text; never double-post it.
     */
    async deliverQuestionnaire(ctx, text, questionnaire, resolved) {
        if (this.adapter) {
            const result = await this.adapter.sendMessage({ ctx, text, questionnaire });
            if (result.status === 'error')
                throw new Error(result.error ?? 'Telegram delivery failed');
            return;
        }
        await sendTelegramQuestionnaireFallback({
            sender: resolved.sender,
            chatId: resolved.chatId,
            request: questionnaire,
        });
    }
}
//# sourceMappingURL=telegram-outbound-client.js.map