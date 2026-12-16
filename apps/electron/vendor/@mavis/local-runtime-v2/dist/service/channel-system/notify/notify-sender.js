/** A content send that got part-way through before the platform refused. */
export class ImNotifyPartialContentError extends Error {
    sentChunks;
    cause;
    constructor(sentChunks, message, 
    /** The platform error that stopped the body, so the caller can still classify it. */
    cause) {
        super(message);
        this.sentChunks = sentChunks;
        this.cause = cause;
        this.name = 'ImNotifyPartialContentError';
    }
}
/**
 * The client registry wraps every outbound client in
 * `LostEntryNoticeOutboundClient`, which mirrors the delivery surface but not this
 * notification one. Reach the wrapped edge before probing, so a proactive
 * notification keeps working; an unwrapped client is probed as is.
 */
export function resolveLocalImNotifySender(client) {
    const candidate = client?.inner ?? client;
    return isLocalImNotifySender(candidate) ? candidate : undefined;
}
function isLocalImNotifySender(client) {
    if (!client || typeof client !== 'object')
        return false;
    const candidate = client;
    return (typeof candidate.sendNotifyContent === 'function' &&
        typeof candidate.sendNotifyMedia === 'function' &&
        typeof candidate.hasPrivateContext === 'function' &&
        typeof candidate.verifiedCreator === 'function');
}
/** The one content type each platform accepts. */
export function notifyContentTypeForPlatform(platform) {
    if (platform === 'feishu')
        return 'feishu_card';
    if (platform === 'telegram')
        return 'telegram_rich';
    return 'text';
}
export const IM_NOTIFY_ERROR_CODES = {
    botNotFound: 'BOT_NOT_FOUND',
    botNotBound: 'BOT_NOT_BOUND',
    botNone: 'BOT_NONE',
    botAmbiguous: 'BOT_AMBIGUOUS',
    contentTypeMismatch: 'CONTENT_TYPE_MISMATCH',
    contentInvalid: 'CONTENT_INVALID',
    ownerUnknown: 'OWNER_UNKNOWN',
    groupNotAllowed: 'GROUP_NOT_ALLOWED',
    wechatContextMissing: 'WECHAT_CONTEXT_MISSING',
    wechatContextExpired: 'WECHAT_CONTEXT_EXPIRED',
    sendTimeout: 'SEND_TIMEOUT',
    rateLimited: 'RATE_LIMITED',
    deliveryDenied: 'DELIVERY_DENIED',
    fileTooLarge: 'FILE_TOO_LARGE',
    fileNotFound: 'FILE_NOT_FOUND',
    sendFailed: 'SEND_FAILED',
    cancelled: 'CANCELLED',
};
//# sourceMappingURL=notify-sender.js.map