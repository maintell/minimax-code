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
/**
 * Chat-scoped `context_token` cache.
 *
 * iLink requires the inbound message's `context_token` to be echoed on every
 * outbound, but the runner reconstructs `LocalChannelContext` around an async
 * turn boundary and drops the per-message field — so the last inbound token per
 * chat is kept here as the fallback.
 */
export class WeChatContextTokenCache {
    byChat = new Map();
    /** Record the token of an inbound USER message; a blank token is ignored. */
    remember(chatId, contextToken) {
        const trimmed = (contextToken ?? '').trim();
        if (!trimmed)
            return;
        this.byChat.set(chatId, trimmed);
    }
    /** The token for an outbound to `ctx`, preferring the per-message field. */
    resolve(ctx) {
        const fromCtx = readContextTokenFromCtx(ctx);
        if (fromCtx) {
            this.byChat.set(ctx.chatId, fromCtx);
            return fromCtx;
        }
        return this.byChat.get(ctx.chatId) ?? '';
    }
    /** The cached token for a chat, without a context to refresh it from. */
    cached(chatId) {
        return this.byChat.get(chatId) ?? '';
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
//# sourceMappingURL=wechat-adapter-helpers.js.map