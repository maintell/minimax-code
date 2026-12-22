/**
 * Classifying a proactive-notification failure into the codes the model acts on.
 *
 * Four platform facts change what the caller should do next, and none of them
 * is visible from an error message string: the request timed out (the platform may
 * still have accepted it), the platform rate-limited the bot, WeChat refused a
 * context the user has to refresh, or QQ refused a push only the user or the bot
 * owner can clear. Every layer that can observe one of those hangs a structured
 * property on its Error; this module reads them back.
 */
import { IM_NOTIFY_ERROR_CODES } from './notify-sender.js';
/** One body card / chunk; the platform must answer well inside this. */
export const NOTIFY_CONTENT_TIMEOUT_MS = 15_000;
/** One file upload plus its send. */
export const NOTIFY_MEDIA_TIMEOUT_MS = 60_000;
/**
 * Give up waiting on one notify request after `timeoutMs`.
 *
 * The request is not cancelled: the platform may still accept it, which is
 * exactly what the timeout wording tells the caller to check. Only the notify
 * path uses this, so the senders' own request shapes stay untouched.
 */
export async function withNotifyTimeout(work, timeoutMs, label) {
    let timer;
    const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
            const error = new Error(`${label} timed out after ${timeoutMs}ms`);
            error.timedOut = true;
            reject(error);
        }, timeoutMs);
    });
    try {
        return await Promise.race([work, timeout]);
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
}
/** Feishu codes that mean the bot is being rate limited. */
const FEISHU_RATE_LIMIT_CODES = new Set([99991400, 230025, 11232]);
/** QQ business code for `msg limit exceed`. */
const QQ_RATE_LIMIT_CODE = 22009;
/**
 * QQ refusals only the user or the bot owner can clear, with what has to
 * happen before another send can land. Retrying in a loop never helps.
 */
const QQ_REFUSAL_MESSAGES = new Map([
    [
        40054013,
        'the user turned off proactive messages from this bot in the QQ client. Ask the user to allow them again in QQ, then send again; do not retry now.',
    ],
    [
        40034105,
        'this bot has no single-chat proactive message permission on the QQ Open Platform. Enable it there for this bot, then send again; do not retry now.',
    ],
    [
        40054004,
        'the user is not a QQ friend of this bot. Ask the user to add the bot as a QQ friend, then send again; do not retry now.',
    ],
]);
function platformLabel(platform) {
    if (platform === 'feishu')
        return 'Feishu';
    if (platform === 'telegram')
        return 'Telegram';
    if (platform === 'qq')
        return 'QQ';
    return 'WeChat';
}
const readNumber = (value) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
/** Keep the first numeric fact the cause chain carries for each field. */
function mergeNumericFacts(facts, view) {
    facts.httpStatus ??= readNumber(view.httpStatus);
    facts.retryAfterSeconds ??= readNumber(view.retryAfterSeconds);
    facts.feishuCode ??= readNumber(view.feishuCode);
    facts.telegramErrorCode ??= readNumber(view.telegramErrorCode);
    facts.qqBizCode ??= readNumber(view.bizCode);
}
/** Merge one error object of the cause chain into the facts collected so far. */
function mergeErrorFacts(facts, view) {
    if (view.timedOut === true)
        facts.timedOut = true;
    mergeNumericFacts(facts, view);
    const invalidation = view.wechatInvalidation;
    if (invalidation && !facts.wechatInvalidation)
        facts.wechatInvalidation = invalidation;
}
/** Read the structured facts off an Error and its `cause` chain. */
function readNotifyErrorFacts(error) {
    const facts = { timedOut: false };
    let current = error;
    for (let depth = 0; depth < 5 && current; depth += 1) {
        const view = current;
        mergeErrorFacts(facts, view);
        current = view.cause;
    }
    return facts;
}
/** Whether these facts mean the platform is rate limiting the bot. */
function isRateLimited(platform, facts) {
    if (facts.httpStatus === 429)
        return true;
    if (platform === 'feishu' && facts.feishuCode !== undefined) {
        return FEISHU_RATE_LIMIT_CODES.has(facts.feishuCode);
    }
    if (platform === 'telegram' && facts.telegramErrorCode === 429)
        return true;
    if (platform === 'qq' && facts.qqBizCode === QQ_RATE_LIMIT_CODE)
        return true;
    return false;
}
const retrySuffix = (facts) => facts.retryAfterSeconds !== undefined && facts.retryAfterSeconds > 0
    ? ` (retry after ${facts.retryAfterSeconds}s)`
    : '';
/**
 * The QQ refusal only the user or the bot owner can clear, or `undefined` when
 * the platform is not QQ or the business code is not one of those refusals.
 */
function classifyQqRefusal(platform, facts, sentChunks) {
    if (platform !== 'qq' || facts.qqBizCode === undefined)
        return undefined;
    const refusal = QQ_REFUSAL_MESSAGES.get(facts.qqBizCode);
    if (!refusal)
        return undefined;
    return {
        code: IM_NOTIFY_ERROR_CODES.sendFailed,
        message: sentChunks > 0
            ? `Only ${sentChunks} message(s) of the body went out before QQ refused the rest: ${refusal}`
            : `QQ refused the message: ${refusal}`,
    };
}
/**
 * The code and message for a classified failure, or `undefined` when it is none
 * of the three and the caller keeps its generic send-failed wording.
 *
 * `sentChunks` is how many body messages already reached the platform, so a
 * partial body is never described as if nothing went out.
 */
export function classifyNotifyFailure(input) {
    const { error, platform, sentChunks } = input;
    const facts = readNotifyErrorFacts(error);
    const label = platformLabel(platform);
    if (facts.timedOut) {
        return {
            code: IM_NOTIFY_ERROR_CODES.sendTimeout,
            message: sentChunks > 0
                ? `Only ${sentChunks} message(s) of the body went out before sending to ${label} timed out. The platform may still have accepted the last request; check before resending the rest.`
                : `Sending to ${label} timed out. The platform may still have accepted the request; check before resending.`,
        };
    }
    if (facts.wechatInvalidation) {
        const { kind, sentCount } = facts.wechatInvalidation;
        if (kind === 'rate_limited') {
            return {
                code: IM_NOTIFY_ERROR_CODES.rateLimited,
                message: `WeChat reached the reply limit for the user's last message (${sentCount} messages sent). Ask the user to send a new message to this bot in WeChat before sending more; do not retry now.`,
            };
        }
        return {
            code: IM_NOTIFY_ERROR_CODES.wechatContextExpired,
            message: "The WeChat reply context has expired. Ask the user to send a new message to this bot in WeChat to refresh it; do not retry now.",
        };
    }
    if (isRateLimited(platform, facts)) {
        const suffix = retrySuffix(facts);
        return {
            code: IM_NOTIFY_ERROR_CODES.rateLimited,
            message: sentChunks > 0
                ? `Only ${sentChunks} message(s) of the body went out before ${label} rate limit was reached${suffix}; do not retry immediately.`
                : `${label} rate limit reached${suffix}; do not retry immediately.`,
        };
    }
    return classifyQqRefusal(platform, facts, sentChunks);
}
//# sourceMappingURL=notify-failure.js.map