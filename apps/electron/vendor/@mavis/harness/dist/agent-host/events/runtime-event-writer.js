import { RuntimeEventType } from '@mavis/agent-core/protocol';
import { RespDataType, Role } from '@mavis/agent-core/protocol/agent-message';
function isPlainRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function readAgentMessageChunkRecord(event) {
    if (event.type !== RuntimeEventType.STREAM_RESP)
        return undefined;
    const raw = event.payload?.stream_resp;
    if (typeof raw !== 'string' || raw.length === 0)
        return undefined;
    try {
        const parsed = JSON.parse(raw);
        if (!isPlainRecord(parsed) || parsed.type !== RespDataType.AgentMessageChunk)
            return undefined;
        return isPlainRecord(parsed.agent_message_chunk) ? parsed.agent_message_chunk : undefined;
    }
    catch {
        return undefined;
    }
}
function hasNonEmptyVisibleText(chunk) {
    const content = chunk.msg_content;
    return typeof content === 'string' && content.trim().length > 0;
}
function hasNonEmptyThinkingText(chunk) {
    const thinking = chunk.thinking_content;
    return typeof thinking === 'string' && thinking.trim().length > 0;
}
function hasChunkSideMetadata(chunk) {
    if (chunk.role === Role.User)
        return true;
    if (Array.isArray(chunk.tool_calls) && chunk.tool_calls.length > 0)
        return true;
    return chunk.reply_message_id !== undefined || chunk.replyMessageId !== undefined;
}
/**
 * Identifies an intermediate assistant text/thinking `AgentMessageChunk` that carries
 * no `tool_calls` or reply metadata, so repeated deltas of the same `msg_id` can be
 * coalesced in `recorded` without changing `deriveLocalTurnRuntimeOutcome` while
 * `onRuntimeEvent` still receives every streaming frame verbatim.
 */
function classifyPureAssistantChunk(event) {
    const chunk = readAgentMessageChunkRecord(event);
    if (!chunk || hasChunkSideMetadata(chunk))
        return undefined;
    const msgId = typeof chunk.msg_id === 'string' && chunk.msg_id.length > 0 ? chunk.msg_id : undefined;
    if (!msgId)
        return undefined;
    const hasVisibleText = hasNonEmptyVisibleText(chunk);
    return {
        msgId,
        hasOutput: hasVisibleText || hasNonEmptyThinkingText(chunk),
        hasVisibleText,
    };
}
export function createLocalTurnEventWriter(input, projectRuntimeEvent) {
    const { sessionId, turnId } = input.lease;
    const { onRuntimeEvent } = input;
    const recorded = [];
    let activePureChunk;
    const project = async (event) => projectRuntimeEvent
        ? projectRuntimeEvent({
            sessionId,
            turnId,
            event,
        })
        : event;
    const recordForTurnOutcome = (event) => {
        const pure = classifyPureAssistantChunk(event);
        if (!pure) {
            activePureChunk = undefined;
            recorded.push(event);
            return;
        }
        if (activePureChunk && activePureChunk.msgId === pure.msgId) {
            if ((!activePureChunk.hasOutput && pure.hasOutput) ||
                (!activePureChunk.hasVisibleText && pure.hasVisibleText)) {
                recorded[activePureChunk.index] = event;
                activePureChunk.hasOutput ||= pure.hasOutput;
                activePureChunk.hasVisibleText ||= pure.hasVisibleText;
            }
            return;
        }
        recorded.push(event);
        activePureChunk = {
            msgId: pure.msgId,
            index: recorded.length - 1,
            hasOutput: pure.hasOutput,
            hasVisibleText: pure.hasVisibleText,
        };
    };
    const push = async (event) => {
        const projected = await project(event);
        if (!projected)
            return;
        recordForTurnOutcome(projected);
        await onRuntimeEvent(projected);
    };
    return {
        events: recorded,
        pushRuntime: push,
        appendEvents: async (events) => {
            for (const event of events)
                await push(event);
        },
    };
}
//# sourceMappingURL=runtime-event-writer.js.map