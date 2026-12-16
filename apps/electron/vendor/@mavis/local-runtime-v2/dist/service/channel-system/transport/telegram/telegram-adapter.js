/**
 * Migration copy (MR1) of v1 `channels/adapters/telegram/telegram-adapter.ts`.
 */
/**
 * Telegram unified-channel adapter. Composes:
 *   - `LocalTelegramChannelStore`        — binding persistence
 *   - `TelegramSender`                   — outbound text + media (Bot API)
 *   - `TelegramAttachmentDownloader`     — inbound media download
 *   - `parseLocalTelegramUpdate`         — inbound normalisation
 *
 * Multi-instance: registry can hold several adapters keyed by `clientName`.
 */
import { detach } from '../../settle.js';
import { readFirstString } from '../../record-read.js';
import { prepareChannelOutboundMessage } from '../../delivery/outbound-message.js';
import { isChannelEnglishLocale } from '../../delivery/receipt-locale.js';
import { clearOwnerAllConventions } from '../../binding/storage/owner-store.js';
import { toRenderablePermission, } from '../../interaction/permission-bridge.js';
import { isUsableTelegramBinding, LocalTelegramChannelStore, telegramClientId, } from './telegram-store.js';
import { parseLocalTelegramUpdate } from './telegram-events.js';
import { TelegramAttachmentDownloader, } from './telegram-attachment-downloader.js';
import { buildPermissionKeyboard, decodePermissionCallback } from './telegram-keyboard.js';
import { LocalTelegramPollWire } from './telegram-poll-wire.js';
import { IDLE_CHANNEL_TRANSPORT, } from '../../ingress/channel-transport-status.js';
import { TelegramQuestionnaireRuntime } from './questionnaire/telegram-questionnaire-runtime.js';
import { ChannelTypingGate, ImQuestionnaireAnswerEntryRegistry, } from '../../interaction/questionnaire-answer-entry.js';
import { unauthorizedInteractiveActionText } from '../../interaction/questionnaire-display.js';
import { SingleReplyQuote, TelegramSender, toTelegramReplyAnchor, } from './outbound/telegram-sender.js';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
/**
 * Decompose `clientName` into the underlying agent name. Strips the
 * `telegram:` prefix when present; otherwise returns the input unchanged.
 * Falls back to the supplied default when the input is empty.
 */
function agentNameForCtx(ctx, defaultAgentName) {
    const clientName = ctx.clientName?.trim();
    if (!clientName)
        return defaultAgentName;
    return clientName.startsWith('telegram:')
        ? clientName.slice('telegram:'.length).trim() || defaultAgentName
        : clientName;
}
function agentNameForAdapter(adapterClientName, defaultAgentName) {
    return adapterClientName.startsWith('telegram:')
        ? adapterClientName.slice('telegram:'.length).trim() || defaultAgentName
        : adapterClientName.trim() || defaultAgentName;
}
export class TelegramPlatformAdapter {
    options;
    platform = 'telegram';
    clientName;
    defaultAgentName;
    senderFactory;
    downloaderFactory;
    /** Long-poll wire; null when no inbound dispatcher is wired or bind hasn't fired. */
    pollWire = null;
    questionnaires;
    answerEntries;
    /**
     * Typing refresh plus the chats a waiting sync questionnaire holds silent.
     * Telegram clears a chat action after ~5 s, so a turn-long indicator re-sends
     * on a timer; the gate owns that timer and this adapter only supplies the Bot
     * API edge. Shared implementation with the WeChat adapter.
     */
    typingGate = new ChannelTypingGate({
        push: (chatId) => detach(this.pushTyping(chatId)),
    });
    /**
     * Bot API edge per chat for the typing pushes, resolved when the Turn starts
     * so a detached refresh never re-reads the binding. Telegram has no "cancel
     * typing" action, so the gate is wired without one and the last chat action
     * simply expires.
     */
    typingSenderByChat = new Map();
    /** Token the live `pollWire` polls with; a change means it must be rebuilt. */
    activePollBotToken;
    constructor(options) {
        this.options = options;
        this.defaultAgentName = options.defaultAgentName ?? 'mavis';
        this.clientName = options.clientName ?? telegramClientId(this.defaultAgentName);
        this.senderFactory = options.senderFactory ?? ((botToken) => new TelegramSender(botToken));
        this.downloaderFactory =
            options.downloaderFactory ??
                ((input) => new TelegramAttachmentDownloader({
                    botToken: input.botToken,
                    dataDir: () => options.store.getDataDir(),
                    scopeDirName: input.scopeDirName,
                }));
        this.answerEntries = options.answerEntries ?? new ImQuestionnaireAnswerEntryRegistry();
        this.questionnaires = new TelegramQuestionnaireRuntime({
            resolveSender: (ctx) => this.resolveQuestionnaireSender(ctx),
            answerEntries: this.answerEntries,
            ...(options.questionnaireStatePort
                ? { questionnaireStatePort: options.questionnaireStatePort }
                : {}),
        });
    }
    /**
     * Verify the bot token via `getMe` and persist the binding. The token
     * MUST validate successfully — a network failure or `ok: false` from
     * Telegram fails the bind. Silent mock-mode fallback (legacy behaviour)
     * was the root cause of users seeing "bind succeeded" while messages
     * never reached Telegram.
     */
    /**
     * Verify the token against Telegram getMe. Store just the `@username`
     * handle: it is the only token Telegram uses in @mentions /
     * `/command@bot`, so it is what mention + command matching compares
     * against.
     */
    async verifyBotToken(botToken, clientName) {
        const verifyFetch = this.options.tokenVerifyFetcher ?? fetch;
        try {
            const response = await verifyFetch(`https://api.telegram.org/bot${botToken}/getMe`);
            const data = (await response.json());
            if (!data.ok) {
                return {
                    error: {
                        ok: false,
                        clientName,
                        error: `Invalid bot token: ${data.description ?? 'getMe returned ok=false'}`,
                        code: 'INVALID_BOT_TOKEN',
                    },
                };
            }
            return {
                botName: data.result?.username
                    ? `@${data.result.username}`
                    : (data.result?.first_name ?? undefined),
                // The bot identity, so an ownership claim stays tied to this exact bot.
                botId: typeof data.result?.id === 'number' && Number.isFinite(data.result.id)
                    ? String(data.result.id)
                    : undefined,
            };
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
                error: {
                    ok: false,
                    clientName,
                    error: `Failed to verify bot token via Telegram getMe: ${msg}`,
                    code: 'TELEGRAM_VERIFY_UNREACHABLE',
                },
            };
        }
    }
    async bind(input) {
        const credentials = input.credentials ?? {};
        const agentName = (input.agentName?.trim() || this.defaultAgentName).trim();
        const gate = validateTelegramBindCredentials(credentials, telegramClientId(agentName));
        if ('error' in gate)
            return gate.error;
        const { botToken } = gate;
        const verified = await this.verifyBotToken(botToken, telegramClientId(agentName));
        if ('error' in verified)
            return verified.error;
        const duplicate = await this.findDuplicateBotBinding(agentName, botToken, verified.botId);
        if (duplicate)
            return duplicateBotBindResult(agentName, duplicate);
        const record = await this.persistBinding(agentName, botToken, verified, credentials);
        // Plan §5.2: a staged / non-winner primary-family record starts nothing.
        // Only the reconciler's winner and the single startup restore may.
        if (record.enabled === false || (await this.options.store.isPrimaryFamilyAgent(agentName))) {
            logger.info({ agentName, platform: 'telegram', clientName: record.clientId }, 'Telegram bind transport start delegated to family reconciler');
            return { ok: true, clientName: record.clientId };
        }
        await this.options.onBindingChanged?.(record);
        // Start the long-poll so inbound updates flow into the runner. Failure
        // to start the poller is non-fatal: the bind still succeeds (outbound
        // works), inbound stays dark with a loud log.
        this.startPollerBestEffort(botToken, { dropPendingOnStart: true });
        return { ok: true, clientName: record.clientId };
    }
    /**
     * Persist the credential, then decide whether the owner has to be re-proved:
     * a different bot token, or a binding nobody ever claimed, voids the previous
     * owner and its claim code.
     */
    async persistBinding(agentName, botToken, verified, credentials) {
        const botName = verified.botName ?? readFirstString(credentials, ['botName', 'username', 'botUsername']);
        const existing = await this.options.store.get(agentName);
        const tokenChanged = !existing || existing.botToken.trim() !== botToken.trim();
        const record = await this.options.store.bind({
            agentName,
            botToken,
            ...(botName ? { botName } : {}),
            ...(verified.botId ? { botId: verified.botId } : {}),
            mode: 'sdk',
        });
        const hasOwner = this.options.ownerStore
            ? Boolean(await this.options.ownerStore.getOwner(record.clientId))
            : false;
        if (tokenChanged || !hasOwner) {
            await this.resetOwnership(agentName, record.clientId, verified.botId);
        }
        return record;
    }
    /**
     * The stored record that already owns this bot for a different Agent, or
     * `undefined` when the bind may proceed. One bot cannot serve two Agents,
     * so a second Agent is refused before anything is persisted. Allowed: the
     * same Agent re-binding its own bot, and the primary Agent family, which
     * deliberately shares one credential across its members.
     */
    async findDuplicateBotBinding(agentName, botToken, botId) {
        const normalizedToken = botToken.trim();
        const requester = agentName.trim();
        const clientId = telegramClientId(agentName);
        const sameBot = (await this.options.store.list()).filter((record) => record.clientId !== clientId &&
            record.agentName.trim() !== requester &&
            (record.botToken.trim() === normalizedToken || (Boolean(botId) && record.botId === botId)));
        if (sameBot.length === 0)
            return undefined;
        const requesterIsFamily = await this.isPrimaryFamilyMember(requester);
        for (const record of sameBot) {
            if (requesterIsFamily && (await this.isPrimaryFamilyMember(record.agentName)))
                continue;
            return record;
        }
        return undefined;
    }
    /**
     * Read-only primary-family probe. The `unbind` kind never rejects, so a
     * manual reserved-name conflict cannot turn this pre-bind check into a
     * failed request; an unresolvable family simply is not one.
     */
    async isPrimaryFamilyMember(agentName) {
        try {
            return await this.options.store.isPrimaryFamilyAgent(agentName, 'unbind');
        }
        catch {
            return false;
        }
    }
    /** Drop the previous owner and issue a fresh one-time claim code. */
    async resetOwnership(agentName, clientId, botId) {
        if (this.options.ownerStore) {
            await clearOwnerAllConventions(this.options.ownerStore, agentName, 'telegram', clientId);
        }
        await this.options.store.resetOwnerClaim(agentName, botId ? { botId } : undefined);
    }
    /**
     * Start the Bot API long-poll for the bound token. Idempotent: a no-op
     * when no inbound dispatcher is configured or the poller is already
     * running. Production callers use this on the `restoreActiveBindings`
     * boot path; `bind()` calls it internally.
     */
    async startPoller(botToken, options) {
        if (!this.options.dispatchInbound)
            return false;
        if (this.pollWire?.isRunning() && this.activePollBotToken === botToken)
            return true;
        if (this.pollWire?.isRunning()) {
            // A live poll holds the old token server-side; a new token needs its own.
            logger.info({ agentName: this.defaultAgentName, clientName: this.clientName }, 'Telegram poller restarted for a changed bot token');
            this.pollWire.stop();
            this.pollWire = null;
        }
        await this.buildAndStartPoller(botToken, options);
        return this.pollWire?.isRunning() === true;
    }
    /**
     * Live receive-channel state for the Connection list; `undefined` when no
     * inbound dispatcher is wired (the poller can never run). No wire means
     * nothing was started (or it was stopped by us): `idle`. A wire whose
     * poller stopped by itself (401, crash) keeps its `error` verdict until
     * the next `startPoller` builds a new wire.
     */
    inboundTransportStatus() {
        if (!this.options.dispatchInbound)
            return undefined;
        return this.pollWire?.transportStatus() ?? IDLE_CHANNEL_TRANSPORT;
    }
    /** Stop the long-poll. Safe to call without a started poller. */
    shutdown() {
        const hadPoller = Boolean(this.pollWire);
        logger.info({
            agentName: this.defaultAgentName,
            clientName: this.clientName,
            hadPoller,
            reason: 'adapter-shutdown',
        }, 'Telegram poller shutdown requested (intentional)');
        this.pollWire?.stop();
        this.pollWire = null;
        this.activePollBotToken = undefined;
        // No refresh timer and no questionnaire pause may survive teardown.
        this.typingGate.reset();
        this.typingSenderByChat.clear();
    }
    startPollerBestEffort(botToken, options) {
        // Detached on purpose: poller startup must not block bind/restore.
        detach(this.startPollerLogged(botToken, options));
    }
    async startPollerLogged(botToken, options) {
        try {
            await this.startPoller(botToken, options);
        }
        catch (err) {
            logger.error({ err, agentName: this.defaultAgentName, clientName: this.clientName }, 'Telegram poller start failed');
        }
    }
    async buildAndStartPoller(botToken, options) {
        const dispatchInbound = this.options.dispatchInbound;
        if (!dispatchInbound)
            return;
        if (this.pollWire?.isRunning())
            return;
        // Resolve the bound bot's @username so group `@bot` mention detection +
        // `/command@bot` suffix stripping work in polling mode. Without it, group
        // messages are dropped by the mention policy before reaching the handler.
        let botName;
        try {
            const record = await this.options.store.get(this.defaultAgentName);
            botName = record?.botName ?? undefined;
        }
        catch {
            botName = undefined;
        }
        // Re-check after the await: bind()/restore may have raced us here.
        if (this.pollWire?.isRunning())
            return;
        const wireOptions = {
            botToken,
            defaultAgentName: this.defaultAgentName,
            clientName: this.clientName,
            dispatchInbound,
            // Pass `this` as the adapter so the wire can resolve attachmentRefs
            // through `downloadAttachmentToLocal`. Without this, polling-mode
            // inbound silently drops images / voice / files (the webhook route
            // already does this same hop via `telegram-adapter-routes.ts`).
            adapter: this,
            ...(botName ? { botName } : {}),
            ownerClaim: {
                store: this.options.store,
                senderFactory: this.senderFactory,
                ...(this.options.ownerStore ? { ownerStore: this.options.ownerStore } : {}),
            },
            ...(options?.dropPendingOnStart ? { dropPendingOnStart: true } : {}),
        };
        if (this.options.pollerFetcher)
            wireOptions.fetcher = this.options.pollerFetcher;
        this.pollWire = new LocalTelegramPollWire(wireOptions);
        this.activePollBotToken = botToken;
        this.pollWire.start();
    }
    async unbind(input) {
        const agentName = (input.agentName?.trim() || this.defaultAgentName).trim();
        // Stop the long-poll before the store-side unbind so the in-flight
        // fetch is aborted while the token is still valid (avoid an extra
        // 401 round-trip on the way out).
        this.pollWire?.stop();
        this.pollWire = null;
        this.activePollBotToken = undefined;
        await this.options.onUnbind?.(agentName);
        const removed = await this.options.store.unbind(agentName);
        // Mirror `LocalTelegramChannelApi.unbind`: clear the recorded owner under
        // both daemon (`telegram:<agent>`) and imGateway (`<agent>:telegram`)
        // conventions so the next DM after re-bind can claim ownership cleanly.
        if (removed && this.options.ownerStore) {
            await clearOwnerAllConventions(this.options.ownerStore, agentName, 'telegram', telegramClientId(agentName));
        }
        return { ok: removed };
    }
    async status(input) {
        const agentName = (input?.agentName?.trim() || agentNameForAdapter(this.clientName, this.defaultAgentName)).trim();
        const record = await this.options.store.get(agentName);
        const detail = {};
        if (record) {
            detail.mode = record.mode;
            detail.enabled = record.enabled;
            if (record.botName)
                detail.botName = record.botName;
            detail.tokenMasked = maskToken(record.botToken);
            detail.createdAt = record.createdAt;
            detail.updatedAt = record.updatedAt;
        }
        const configured = isUsableTelegramBinding(record);
        return {
            configured,
            connected: configured,
            clientName: record?.clientId ?? telegramClientId(agentName),
            ...(record ? { detail } : {}),
        };
    }
    async normalizeInbound(input) {
        const raw = input.raw;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new Error('TelegramPlatformAdapter.normalizeInbound: raw must be an object');
        }
        const body = raw;
        const parsed = parseLocalTelegramUpdate(body, this.defaultAgentName);
        if ('error' in parsed) {
            // v2: the parser returns a structured wire error instead of a Response.
            throw new Error(`TelegramPlatformAdapter.normalizeInbound: ${parsed.error.message || 'invalid payload'}`);
        }
        return parsed;
    }
    /**
     * Deliver an outbound message. Text + each media ref are dispatched via
     * the Bot API; an unavailable or legacy mock binding fails closed.
     */
    async sendMessage(input) {
        const outbound = prepareChannelOutboundMessage(input);
        const edge = await this.resolveOutboundEdge(outbound.ctx);
        if ('error' in edge)
            return edge.error;
        const { id, sender } = edge;
        try {
            // Quote the inbound message this reply answers; one quote per reply, so
            // the first thing actually sent carries it.
            const quote = new SingleReplyQuote(toTelegramReplyAnchor(outbound.ctx.sourceMessageId));
            const text = outbound.text?.trim() ?? '';
            if (outbound.questionnaire) {
                await this.typingGate.sendWithPausedTyping({
                    chatId: outbound.ctx.chatId,
                    requestId: outbound.questionnaire.id,
                    ask: outbound.questionnaire,
                    send: () => this.questionnaires.sendInitial({
                        ctx: outbound.ctx,
                        request: outbound.questionnaire,
                        sender,
                    }),
                });
            }
            else if (text) {
                await sender.sendRichText(outbound.ctx.chatId, outbound.text, outbound.ctx.threadId, quote.take());
            }
            await this.sendMediaParts(sender, outbound, quote);
            return { id, status: 'sent' };
        }
        catch (err) {
            return { id, status: 'error', error: err instanceof Error ? err.message : String(err) };
        }
    }
    /** Resolve the Bot API edge for an outbound, or the error result to return. */
    async resolveOutboundEdge(ctx) {
        const agentName = agentNameForCtx(ctx, this.defaultAgentName);
        const record = await this.options.store.get(agentName);
        const id = `telegram:${ctx.chatId}:${Date.now()}`;
        if (!isUsableTelegramBinding(record)) {
            return { error: { id, status: 'error', error: 'Telegram binding is not configured' } };
        }
        if (!ctx.chatId) {
            return { error: { id, status: 'error', error: 'ctx.chatId is required' } };
        }
        return { id, sender: this.senderFactory(record.botToken) };
    }
    /**
     * Optional `downloadAttachment` — proxies to `TelegramAttachmentDownloader`
     * and only enriches the incoming ref with detected `mimeType` / `name`.
     */
    async downloadAttachment(input) {
        const agentName = agentNameForAdapter(input.clientName, this.defaultAgentName);
        const record = await this.options.store.get(agentName);
        if (!isUsableTelegramBinding(record)) {
            throw new Error('Telegram binding is not configured');
        }
        const downloader = this.downloaderFactory({
            botToken: record.botToken,
            scopeDirName: input.clientName,
        });
        const kind = inferTelegramKindFromRef(input.ref);
        const attachment = await downloader.downloadAttachment(kind, input.ref);
        return {
            ...input.ref,
            ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
            ...(attachment.fileName ? { name: attachment.fileName } : {}),
        };
    }
    /** Resolve an inbound Telegram ref to an absolute local file path. */
    async downloadAttachmentToLocal(input) {
        const agentName = agentNameForAdapter(input.clientName, this.defaultAgentName);
        const record = await this.options.store.get(agentName);
        if (!isUsableTelegramBinding(record))
            throw new Error('Telegram binding is not configured');
        const downloader = this.downloaderFactory({
            botToken: record.botToken,
            scopeDirName: input.sessionId ?? input.clientName,
        });
        const kind = inferTelegramKindFromRef(input.ref);
        const a = await downloader.downloadAttachment(kind, input.ref);
        return {
            type: a.type === 'image' ? 'image' : 'file',
            filePath: a.filePath,
            fileName: a.fileName,
            mimeType: a.mimeType,
            ...(a.error ? { error: a.error } : {}),
        };
    }
    /** Media refs in order; only the first one that is sent carries the quote. */
    async sendMediaParts(sender, outbound, quote) {
        for (const ref of outbound.media ?? []) {
            const anchor = quote.take();
            await this.sendOneMediaSafely(sender, outbound.ctx.chatId, ref, {
                ...(outbound.ctx.threadId !== undefined ? { messageThreadId: outbound.ctx.threadId } : {}),
                ...(anchor !== undefined ? { replyToMessageId: anchor } : {}),
            });
        }
    }
    /**
     * Send a single media attachment, isolating per-media failures behind a
     * `[媒体发送失败: …]` text note.
     */
    async sendOneMediaSafely(sender, chatId, ref, options = {}) {
        try {
            await sender.sendMedia(chatId, ref, options.messageThreadId, options.replyToMessageId);
        }
        catch (err) {
            const name = ref.name || basenamePath(ref.path) || ref.kind;
            logger.warn({ err, kind: ref.kind, name, chatId }, 'Telegram media send failed');
            try {
                await sender.sendText(chatId, isChannelEnglishLocale() ? `[Media send failed: ${name}]` : `[媒体发送失败: ${name}]`, undefined, options.messageThreadId);
            }
            catch {
                /* placeholder is best-effort too */
            }
        }
    }
    /**
     * Render a pending permission ask into the bound Telegram conversation as
     * an inline-keyboard card (Allow / Deny / Always allow). Consumed by
     * {@link LocalChannelPermissionBridge.onPermissionAsk} via the shared
     * adapter registry.
     *
     * Degrades gracefully:
     *   - A missing, disabled, or mock-mode binding → text-only no-op so a
     *     half-configured agent cannot crash the permission ask path.
     *   - An oversize requestId that exceeds the 64-byte callback_data cap →
     *     `buildPermissionKeyboard` returns `undefined`; we still post the
     *     card text so the user sees the ask even if buttons are unavailable.
     *
     * The `outboundMessageId` carries the Bot API `message_id` of the rendered
     * card (when the send path returns one). The inbound side correlates
     * replies through the encoded `requestId` in `callback_data`, but the
     * message id lets the reply path PATCH the original card into its terminal
     * state (Allowed / Denied) and drop the inline keyboard once the ask is
     * settled. A send path that yields no message id degrades to `{}` — the
     * reply still resolves; only the card edit is skipped.
     */
    async renderPermission(input) {
        const agentName = agentNameForCtx(input.ctx, this.defaultAgentName);
        const record = await this.options.store.get(agentName);
        if (!isUsableTelegramBinding(record)) {
            // Mock-mode / unbound: degrade silently. The renderer-side UI still
            // shows the ask; the IM card is best-effort.
            return {};
        }
        if (!input.ctx.chatId)
            return {};
        const text = formatPermissionText(input.renderable);
        const markup = buildPermissionKeyboard(input.renderable.requestId);
        const sender = this.senderFactory(record.botToken);
        try {
            // Forum-topic routing: pass the ctx threadId through like the normal
            // reply path, so the card lands in the originating topic instead of
            // the General (top-level) chat. Absent → unchanged.
            const sent = await sender.sendText(input.ctx.chatId, text, markup, input.ctx.threadId);
            if (sent?.messageId !== undefined) {
                return { outboundMessageId: String(sent.messageId) };
            }
        }
        catch (err) {
            logger.warn({ err, requestId: input.renderable.requestId }, 'Telegram permission render failed');
        }
        return {};
    }
    /**
     * Restart recovery: rebuild the questionnaire pending for a message this chat
     * already has on screen. Delegates to the runtime that owns `pendingByChat`,
     * so a recovered ask and a freshly rendered one share one accumulator map.
     */
    async restoreQuestionnaireAnswerEntry(input) {
        await this.questionnaires.restoreQuestionnaireAnswerEntry(input);
    }
    async tryHandleQuestionnaireReply(input) {
        return this.questionnaires.tryHandleReply(input);
    }
    /**
     * Project a committed `questionnaire.state` onto a rendered questionnaire.
     * Narrow by contract: requestId + state, no chat target. Best-effort and
     * display-only — the questionnaire service stays authoritative.
     */
    async applyQuestionnaireState(input) {
        // A committed state can end a wait this surface never saw answered.
        this.typingGate.projectQuestionnaireState(input.state);
        await this.questionnaires.applyQuestionnaireState(input);
    }
    async settleQuestionnaireReply(input) {
        // Any settled outcome except a retry ends this ask's wait, so the typing
        // pause lifts before the runtime settles the rendered message.
        if (input.outcome.status !== 'retryable') {
            this.typingGate.resumeWait({ requestId: input.requestId, reason: 'im_reply_settled' });
        }
        await this.questionnaires.settleReply(input);
    }
    async resolveQuestionnaireSender(ctx) {
        const agentName = agentNameForCtx(ctx, this.defaultAgentName);
        const record = await this.options.store.get(agentName);
        if (!isUsableTelegramBinding(record) || !ctx.chatId)
            return null;
        return { sender: this.senderFactory(record.botToken), chatId: ctx.chatId };
    }
    /**
     * Decode a Telegram update as a permission reply. Returns `null` when:
     *   - the inbound is not a `callback_query` (normal chat messages flow on),
     *   - the `callback_data` does not parse as a permission payload, or
     *   - the decoded `requestId` does not match the pending ask the bridge
     *     handed us (multi-instance isolation — sibling bots cannot resolve
     *     each other's pendings).
     *
     * On a hit, the click is acknowledged best-effort BEFORE the decode result
     * is returned: `answerCallbackQuery` stops the button spinner with a toast,
     * and the original card is edited into its terminal state (Allowed /
     * Denied, keyboard removed). This runs at decode time on purpose — even
     * when the route-side reply later no-ops (desktop UI settled the request
     * first), the card must still reach a terminal state. Acknowledgement
     * failures are swallowed; they never suppress the decoded reply.
     */
    async parsePermissionReply(input) {
        const callbackQuery = readTelegramCallbackQuery(input.raw);
        if (!callbackQuery || typeof callbackQuery.data !== 'string')
            return null;
        const decoded = decodePermissionCallback(callbackQuery.data);
        if (!decoded || decoded.requestId !== input.pending.requestId)
            return null;
        if (input.acknowledge !== false) {
            await this.acknowledgePermissionQuery(callbackQuery, input.pending, decoded.decision);
        }
        return { behavior: decoded.decision };
    }
    async acknowledgePermissionReply(input) {
        const callbackQuery = readTelegramCallbackQuery(input.raw);
        if (!callbackQuery)
            return;
        await this.acknowledgePermissionQuery(callbackQuery, input.pending, input.behavior);
    }
    async rejectPermissionCallback(input) {
        const callbackQuery = readTelegramCallbackQuery(input.raw);
        if (!callbackQuery)
            return false;
        if (input.kind === 'access_control') {
            await this.answerUnauthorizedCallbackQuery(callbackQuery, input.pending);
        }
        return true;
    }
    async answerUnauthorizedCallbackQuery(callbackQuery, pending) {
        const callbackQueryId = typeof callbackQuery.id === 'string' ? callbackQuery.id : undefined;
        if (!callbackQueryId)
            return;
        try {
            const agentName = agentNameForAdapter(pending.clientName, this.defaultAgentName);
            const record = await this.options.store.get(agentName);
            if (!isUsableTelegramBinding(record))
                return;
            const sender = this.senderFactory(record.botToken);
            await sender.answerCallbackQuery(callbackQueryId, {
                text: unauthorizedInteractiveActionText(),
            });
        }
        catch (err) {
            logger.warn({ err, requestId: pending.requestId }, 'Telegram permission unauthorized answerCallbackQuery failed');
        }
    }
    /**
     * Best-effort UX acknowledgement for a decoded permission click: toast via
     * `answerCallbackQuery`, then edit the rendered card into its terminal
     * state (text rebuilt from the pending snapshot + decision line, inline
     * keyboard dropped so a settled ask cannot be clicked again). Every
     * failure is swallowed — feedback must never block the reply resolution.
     */
    async acknowledgePermissionQuery(callbackQuery, pending, decision) {
        try {
            const agentName = agentNameForAdapter(pending.clientName, this.defaultAgentName);
            const record = await this.options.store.get(agentName);
            if (!isUsableTelegramBinding(record))
                return;
            const sender = this.senderFactory(record.botToken);
            const label = permissionDecisionLabel(decision);
            const callbackQueryId = typeof callbackQuery.id === 'string' ? callbackQuery.id : undefined;
            if (callbackQueryId) {
                try {
                    await sender.answerCallbackQuery(callbackQueryId, { text: label });
                }
                catch (err) {
                    logger.warn({ err, requestId: pending.requestId }, 'Telegram permission answerCallbackQuery failed');
                }
            }
            const messageId = pending.outboundMessageId ? Number(pending.outboundMessageId) : NaN;
            if (!Number.isFinite(messageId))
                return;
            // Rebuild from what was actually rendered, not from the bare request: the bridge
            // decorates the outgoing copy (the `[任务：…]` task prefix), and editing the card
            // back to the undecorated text would drop it the moment the user clicks.
            const renderable = pending.renderable ?? toRenderablePermission(pending.request);
            const text = `${formatPermissionText(renderable)}\n\n${permissionDecisionLine(decision)}`;
            try {
                await sender.editMessageText(pending.chatId, messageId, text);
            }
            catch (err) {
                logger.warn({ err, requestId: pending.requestId, chatId: pending.chatId }, 'Telegram permission card edit failed');
            }
        }
        catch (err) {
            logger.warn({ err, requestId: pending.requestId }, 'Telegram permission reply acknowledgement failed');
        }
    }
    /**
     * Push a `sendChatAction('typing')` and arm a 4 s refresh until
     * {@link notifyTurnEnd} stops it. Best-effort — every failure is swallowed;
     * typing must never surface to the turn. Telegram clears the action after
     * ~5 s, so we refresh slightly before that. Mirrors the historical
     * `TelegramChannelClient.notifyTurnStart` and the WeChat adapter's
     * implementation so both platforms behave identically.
     *
     * A chat whose sync questionnaire is still waiting stays silent; see
     * {@link ChannelTypingGate}.
     */
    async notifyTurnStart(ctx) {
        if (!ctx.chatId)
            return;
        const agentName = agentNameForCtx(ctx, this.defaultAgentName);
        const record = await this.options.store.get(agentName);
        if (isUsableTelegramBinding(record)) {
            this.typingSenderByChat.set(ctx.chatId, this.senderFactory(record.botToken));
        }
        else {
            this.typingSenderByChat.delete(ctx.chatId);
        }
        this.typingGate.noteTurnStart(ctx.chatId);
    }
    /**
     * Stop the typing-refresh timer armed by {@link notifyTurnStart}. Telegram
     * has no explicit "cancel typing" action — letting the last sent action
     * expire is the contract — so the gate only clears the timer here.
     * Best-effort.
     */
    async notifyTurnEnd(ctx) {
        if (!ctx.chatId)
            return;
        this.typingSenderByChat.delete(ctx.chatId);
        await this.typingGate.noteTurnEnd(ctx.chatId);
    }
    /** One best-effort `sendChatAction('typing')` through the chat's bound bot. */
    async pushTyping(chatId) {
        const sender = this.typingSenderByChat.get(chatId);
        if (!sender)
            return;
        try {
            await sender.sendChatAction(chatId, 'typing');
        }
        catch {
            // best-effort: typing never surfaces to the turn.
        }
    }
}
/**
 * Map a {@link ChannelInboundAttachmentRef} back to the Telegram-specific
 * kind so the downloader picks the right MIME fallback. `image` collapses
 * to `photo` (the dominant inbound kind); callers that need sticker / voice
 * disambiguation should construct the downloader directly.
 */
function inferTelegramKindFromRef(ref) {
    switch (ref.type) {
        case 'image':
            return 'photo';
        case 'audio':
            return 'audio';
        case 'video':
            return 'video';
        case 'file':
        default:
            return 'document';
    }
}
/** One bot cannot serve two Agents; the caller turns this into a 409. */
function duplicateBotBindResult(agentName, duplicate) {
    logger.warn({
        agentName,
        boundAgentName: duplicate.agentName,
        platform: 'telegram',
        code: 'TELEGRAM_BOT_ALREADY_BOUND',
    }, 'Telegram bind rejected: bot already bound to another Agent');
    return {
        ok: false,
        clientName: telegramClientId(agentName),
        error: 'This Telegram bot is already bound to another Agent. Unbind it there before binding it here.',
        code: 'TELEGRAM_BOT_ALREADY_BOUND',
    };
}
function maskToken(token) {
    if (token.length <= 6)
        return '***';
    return `${token.slice(0, 3)}***${token.slice(-3)}`;
}
function basenamePath(path) {
    const stripped = path.split('?')[0]?.split('#')[0] ?? '';
    const segment = stripped.replace(/^.*[\\/]/u, '');
    return segment.trim() || undefined;
}
/**
 * Flatten a {@link ChannelRenderablePermission} into the text body of the
 * Telegram card. Header + tool name are always present; description is
 * folded in only when distinct from the name (the route layer copies the
 * tool name into `toolDescription` when nothing better is available);
 * `reason` and the rule list each get their own blank-line-separated
 * paragraph so the card reads cleanly on a phone.
 */
function formatPermissionText(renderable) {
    const lines = ['Permission request', `Tool: ${renderable.toolName}`];
    if (renderable.toolDescription && renderable.toolDescription !== renderable.toolName) {
        lines.push(renderable.toolDescription);
    }
    if (renderable.reason) {
        lines.push('');
        lines.push(renderable.reason);
    }
    if (renderable.ruleContents.length > 0) {
        lines.push('');
        for (const rule of renderable.ruleContents) {
            lines.push(`• ${rule}`);
        }
    }
    return lines.join('\n');
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function readTelegramCallbackQuery(rawValue) {
    const raw = isRecord(rawValue) ? rawValue : {};
    const update = isRecord(raw.update) ? raw.update : raw;
    return isRecord(update.callback_query) ? update.callback_query : undefined;
}
/** Short human label for a decoded permission decision (toast text). */
function permissionDecisionLabel(decision) {
    switch (decision) {
        case 'always':
            return 'Always allowed';
        case 'deny':
            return 'Denied';
        case 'allow':
        default:
            return 'Allowed';
    }
}
/** Terminal status line appended to the card text after a decision. */
function permissionDecisionLine(decision) {
    return decision === 'deny'
        ? `🚫 ${permissionDecisionLabel(decision)}`
        : `✅ ${permissionDecisionLabel(decision)}`;
}
/** Mode + token gates for bind(); mock mode is rejected outright. */
function validateTelegramBindCredentials(credentials, clientName) {
    const botToken = readFirstString(credentials, ['botToken', 'token']);
    const requestedMode = readFirstString(credentials, ['mode'])?.toLowerCase();
    if (requestedMode === 'mock') {
        return {
            error: {
                ok: false,
                clientName,
                error: 'mock channel mode is not supported',
                code: 'CHANNEL_MOCK_MODE_UNSUPPORTED',
            },
        };
    }
    if (requestedMode && requestedMode !== 'sdk') {
        return {
            error: { ok: false, clientName, error: 'unsupported channel mode', code: 'VALIDATION_ERROR' },
        };
    }
    if (!botToken) {
        return {
            error: { ok: false, clientName, error: 'botToken is required', code: 'VALIDATION_ERROR' },
        };
    }
    return { botToken };
}
//# sourceMappingURL=telegram-adapter.js.map