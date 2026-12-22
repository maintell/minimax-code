/**
 * Migration copy (MR1) of v1 `channels/adapters/feishu/feishu-sender.ts`.
 */
import { readFile } from 'node:fs/promises';
import { withRetry } from '../../../delivery/attachment-retry.js';
import { isChannelEnglishLocale } from '../../../delivery/receipt-locale.js';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
import { FEISHU_OPEN_API_BASE_URL, resolveFeishuApiBaseUrl, } from '../feishu-adapter-utils.js';
import { getFeishuUserDisplayName } from '../feishu-user.js';
import { fetchFeishuChatName } from './feishu-chat-info.js';
import { resolveFeishuFileUploadSpec, resolveFeishuUploadFileName, resolveFeishuUploadMimeType, resolveFeishuUploadSpec, } from './feishu-upload-spec.js';
/**
 * Re-exported so existing importers of the sender keep working.
 *
 * @internal Exported only for focused tests; production imports the spec
 * module directly.
 */
export { resolveFeishuFileUploadSpec, resolveFeishuUploadFileName, resolveFeishuUploadMimeType, resolveFeishuUploadSpec, } from './feishu-upload-spec.js';
/**
 * Feishu / Lark **outbound** sender (MR-C §D3).
 *
 * Mirrors `TelegramSender` shape: raw `fetch` to the public open-apis
 * endpoints, an injectable `fetcher` for unit tests, and `withRetry` so a
 * 5xx / network blip self-heals while 4xx fails fast.
 *
 * Feishu's outbound surface differs from Telegram in two interesting ways:
 *
 *  - **Auth header**, not URL token. Every send call carries an
 *    `Authorization: Bearer <tenant_access_token>` header. The token is a
 *    short-lived (2h) secret minted by `/auth/v3/tenant_access_token/internal`
 *    and is cached here with a 60s safety window so we never hand out a
 *    nearly-expired token to a retry. Tokens are never logged.
 *
 *  - **Two-step media uploads**. Image / file / audio / video bytes are first
 *    uploaded to `/im/v1/images` or `/im/v1/files`, which returns an
 *    `image_key` / `file_key`. The actual message send (`/im/v1/messages`)
 *    then references that key in a JSON `content` payload (Feishu does NOT
 *    accept `multipart/form-data` on the send endpoint itself). The two-step
 *    flow is hidden behind {@link FeishuSender.sendMedia} — callers only see
 *    `(chatId, ref)` like the Telegram path.
 *
 * Interactive cards go through {@link FeishuSender.sendCard}, which uses the
 * exact same `/im/v1/messages` endpoint but with `msg_type: 'interactive'`
 * and a card payload assembled by `feishu-card.ts`. The sender itself stays
 * card-agnostic — it only knows the wire envelope.
 *
 * SECURITY: tenant_access_token, app_id, app_secret, and the response body
 * (which can echo a request) are NEVER logged. Errors surface only the HTTP
 * status + a stable code string.
 */
/** @public exercised directly by the colocated unit suite (v1 twin). */
export const FEISHU_API_BASE = FEISHU_OPEN_API_BASE_URL;
function operationPhase(operation, event) {
    if (operation === 'upload')
        return `upload_${event}`;
    return `message_send_${event}`;
}
function errorHttpStatus(err) {
    const status = err?.httpStatus;
    return typeof status === 'number' && Number.isFinite(status) ? status : null;
}
function errorFeishuCode(err) {
    const code = err?.feishuCode;
    return typeof code === 'number' && Number.isFinite(code) ? code : null;
}
function errorRetryStatus(err) {
    const status = err?.status;
    return typeof status === 'number' && Number.isFinite(status) ? status : null;
}
function responseFeishuCode(body) {
    const code = body?.code;
    return typeof code === 'number' && Number.isFinite(code) ? code : null;
}
export class FeishuSender {
    appId;
    appSecret;
    fetcher;
    retry;
    nowMs;
    clientName;
    apiBaseUrl;
    tokenSafetyWindowMs;
    cachedToken;
    userNameCache = new Map();
    /** Lifetime cache of the bot identity returned by `/bot/v3/info`. */
    cachedBotIdentity;
    constructor(appId, appSecret, options = {}) {
        this.appId = appId;
        this.appSecret = appSecret;
        this.fetcher = options.fetcher ?? fetch;
        this.retry = options.retry ?? {};
        this.nowMs = options.nowMs ?? (() => Date.now());
        this.clientName = options.clientName?.trim() || null;
        this.apiBaseUrl = resolveFeishuApiBaseUrl(options);
        this.tokenSafetyWindowMs = options.tokenSafetyWindowMs ?? 60_000;
    }
    /**
     * Send a plain-text message via `/im/v1/messages`. Blank text is a no-op —
     * Feishu rejects empty `content.text` and the adapter already records the
     * outbound entry locally.
     */
    async sendText(chatId, text, receiveIdType = 'chat_id', thread) {
        if (!text.trim())
            return undefined;
        const content = JSON.stringify({ text });
        return this.sendMessage({
            receiveId: chatId,
            msgType: 'text',
            content,
            receiveIdType,
            ...(thread ? { thread } : {}),
        });
    }
    /**
     * Send an interactive card via `/im/v1/messages` with `msg_type:'interactive'`.
     * The `card` argument is the already-assembled Feishu card spec (see
     * {@link buildQuestionnaireCard} in `feishu-card.ts`); this method only
     * handles transport.
     */
    async sendCard(chatId, card, receiveIdType = 'chat_id', thread) {
        const content = JSON.stringify(card);
        return this.sendMessage({
            receiveId: chatId,
            msgType: 'interactive',
            content,
            receiveIdType,
            ...(thread ? { thread } : {}),
        });
    }
    /**
     * Send a single media attachment. The bytes are resolved (local path or
     * `http(s)://` URL), uploaded to the endpoint selected by the final filename
     * capability resolver to mint a key,
     * then a JSON `content` referencing that key is sent to `/im/v1/messages`.
     * `ref.caption` remains filename metadata and is not sent separately.
     */
    async sendMedia(chatId, ref, receiveIdType = 'chat_id', thread) {
        return await this.deliverMedia(chatId, ref, {
            receiveIdType,
            ...(thread ? { thread } : {}),
        });
    }
    /**
     * Notification-only: always `/im/v1/files` with `msg_type: file`, whatever
     * the extension says. A notification downgrades an image over the image
     * ceiling to a file, and `/im/v1/images` refuses it on size alone. The reply
     * path keeps the extension-driven resolver.
     */
    async sendMediaAsFile(chatId, ref, receiveIdType = 'chat_id') {
        return await this.deliverMedia(chatId, ref, { receiveIdType, forceFileUpload: true });
    }
    async deliverMedia(chatId, ref, options) {
        const { receiveIdType, thread } = options;
        const uploadFileName = resolveFeishuUploadFileName(ref);
        const uploadMimeType = resolveFeishuUploadMimeType(ref, uploadFileName);
        const spec = options.forceFileUpload === true
            ? resolveFeishuFileUploadSpec(uploadFileName)
            : resolveFeishuUploadSpec(uploadFileName);
        const buffer = await this.resolveBytes(ref.path);
        const logMetadata = {
            fileName: uploadFileName,
            mimeType: uploadMimeType,
            sizeBytes: buffer.byteLength,
            fileType: spec.fileType,
            msgType: spec.msgType,
        };
        const key = await this.withLoggedRetry({
            operation: 'upload',
            endpoint: `/im/v1/${spec.endpoint}`,
            chatId,
            metadata: logMetadata,
            run: async (recordWire) => {
                const token = await this.ensureToken();
                // Build a fresh FormData for every attempt. A retry must never reuse
                // a multipart body that an earlier fetch may already have consumed.
                const form = new FormData();
                form.set(spec.fileTypeField, spec.fileType);
                if (spec.endpoint === 'files')
                    form.set('file_name', uploadFileName);
                form.set(spec.endpoint === 'images' ? 'image' : 'file', 
                // Normalize Buffer<ArrayBufferLike> for Node 22's DOM BlobPart type.
                new Blob([new Uint8Array(buffer)], { type: uploadMimeType }), uploadFileName);
                const response = await this.fetcher(`${this.apiBaseUrl}/im/v1/${spec.endpoint}`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${token}` },
                    body: form,
                });
                const body = (await this.assertOkAndParse(response, `upload ${spec.endpoint}`));
                recordWire({ httpStatus: response.status, feishuCode: responseFeishuCode(body) });
                const minted = body?.data?.[spec.contentKey];
                if (typeof minted !== 'string' || !minted) {
                    throw withStatus(new Error(`feishu upload ${spec.endpoint} missing ${spec.contentKey}`), 500);
                }
                return minted;
            },
        });
        const content = JSON.stringify({ [spec.contentKey]: key });
        const sent = await this.sendMessage({
            receiveId: chatId,
            msgType: spec.msgType,
            content,
            receiveIdType,
            ...(thread ? { thread } : {}),
            metadata: logMetadata,
            requireMessageId: true,
        });
        return sent;
    }
    /**
     * Post a Feishu reaction to a message — used as an inbound "受到消息" ack
     * (mirrors the historical `feat/im-genui-full-mr` `addReaction('OnIt')`
     * call). Best-effort: failure is swallowed by the caller so a reaction
     * outage never blocks the reply pipeline.
     *
     * `emojiType` is the Feishu emoji constant (e.g. `'OnIt'`, `'THUMBSUP'`,
     * `'DONE'`). The caller is responsible for the mapping.
     *
     * Returns the Feishu-assigned `reaction_id` so the caller can later revoke
     * the ack via {@link removeReaction} once the reply has been delivered.
     * `undefined` when the response omits the id (removal is then impossible —
     * the reaction simply stays, matching the historical behaviour).
     */
    async addReaction(messageId, emojiType) {
        if (!messageId || !emojiType)
            return undefined;
        return withRetry(async () => {
            const token = await this.ensureToken();
            const response = await this.fetcher(`${this.apiBaseUrl}/im/v1/messages/${encodeURIComponent(messageId)}/reactions`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'content-type': 'application/json; charset=utf-8',
                },
                body: JSON.stringify({ reaction_type: { emoji_type: emojiType } }),
            });
            const body = (await this.assertOkAndParse(response, 'addReaction'));
            const reactionId = body?.data?.reaction_id;
            return typeof reactionId === 'string' && reactionId.length > 0 ? reactionId : undefined;
        }, this.retry);
    }
    /**
     * Revoke a reaction previously posted via {@link addReaction} — used to
     * withdraw the 👀 `OnIt` inbound ack once the final reply has actually been
     * delivered, so the reaction reads as "in progress" rather than lingering
     * forever. `reactionId` is the id minted by the add call. Best-effort like
     * add: callers swallow failures so a removal outage never blocks delivery.
     */
    async removeReaction(messageId, reactionId) {
        if (!messageId || !reactionId)
            return;
        await withRetry(async () => {
            const token = await this.ensureToken();
            const response = await this.fetcher(`${this.apiBaseUrl}/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${token}` },
            });
            await this.assertOkAndParse(response, 'removeReaction');
        }, this.retry);
    }
    /**
     * Patch an already-sent interactive card content in place. Used to morph
     * a transient "🤔 思考中…" grey card into the final green reply card without
     * sending a second bubble (matches historical IM Gateway behaviour).
     */
    async patchCard(messageId, card) {
        if (!messageId)
            return;
        await withRetry(async () => {
            const token = await this.ensureToken();
            const response = await this.fetcher(`${this.apiBaseUrl}/im/v1/messages/${encodeURIComponent(messageId)}`, {
                method: 'PATCH',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'content-type': 'application/json; charset=utf-8',
                },
                body: JSON.stringify({ content: JSON.stringify(card) }),
            });
            await this.assertOkAndParse(response, 'patchCard');
        }, this.retry);
    }
    /**
     * Force-evict the cached tenant_access_token. Adapters call this on bind /
     * unbind / credential rotation so a stale token never survives a re-bind.
     */
    invalidateToken() {
        this.cachedToken = undefined;
    }
    /**
     * Download a message resource (image / file / audio / video) referenced by
     * `messageId` + `fileKey` via the Feishu OpenAPI
     * `GET /im/v1/messages/{message_id}/resources/{file_key}` endpoint and
     * return the raw bytes. Mirrors the historical `feat/im-genui-full-mr`
     * `downloadMessageResource` helper.
     *
     * Why raw fetch (not the SDK):
     *   - The SDK response stream swallows the body, which kills MIME sniffing
     *     callers depend on.
     *   - Keeps this sender SDK-free for unit tests (the same `fetcher` stub
     *     covers token mint, send, and download).
     *
     * Behaviour:
     *   - `type='image'` hits the `?type=image` variant; everything else
     *     (file / audio / video) uses `?type=file` per Feishu's contract.
     *   - HTTP non-2xx and zero-byte body both throw — callers decide whether
     *     to mark the attachment as `download_failed`.
     *   - Goes through `withRetry` so a 5xx blip self-heals; 4xx fails fast.
     */
    async downloadResource(messageId, fileKey, type = 'file') {
        if (!messageId)
            throw withStatus(new Error('downloadResource: messageId required'), 400);
        if (!fileKey)
            throw withStatus(new Error('downloadResource: fileKey required'), 400);
        return withRetry(async () => {
            const token = await this.ensureToken();
            const resourceType = type === 'image' ? 'image' : 'file';
            const url = new URL(`${this.apiBaseUrl}/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}`);
            url.searchParams.set('type', resourceType);
            const response = await this.fetcher(url.toString(), {
                method: 'GET',
                headers: { Authorization: `Bearer ${token}` },
            });
            if (!response.ok) {
                throw withStatus(new Error(`feishu downloadResource HTTP ${response.status}`), response.status);
            }
            const arrayBuffer = await response.arrayBuffer();
            const buffer = Buffer.from(arrayBuffer);
            if (buffer.length === 0) {
                // Empty body = Feishu rejecting silently. Permanent at this messageId
                // even after retry — surface as 400 so withRetry stops.
                throw withStatus(new Error(`feishu downloadResource empty body`), 400);
            }
            return buffer;
        }, this.retry);
    }
    /**
     * Fetch a message snapshot by Feishu `message_id` so inbound thread/reply
     * events can include the original topic text as quoted context. The OpenAPI
     * response shape has drifted between SDK generations (`data.items[0]`,
     * `data.message`, or `data`), so parsing is intentionally tolerant.
     */
    async getMessage(messageId) {
        const id = messageId.trim();
        if (!id)
            return undefined;
        return withRetry(async () => {
            const token = await this.ensureToken();
            const response = await this.fetcher(`${this.apiBaseUrl}/im/v1/messages/${encodeURIComponent(id)}`, {
                method: 'GET',
                headers: { Authorization: `Bearer ${token}` },
            });
            const parsed = await this.assertOkAndParse(response, 'getMessage');
            return readFeishuMessageSnapshot(parsed, id);
        }, this.retry);
    }
    /**
     * Fetch the root (first) message of a Feishu thread/topic by its thread id
     * (`omt_…`). The inbound event only carries the thread id, which is NOT a
     * message id — so `GET /im/v1/messages/{id}` fails for it. Instead we list the
     * thread container ascending and take the first message as the topic root.
     */
    async getThreadRootMessage(threadId) {
        const id = threadId.trim();
        if (!id)
            return undefined;
        return withRetry(async () => {
            const token = await this.ensureToken();
            const url = new URL(`${this.apiBaseUrl}/im/v1/messages`);
            url.searchParams.set('container_id_type', 'thread');
            url.searchParams.set('container_id', id);
            url.searchParams.set('sort_type', 'ByCreateTimeAsc');
            url.searchParams.set('page_size', '1');
            const response = await this.fetcher(url.toString(), {
                method: 'GET',
                headers: { Authorization: `Bearer ${token}` },
            });
            const parsed = await this.assertOkAndParse(response, 'getThreadRootMessage');
            return readFeishuMessageSnapshot(parsed, id);
        }, this.retry);
    }
    async getUserDisplayName(openId) {
        return getFeishuUserDisplayName({
            openId,
            fetcher: this.fetcher,
            ensureToken: () => this.ensureToken(),
            assertOkAndParse: (response, method) => this.assertOkAndParse(response, method),
            cache: this.userNameCache,
            apiBaseUrl: this.apiBaseUrl,
        });
    }
    /**
     * Fetch the bot's own display name (Feishu app name) via `GET /bot/v3/info`.
     * This is the name the bot actually shows under in Feishu, as opposed to the
     * placeholder label stored at onboard time. Cached for the sender's lifetime;
     * returns `undefined` on any failure so callers can fall back gracefully.
     */
    /** Best-effort group display name; see {@link fetchFeishuChatName}. */
    getChatName(chatId) {
        return fetchFeishuChatName(this.fetcher, this.apiBaseUrl, () => this.ensureToken(), chatId);
    }
    async getBotName() {
        return (await this.getBotIdentity())?.name;
    }
    async getBotIdentity() {
        if (this.cachedBotIdentity !== undefined)
            return this.cachedBotIdentity ?? undefined;
        let httpStatus = null;
        let feishuCode = null;
        try {
            const token = await this.ensureToken();
            const response = await this.fetcher(`${this.apiBaseUrl}/bot/v3/info`, {
                method: 'GET',
                headers: { Authorization: `Bearer ${token}` },
            });
            httpStatus = response.status;
            const parsed = (await this.assertOkAndParse(response, 'getBotName'));
            feishuCode = responseFeishuCode(parsed);
            const identity = readBotIdentity(parsed);
            this.cachedBotIdentity = identity ?? null;
            if (identity) {
                logger.info({
                    operation: 'feishu_bot_identity',
                    hasName: Boolean(identity.name),
                    hasOpenId: Boolean(identity.openId),
                }, 'Feishu bot identity resolved');
                return identity;
            }
            logger.warn({
                operation: 'feishu_bot_identity',
                httpStatus,
                feishuCode,
                errorName: 'FeishuBotIdentityEmpty',
            }, 'Feishu bot identity was empty');
            return undefined;
        }
        catch (error) {
            // Best-effort: cache the miss so we don't hammer the API on every poll.
            this.cachedBotIdentity = null;
            logger.warn({
                operation: 'feishu_bot_identity',
                httpStatus: errorHttpStatus(error) ?? httpStatus,
                feishuCode: errorFeishuCode(error) ?? feishuCode,
                errorName: error instanceof Error && error.name ? error.name : typeof error,
            }, 'Feishu bot identity lookup failed');
            return undefined;
        }
    }
    /** Retry wrapper for media upload and key-message lifecycle logs. */
    // (readBotIdentity lives at module scope below.)
    async withLoggedRetry(input) {
        let attemptNumber = 0;
        let attemptStartedAt = this.nowMs();
        let wireMetadata = { httpStatus: null, feishuCode: null };
        const metadata = input.metadata;
        const log = (event, attempt, durationMs, err) => {
            const httpStatus = errorHttpStatus(err) ?? wireMetadata.httpStatus;
            const feishuCode = errorFeishuCode(err) ?? wireMetadata.feishuCode;
            const fields = {
                phase: operationPhase(input.operation, event),
                endpoint: input.endpoint,
                fileType: metadata.fileType,
                msgType: metadata.msgType,
                fileName: metadata.fileName,
                sanitizedBasename: metadata.fileName,
                mimeType: metadata.mimeType,
                sizeBytes: metadata.sizeBytes,
                attempt,
                durationMs,
                httpStatus,
                feishuCode,
                retryStatus: err ? errorRetryStatus(err) : null,
                chatId: input.chatId,
                clientName: this.clientName,
            };
            const message = `Feishu outbound ${fields.phase}`;
            if (event === 'final_failure') {
                logger.error(fields, message);
            }
            else if (event === 'retry') {
                logger.warn(fields, message);
            }
            else {
                logger.info(fields, message);
            }
        };
        const callerOnAttemptFailed = this.retry.onAttemptFailed;
        return withRetry(async () => {
            attemptNumber += 1;
            wireMetadata = { httpStatus: null, feishuCode: null };
            attemptStartedAt = this.nowMs();
            log('start', attemptNumber, 0);
            const result = await input.run((next) => {
                wireMetadata = { ...wireMetadata, ...next };
            });
            log('success', attemptNumber, Math.max(0, this.nowMs() - attemptStartedAt));
            return result;
        }, {
            ...this.retry,
            onAttemptFailed: (err, attempt, nextDelayMs) => {
                callerOnAttemptFailed?.(err, attempt, nextDelayMs);
                if (nextDelayMs !== null) {
                    log('retry', attempt, Math.max(0, this.nowMs() - attemptStartedAt), err);
                }
            },
        }, (err, attempt) => {
            log('final_failure', attempt, Math.max(0, this.nowMs() - attemptStartedAt), err);
        });
    }
    async sendMessage(send) {
        const { receiveId, msgType, content, receiveIdType, thread, metadata } = send;
        const requireMessageId = send.requireMessageId === true;
        // Quoted-reply path: route through the `reply` endpoint with the caller's
        // `reply_in_thread` flag. The `receive_id` / `receive_id_type` pair is NOT
        // sent to the reply endpoint — the target is fixed by the anchor message ID.
        const post = async (mode, recordWire = () => { }) => {
            const token = await this.ensureToken();
            let url;
            let body;
            if (mode === 'reply' && thread) {
                url = `${this.apiBaseUrl}/im/v1/messages/${encodeURIComponent(thread.replyToMessageId)}/reply`;
                body = JSON.stringify({ msg_type: msgType, content, reply_in_thread: thread.inThread });
            }
            else {
                const messageUrl = new URL(`${this.apiBaseUrl}/im/v1/messages`);
                messageUrl.searchParams.set('receive_id_type', receiveIdType);
                url = messageUrl.toString();
                body = JSON.stringify({ receive_id: receiveId, msg_type: msgType, content });
            }
            const response = await this.fetcher(url, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'content-type': 'application/json; charset=utf-8',
                },
                body,
            });
            const parsed = (await this.assertOkAndParse(response, mode === 'reply' ? 'replyMessage' : 'sendMessage'));
            recordWire({ httpStatus: response.status, feishuCode: responseFeishuCode(parsed) });
            const messageId = parsed?.data?.message_id;
            if (typeof messageId === 'string' && messageId.length > 0)
                return { messageId };
            if (requireMessageId) {
                throw withStatus(new Error('feishu message missing message_id'), 500);
            }
            return undefined;
        };
        const attempt = (mode) => {
            if (!metadata)
                return withRetry(() => post(mode), this.retry);
            return this.withLoggedRetry({
                operation: 'message',
                endpoint: mode === 'reply' ? '/im/v1/messages/reply' : '/im/v1/messages',
                chatId: receiveId,
                metadata,
                run: (recordWire) => post(mode, recordWire),
            });
        };
        if (!thread?.replyToMessageId)
            return attempt('plain');
        try {
            return await attempt('reply');
        }
        catch (err) {
            // The anchor can be gone (recalled / deleted / never existed). A reply is
            // never worth losing over that, so fall back to one ordinary send.
            if (!isUnusableReplyTarget(err))
                throw err;
            logger.info({
                operation: 'feishu_reply_fallback',
                chatId: receiveId,
                msgType,
                clientName: this.clientName,
                httpStatus: errorHttpStatus(err),
                feishuCode: errorFeishuCode(err),
            }, 'Feishu reply target rejected; falling back to a plain send');
            return attempt('plain');
        }
    }
    /** Resolve raw bytes for a media ref. `http(s)://` / `file://` / abs path only. */
    async resolveBytes(path) {
        if (/^https?:\/\//iu.test(path)) {
            const response = await this.fetcher(path, { method: 'GET' });
            if (!response.ok) {
                throw withStatus(new Error(`fetch media HTTP ${response.status}`), response.status);
            }
            const arrayBuffer = await response.arrayBuffer();
            return Buffer.from(arrayBuffer);
        }
        let localPath = path;
        if (/^file:\/\//iu.test(localPath)) {
            localPath = decodeURIComponent(localPath.replace(/^file:\/\//iu, ''));
        }
        const schemeMatch = localPath.match(/^([a-z][a-z0-9+.-]*):\/\//iu);
        if (schemeMatch) {
            const scheme = (schemeMatch[1] ?? '').toLowerCase();
            if (scheme === 'sandbox' || scheme === 'sandbox-job') {
                throw withStatus(new Error(isChannelEnglishLocale()
                    ? 'Agent referenced a sandbox file without a resolver; ask the agent to return an https URL from the image tool'
                    : 'agent 引用 sandbox 文件但无解析器；请让 agent 调用图片生成工具返回 https URL'), 400);
            }
            throw withStatus(new Error(`unsupported media path scheme "${scheme}"`), 400);
        }
        return readFile(localPath);
    }
    /**
     * Return a non-stale tenant_access_token. Mints a new one when the cache
     * is empty or within the safety window of expiry.
     *
     * Feishu returns `{ code: 0, msg: 'success', tenant_access_token, expire }`
     * with `expire` in **seconds** (NOT ms). A non-zero `code` is a permanent
     * auth failure (bad credentials / disabled app); we surface it as a 401
     * so `withRetry` does not loop on it.
     */
    async ensureToken() {
        const now = this.nowMs();
        const cached = this.cachedToken;
        if (cached && cached.expiresAtMs - this.tokenSafetyWindowMs > now) {
            return cached.token;
        }
        const response = await this.fetcher(`${this.apiBaseUrl}/auth/v3/tenant_access_token/internal`, {
            method: 'POST',
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
        });
        if (!response.ok) {
            throw withStatus(new Error(`feishu tenant_access_token HTTP ${response.status}`), response.status, undefined, response.status);
        }
        const { token, expire } = await readTenantTokenResponse(response);
        this.cachedToken = { token, expiresAtMs: now + expire * 1000 };
        return token;
    }
    /**
     * Throw on a non-2xx Feishu response; otherwise parse JSON. The Feishu API
     * uses HTTP 200 + `code !== 0` for business failures, so we ALSO check
     * `code` here and map non-zero to the corresponding HTTP-ish status — 4xx
     * for auth/validation, 5xx for everything else — so `withRetry` classifies
     * permanent vs transient correctly.
     */
    async assertOkAndParse(response, method) {
        if (!response.ok) {
            throw withRetryAfter(withStatus(new Error(`feishu ${method} HTTP ${response.status}`), response.status, undefined, response.status), response);
        }
        const parsed = (await parseJsonQuietly(response));
        if (!parsed) {
            throw withStatus(new Error(`feishu ${method} non-json body`), 500, undefined, response.status);
        }
        if (parsed.code !== 0) {
            const status = mapFeishuCodeToStatus(parsed.code ?? -1);
            throw withRetryAfter(withStatus(new Error(`feishu ${method} code=${parsed.code}`), status, parsed.code, response.status), response);
        }
        return parsed;
    }
}
/**
 * Reference: https://open.feishu.cn/document/server-docs/api-call-guide/server-api-error-code
 */
const FEISHU_CODE_STATUS = {
    // token expired / invalid
    99991661: 401,
    99991663: 401,
    99991664: 401,
    // permission denied
    99991668: 403,
    99991669: 403,
    // validation
    230001: 400,
    230002: 400,
    230006: 400,
    // bad receive_id
    230020: 400,
    230032: 400,
    230034: 400,
};
function mapFeishuCodeToStatus(code) {
    return FEISHU_CODE_STATUS[code] ?? 500;
}
/**
 * Whether a failed `reply` call means the ANCHOR is unusable (recalled,
 * deleted, never existed), so the same content can still be delivered as an
 * ordinary message.
 *
 * Only definitive rejections qualify: an HTTP 4xx, or an HTTP 2xx carrying a
 * non-zero Feishu business code — Feishu creates no message in either case, so
 * the fallback cannot duplicate anything. A 5xx or a network error is NOT
 * re-sent: `withRetry` already owns those, and the request may have been
 * accepted server-side.
 */
function isUnusableReplyTarget(err) {
    const httpStatus = errorHttpStatus(err);
    if (httpStatus !== null) {
        if (httpStatus >= 500)
            return false;
        if (httpStatus >= 400)
            return true;
        return errorFeishuCode(err) !== null;
    }
    const status = err?.status;
    return typeof status === 'number' && status >= 400 && status < 500;
}
/** Positive whole seconds from a Retry-After header, when the platform sent one. */
function readRetryAfterSeconds(response) {
    const raw = response.headers?.get?.('retry-after') ?? undefined;
    if (!raw)
        return undefined;
    const seconds = Number(raw.trim());
    return Number.isInteger(seconds) && seconds > 0 ? seconds : undefined;
}
/** A rate-limited caller waits instead of retrying immediately, so keep the hint. */
function withRetryAfter(err, response) {
    const seconds = readRetryAfterSeconds(response);
    if (seconds !== undefined) {
        err.retryAfterSeconds = seconds;
    }
    return err;
}
/** Attach safe HTTP/Feishu fields to an error without retaining raw responses. */
function withStatus(err, status, feishuCode, httpStatus) {
    const typed = err;
    typed.status = status;
    if (httpStatus !== undefined)
        typed.httpStatus = httpStatus;
    if (feishuCode !== undefined)
        typed.feishuCode = feishuCode;
    return typed;
}
function readFeishuMessageSnapshot(parsed, fallbackMessageId) {
    const item = resolveSnapshotItem(parsed);
    if (!item)
        return undefined;
    const sender = isRecord(item.sender) ? item.sender : undefined;
    const messageType = readFirstString(item, ['msg_type', 'msgType', 'message_type', 'messageType']);
    const content = readSnapshotContent(item);
    const senderId = readSnapshotSenderId(sender);
    const senderName = readSnapshotSenderName(item, sender);
    return {
        messageId: readFirstString(item, ['message_id', 'messageId']) ?? fallbackMessageId,
        ...(messageType ? { messageType } : {}),
        ...(content !== undefined ? { content } : {}),
        ...(senderId ? { senderId } : {}),
        ...(senderName ? { senderName } : {}),
    };
}
/** Message content lives under body.content (v1 API) or flat on the item. */
function readSnapshotContent(item) {
    const body = isRecord(item.body) ? item.body : undefined;
    return body && 'content' in body ? body.content : item.content;
}
/** The message row hides in data.items[0], data.message or data itself. */
function resolveSnapshotItem(parsed) {
    const root = isRecord(parsed) ? parsed : undefined;
    const data = root && isRecord(root.data) ? root.data : undefined;
    return (firstRecord(data?.items) ??
        (data && isRecord(data.message) ? data.message : undefined) ??
        (data && looksLikeMessage(data) ? data : undefined));
}
/** sender id may be flat, under sender.sender_id, or under sender.id. */
function readSnapshotSenderId(sender) {
    if (!sender)
        return undefined;
    const flat = readFirstString(sender, ['id', 'open_id', 'user_id', 'union_id']);
    if (flat)
        return flat;
    const senderIdRecord = isRecord(sender.sender_id) ? sender.sender_id : undefined;
    const fromRecord = senderIdRecord
        ? readFirstString(senderIdRecord, ['open_id', 'user_id', 'union_id'])
        : undefined;
    if (fromRecord)
        return fromRecord;
    const senderIdObject = isRecord(sender.id) ? sender.id : undefined;
    return senderIdObject
        ? readFirstString(senderIdObject, ['open_id', 'user_id', 'union_id'])
        : undefined;
}
function readSnapshotSenderName(item, sender) {
    return (readFirstString(item, ['senderName', 'sender_name']) ??
        (sender
            ? readFirstString(sender, ['senderName', 'sender_name', 'name', 'nickname'])
            : undefined));
}
function firstRecord(value) {
    if (!Array.isArray(value))
        return undefined;
    return value.find(isRecord);
}
function looksLikeMessage(value) {
    return Boolean(readFirstString(value, ['message_id', 'messageId']) ||
        'body' in value ||
        'content' in value ||
        readFirstString(value, ['msg_type', 'msgType', 'message_type', 'messageType']));
}
function readFirstString(data, keys) {
    for (const key of keys) {
        const value = data[key];
        if (typeof value === 'string' && value.trim())
            return value.trim();
    }
    return undefined;
}
function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
/** Non-empty name/openId pair from /bot/v3/info, or undefined when both blank. */
function readBotIdentity(parsed) {
    const name = typeof parsed.bot?.app_name === 'string' ? parsed.bot.app_name.trim() : '';
    const openId = typeof parsed.bot?.open_id === 'string' ? parsed.bot.open_id.trim() : '';
    if (!name && !openId)
        return undefined;
    return {
        ...(openId ? { openId } : {}),
        ...(name ? { name } : {}),
    };
}
/** Parse the tenant token response; malformed/rejected bodies fail closed. */
async function readTenantTokenResponse(response) {
    const parsed = (await parseJsonQuietly(response));
    if (!parsed || parsed.code !== 0) {
        throw withStatus(new Error(`feishu tenant_access_token rejected`), 401, typeof parsed?.code === 'number' ? parsed.code : undefined, response.status);
    }
    const token = parsed.tenant_access_token;
    const expire = parsed.expire;
    if (typeof token !== 'string' || !token || typeof expire !== 'number' || expire <= 0) {
        throw withStatus(new Error(`feishu tenant_access_token malformed`), 500);
    }
    return { token, expire };
}
/** Body-parse failures surface as undefined; callers map that to a status. */
async function parseJsonQuietly(response) {
    try {
        return await response.json();
    }
    catch {
        return undefined;
    }
}
//# sourceMappingURL=feishu-sender.js.map