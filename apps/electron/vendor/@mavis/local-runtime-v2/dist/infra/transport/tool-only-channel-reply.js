import { ToolCallStatus } from '@mavis/agent-core/protocol/agent-message';
/**
 * Bunny answers through send_to_user, so when wrap_up closed one of its turns
 * without a visible answer, tool output cannot replace it in IM. Every other
 * Agent keeps the tool-result fallback (`quietWrapUpClose` false).
 */
export function toolOnlyChannelReply(calls, includeToolSummary, formatFallback, quietWrapUpClose) {
    const closed = quietWrapUpClose &&
        [...calls.values()].some((call) => call.tool_name === 'wrap_up' && call.tool_call_status === ToolCallStatus.Finished);
    return closed
        ? { text: '', includeToolSummary: false }
        : { text: formatFallback(calls), includeToolSummary };
}
//# sourceMappingURL=tool-only-channel-reply.js.map