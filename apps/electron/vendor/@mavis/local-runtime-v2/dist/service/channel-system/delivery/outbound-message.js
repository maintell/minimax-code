import { rebaseMediaPath } from '../ingress/media/media-path-resolve.js';
import { isChineseLocale, resolveLocalRuntimeLocale } from './receipt-locale.js';
const ELECTRON_NET_FETCH_BYTESTRING_CODE = 'ELECTRON_NET_FETCH_BYTESTRING';
const ELECTRON_NET_FETCH_BYTESTRING_MESSAGE = 'Electron network response header is not supported';
const executionFailedZh = '本次请求处理失败，请稍后重试。若持续失败，请在客户端查看任务详情或提交日志。';
const executionFailedEn = 'This request could not be completed. Please try again later. If the issue persists, check the task details in the client or submit logs.';
const unsupportedUpstreamResponseZh = '上游服务返回了不兼容的响应，本次请求未完成，请稍后重试。若持续失败，请在客户端查看任务详情或提交日志。';
const unsupportedUpstreamResponseEn = 'The upstream service returned an incompatible response. This request could not be completed. Please try again later. If the issue persists, check the task details in the client or submit logs.';
/**
 * Converts an internal execution failure into the only form that may reach an
 * IM transport. The original text, media, questionnaire, and error detail can
 * contain partial output or sensitive upstream data, so none are retained.
 * Route metadata remains unchanged and the regular delivery path records only
 * the actual transport outcome.
 */
export function prepareChannelOutboundMessage(input) {
    if (!input.error)
        return input;
    return {
        ctx: input.ctx,
        text: executionFailureReplyText(input.error),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.queueItemId ? { queueItemId: input.queueItemId } : {}),
        // Delivery scope survives the rewrite: a wake-up reply stays a wake-up
        // reply, so it still must not touch the originating message's card.
        ...(input.noticeKind ? { noticeKind: input.noticeKind } : {}),
        ...(input.replyScope ? { replyScope: input.replyScope } : {}),
    };
}
function executionFailureReplyText(error) {
    const chinese = isChineseLocale(resolveLocalRuntimeLocale());
    if (error.includes(ELECTRON_NET_FETCH_BYTESTRING_CODE) ||
        error.includes(ELECTRON_NET_FETCH_BYTESTRING_MESSAGE)) {
        return chinese ? unsupportedUpstreamResponseZh : unsupportedUpstreamResponseEn;
    }
    return chinese ? executionFailedZh : executionFailedEn;
}
/**
 * Rebase relative media paths to `<workspace>/<path>` so IM senders don't ENOENT
 * on bare basenames, and keep their authorized workspaces with them.
 */
function collectedMedia(collected, { workspaceDir, taskFileWorkspaces }) {
    if (collected.error || !collected.media?.length)
        return {};
    return {
        media: collected.media.map((ref) => rebaseMediaPath(ref, workspaceDir)),
        ...(workspaceDir ? { workspaceDir } : {}),
        ...(taskFileWorkspaces ? { taskFileWorkspaces } : {}),
    };
}
/** The outbound message a collected turn response becomes, or nothing to send. */
export function buildCollectedOutbound(send) {
    const { ctx, sessionId, queueItemId, collected } = send;
    const text = collected.error ? '' : collected.text.trim();
    const attachments = collectedMedia(collected, send);
    if (!text && !attachments.media && !collected.error)
        return undefined;
    return {
        ctx,
        text,
        ...attachments,
        sessionId,
        queueItemId,
        ...(collected.error ? { error: collected.error } : {}),
        ...(send.replyScope ? { replyScope: send.replyScope } : {}),
    };
}
//# sourceMappingURL=outbound-message.js.map