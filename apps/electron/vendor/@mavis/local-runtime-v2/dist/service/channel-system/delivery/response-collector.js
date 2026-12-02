/**
 * Committed-message reply collection for channel outbound.
 *
 * Migration copy (MR1): the committed-messages half of v1
 * `channels/sse-collector.ts`. The SSE half (`collectChannelResponseFromSse`
 * and its frame decoding) is intentionally NOT migrated — the proposal marks
 * the legacy SSE execution path as delete-with-v1 (MR3); the v2 runner only
 * collects from `RuntimeConversation` committed display messages.
 */
import { isAbandonedStreamClosingMessage } from '@mavis/agent-core/protocol';
import { ToolCallStatus } from '@mavis/agent-core/protocol/agent-message';
import { bunnyReplyPrimaryId } from '@mavis/shared/agent-coordination';
import { parseMediaTags } from '@mavis/shared';
import { isTurnLifecycleMessageKind } from '@mavis/shared/turn-message-kind';
import { toolOnlyChannelReply } from '../../../infra/transport/tool-only-channel-reply.js';
import { extractToolDetail, formatToolResultFallback, formatToolSummary, sanitizeChannelReplyText, } from './message-format.js';
/**
 * Default filter when none is supplied — equals legacy behavior (concise
 * `result` mode, no tool-call summary). Kept as a const so every "is this the
 * default?" check stays in sync with the omitted-filter contract.
 */
const DEFAULT_MESSAGE_FILTER = {
    mode: 'result',
    includeToolSummary: false,
};
/** Builds the same Channel reply projection from committed display-message DTOs. */
export function collectChannelResponseFromMessages(messages, filter, error, 
/** Bunny's session: a wrap_up close without text stays silent instead of sending tool output. */
options) {
    const f = filter ?? DEFAULT_MESSAGE_FILTER;
    const collector = new CommittedMessageCollector(f, options?.quietWrapUpClose === true);
    messages.forEach((message) => collector.take(message));
    return collector.finish(error);
}
/**
 * Stateful fold over the committed messages, extracted from the v1 inline
 * closure so each step stays inside the complexity budget. Semantics are
 * v1-identical: result mode keeps only the text after the last tool call
 * (with a tool fallback when the text is empty), full mode inlines 🔧
 * markers and thinking.
 */
class CommittedMessageCollector {
    filter;
    quietWrapUpClose;
    body = '';
    completedBodies = [];
    /** Whether each completed body is a send_to_user delivery (parallel to completedBodies). */
    completedDelivered = [];
    previousWasDelivery = false;
    /** Files a delivery row sent that a later reply replaced; they still go out. */
    carriedMedia = [];
    seenToolCall = false;
    finalMessages = 0;
    toolCalls = new Map();
    constructor(filter, quietWrapUpClose = false) {
        this.filter = filter;
        this.quietWrapUpClose = quietWrapUpClose;
    }
    take(message) {
        if (message.role === 'user' ||
            message.role === 'system' ||
            isTurnLifecycleMessageKind(message.kind) ||
            isAbandonedAttempt(message)) {
            return;
        }
        this.finalMessages += 1;
        message.toolCalls?.forEach((toolCall) => this.takeToolCall(toolCall));
        if (message.toolCalls && message.toolCalls.length > 0 && this.filter.mode === 'result') {
            this.seenToolCall = true;
        }
        this.takeText(message);
        if (message.thinking && this.filter.mode === 'full')
            this.body += message.thinking;
    }
    takeText(message) {
        if (!message.text)
            return;
        if (this.filter.mode === 'result' && this.seenToolCall) {
            // Result mode: text after a tool call replaces the pre-tool text. A
            // send_to_user delivery (Bunny) already reached the user on the desktop,
            // so its files must reach the chat too; ordinary narration keeps the v1
            // behaviour and its files are replaced with it.
            this.completedBodies.forEach((body, index) => {
                if (this.completedDelivered[index])
                    this.carriedMedia.push(...parseMediaTags(body).media);
            });
            if (this.previousWasDelivery)
                this.carriedMedia.push(...parseMediaTags(this.body).media);
            this.completedBodies.length = 0;
            this.completedDelivered.length = 0;
            this.body = '';
            this.seenToolCall = false;
        }
        const id = message.msgId;
        const delivery = message.raw?.msg_content_source === 'send_to_user' ||
            (id !== undefined && bunnyReplyPrimaryId(id) !== id);
        if (this.body && (delivery || this.previousWasDelivery)) {
            this.completedBodies.push(this.body);
            this.completedDelivered.push(this.previousWasDelivery);
            this.body = '';
        }
        this.previousWasDelivery = delivery;
        this.body += message.text;
    }
    takeToolCall(toolCall) {
        const previous = this.toolCalls.get(toolCall.tool_call_id);
        const mergedArgs = toolCall.tool_call_args || previous?.tool_call_args;
        this.toolCalls.set(toolCall.tool_call_id, { ...toolCall, tool_call_args: mergedArgs });
        if (toolCall.tool_name !== 'wrap_up' &&
            this.filter.mode === 'full' &&
            toolCall.tool_call_status !== ToolCallStatus.Finished) {
            const detail = extractToolDetail(toolCall.tool_name, mergedArgs);
            const label = detail ? `${toolCall.tool_name} → ${detail}` : toolCall.tool_name;
            this.body += `\n\n🔧 ${label}\n\n`;
        }
    }
    finish(error) {
        let lastBody = this.body;
        let includeToolSummary = this.filter.includeToolSummary;
        if (!this.completedBodies.length && this.filter.mode === 'result' && !lastBody.trim() && this.toolCalls.size) {
            const fallback = toolOnlyChannelReply(this.toolCalls, includeToolSummary, formatToolResultFallback, this.quietWrapUpClose);
            lastBody = fallback.text;
            includeToolSummary = fallback.includeToolSummary;
        }
        const seen = new Set();
        const bubbles = [...this.completedBodies, lastBody].map((body, index) => {
            const parsed = parseMediaTags(body.replace(/\n{3,}/g, '\n\n'));
            const files = index === 0 ? [...this.carriedMedia, ...parsed.media] : parsed.media;
            const media = uniqueByPath(files, seen);
            return { text: sanitizeChannelReplyText(parsed.text), ...(media.length ? { media } : {}) };
        });
        const last = bubbles[bubbles.length - 1];
        if (includeToolSummary && this.toolCalls.size) {
            last.text += `\n\n---\n${formatToolSummary(this.toolCalls)}`;
        }
        const media = bubbles.flatMap((bubble) => bubble.media ?? []);
        return {
            text: bubbles.map((bubble) => bubble.text).filter(Boolean).join('\n\n'),
            ...(bubbles.length > 1 ? { bubbles } : {}),
            chunks: [],
            finalMessages: this.finalMessages,
            ...(media.length > 0 ? { media } : {}),
            ...(error ? { error } : {}),
        };
    }
}
/** The first delivery of each file, in order; a file delivered twice goes out once. */
function uniqueByPath(media, seen) {
    return media.filter((ref) => {
        if (seen.has(ref.path))
            return false;
        seen.add(ref.path);
        return true;
    });
}
/**
 * The half answer of an attempt the runtime abandoned and resent. The resent
 * attempt is a separate message in the same turn, so replying with both would
 * send the IM user the half answer followed by the full one.
 */
function isAbandonedAttempt(message) {
    return isAbandonedStreamClosingMessage(message.raw);
}
//# sourceMappingURL=response-collector.js.map