import { prepareChannelOutboundMessage } from '../delivery/outbound-message.js';
import { appendLostEntryNotice } from './questionnaire-display.js';
/**
 * Deliver an outbound message through a channel client, preferring the unified
 * `sendMessage` contract when the client implements it and falling back to the
 * legacy `sendText` path otherwise. Centralises the capability check so call
 * sites stay uniform and the text-only path is provably equivalent to the
 * pre-existing `sendText` behaviour.
 */
/** @public exercised directly by the colocated unit suite (v1 twin). */
export function deliverOutbound(client, input) {
    const outbound = prepareChannelOutboundMessage(input);
    if (client.sendMessage)
        return client.sendMessage(outbound);
    return client.sendText({
        ctx: outbound.ctx,
        text: outbound.text,
        ...(outbound.media && outbound.media.length > 0 ? { media: outbound.media } : {}),
        ...(outbound.sessionId ? { sessionId: outbound.sessionId } : {}),
        ...(outbound.queueItemId ? { queueItemId: outbound.queueItemId } : {}),
        ...(outbound.error ? { error: outbound.error } : {}),
    });
}
/**
 * Wraps one exact outbound client so every path into it — the runner's reply
 * delivery, the host's questionnaire delivery, a legacy `sendText` — reserves,
 * carries, and then commits or releases the one-time lost-entry notice.
 */
export class LostEntryNoticeOutboundClient {
    inner;
    gate;
    /**
     * Mirrors the wrapped client: an adapterless edge that only implements
     * `sendText` must keep reporting no `sendMessage`, so callers that probe the
     * capability (the host questionnaire facade) keep their existing answer.
     */
    sendMessage;
    /**
     * Mirrored like `sendMessage`, but NOT routed through the notice gate: a
     * recovery rebuild sends no message, so there is nothing to reserve, carry or
     * commit.
     */
    restoreQuestionnaireAnswerEntry;
    constructor(inner, gate) {
        this.inner = inner;
        this.gate = gate;
        this.sendMessage = inner.sendMessage ? (input) => this.send(input) : undefined;
        const restore = inner.restoreQuestionnaireAnswerEntry;
        this.restoreQuestionnaireAnswerEntry = restore
            ? (input) => restore.call(inner, input)
            : undefined;
    }
    get id() {
        return this.inner.id;
    }
    get platform() {
        return this.inner.platform;
    }
    sendText(input) {
        return this.send(input);
    }
    async send(input) {
        const reserved = await this.gate.reserve({
            ctx: input.ctx,
            ...(input.questionnaire
                ? {
                    questionnaire: {
                        id: input.questionnaire.id,
                        ...(typeof input.questionnaire.createdAt === 'number'
                            ? { createdAt: input.questionnaire.createdAt }
                            : {}),
                    },
                }
                : {}),
        });
        if (!reserved)
            return deliverOutbound(this.inner, input);
        try {
            const carried = await this.carry(input, reserved);
            if (carried.noticeDelivered)
                this.gate.commit(reserved);
            else
                this.gate.release(reserved);
            return carried.message;
        }
        catch (err) {
            // Nothing carrying the notice reached the platform: it stays owed.
            this.gate.release(reserved);
            throw err;
        }
    }
    carry(input, reserved) {
        const carrier = this.inner;
        if (typeof carrier.sendMessageCarryingLostEntryNotice === 'function') {
            return carrier.sendMessageCarryingLostEntryNotice(input, reserved);
        }
        return this.carryByAppendingText(input, reserved);
    }
    async carryByAppendingText(input, reserved) {
        const message = await deliverOutbound(this.inner, {
            ...input,
            text: appendLostEntryNotice(input.text, reserved.text),
        });
        return { message, noticeDelivered: message.status !== 'error' };
    }
}
//# sourceMappingURL=outbound-client.js.map