/**
 * Channel runner: inbound dispatch pipeline and outbound delivery registry.
 *
 * Migration copy (MR1) of v1 `channels/runner.ts` with the legacy SSE
 * execution path dropped (proposal §4/§10: the old SSE collection is
 * deleted with v1, never migrated):
 * - `conversation` (RuntimeConversation channel view) is now REQUIRED —
 *   the v2 owner always collects replies from committed display messages;
 * - `dispatchQueued`, the SSE `LocalChannelResponseCollector`,
 *   `deliverReplyFromSse` and the `kickChannelDrain`/`runQueuedTurn`
 *   legacy fallbacks went with it;
 * - the ingress hub dependency is a narrow structural port
 *   ({@link ChannelRunnerInfraPort}) instead of the v1 infra class.
 */
import { createHash } from 'node:crypto';
import {} from '@mavis/conversation-contract';
import { isChannelEnglishLocale } from '../delivery/receipt-locale.js';
import { isRejectedChatText, } from '../interaction/questionnaire-contracts.js';
import { buildCollectedOutbound } from '../delivery/outbound-message.js';
import { collectChannelResponseFromMessages, withReplyAttachments, } from '../delivery/response-collector.js';
import { deliverOutbound, LostEntryNoticeOutboundClient, } from '../interaction/outbound-client.js';
import { LocalChannelOutboundStore, } from '../delivery/outbound-store.js';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
// The outbound client contract, the lost-entry-notice choke point and the audit
// store live in their own modules so this file stays inside the layout budget;
// re-exported here so every existing import site keeps working.
export {} from '../interaction/outbound-client.js';
export { LocalChannelOutboundStore, } from '../delivery/outbound-store.js';
/**
 * Queued-notice copy. Copied verbatim from v1 `channel-queue-drain.ts`
 * (which is NOT migrated — the drain belongs to the retired legacy execution
 * path); aligned with the historical IM gateway wording so the desktop
 * experience matches the legacy daemon.
 */
function formatQueuedNoticeText(ahead) {
    const count = Math.max(1, ahead);
    return isChannelEnglishLocale()
        ? `⏳ Added to queue (${count} message(s) ahead). Please wait...`
        : `⏳ 已加入队列，前方还有 ${count} 条消息，请稍候...`;
}
/** Acknowledgement for an IM follow-up merged into the running IM Turn. */
function steeredNoticeText() {
    return isChannelEnglishLocale()
        ? '✅ Received and added to the current task.'
        : '✅ 已收到，已补充到当前任务中。';
}
const QUEUE_REASON_NOTICE_ZH = {
    non_im_turn: '⏳ 当前任务不是从 IM 发起的，消息无法立即发送，已加入队列，当前任务结束后处理。',
    other_im_chat: '⏳ 当前任务来自另一个 IM 对话，消息无法立即发送，已加入队列，当前任务结束后处理。',
};
const QUEUE_REASON_NOTICE_EN = {
    non_im_turn: '⏳ The current task was not started from IM, so this message was queued until it finishes.',
    other_im_chat: '⏳ The current task belongs to another IM chat, so this message was queued until it finishes.',
};
/** Reason notice for an "immediate send" follow-up that still had to queue. */
function formatQueueReasonNoticeText(reason, queuedMessagesAhead) {
    const en = isChannelEnglishLocale();
    const text = (en ? QUEUE_REASON_NOTICE_EN : QUEUE_REASON_NOTICE_ZH)[reason];
    if (queuedMessagesAhead <= 0)
        return text;
    return en
        ? `${text} ${queuedMessagesAhead} message(s) ahead.`
        : `${text}前方还有 ${queuedMessagesAhead} 条消息。`;
}
/** Stable failure for a bound channel whose exact delivery edge is absent. */
export const CHANNEL_CLIENT_UNAVAILABLE = 'CHANNEL_CLIENT_UNAVAILABLE';
export class LocalChannelClientUnavailableError extends Error {
    status = 503;
    code = CHANNEL_CLIENT_UNAVAILABLE;
    constructor(ctx) {
        super(`${CHANNEL_CLIENT_UNAVAILABLE}: ${ctx.platform}:${ctx.clientName}`);
        this.name = 'LocalChannelClientUnavailableError';
    }
}
export class LocalMultiChannelClientRegistry {
    clients = new Map();
    lostEntryNotices;
    /**
     * Install the subsystem-wide lost-entry notice gate.
     *
     * Applied to clients registered afterwards AND to the ones already
     * registered, so a bind-time edge and a restore-time edge behave the same.
     */
    useLostEntryNotices(gate) {
        this.lostEntryNotices = gate;
        for (const [id, client] of this.clients) {
            if (client instanceof LostEntryNoticeOutboundClient)
                continue;
            this.clients.set(id, new LostEntryNoticeOutboundClient(client, gate));
        }
    }
    /**
     * Register a real SDK-bound client under its exact platform client id (for
     * example `telegram:mavis`). The registry intentionally has no platform or
     * default fallback: an absent exact edge is a delivery failure, never a fake
     * local success.
     */
    registerExact(client) {
        const gate = this.lostEntryNotices;
        this.clients.set(client.id, gate && !(client instanceof LostEntryNoticeOutboundClient)
            ? new LostEntryNoticeOutboundClient(client, gate)
            : client);
    }
    unregister(clientId) {
        this.clients.delete(clientId);
    }
    /** Non-throwing lookup by exact client id, for callers with no channel context. */
    find(clientId) {
        return this.clients.get(clientId);
    }
    get(ctx) {
        const client = this.clients.get(ctx.clientName);
        if (client)
            return client;
        throw new LocalChannelClientUnavailableError(ctx);
    }
    status() {
        return {
            clients: [...this.clients.values()].map((client) => ({
                id: client.id,
                platform: client.platform,
            })),
        };
    }
}
export class LocalChannelRunner {
    options;
    pendingReplyBatches = new Map();
    outboundStore;
    clients;
    /**
     * Defence-in-depth binding gate, injected AFTER construction by the wire
     * layer (`host-channels.ts`) once the per-platform binding stores exist.
     * Mutable so the host can patch it in without forcing the runner options to
     * depend on the store types (mirrors `infra.accessControlDenyReply`). When
     * set, `dispatchInbound` drops any inbound whose binding is gone. Falls back
     * to the constructor option so tests can still wire it via options if they
     * prefer.
     */
    hasActiveChannelBinding;
    constructor(options) {
        this.options = options;
        this.outboundStore = new LocalChannelOutboundStore(options.dataDir, options.nowMs, options.makeId);
        this.clients = new LocalMultiChannelClientRegistry();
        this.hasActiveChannelBinding = options.hasActiveChannelBinding;
    }
    status() {
        return {
            enabled: true,
            localRuntime: true,
            responseCollector: 'committed-messages',
            ...this.clients.status(),
        };
    }
    /**
     * Gate an inbound before a transport performs platform-visible side effects.
     * Denied preflights are metered here; allowed ones are metered by the normal
     * dispatch wrapper after the token is consumed by infra.
     */
    async preflightInbound(input) {
        if (this.hasActiveChannelBinding && !(await this.hasActiveChannelBinding(input.ctx))) {
            const result = {
                inbound: {
                    handled: true,
                    lane: input.ctx.lane ?? 'interactive',
                    accessDeniedReason: 'channel-unbound',
                },
            };
            this.options.metrics?.incr('channel_inbound_total', {
                channel: input.ctx.platform,
                status: inboundMetricStatus(result),
            });
            return { allowed: false, inbound: result.inbound };
        }
        try {
            const result = await this.options.infra.preflightInbound(input);
            if (!result.allowed) {
                this.options.metrics?.incr('channel_inbound_total', {
                    channel: input.ctx.platform,
                    status: inboundMetricStatus({ inbound: result.inbound }),
                });
            }
            return result;
        }
        catch (err) {
            this.options.metrics?.incr('channel_inbound_total', {
                channel: input.ctx.platform,
                status: 'error',
            });
            throw err;
        }
    }
    async dispatchInbound(input) {
        // Metering wrapper: one `channel_inbound_total{channel,status}` count per
        // inbound outcome plus a `channel_dispatch_duration_ms` sample, around the
        // otherwise-unchanged dispatch flow in `dispatchInboundInner`.
        const metrics = this.options.metrics;
        const startMs = this.options.nowMs();
        try {
            const result = await this.dispatchInboundInner(input);
            metrics?.incr('channel_inbound_total', {
                channel: input.ctx.platform,
                status: inboundMetricStatus(result),
            });
            return result;
        }
        catch (err) {
            metrics?.incr('channel_inbound_total', { channel: input.ctx.platform, status: 'error' });
            throw err;
        }
        finally {
            metrics?.latency('channel_dispatch_duration_ms', this.options.nowMs() - startMs, {
                channel: input.ctx.platform,
            });
        }
    }
    async dispatchInboundInner(input) {
        // Defence-in-depth: drop inbound whose (agentName × platform) binding is
        // gone before ANY processing (questionnaire interception, dedup, dispatch,
        // outbound). This is the central backstop for unbind "必断连" — even if a
        // transport failed to tear itself down, a message that slips through here
        // is discarded with no session work and no reply. `handled: true` so the
        // HTTP layer answers 200; `accessDeniedReason` tags it for ops.
        const creatorDenied = await this.denyInbound(input.ctx);
        if (creatorDenied)
            return this.settleInboundOutcome(input.ctx, creatorDenied);
        // Permission reply interception — MUST run BEFORE the questionnaire
        // interception (see tryInterceptPermissionReply for the full rationale).
        const permission = await this.tryInterceptPermissionReply(input);
        if (permission) {
            if (permission.permissionReply) {
                await this.settleUnansweredInbound(input.ctx, 'answered');
            }
            return permission;
        }
        const questionnaire = await this.tryInterceptQuestionnaireReply(input);
        if (questionnaire) {
            if (questionnaire.questionnaireReply) {
                await this.settleUnansweredInbound(input.ctx, 'answered');
            }
            return questionnaire;
        }
        const inbound = await this.options.infra.handleInbound({
            ctx: input.ctx,
            text: input.text,
            conversationText: input.conversationText,
            ...(input.attachments ? { attachments: input.attachments } : {}),
            ...(input.quotedMessage ? { quotedMessage: input.quotedMessage } : {}),
            ...(input.eventId ? { eventId: input.eventId } : {}),
            ...(input.preflight ? { preflight: input.preflight } : {}),
            // Interim-progress seam for slash commands (today: `/compact`'s two-stage
            // "started" line). Backed by the same `deliverOutbound` + client registry
            // the terminal reply uses, so a mid-flight line lands on the same channel.
            onProgress: async (text) => {
                await this.sendOutbound(input.ctx, { ctx: input.ctx, text });
            },
        });
        return this.settleInboundOutcome(input.ctx, inbound);
    }
    async denyInbound(ctx) {
        if (this.hasActiveChannelBinding && !(await this.hasActiveChannelBinding(ctx))) {
            return {
                handled: true,
                lane: ctx.lane ?? 'interactive',
                accessDeniedReason: 'channel-unbound',
            };
        }
        return this.options.infra.denyCoordinatorAccess?.(ctx);
    }
    /** Post-bridge outcome handling: dedup pass-through, direct reply, queue notice. */
    async settleInboundOutcome(ctx, inbound) {
        // P1.4 wires `deduplicated: true` through the infra layer; this pass-through
        // makes the flag visible to HTTP handlers once the infra emits it.
        if (inbound.deduplicated) {
            return { inbound, deduplicated: true };
        }
        if (inbound.reply && !inbound.queueItemId) {
            await this.deliverDirectReply(ctx, inbound);
            // The reply has been attempted, so whatever it did not consume is stale.
            await this.settleUnansweredInbound(ctx);
            return { inbound };
        }
        if (inbound.sessionId) {
            // Admitted: a queued / merged / running message still has a notice or a
            // Turn coming, so its placeholder must survive until that lands.
            await this.deliverAdmissionNotice(ctx, inbound);
            return { inbound };
        }
        // Consumed without a session and without a reply (denied inbound): nothing
        // else will ever answer it.
        await this.settleUnansweredInbound(ctx);
        return { inbound };
    }
    /**
     * At most one notice per admitted message. Conversation-first: Session V2
     * owns queued-turn execution and the final reply arrives via
     * deliverReplyFromMessages once the committed turn lands; the runner only
     * tells the sender where the message went.
     */
    async deliverAdmissionNotice(ctx, inbound) {
        if (inbound.steered) {
            // Merged into the running IM Turn: its reply already lands on this chat.
            // A `duplicate` replay was acknowledged the first time, so stay quiet.
            if (inbound.steered === 'merged') {
                await this.deliverNotice(ctx, steeredNoticeText(), 'steered');
            }
            return;
        }
        if (!inbound.queueItemId)
            return;
        if (inbound.queueReason) {
            // Replaces the generic "queued, N ahead" notice instead of adding to it.
            // `queueAhead` counts the running Turn as one; the 1-based queue
            // position does not, so position - 1 is the queued messages in front.
            const queuedMessagesAhead = Math.max(0, (inbound.queuePosition ?? 1) - 1);
            await this.deliverNotice(ctx, formatQueueReasonNoticeText(inbound.queueReason, queuedMessagesAhead), 'queued');
            return;
        }
        await this.deliverQueuedNotice(ctx, inbound.queueAhead ?? 0);
    }
    /** Send a bridge-produced immediate reply; IM receipts log their delivery fate. */
    async deliverDirectReply(ctx, inbound) {
        try {
            const outbound = await this.sendOutbound(ctx, {
                ctx,
                text: inbound.reply,
                ...(inbound.sessionId ? { sessionId: inbound.sessionId } : {}),
            });
            if (inbound.imReceipt) {
                logImReceiptDelivery(ctx.platform, inbound.imReceipt, outbound.status === 'sent' ? 'sent' : 'returned_error');
            }
        }
        catch (error) {
            if (inbound.imReceipt) {
                logImReceiptDelivery(ctx.platform, inbound.imReceipt, 'threw');
            }
            throw error;
        }
    }
    /** Permission reply interception — runs BEFORE questionnaire interception. */
    async tryInterceptPermissionReply(input) {
        if (!this.options.tryPermissionReply || !this.options.permissionReplyHandler)
            return undefined;
        let permissionMatch = null;
        try {
            permissionMatch = await this.options.tryPermissionReply(input.ctx, input.raw);
        }
        catch (err) {
            logger.error({ err, platform: input.ctx.platform, clientName: input.ctx.clientName }, 'Channel permission reply resolver failed');
            // Fall through to the normal inbound path on resolver errors.
        }
        if (!permissionMatch)
            return undefined;
        if ('unauthorized' in permissionMatch) {
            return {
                inbound: {
                    handled: true,
                    lane: input.ctx.lane ?? 'interactive',
                    accessDeniedReason: permissionMatch.reason,
                },
            };
        }
        // The click IS the user's permission decision — count the replied
        // phase regardless of how the handler settles (fail-quiet below).
        this.options.metrics?.incr('channel_permission_ask_total', {
            channel: input.ctx.platform,
            phase: 'replied',
        });
        const inbound = {
            handled: true,
            lane: input.ctx.lane ?? 'interactive',
        };
        try {
            await this.options.permissionReplyHandler({
                ctx: input.ctx,
                requestId: permissionMatch.requestId,
                behavior: permissionMatch.behavior,
            });
        }
        catch (err) {
            logger.error({ err, requestId: permissionMatch.requestId }, 'Channel permission reply handler failed');
        }
        return { inbound, permissionReply: true };
    }
    /**
     * Questionnaire reply interception. Adapters track their own pending
     * questionnaire state (see `ChannelQuestionnairePending` in the
     * platform adapter) so the runner does not need to know which
     * encoding (numbered text, inline keyboard, card form) the platform
     * used. An `undefined` return falls through to the normal inbound flow.
     */
    async tryInterceptQuestionnaireReply(input) {
        if (!this.options.questionnaireReplyHandler)
            return undefined;
        const adapter = this.options.infra.adapterRegistry.get(input.ctx.platform, input.ctx.clientName);
        if (!adapter?.tryHandleQuestionnaireReply)
            return undefined;
        try {
            return await this.runQuestionnaireInterception(adapter, input);
        }
        catch (err) {
            logger.error({ err, platform: input.ctx.platform, clientName: input.ctx.clientName }, 'Channel questionnaire reply adapter failed');
            return undefined;
        }
    }
    async runQuestionnaireInterception(adapter, input) {
        let authChecked = false;
        const authorize = this.buildQuestionnaireAuthorizer(() => {
            authChecked = true;
        });
        const result = await adapter.tryHandleQuestionnaireReply?.({
            ctx: input.ctx,
            text: input.text,
            ...(input.raw !== undefined ? { raw: input.raw } : {}),
            ...(authorize ? { authorize } : {}),
        });
        if (!result)
            return undefined;
        const lane = input.ctx.lane ?? 'interactive';
        if ('unauthorized' in result) {
            return { inbound: { handled: true, lane, accessDeniedReason: result.reason } };
        }
        const inbound = { handled: true, lane };
        if (!('reply' in result))
            return { inbound, questionnaireReply: true };
        const denial = await verifyUncheckedQuestionnaireReply({
            authChecked,
            authorize,
            ctx: input.ctx,
            questionnaireResult: result,
        });
        if (denial)
            return denial === 'forward_text' ? undefined : denial;
        return this.forwardAuthorizedQuestionnaireReply(adapter, input.ctx, inbound, result);
    }
    async forwardAuthorizedQuestionnaireReply(adapter, ctx, inbound, result) {
        const outcome = await this.settleQuestionnaireForward(ctx, result);
        await this.settleQuestionnaireOnAdapter(adapter, result, outcome);
        if (this.forwardsRejectedChatText(ctx, result, outcome))
            return undefined;
        this.options.metrics?.incr('channel_ask_user_total', {
            channel: ctx.platform,
            phase: 'replied',
        });
        return { inbound, questionnaireReply: true, questionnaireSubmissionStatus: outcome.status };
    }
    /**
     * Chat text the closed questionnaire did not take as an answer goes on as an
     * ordinary message instead of being swallowed.
     */
    buildQuestionnaireAuthorizer(onChecked) {
        const authorizeAction = this.options.infra.authorizeInteractiveAction;
        if (!authorizeAction)
            return undefined;
        return async (check) => {
            onChecked();
            // Channel-actor gate only; wire's questionnaireReplyHandler owns the
            // persisted target-session check so revoked targets settle as terminal.
            return authorizeAction.call(this.options.infra, { ctx: check.ctx });
        };
    }
    forwardsRejectedChatText(ctx, result, outcome) {
        if (!isRejectedChatText(result, outcome))
            return false;
        logger.info({
            platform: ctx.platform,
            clientName: ctx.clientName,
            requestId: result.reply.requestId,
            ...(outcome.status === 'terminal' && outcome.code ? { code: outcome.code } : {}),
        }, 'Channel questionnaire text was not an answer; forwarding it as a message');
        return true;
    }
    /** Forward the decoded reply to the host handler; classify failures retryable. */
    async settleQuestionnaireForward(ctx, questionnaireResult) {
        try {
            const resolved = await this.options.questionnaireReplyHandler(questionnaireResult);
            return resolved ?? { status: 'accepted' };
        }
        catch (err) {
            // The host classifies LocalQuestionnaireError before it reaches
            // this boundary. A bridge/unknown throw is still retryable, but
            // the inbound remains handled and never falls into a normal turn.
            logger.error({
                err,
                requestId: questionnaireResult.reply.requestId,
                platform: ctx.platform,
                clientName: ctx.clientName,
            }, 'Channel questionnaire reply handler failed');
            return { status: 'retryable' };
        }
    }
    /** Settlement can change channel state as well as terminal UI. The inbound is
     * already consumed; never re-dispatch it as an Agent turn if this fails. */
    async settleQuestionnaireOnAdapter(adapter, questionnaireResult, outcome) {
        if (!adapter.settleQuestionnaireReply)
            return;
        try {
            await adapter.settleQuestionnaireReply({
                ctx: questionnaireResult.ctx,
                requestId: questionnaireResult.reply.requestId,
                outcome,
            });
        }
        catch (err) {
            logger.error({
                err,
                platform: questionnaireResult.ctx.platform,
                clientName: questionnaireResult.ctx.clientName,
                requestId: questionnaireResult.reply.requestId,
                outcome,
            }, 'Channel questionnaire reply settle failed');
        }
    }
    /** Best-effort product hook used by both legacy and v2 Turn execution. */
    async notifyTurnStart(ctx) {
        if ((await this.options.infra.canDeliverToChannel?.(ctx)) === false)
            return;
        const adapter = this.options.infra.adapterRegistry?.get(ctx.platform, ctx.clientName);
        logger.info({
            platform: ctx.platform,
            clientName: ctx.clientName,
            adapterConfigured: Boolean(adapter),
            hasNotifyTurnStart: Boolean(adapter?.notifyTurnStart),
        }, 'Channel Turn typing resolved adapter');
        if (!adapter?.notifyTurnStart)
            return;
        try {
            await adapter.notifyTurnStart(ctx);
        }
        catch {
            // Typing must never surface to the Turn.
        }
    }
    /** Best-effort counterpart to {@link notifyTurnStart}. */
    async notifyTurnEnd(ctx) {
        const adapter = this.options.infra.adapterRegistry?.get(ctx.platform, ctx.clientName);
        if (adapter?.notifyTurnEnd) {
            try {
                await adapter.notifyTurnEnd(ctx);
            }
            catch {
                // Typing must never surface to terminal reply delivery.
            }
        }
        // Terminal delivery for this Turn already ran — the reply observer awaits it
        // before ending the lifecycle — so anything still pending here is unanswered.
        await this.settleUnansweredInbound(ctx);
    }
    /**
     * The inbound message this ctx names will get nothing else: close out any
     * transient placeholder the transport rendered for it. The adapter-side store
     * is the source of truth — a placeholder a reply or a notice already consumed
     * is gone, so this is a no-op for every answered message. Best-effort: it must
     * never affect the Turn, the inbound outcome, or another message's delivery.
     *
     * `kind` only tells the adapter which terminal wording fits: `'answered'`
     * when the message was consumed as a permission / questionnaire answer,
     * `'unanswered'` (the default) when it truly got nothing.
     */
    async settleUnansweredInbound(ctx, kind = 'unanswered') {
        const adapter = this.options.infra.adapterRegistry?.get(ctx.platform, ctx.clientName);
        if (!adapter?.settleUnansweredInbound)
            return;
        try {
            await adapter.settleUnansweredInbound(ctx, kind);
        }
        catch {
            // Closing a placeholder is cosmetic; never surface it.
        }
    }
    async repliesThroughSendToUser(sessionId) {
        try {
            return (await this.options.repliesThroughSendToUser?.(sessionId)) === true;
        }
        catch (err) {
            // An unreadable session keeps the ordinary fallback instead of dropping the reply.
            logger.warn({ err, sessionId }, 'Channel reply session lookup failed');
            return false;
        }
    }
    sendCollected(send) {
        const outbound = buildCollectedOutbound(send);
        if (!outbound)
            return Promise.resolve(undefined);
        return this.sendOutbound(send.ctx, outbound);
    }
    /** Delivers a continuation from the v2 committed-message projection. */
    async deliverReplyFromMessages(deliver) {
        if ((await this.options.infra.canDeliverToChannel?.(deliver.ctx, deliver.sessionId)) === false) {
            return undefined;
        }
        const resolvedFilter = await this.resolveMessageFilter(deliver.ctx);
        const sendToUserOnly = await this.repliesThroughSendToUser(deliver.sessionId);
        const filter = sendToUserOnly
            ? { ...resolvedFilter, mode: 'result' }
            : resolvedFilter;
        const collected = withReplyAttachments(collectChannelResponseFromMessages(deliver.messages, filter, deliver.error, {
            quietWrapUpClose: sendToUserOnly,
        }), deliver.attachments);
        const split = deliver.ctx.platform === 'feishu' || deliver.ctx.platform === 'wechat';
        const { ctx, sessionId, messages, workspaceDir } = deliver;
        const send = (collectedReply, queueItemId) => this.sendCollected({
            ctx,
            sessionId,
            workspaceDir,
            taskFileWorkspaces: deliver.attachments?.taskFileWorkspaces,
            collected: collectedReply,
            queueItemId,
            replyScope: deliver.replyScope,
        });
        if (!split || collected.error || !collected.bubbles)
            return send(collected, '');
        const sourceId = messages.find((message) => message.msgId)?.msgId ?? ctx.sourceMessageId;
        const identity = [
            ctx.platform,
            ctx.clientName,
            ctx.chatId,
            ctx.threadId,
            sessionId,
            sourceId,
            collected.bubbles,
        ];
        const batch = sourceId
            ? createHash('sha256').update(JSON.stringify(identity)).digest('hex')
            : this.options.makeId('reply_batch');
        const pending = this.pendingReplyBatches.get(batch);
        if (pending)
            return pending;
        const delivery = this.sendReplyBatch(batch, { sessionId, chatId: ctx.chatId }, collected.bubbles, send);
        this.pendingReplyBatches.set(batch, delivery);
        try {
            return await delivery;
        }
        finally {
            this.pendingReplyBatches.delete(batch);
        }
    }
    async sendReplyBatch(batch, destination, bubbles, send) {
        const history = await this.outboundStore.list(destination);
        const sent = new Map();
        for (const row of history) {
            if (row.queueItemId && row.status === 'sent')
                sent.set(row.queueItemId, row);
        }
        let last;
        for (const [index, bubble] of bubbles.entries()) {
            const id = `reply:${batch}:${index}`;
            const existing = sent.get(id);
            if (existing) {
                last = existing;
                continue;
            }
            last = await send(bubble, id);
            if (last?.status === 'error')
                return last;
        }
        return last;
    }
    /**
     * Send a single "queued, N ahead" notice to the originating IM chat.
     * Called from the channel queue drain kick path when the enqueued item
     * is going to wait (session busy or items ahead in the channel queue).
     *
     * Best-effort: a delivery failure must never block the dispatch flow —
     * the kick path runs alongside idle-drain and cannot be allowed to fail
     * the entire enqueue. We swallow errors here.
     */
    async deliverQueuedNotice(ctx, ahead) {
        if (ahead <= 0)
            return;
        await this.deliverNotice(ctx, formatQueuedNoticeText(ahead), 'queued');
    }
    /**
     * Best-effort admission notice (queued / queue reason / merged): the message
     * is already admitted, so a send failure is only logged and never fails it.
     */
    async deliverNotice(ctx, text, noticeKind) {
        try {
            await this.sendOutbound(ctx, {
                ctx,
                text,
                noticeKind,
            });
        }
        catch (err) {
            logger.warn({ err, platform: ctx.platform, chatId: ctx.chatId }, 'Channel queued notice delivery failed');
        }
    }
    /**
     * Metered wrapper over {@link deliverOutbound}: resolves the client from the
     * registry and counts every outbound attempt as
     * `channel_outbound_total{channel,status}`. A throw counts as `error` and is
     * rethrown — callers keep their existing error semantics.
     */
    async sendOutbound(ctx, input) {
        try {
            const message = await deliverOutbound(this.clients.get(ctx), input);
            this.options.metrics?.incr('channel_outbound_total', {
                channel: ctx.platform,
                // Normalize: test doubles may return partial messages without status.
                status: message.status === 'error' ? 'error' : 'sent',
            });
            return message;
        }
        catch (err) {
            this.options.metrics?.incr('channel_outbound_total', {
                channel: ctx.platform,
                status: 'error',
            });
            throw err;
        }
    }
    /**
     * Resolve the per-client message filter for a dispatch. Dual-convention
     * fallback: try `ctx.clientName` first, then the daemon `*ClientId` key.
     * Any error → default filter so a lookup miss never throws out of dispatch.
     */
    async resolveMessageFilter(ctx) {
        try {
            const primary = await this.options.infra.bindingStore.getMessageFilter(ctx.clientName);
            if (!isDefaultMessageFilter(primary))
                return primary;
            const altKey = daemonClientIdForCtx(ctx);
            if (altKey && altKey !== ctx.clientName) {
                const alt = await this.options.infra.bindingStore.getMessageFilter(altKey);
                if (!isDefaultMessageFilter(alt))
                    return alt;
            }
            return primary;
        }
        catch {
            return this.options.infra.bindingStore.defaultMessageFilter(ctx.clientName);
        }
    }
}
async function verifyUncheckedQuestionnaireReply(input) {
    if (input.authChecked || !input.authorize)
        return undefined;
    const verdict = await input.authorize({
        ctx: input.ctx,
        requestId: input.questionnaireResult.reply.requestId,
    });
    if (verdict.allowed)
        return undefined;
    if (input.questionnaireResult.fromChatText)
        return 'forward_text';
    return {
        inbound: {
            handled: true,
            lane: input.ctx.lane ?? 'interactive',
            accessDeniedReason: verdict.reason,
        },
    };
}
function isDefaultMessageFilter(f) {
    return f.mode === 'result' && f.includeToolSummary !== true;
}
function logImReceiptDelivery(platform, receipt, outcome) {
    const fields = {
        requestKey: receipt.requestKey,
        platform,
        source: `channel:${platform}`,
        connectionId: receipt.imRoute.connectionId,
        bindingId: receipt.imRoute.bindingId,
        ...(receipt.imRoute.imConversationId
            ? { imConversationId: receipt.imRoute.imConversationId }
            : {}),
        ...(receipt.sessionId ? { sessionId: receipt.sessionId } : {}),
        stage: 'receipt_delivery',
        receiptStage: receipt.stage,
        code: receipt.code,
        outcome,
    };
    if (outcome === 'sent') {
        logger.info(fields, 'IM receipt delivery completed');
    }
    else {
        logger.warn(fields, 'IM receipt delivery did not complete');
    }
}
/**
 * Map an inbound dispatch result to the bounded `channel_inbound_total` status
 * enum: `permission_reply` | `questionnaire_reply` | `deduplicated` |
 * `unbound` | `denied` | `ok` (plus `error` emitted by the wrapper on throw).
 * Free-form denial reason strings never become label values.
 */
function inboundMetricStatus(result) {
    if (result.permissionReply)
        return 'permission_reply';
    if (result.questionnaireReply)
        return 'questionnaire_reply';
    if (result.deduplicated)
        return 'deduplicated';
    if (result.inbound.accessDeniedReason === 'channel-unbound')
        return 'unbound';
    if (result.inbound.accessDeniedReason)
        return 'denied';
    return 'ok';
}
/**
 * Rebuild the daemon `*ClientId(agentName)` storage key for `ctx` — the key the
 * UI / REST WRITES the message filter under (from
 * `feishu/telegram/wechat.statusClients()` → `record.clientId`), which differs
 * from the dispatch `ctx.clientName` (`${agent}:${platform}`). The per-platform
 * `*ClientId` helpers live in the channel modules, but those import from THIS
 * file — importing them back would create a cycle — so the trivial convention
 * is duplicated here (same rationale as `owner-store.imGatewayInboundClientName`).
 */
function daemonClientIdForCtx(ctx) {
    const platform = ctx.platform;
    const suffix = `:${platform}`;
    const agentRaw = ctx.clientName.endsWith(suffix)
        ? ctx.clientName.slice(0, -suffix.length)
        : ctx.clientName;
    const agent = agentRaw.trim() || 'mavis';
    switch (platform) {
        case 'feishu':
            return agent; // feishuClientId(agent) === agent
        case 'telegram':
            return `telegram:${agent}`; // telegramClientId
        case 'wechat':
            return `wechat:${agent}`; // wechatClientId
        default:
            return undefined;
    }
}
//# sourceMappingURL=runner.js.map