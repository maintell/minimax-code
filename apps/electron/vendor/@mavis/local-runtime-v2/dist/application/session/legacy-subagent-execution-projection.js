import { MsgType } from '@mavis/agent-core/protocol/agent-message';
import { isCurrentSessionAgentDefinition, } from '../../service/session-system/index.js';
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function nonEmptyString(value) {
    if (typeof value !== 'string')
        return undefined;
    const trimmed = value.trim();
    return trimmed || undefined;
}
function isProtocolSystemEventMessage(message) {
    if (message.role === 'user' || message.role === 'assistant')
        return false;
    const rawType = message.msgType ?? message.msg_type ?? message.messageType ?? message.message_type;
    return rawType === MsgType.SystemEvent;
}
function rawMessageContent(message) {
    if (typeof message.msgContent === 'string')
        return message.msgContent;
    if (typeof message.msg_content === 'string')
        return message.msg_content;
    return undefined;
}
function legacyWorkerFactChildId(fact) {
    if (fact.agent_name !== 'worker' || nonEmptyString(fact.plugin_name))
        return undefined;
    return nonEmptyString(fact.child_session_id);
}
function toLegacyWorkerEnvelope(parsed) {
    if (!isRecord(parsed))
        return undefined;
    if (parsed.eventType === 'subagent.execution') {
        const childSessionId = legacyWorkerFactChildId(parsed);
        return childSessionId
            ? { kind: 'public', outer: parsed, fact: parsed, childSessionId }
            : undefined;
    }
    if (parsed.eventType === 'subagent.execution.recovery' && isRecord(parsed.fact)) {
        const childSessionId = legacyWorkerFactChildId(parsed.fact);
        return childSessionId
            ? { kind: 'recovery', outer: parsed, fact: parsed.fact, childSessionId }
            : undefined;
    }
    return undefined;
}
function parseLegacyWorkerSubagentExecution(message) {
    if (!isProtocolSystemEventMessage(message))
        return undefined;
    const raw = rawMessageContent(message);
    if (!raw || !raw.includes('subagent.execution'))
        return undefined;
    try {
        return toLegacyWorkerEnvelope(JSON.parse(raw));
    }
    catch {
        return undefined;
    }
}
export async function readLegacySubagentPluginSources(reader, messages) {
    if (!reader)
        return new Map();
    const childSessionIds = [
        ...new Set(messages.flatMap((message) => {
            const id = parseLegacyWorkerSubagentExecution(message)?.childSessionId;
            return id ? [id] : [];
        })),
    ];
    if (childSessionIds.length === 0)
        return new Map();
    const entries = await Promise.all(childSessionIds.map(async (childId) => {
        try {
            const binding = await reader.getSessionAgentDefinition(childId);
            const pluginSource = binding && isCurrentSessionAgentDefinition(binding.definition)
                ? binding.definition.pluginSource
                : undefined;
            return pluginSource ? [childId, pluginSource] : undefined;
        }
        catch {
            return undefined;
        }
    }));
    return new Map(entries.filter((entry) => Boolean(entry)));
}
/** Projects frozen Plugin subagent identity onto pre-fix execution events that recorded 'worker'. */
export function enrichLegacySubagentExecutionMessage(message, pluginSources) {
    if (pluginSources.size === 0)
        return message;
    const parsed = parseLegacyWorkerSubagentExecution(message);
    if (!parsed)
        return message;
    const pluginSource = pluginSources.get(parsed.childSessionId);
    if (!pluginSource)
        return message;
    const nextFact = {
        ...parsed.fact,
        agent_name: pluginSource.scopedName,
        plugin_name: pluginSource.pluginName,
        ...(pluginSource.displayName ? { agent_display_name: pluginSource.displayName } : {}),
        ...(pluginSource.iconUrl ? { plugin_icon_url: pluginSource.iconUrl } : {}),
        ...(pluginSource.darkIconUrl ? { plugin_dark_icon_url: pluginSource.darkIconUrl } : {}),
    };
    const nextJson = JSON.stringify(parsed.kind === 'public' ? nextFact : { ...parsed.outer, fact: nextFact });
    return {
        ...message,
        ...(message.msgContent !== undefined ? { msgContent: nextJson } : {}),
        ...(message.msg_content !== undefined ? { msg_content: nextJson } : {}),
    };
}
//# sourceMappingURL=legacy-subagent-execution-projection.js.map