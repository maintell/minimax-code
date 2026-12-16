/**
 * Migration copy (MR1) of v1 `channels/adapters/wechat/wechat-adapter.ts`.
 */
/**
 * WeChat iLink platform adapter — implements
 * {@link LocalChannelPlatformAdapter} on top of the vendored wechat-sdk +
 * the local-runtime {@link LocalWeChatChannelStore}.
 *
 * Two main responsibilities:
 *   1. Translate the platform-agnostic adapter contract to iLink primitives:
 *      `bind`/`unbind`/`status` go through {@link LocalWeChatChannelStore},
 *      `sendMessage` / `downloadAttachment` go through {@link WeChatRuntimeSdk}.
 *   2. Provide the numbered-text questionnaire bridge so the core
 *      `ask_user` tool can surface on WeChat without a card SDK.
 *
 * The adapter does NOT import the SDK runtime directly. Instead it takes a
 * {@link WeChatRuntimeSdk} dependency that the host wires up in production
 * (importing `./sdk/index.js`) and tests stub.
 *
 * The inbound-attachment helpers and the numbered-text questionnaire helpers
 * live in `wechat-attachments.ts` / `wechat-questionnaire.ts` so this file
 * stays within the 500-line layout budget.
 */
import { detach } from '../../settle.js';
import { prepareChannelOutboundMessage } from '../../delivery/outbound-message.js';
import { isChannelEnglishLocale } from '../../delivery/receipt-locale.js';
import { LocalChannelClientUnavailableError, } from '../../ingress/runner.js';
import { isUsableWeChatBinding, LocalWeChatChannelStore } from './wechat-store.js';
import { parseLocalWeChatEvent } from './inbound/wechat-events.js';
import { decodeWeChatAttachmentKey, resolveWeChatAttachments, writeWeChatAttachmentFile, } from './inbound/wechat-attachment-support.js';
import { decodeAttachmentKey, extractFileName, extractWeChatAttachmentRefs, guessMimeFromKind, readMediaBuffer, } from './inbound/wechat-attachments.js';
import { buildDownloadResolveContext, downloadScope, readString, weChatDeliveryFileName, WeChatNotifyState, WeChatContextTokenCache, uploadWeChatMediaByKind, WECHAT_CDN_BASE_URL, } from './wechat-adapter-helpers.js';
import { LocalWeChatMonitorWire } from './inbound/wechat-monitor-wire.js';
import { IDLE_CHANNEL_TRANSPORT, } from '../../ingress/channel-transport-status.js';
import { formatPermissionText, parsePermissionCommand } from './wechat-permission.js';
import { applyWeChatPendingDecision, formatQuestionnaireText, parseNumberedReply, rememberWeChatPending, } from './wechat-questionnaire.js';
import { ChannelTypingGate, ImQuestionnaireAnswerEntryRegistry, questionnaireReplyTargetOf, resolveQuestionnaireCreatedAt, } from '../../interaction/questionnaire-answer-entry.js';
import { restoreAnswerEntryFromRow } from '../../interaction/questionnaire-answer-entry-recovery.js';
import { appendLostEntryNotice } from '../../interaction/questionnaire-display.js';
import { acceptedReplyKeepsAnswerEntry, chatTextQuestionnaireReply, } from '../../interaction/questionnaire-contracts.js';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
/**
 * `LocalChannelPlatformAdapter` for WeChat. Each instance is bound to a
 * specific `(agentName, clientName)` pair, mirroring the adapter registry's
 * exact-match contract.
 */
export class LocalWeChatChannelAdapter {
    platform = 'wechat';
    clientName;
    agentName;
    store;
    runner;
    sdk;
    cdnBaseUrl;
    nowMs;
    answerEntries;
    questionnaireStatePort;
    /** Pending questionnaires keyed by chatId so a reply can be parsed back. */
    pendingByChat = new Map();
    /**
     * Last-seen `context_token` per chatId; iLink requires it on every outbound.
     * See {@link WeChatContextTokenCache}.
     */
    contextTokens = new WeChatContextTokenCache();
    notifyState = new WeChatNotifyState(this.contextTokens);
    /**
     * Whether a recent inbound user message established a reply context for
     * `chatId`. Read-only: a proactive notification asks this before sending,
     * because iLink refuses an outbound message without a context token.
     */
    hasContextToken(chatId) {
        return Boolean(this.contextTokens.cached(chatId));
    }
    contextBlockFor(chatId) {
        return this.notifyState.blockFor(chatId) ?? undefined;
    }
    notifyFailureFor(chatId) {
        return this.notifyState.failureFor(chatId);
    }
    /**
     * The verified registration creator recorded when this Bot was authorized,
     * or `undefined`. Read through the store so the proof rules stay in one
     * place; a coordinator route accepts nobody else.
     */
    getVerifiedCreator() {
        return this.store.getVerifiedCreator(this.clientName);
    }
    /**
     * Typing refresh plus the chats a waiting sync questionnaire holds silent.
     * iLink typing auto-clears after ~4s, so a turn-long indicator re-sends on a
     * timer; the gate owns that timer and this adapter only supplies the iLink
     * push / cancel edges. Shared implementation with the Telegram adapter.
     */
    typingGate = new ChannelTypingGate({
        push: (chatId, phase) => detach(this.pushTyping(chatId, phase)),
        cancel: (chatId) => this.pushTypingCancel(chatId),
    });
    /**
     * Long-poll wire — owns the `ILinkMonitor` instance and the
     * `WeixinMessage → runner.dispatchInbound` translation. Created lazily on
     * `bind()` so a bind-less adapter (test scaffolding) does not start an
     * idle monitor.
     */
    monitorWire = null;
    constructor(options) {
        this.clientName = options.clientName;
        this.agentName = options.agentName;
        this.store = options.store;
        this.runner = options.runner;
        this.sdk = options.sdk;
        if (options.cdnBaseUrl !== undefined)
            this.cdnBaseUrl = options.cdnBaseUrl;
        this.nowMs = options.nowMs ?? (() => Date.now());
        this.answerEntries = options.answerEntries ?? new ImQuestionnaireAnswerEntryRegistry();
        this.questionnaireStatePort = options.questionnaireStatePort;
    }
    async bind(input) {
        const botToken = readString(input.credentials, ['botToken', 'token']) ??
            readString(input.credentials, ['bot_token']);
        if (!botToken) {
            return {
                ok: false,
                clientName: this.clientName,
                error: 'botToken is required',
                code: 'VALIDATION_ERROR',
            };
        }
        const record = await this.store.bind({
            agentName: input.agentName,
            botToken,
            ilinkBotId: readString(input.credentials, ['ilinkBotId', 'ilink_bot_id']),
            baseUrl: readString(input.credentials, ['baseUrl', 'base_url']),
            webhookToken: readString(input.credentials, ['webhookToken', 'webhook_token']),
            botName: readString(input.credentials, ['botName', 'bot_name']),
            mode: 'polling',
            connected: true,
        });
        // Plan §5.2: a staged / non-winner primary-family record starts nothing.
        // Only the reconciler's winner and the single startup restore may.
        if (record.enabled === false || (await this.store.isPrimaryFamilyAgent(input.agentName))) {
            logger.info({ agentName: input.agentName, platform: 'wechat', clientName: this.clientName }, 'WeChat bind transport start delegated to family reconciler');
            return { ok: true, clientName: this.clientName };
        }
        // Start the iLink long-poll so inbound messages flow into the runner.
        // A failure is observable to the caller; reporting a bound credential
        // while its inbound edge is dark would be a false confirmation.
        await this.ensureMonitorRunning();
        return { ok: true, clientName: this.clientName };
    }
    /**
     * (Re)start the iLink monitor wire. Idempotent: if a wire already exists
     * and is running this is a no-op. Called from `bind()` and from the host
     * `restoreActiveBindings()` path when the runtime boots with a record
     * already on disk (no fresh `bind()` is issued).
     */
    async startMonitor() {
        if (this.monitorWire?.isRunning())
            return true;
        if (!this.monitorWire) {
            this.monitorWire = new LocalWeChatMonitorWire({
                agentName: this.agentName,
                clientName: this.clientName,
                store: this.store,
                runner: this.runner,
                sdk: this.sdk,
                nowMs: this.nowMs,
                downloader: this.makeInboundDownloader(),
                onContextToken: (chatId, token) => this.rememberContextToken(chatId, token),
            });
        }
        await this.monitorWire.start();
        return this.monitorWire.isRunning();
    }
    /**
     * Ensure a *healthy* monitor is running for the current binding.
     * Idempotent and non-thrashing — safe to call on every status poll:
     *   - no-op when a live monitor is already polling the current token,
     *   - force a fresh iLink session only when the monitor is absent, dead
     *     (`session_expired` / `stopped`), or bound to a stale token (rebind).
     *
     * This is the bind-finalised / re-scan / reopen-panel recovery entry point.
     * A plain `startMonitor()` cannot recover a `session_expired` loop because
     * that loop still reports `isRunning()` while sleeping.
     */
    async ensureMonitorRunning() {
        if (!this.monitorWire) {
            await this.startMonitor();
            return;
        }
        const record = await this.store.get(this.agentName);
        const currentToken = record?.botToken ?? '';
        if (this.monitorWire.needsRestart(currentToken, record?.registrationCreator?.bindingId)) {
            this.monitorWire.stop();
            this.monitorWire = null;
            await this.startMonitor();
        }
    }
    /**
     * Live inbound-monitor health, for status reporting. `running` reflects the
     * long-poll loop; `status` is the last emitted monitor status
     * (`polling` / `reconnecting` / `session_expired` / `stopped`, or `null`
     * before the first start).
     */
    monitorHealth() {
        return {
            running: this.monitorWire?.isRunning() ?? false,
            status: this.monitorWire?.liveStatus() ?? null,
        };
    }
    /**
     * Live receive-channel state for the Connection list and the legacy
     * status overlay; `undefined` when this adapter's SDK has no monitor
     * (inbound not wired, so there is nothing to report). No wire means
     * nothing was started (or it was stopped by us): `idle`.
     */
    inboundTransportStatus() {
        if (!this.sdk.createMonitor)
            return undefined;
        return this.monitorWire?.transportStatus() ?? IDLE_CHANNEL_TRANSPORT;
    }
    /**
     * Stop the iLink monitor and outstanding typing refreshes without clearing
     * the binding. Teardown can interrupt a live turn, so old timers must not
     * retain the former client after its runtime edge is gone.
     */
    shutdown() {
        const hadMonitor = Boolean(this.monitorWire);
        const clearedTypingTimerCount = this.typingGate.armedTimerCount;
        logger.info({
            agentName: this.agentName,
            clientName: this.clientName,
            hadMonitor,
            clearedTypingTimerCount,
            reason: 'adapter-shutdown',
        }, 'WeChat monitor shutdown requested (intentional)');
        this.monitorWire?.stop();
        this.monitorWire = null;
        // No refresh timer and no questionnaire pause may survive teardown.
        this.typingGate.reset();
    }
    /**
     * Build a per-adapter inbound attachment downloader backed by the SDK's
     * `downloadAndDecrypt`. We do NOT touch the module-level slot
     * (`setWeChatAttachmentDownloader`) so concurrent tests / multi-agent
     * setups remain isolated — the downloader is scoped to this adapter.
     */
    makeInboundDownloader() {
        const sdk = this.sdk;
        const store = this.store;
        const agentName = this.agentName;
        const clientName = this.clientName;
        const cdnBaseOverride = this.cdnBaseUrl;
        return async (ref, ctx) => {
            const record = await store.get(agentName);
            if (!isUsableWeChatBinding(record)) {
                throw new Error('WeChat binding not configured');
            }
            const botToken = ctx.botToken ?? record.botToken;
            const cdnBaseUrl = cdnBaseOverride ?? WECHAT_CDN_BASE_URL;
            const { encryptedQueryParam, aesKey } = decodeWeChatAttachmentKey(ref.key);
            if (!encryptedQueryParam) {
                throw new Error('WeChat attachment missing encrypt_query_param');
            }
            // Diagnostic: surface every inbound download attempt so the staging
            // log shows whether refs are being picked up, where the bytes land,
            // and which downloads fail. Mask the encrypted_query_param and never
            // log the aesKey / botToken.
            const refLabel = `${ref.type}/${encryptedQueryParam.slice(0, 12)}…`;
            logger.info({ refLabel, hasAes: Boolean(aesKey) }, 'WeChat inbound attachment download started');
            let buffer;
            try {
                buffer = await sdk.downloadAndDecrypt({
                    encryptedQueryParam,
                    aesKey,
                    cdnBaseUrl,
                    token: botToken,
                });
            }
            catch (err) {
                logger.error({ err, refLabel }, 'WeChat inbound attachment download failed');
                throw err;
            }
            const fileName = ref.name ?? `${ref.type}-${ctx.messageId || Date.now()}`;
            const scope = downloadScope(ctx.sessionId, clientName);
            const filePath = await writeWeChatAttachmentFile({
                dataDir: store.getDataDir(),
                scopeDirName: scope,
                fileName,
                buffer,
            });
            logger.info({ refLabel, bytes: buffer.byteLength, filePath }, 'WeChat inbound attachment download completed');
            return {
                filePath,
                mimeType: ref.mimeType ?? 'application/octet-stream',
                byteLength: buffer.byteLength,
            };
        };
    }
    async unbind(input) {
        // Stop the long-poll before clearing the credentials so the running
        // monitor does not race the deletion (it would otherwise log
        // `No usable WeChat binding` on the next poll loop turn).
        this.monitorWire?.stop();
        this.monitorWire = null;
        const ok = await this.store.unbind(input.agentName);
        return { ok };
    }
    async status(input) {
        const record = await this.store.get(input?.agentName ?? this.agentName);
        const configured = isUsableWeChatBinding(record);
        return {
            configured,
            connected: configured,
            clientName: this.clientName,
            detail: record ? { mode: record.mode, hasIlinkBotId: Boolean(record.ilinkBotId) } : {},
        };
    }
    async normalizeInbound(input) {
        if (!input.raw || typeof input.raw !== 'object') {
            throw new Error('WeChat inbound raw is required');
        }
        const parsed = parseLocalWeChatEvent(input.raw, this.agentName);
        if ('error' in parsed) {
            throw new Error('WeChat inbound parse failed');
        }
        const refs = extractWeChatAttachmentRefs(input.raw);
        return {
            ...parsed,
            attachmentRefs: refs,
        };
    }
    async sendMessage(input) {
        const outbound = prepareChannelOutboundMessage(input);
        // Only the proactive notification edge sets this; the final-reply path
        // leaves uploads untimed, as it always has.
        const { uploadTimeoutMs } = input;
        const record = await this.store.get(this.agentName);
        if (!isUsableWeChatBinding(record)) {
            return this.appendOutboundError(outbound, 'WeChat binding not configured');
        }
        const client = this.sdk.createClient({
            token: record.botToken,
            ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
        });
        const contextToken = this.contextTokens.resolve(outbound.ctx);
        const cdnBaseUrl = this.cdnBaseUrl ?? WECHAT_CDN_BASE_URL;
        // The one-time lost-entry notice is reserved and committed by the outbound
        // boundary (the runner's client registry), which appends it to `text`
        // before calling in. This adapter only owns the platform edge.
        const bodyText = outbound.text;
        try {
            let messageId;
            const mediaErrors = [];
            if (bodyText.trim()) {
                const sent = await this.sdk.sendText({
                    client,
                    to: outbound.ctx.chatId,
                    contextToken,
                    text: bodyText,
                });
                this.contextTokens.recordSent(outbound.ctx.chatId, contextToken);
                messageId = sent.messageId;
            }
            for (const media of outbound.media ?? []) {
                const sentId = await this.sendOneMedia({
                    client,
                    chatId: outbound.ctx.chatId,
                    contextToken,
                    cdnBaseUrl,
                    media,
                    mediaErrors,
                    uploadTimeoutMs,
                });
                if (sentId)
                    messageId = sentId;
            }
            return await this.settleSentOutbound({
                client,
                outbound,
                contextToken,
                messageId,
                mediaErrors,
            });
        }
        catch (err) {
            this.notifyState.noteFailure(outbound.ctx.chatId, contextToken, err);
            return this.appendOutboundError(outbound, err instanceof Error ? err.message : String(err));
        }
    }
    /** Audit-append a failed outbound and surface the error to the caller. */
    async appendOutboundError(outbound, error) {
        const recorded = await this.runner.outboundStore.append({
            ctx: outbound.ctx,
            text: outbound.text,
            status: 'error',
            error,
            ...(outbound.sessionId ? { sessionId: outbound.sessionId } : {}),
            ...(outbound.queueItemId ? { queueItemId: outbound.queueItemId } : {}),
        });
        return { id: recorded.id, status: 'error', error };
    }
    /** Success tail: surface media failures to the user, then audit-append. */
    async settleSentOutbound(settle) {
        const { outbound, mediaErrors } = settle;
        let messageId = settle.messageId;
        // A token iLink refused (ret=-2) is gone from the cache, and a notice on it
        // would only fail again. A token merely replaced by a newer user message is
        // still sendable, so the notice goes out on whatever is cached now.
        const tokenRefused = this.contextTokens.invalidationFor(outbound.ctx.chatId) !== undefined;
        if (mediaErrors.length > 0 && !tokenRefused) {
            const sent = await this.sdk.sendText({
                client: settle.client,
                to: outbound.ctx.chatId,
                contextToken: this.contextTokens.cached(outbound.ctx.chatId) || settle.contextToken,
                text: mediaErrors.join('\n\n'),
            });
            messageId = sent.messageId;
        }
        const recorded = await this.runner.outboundStore.append({
            ctx: outbound.ctx,
            text: [outbound.text, ...mediaErrors].filter(Boolean).join('\n\n') || '[media]',
            status: 'sent',
            ...(mediaErrors.length > 0 ? { error: mediaErrors.join('\n') } : {}),
            ...(outbound.sessionId ? { sessionId: outbound.sessionId } : {}),
            ...(outbound.queueItemId ? { queueItemId: outbound.queueItemId } : {}),
        });
        return {
            id: messageId ?? recorded.id,
            status: 'sent',
            ...(mediaErrors.length > 0 ? { error: mediaErrors.join('\n') } : {}),
        };
    }
    /**
     * Send one outbound media item; a failure records a user-visible marker in
     * `mediaErrors` and never aborts the remaining items. Uses the
     * OutboundMediaKind ('image'/'audio'/'video'/'file') as the transport
     * selector — `media.type` is a free-form agent string (e.g. 'image',
     * 'png', 'screenshot') and cannot be treated as a MIME; the MIME handed to
     * sendMediaFile derives from the explicit `media.mimeType` when set, else
     * from the kind (parity with historical
     * `imGateway/platforms/wechat.ts:sendMediaAttachment`).
     */
    async sendOneMedia(send) {
        const { media } = send;
        const fileName = weChatDeliveryFileName(media);
        try {
            const buf = await readMediaBuffer(media.path);
            const mimeType = (media.mimeType && media.mimeType.includes('/') ? media.mimeType : undefined) ??
                guessMimeFromKind(media.kind);
            const upload = await uploadWeChatMediaByKind(this.sdk, {
                client: send.client,
                buf,
                toUserId: send.chatId,
                cdnBaseUrl: send.cdnBaseUrl,
                kind: media.kind,
                uploadTimeoutMs: send.uploadTimeoutMs,
            });
            const sent = await this.sdk.sendMediaFile({
                client: send.client,
                to: send.chatId,
                contextToken: send.contextToken,
                uploaded: upload,
                fileName,
                mimeType,
            });
            this.contextTokens.recordSent(send.chatId, send.contextToken);
            logger.info({ kind: media.kind, name: media.name ?? extractFileName(media.path), mimeType }, 'WeChat outbound media sent');
            return sent.messageId;
        }
        catch (err) {
            const name = media.name ?? extractFileName(media.path) ?? media.kind;
            const msg = err instanceof Error ? err.message : String(err);
            logger.error({ err, kind: media.kind, name }, 'WeChat outbound media failed');
            this.notifyState.noteFailure(send.chatId, send.contextToken, err);
            send.mediaErrors.push(isChannelEnglishLocale()
                ? `[Media send failed: ${name} — ${msg}]`
                : `[媒体发送失败: ${name} — ${msg}]`);
            return undefined;
        }
    }
    async downloadAttachment(input) {
        const record = await this.store.get(this.agentName);
        if (!isUsableWeChatBinding(record)) {
            throw new Error('WeChat binding not configured');
        }
        const { encryptedQueryParam, aesKey } = decodeAttachmentKey(input.ref.key);
        const cdnBaseUrl = this.cdnBaseUrl ?? WECHAT_CDN_BASE_URL;
        const buf = await this.sdk.downloadAndDecrypt({
            encryptedQueryParam,
            aesKey,
            cdnBaseUrl,
            token: record.botToken,
        });
        return {
            type: input.ref.type,
            key: input.ref.key,
            ...(input.ref.name ? { name: input.ref.name } : {}),
            ...(input.ref.mimeType ? { mimeType: input.ref.mimeType } : {}),
            size: buf.byteLength,
        };
    }
    /** Resolve an inbound WeChat ref to a local file via the iLink downloader. */
    async downloadAttachmentToLocal(input) {
        const record = await this.store.get(this.agentName);
        if (!isUsableWeChatBinding(record)) {
            throw new Error('WeChat binding not configured');
        }
        const [resolved] = await resolveWeChatAttachments([input.ref], buildDownloadResolveContext(input, record, this.clientName));
        if (!resolved)
            throw new Error('WeChat adapter: downloader returned no result');
        return {
            type: resolved.type,
            filePath: resolved.filePath,
            fileName: resolved.fileName,
            mimeType: resolved.mimeType,
            ...(resolved.error ? { error: resolved.error } : {}),
        };
    }
    async renderQuestionnaire(input) {
        const text = appendLostEntryNotice(formatQuestionnaireText(input.renderable), input.notice);
        const record = await this.store.get(this.agentName);
        if (!isUsableWeChatBinding(record)) {
            throw new LocalChannelClientUnavailableError({
                platform: 'wechat',
                clientName: this.clientName,
            });
        }
        const client = this.sdk.createClient({
            token: record.botToken,
            ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
        });
        const contextToken = this.contextTokens.resolve(input.ctx);
        // Throws on any failure before or during the send; the outbound boundary
        // turns that into a released notice, so a render that dies before the
        // platform call can no longer strand the reservation.
        const sent = await this.typingGate.sendWithPausedTyping({
            chatId: input.ctx.chatId,
            requestId: input.renderable.requestId,
            ask: input.renderable,
            send: () => this.sdk.sendText({
                client,
                to: input.ctx.chatId,
                contextToken,
                text,
            }),
        });
        await this.runner.outboundStore.append({
            ctx: input.ctx,
            text,
            status: 'sent',
        });
        // Only a delivered card may open an answer entry, and only if this ask is
        // the newest still-answerable one for the reply target.
        await this.rememberPending(input, sent.messageId);
        return { outboundMessageId: sent.messageId };
    }
    async parseQuestionnaireReply(input) {
        if (!input.raw || typeof input.raw !== 'object')
            return null;
        const body = input.raw;
        const parsed = parseLocalWeChatEvent(body, this.agentName);
        if ('error' in parsed)
            return null;
        const text = parsed.text.trim();
        if (!text)
            return null;
        return parseNumberedReply({
            text,
            request: input.pending.request,
        });
    }
    /**
     * Try to interpret an inbound text as a numbered-text questionnaire
     * reply for THIS chat.
     *
     * Returns `null` — the runner then forwards the inbound as a plain user
     * message — when there is no pending ask for the chat, when the text is
     * empty, or when the text is not a pure numbered answer. In that last case
     * the pending entry is dropped first: the user has moved on to talking to
     * the agent, and a later bare number (answering the agent's own follow-up
     * question) must not be re-parsed against the stale questionnaire.
     *
     * On a hit, the pending entry is marked in-flight until the host settles
     * the reply. The hit is flagged `fromChatText`: a bare number is also an
     * ordinary message, so when the questionnaire no longer waits (answered on
     * Desktop, dismissed, expired) the runner forwards it to the agent.
     */
    async tryHandleQuestionnaireReply(input) {
        const pending = this.pendingByChat.get(input.ctx.chatId);
        if (!pending)
            return null;
        const target = questionnaireReplyTargetOf(input.ctx);
        if (!this.answerEntries.holds({ target, requestId: pending.requestId })) {
            // The entry moved to a newer ask (or was closed by a committed state)
            // while this pending was still mapped. A bare number must never answer a
            // stale ask, so drop the mapping and let the text flow on.
            this.pendingByChat.delete(input.ctx.chatId);
            logger.info({ requestId: pending.requestId, chatId: pending.chatId, reason: 'answer_entry_moved' }, 'WeChat questionnaire reply ignored: no longer the IM answer entry');
            return null;
        }
        if (input.authorize) {
            const sessionId = pending.request.requester?.sessionId;
            const verdict = await input.authorize({
                ctx: input.ctx,
                requestId: pending.requestId,
                ...(sessionId ? { sessionId } : {}),
            });
            if (!verdict.allowed)
                return null;
        }
        if (pending.inFlight)
            return { handled: true };
        const text = (input.text ?? '').trim();
        // Empty text carries no answer — keep the pending ask as-is.
        if (!text)
            return null;
        const reply = parseNumberedReply({ text, request: pending.request });
        if (!reply) {
            // !9468: an ordinary message is a new instruction and revokes the bare
            // numbered capture. The row itself stays pending and answerable on
            // desktop, so the released entry owes the one-time notice.
            this.pendingByChat.delete(input.ctx.chatId);
            this.answerEntries.markEntryLost({ target, requestId: pending.requestId });
            return null;
        }
        pending.inFlight = true;
        return chatTextQuestionnaireReply(input.ctx, reply);
    }
    async settleQuestionnaireReply(input) {
        // Any settled outcome except a retry ends this ask's wait, so the typing
        // pause lifts before the pending bookkeeping (which may already be gone).
        if (input.outcome.status !== 'retryable') {
            this.typingGate.resumeWait({ requestId: input.requestId, reason: 'im_reply_settled' });
        }
        const pending = this.pendingByChat.get(input.ctx.chatId);
        if (!pending || pending.requestId !== input.requestId)
            return;
        if (input.outcome.status === 'retryable') {
            pending.inFlight = false;
            return;
        }
        const target = questionnaireReplyTargetOf(input.ctx);
        if (acceptedReplyKeepsAnswerEntry(input.outcome) && input.outcome.state) {
            // Every step was skipped: accepted, yet the row stays pending and
            // answerable. `accepted` must not mean "close the entry" — keep both the
            // entry and the numbered capture so the user can still answer here.
            this.answerEntries.noteState(input.outcome.state);
            pending.inFlight = false;
            logger.info({ requestId: input.requestId, chatId: pending.chatId, reason: 'skip_only_reply' }, 'WeChat questionnaire skipped; IM answer entry kept');
            return;
        }
        this.pendingByChat.delete(input.ctx.chatId);
        this.answerEntries.release({ target, requestId: input.requestId });
    }
    /**
     * Project a committed `questionnaire.state` onto this adapter's surface.
     *
     * WeChat's numbered-text ask has no message-edit primitive on this path, so
     * there is nothing to morph: the projection only decides whether the IM
     * answer entry stays open. Best-effort and display-only — the questionnaire
     * service stays authoritative, and a row that is still `pending` (a v2 skip
     * only sets `dismissedAt`) keeps its entry.
     */
    async applyQuestionnaireState(input) {
        // A committed state can end a wait this surface never saw answered.
        this.typingGate.projectQuestionnaireState(input.state);
        this.answerEntries.noteState(input.state);
        const pending = this.findPendingByRequestId(input.requestId);
        if (!pending)
            return;
        if (input.state.status === 'pending') {
            pending.inFlight = false;
            return;
        }
        this.pendingByChat.delete(pending.chatId);
        this.answerEntries.release({
            target: questionnaireReplyTargetOf({
                platform: 'wechat',
                clientName: pending.clientName,
                chatId: pending.chatId,
                ...(pending.threadId ? { threadId: pending.threadId } : {}),
            }),
            requestId: input.requestId,
        });
        logger.info({ requestId: input.requestId, status: input.state.status }, 'WeChat questionnaire IM answer entry closed by committed state');
    }
    findPendingByRequestId(requestId) {
        for (const pending of this.pendingByChat.values()) {
            if (pending.requestId === requestId)
                return pending;
        }
        return undefined;
    }
    /**
     * Render a pending permission ask as a plain-text WeChat card. The core
     * {@link LocalChannelPermissionBridge} owns the pending map (keyed by
     * `(platform, clientName, chatId)`) and records it after this returns, so —
     * unlike `renderQuestionnaire` — the adapter keeps NO local pending state
     * here.
     *
     * Fail-quiet: the bridge's `onPermissionAsk` wraps this call in try/catch, so
     * a send failure is logged there and never crashes `beforeLocalToolCall`. We
     * deliberately let a hard send error propagate (rather than swallowing it and
     * returning `{}`) so the bridge does NOT record a pending for a card that was
     * never delivered — a user with no visible card must not have a live pending.
     */
    async renderPermission(input) {
        const text = formatPermissionText(input.renderable);
        const record = await this.store.get(this.agentName);
        if (!isUsableWeChatBinding(record)) {
            throw new LocalChannelClientUnavailableError({
                platform: 'wechat',
                clientName: this.clientName,
            });
        }
        const client = this.sdk.createClient({
            token: record.botToken,
            ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
        });
        const contextToken = this.contextTokens.resolve(input.ctx);
        const sent = await this.sdk.sendText({
            client,
            to: input.ctx.chatId,
            contextToken,
            text,
        });
        await this.runner.outboundStore.append({
            ctx: input.ctx,
            text,
            status: 'sent',
        });
        return { outboundMessageId: sent.messageId };
    }
    /**
     * Decode an inbound WeChat message as a permission reply. Called by the
     * bridge ONLY when a pending ask exists for this conversation, so a `null`
     * return simply lets the text flow on as an ordinary message (an ordinary
     * chat message that is not one of the three slash commands is never
     * mis-consumed). The bridge deletes the pending on a non-null result
     * (consume-once).
     *
     * `raw` is the WeChat event body forwarded verbatim by
     * `LocalWeChatMonitorWire` → `runner.dispatchInbound({ raw })`; we run it
     * through the same `parseLocalWeChatEvent` normaliser the questionnaire path
     * uses, then match the (bot-mention-stripped) text against the exact command
     * tokens. Fail-quiet: a non-object / unparseable body returns `null`.
     */
    async parsePermissionReply(input) {
        if (!input.raw || typeof input.raw !== 'object')
            return null;
        const parsed = parseLocalWeChatEvent(input.raw, this.agentName);
        if ('error' in parsed)
            return null;
        const behavior = parsePermissionCommand(parsed.text);
        if (!behavior)
            return null;
        return { behavior };
    }
    async downloadAttachmentBytes(input) {
        const record = await this.store.get(this.agentName);
        if (!isUsableWeChatBinding(record)) {
            throw new Error('WeChat binding not configured');
        }
        const { encryptedQueryParam, aesKey } = decodeWeChatAttachmentKey(input.ref.key);
        return this.sdk.downloadAndDecrypt({
            encryptedQueryParam,
            aesKey,
            cdnBaseUrl: this.cdnBaseUrl ?? WECHAT_CDN_BASE_URL,
            token: record.botToken,
        });
    }
    /**
     * Open (or refuse) the IM answer entry for a just-delivered ask.
     *
     * The bare-numbered-reply format carries no multi-questionnaire identifier —
     * that is a deliberate !9468 boundary — so "IM answers only the newest ask"
     * has to be enforced here: a denied ask keeps NO pending mapping, which means
     * a bare number can never be parsed against it, while its row stays untouched
     * and answerable on desktop for the rest of its TTL.
     */
    async rememberPending(input, outboundMessageId) {
        const target = questionnaireReplyTargetOf(input.ctx);
        const createdAt = resolveQuestionnaireCreatedAt(input.renderable, this.nowMs());
        const decision = await this.answerEntries.openForRender({
            target,
            requestId: input.renderable.requestId,
            createdAt,
            ...(this.questionnaireStatePort ? { port: this.questionnaireStatePort } : {}),
        });
        applyWeChatPendingDecision({
            pendingByChat: this.pendingByChat,
            input,
            clientName: this.clientName,
            target,
            createdAt,
            decision,
            outboundMessageId,
        });
    }
    /**
     * Restart recovery: rebuild the numbered-reply capture and the IM answer entry
     * for an ask this chat already saw.
     *
     * NO message is sent and no lost-entry notice is attached — a cold start must
     * never re-ask a question the user already has on screen, and there is no
     * outbound to carry a notice. WeChat is the only surface that needs this: a
     * bare numbered reply carries no questionnaire id, so without a rebuilt entry
     * the user could no longer answer an ask that is still open.
     *
     * Which row may reopen is the registry's decision from the persisted order
     * (see {@link ImQuestionnaireAnswerEntryRegistry.restoreForRecovery}).
     */
    async restoreQuestionnaireAnswerEntry(input) {
        await restoreAnswerEntryFromRow({
            ctx: input.ctx,
            requestId: input.renderable.requestId,
            createdAtSource: input.renderable,
            nowMs: () => this.nowMs(),
            answerEntries: this.answerEntries,
            port: this.questionnaireStatePort,
            // A live pending in THIS process is the mapping a bare numbered reply is
            // parsed against, and it carries the outbound message id the ask was
            // delivered as. Rebuilding it would drop that id, and the auth-context
            // pass replays recovery on every token rotation — so a signed-in session
            // could silently un-hook an ask that is still answerable here.
            hasLive: () => this.pendingByChat.get(input.ctx.chatId)?.requestId === input.renderable.requestId,
            remember: ({ target, createdAt, decision }) => {
                rememberWeChatPending({
                    pendingByChat: this.pendingByChat,
                    input,
                    clientName: this.clientName,
                    target,
                    createdAt,
                    decision,
                });
            },
            log: {
                kept: 'WeChat questionnaire recovery kept the live IM answer entry',
                denied: 'WeChat questionnaire recovery kept no IM answer entry',
                // Restart recovery has no outbound to observe, so this line is the only
                // proof the numbered-reply entry came back. The refusal path already
                // logs; without this one, "did recovery take effect" was unanswerable
                // from logs.
                restored: 'WeChat questionnaire IM answer entry restored after restart',
                deniedFields: { phase: 'recovered' },
            },
        });
    }
    /**
     * Cache the inbound message's `context_token` against the chat so the
     * outbound path (`sendMessage` / `renderQuestionnaire`) can recover it
     * even when the runner reconstructs the `LocalChannelContext` and drops
     * the per-message field. Called by `LocalWeChatMonitorWire` on every
     * inbound USER message.
     */
    rememberContextToken(chatId, contextToken) {
        this.contextTokens.remember(chatId, contextToken);
    }
    /**
     * Start the iLink "对方正在输入" indicator for the turn. iLink typing
     * auto-clears after ~4s, so the gate arms a refresh until
     * {@link notifyTurnEnd} stops it. Best-effort — typing must never surface to
     * the turn (every failure is swallowed). Parity with historical
     * `imGateway/platforms/wechat.ts:sendTypingIndicator`.
     *
     * A chat whose sync questionnaire is still waiting stays silent; see
     * {@link ChannelTypingGate}.
     */
    notifyTurnStart(ctx) {
        logger.info({
            chatId: ctx.chatId,
            hasGetConfig: Boolean(this.sdk.getConfig),
            hasSendTyping: Boolean(this.sdk.sendTyping),
        }, 'WeChat typing indicator start requested');
        // Keep the chat-scoped context token current; the pushes read it from there.
        this.contextTokens.resolve(ctx);
        this.typingGate.noteTurnStart(ctx.chatId);
        return Promise.resolve();
    }
    /**
     * Stop the typing-refresh timer and push a CANCEL status. Best-effort.
     * Parity with `imGateway/platforms/wechat.ts:clearTypingIndicator`.
     */
    async notifyTurnEnd(ctx) {
        this.contextTokens.resolve(ctx);
        await this.typingGate.noteTurnEnd(ctx.chatId);
    }
    /** One best-effort typing push; resolves the binding and ticket per call. */
    async pushTyping(chatId, label) {
        if (!this.sdk.getConfig || !this.sdk.sendTyping)
            return;
        try {
            const record = await this.store.get(this.agentName);
            if (!isUsableWeChatBinding(record)) {
                logger.info({ label, reason: 'missing_binding' }, 'WeChat typing indicator skipped');
                return;
            }
            const client = this.sdk.createClient({
                token: record.botToken,
                ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
            });
            const contextToken = this.contextTokens.cached(chatId);
            const config = await this.sdk.getConfig({
                client,
                ilinkUserId: chatId,
                ...(contextToken ? { contextToken } : {}),
            });
            if (!config.typingTicket) {
                logger.info({ label, reason: 'missing_typing_ticket' }, 'WeChat typing indicator skipped');
                return;
            }
            await this.sdk.sendTyping({
                client,
                ilinkUserId: chatId,
                typingTicket: config.typingTicket,
                status: 1,
            });
            logger.info({ label, chatId, status: 1 }, 'WeChat typing indicator sent');
        }
        catch (err) {
            logger.warn({ err, label }, 'WeChat typing indicator failed');
        }
    }
    /** One best-effort CANCEL push — the iLink `TypingStatus` 2. */
    async pushTypingCancel(chatId) {
        if (!this.sdk.getConfig || !this.sdk.sendTyping)
            return;
        try {
            const record = await this.store.get(this.agentName);
            if (!isUsableWeChatBinding(record))
                return;
            const client = this.sdk.createClient({
                token: record.botToken,
                ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
            });
            const contextToken = this.contextTokens.cached(chatId);
            const config = await this.sdk.getConfig({
                client,
                ilinkUserId: chatId,
                ...(contextToken ? { contextToken } : {}),
            });
            if (!config.typingTicket)
                return;
            await this.sdk.sendTyping({
                client,
                ilinkUserId: chatId,
                typingTicket: config.typingTicket,
                status: 2,
            });
        }
        catch {
            // ignore
        }
    }
}
//# sourceMappingURL=wechat-adapter.js.map