/**
 * Migration copy (MR1) of v1 `channels/adapters/wechat/wechat-adapter-helpers.ts`.
 */
/**
 * Pure helpers for {@link LocalWeChatChannelAdapter}, split out of
 * `wechat-adapter.ts` so that file stays within the layout budget (same
 * pattern as `wechat-attachments.ts` / `wechat-questionnaire.ts`).
 */
import { IM_NOTIFY_ERROR_CODES } from '../../notify/notify-sender.js';
import { extname } from 'node:path';
import { extractFileName } from './inbound/wechat-attachments.js';
/**
 * Route one outbound upload by media kind. Audio rides as a file (WeChat has no
 * voice primitive), matching historical `imGateway/platforms/wechat.ts`.
 */
export function uploadWeChatMediaByKind(sdk, params) {
    const { client, buf, toUserId, cdnBaseUrl, kind, uploadTimeoutMs } = params;
    const upload = {
        client,
        buf,
        toUserId,
        cdnBaseUrl,
        ...(uploadTimeoutMs !== undefined ? { uploadTimeoutMs } : {}),
    };
    if (kind === 'image')
        return sdk.uploadImage(upload);
    if (kind === 'video')
        return sdk.uploadVideo(upload);
    return sdk.uploadFile(upload);
}
/**
 * WeChat iLink CDN host — different from the iLink REST API host stored on
 * the binding (`baseUrl` ~ `https://ilinkai.weixin.qq.com`). Upload + download
 * must always go through this CDN; using the API host returns 404 because
 * `/upload` and `/download` only exist on the CDN edge.
 *
 * Mirrors the historical `apps/electron/main/modules/imGateway/platforms/wechat.ts`
 * constant from `feat/im-genui-full-mr` so behaviour stays bit-for-bit
 * identical with the proven gateway path.
 */
export const WECHAT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
/** First trimmed non-empty string under any of `keys` in `raw`. */
export function readString(raw, keys) {
    if (!raw)
        return undefined;
    for (const key of keys) {
        const value = raw[key];
        if (typeof value === 'string' && value.trim())
            return value.trim();
    }
    return undefined;
}
/** iLink allows roughly this many outbound messages per user message. */
/** @internal Exported only for focused tests. */
export const WECHAT_CONTEXT_MESSAGE_LIMIT = 10;
export class WeChatContextTokenCache {
    nowMs;
    byChat = new Map();
    invalidated = new Map();
    constructor(nowMs = () => Date.now()) {
        this.nowMs = nowMs;
    }
    /** Record the token of an inbound USER message; a blank token is ignored. */
    remember(chatId, contextToken) {
        const trimmed = (contextToken ?? '').trim();
        if (!trimmed)
            return;
        this.byChat.set(chatId, { token: trimmed, receivedAtMs: this.nowMs(), sentCount: 0 });
        // A fresh user message revives the chat, whatever the last refusal was.
        this.invalidated.delete(chatId);
    }
    /** The token for an outbound to `ctx`, preferring the per-message field. */
    resolve(ctx) {
        const fromCtx = readContextTokenFromCtx(ctx);
        if (!fromCtx)
            return this.byChat.get(ctx.chatId)?.token ?? '';
        const current = this.byChat.get(ctx.chatId);
        // The same token is still in force: its send count must survive, or a long
        // notification would keep resetting the limit it is about to hit.
        if (current?.token === fromCtx)
            return fromCtx;
        this.byChat.set(ctx.chatId, { token: fromCtx, receivedAtMs: this.nowMs(), sentCount: 0 });
        this.invalidated.delete(ctx.chatId);
        return fromCtx;
    }
    /** The cached token for a chat, without a context to refresh it from. */
    cached(chatId) {
        return this.byChat.get(chatId)?.token ?? '';
    }
    /** Count outbound messages that went out on `usedToken`; a newer token is left alone. */
    recordSent(chatId, usedToken, count = 1) {
        const entry = this.byChat.get(chatId);
        if (!entry || entry.token !== usedToken)
            return;
        entry.sentCount += count;
    }
    /**
     * iLink refused `usedToken`. Attribute the refusal to what had already gone out
     * on it and drop it, unless a newer user message replaced it mid-flight — that
     * token is still good and must not be thrown away.
     */
    invalidateRejectedToken(chatId, usedToken) {
        const entry = this.byChat.get(chatId);
        if (!entry) {
            return this.invalidated.get(chatId) ?? { kind: 'expired', sentCount: 0 };
        }
        if (entry.token !== usedToken)
            return { kind: 'expired', sentCount: 0 };
        const invalidation = {
            kind: entry.sentCount >= WECHAT_CONTEXT_MESSAGE_LIMIT ? 'rate_limited' : 'expired',
            sentCount: entry.sentCount,
        };
        this.byChat.delete(chatId);
        this.invalidated.set(chatId, invalidation);
        return invalidation;
    }
    /**
     * Why a private send to `chatId` cannot go out right now, or `undefined` when
     * nothing is blocking. A chat that never had a token is the caller's existing
     * "needs a message first" case, reported here as `null`.
     */
    blockFor(chatId) {
        if (this.byChat.has(chatId))
            return undefined;
        const invalidation = this.invalidated.get(chatId);
        if (!invalidation)
            return null;
        return { kind: invalidation.kind, sentCount: invalidation.sentCount };
    }
    /** The invalidation recorded for a chat, if any. */
    invalidationFor(chatId) {
        return this.invalidated.get(chatId);
    }
}
/** The list reason and the send refusal for a context iLink has stopped honouring. */
function describeWeChatContextBlock(block) {
    if (block.kind === 'rate_limited') {
        return {
            code: IM_NOTIFY_ERROR_CODES.rateLimited,
            reason: "WeChat reached the reply limit for the user's last message; the user needs to send a new message first.",
            message: `WeChat reached the reply limit for the user's last message (${block.sentCount} messages sent). Ask the user to send a new message to this bot in WeChat before sending more; do not retry now.`,
        };
    }
    return {
        code: IM_NOTIFY_ERROR_CODES.wechatContextExpired,
        reason: "The WeChat reply context expired; the user needs to send a new message first.",
        message: "The WeChat reply context has expired. Ask the user to send a new message to this bot in WeChat to refresh it; do not retry now.",
    };
}
/**
 * Per-chat bookkeeping the notify edge reads: the raw error of the last failed
 * outbound, and what a refused context token now means for this chat.
 */
export class WeChatNotifyState {
    tokens;
    failures = new Map();
    constructor(tokens) {
        this.tokens = tokens;
    }
    /** Keep the raw error, and drop the token when iLink refused it with ret=-2. */
    noteFailure(chatId, usedToken, error) {
        this.failures.set(chatId, error);
        if (error?.ilinkRet !== -2)
            return;
        const invalidation = this.tokens.invalidateRejectedToken(chatId, usedToken);
        error.wechatInvalidation = invalidation;
    }
    failureFor(chatId) {
        return this.failures.get(chatId);
    }
    /** `undefined` when nothing blocks; `null` when the chat never had a token. */
    blockFor(chatId) {
        const block = this.tokens.blockFor(chatId);
        if (block === undefined)
            return undefined;
        if (block === null)
            return null;
        return describeWeChatContextBlock(block);
    }
}
/** On-disk scope for downloaded attachments: session first, else client. */
export function downloadScope(sessionId, clientName) {
    return sessionId?.trim() || clientName || 'wechat';
}
/** Resolver context for one adapter-scoped attachment download. */
export function buildDownloadResolveContext(input, record, fallbackClientName) {
    const sessionId = input.sessionId ?? input.clientName ?? fallbackClientName;
    return {
        messageId: input.messageId ?? '',
        ...(record.botToken ? { botToken: record.botToken } : {}),
        ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(input.clientName ? { clientName: input.clientName } : {}),
    };
}
function readContextTokenFromCtx(ctx) {
    // Two carriers seen in the wild:
    //   1) `ctx.contextToken`            — extension field the monitor wire
    //      adds on the inbound path (same turn dispatch keeps the field on
    //      the live ctx reference).
    //   2) `ctx.platformSpecific.contextToken` — parity with the historical
    //      IM Gateway path (`toMessageContext` packed the token there).
    // The adapter's `contextTokenByChat` map is consulted by the caller as a
    // chat-scoped fallback when both per-message fields are missing (e.g. the
    // runner reconstructs ctx around an async turn boundary).
    // The ctx is a plain record at runtime; a shallow spread widens it to an
    // indexable view without casting through `unknown`.
    const view = { ...ctx };
    const direct = view['contextToken'];
    if (typeof direct === 'string' && direct.trim())
        return direct.trim();
    const platformSpecific = view['platformSpecific'];
    const fromPlatform = platformSpecific && typeof platformSpecific === 'object' && !Array.isArray(platformSpecific)
        ? platformSpecific['contextToken']
        : undefined;
    if (typeof fromPlatform === 'string' && fromPlatform.trim())
        return fromPlatform.trim();
    return undefined;
}
/**
 * A delivery title is not necessarily a filename. Keep its wording while preserving
 * the source file type so WeChat can select a viewer.
 */
export function weChatDeliveryFileName(media) {
    const originalName = extractFileName(media.path);
    const extension = media.path.startsWith('data:') ? '' : extname(originalName);
    const title = media.name?.trim() || originalName;
    return extension && !title.toLowerCase().endsWith(extension.toLowerCase())
        ? `${title}${extension}`
        : title;
}
//# sourceMappingURL=wechat-adapter-helpers.js.map