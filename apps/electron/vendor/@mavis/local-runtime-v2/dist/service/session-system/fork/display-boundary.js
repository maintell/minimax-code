import { bunnyReplyPrimaryId } from '@mavis/shared/agent-coordination';
import { isBunnyReplyCompanion } from '../messages/query/canonical-assistant-boundaries.js';
import { isInvalidForkAssistantDisplayRow, isSettledCompactionDisplayRow, isSpecialDisplayMessageRow, isUserMessageId, } from '../shared/user-message-id.js';
/** Display-only relation rows never participate in the conversational Fork boundary. */
export function resolveForkDisplayBoundary(messages, assistantMessageId) {
    const midTurnUserIds = findMidTurnUserMessageIds(messages);
    if (assistantMessageId !== undefined) {
        return resolveExplicitForkBoundary(messages, assistantMessageId, midTurnUserIds);
    }
    const assistantIndex = primaryRowIndex(messages, findLatestAssistantIndex(messages));
    if (assistantIndex < 0)
        return emptyForkDisplayBoundary();
    const trailingCompactionIndex = findLastTrailingTurnBoundaryCompactionIndex(messages, assistantIndex, midTurnUserIds);
    if (trailingCompactionIndex >= 0) {
        return resolveCompactionRowBoundary(messages, trailingCompactionIndex, midTurnUserIds);
    }
    const adsorbedIndex = findLastAdsorbedCompactionIndex(messages, assistantIndex, midTurnUserIds);
    return buildForkDisplayBoundary(messages, assistantIndex, adsorbedIndex, midTurnUserIds);
}
function resolveExplicitForkBoundary(messages, assistantMessageId, midTurnUserIds) {
    const requestedIndex = messages.findIndex((message) => message.msg_id === assistantMessageId);
    const requested = requestedIndex >= 0 ? messages[requestedIndex] : undefined;
    if (!requested)
        return emptyForkDisplayBoundary();
    if (isSettledCompaction(requested)) {
        return resolveCompactionRowBoundary(messages, requestedIndex, midTurnUserIds);
    }
    if (isSpecial(requested) && !isBunnyReplyCompanion(requested)) {
        return emptyForkDisplayBoundary();
    }
    const assistantIndex = primaryRowIndex(messages, requestedIndex);
    if (assistantIndex < 0)
        return emptyForkDisplayBoundary();
    const adsorbedIndex = findLastAdsorbedCompactionIndex(messages, assistantIndex, midTurnUserIds);
    return buildForkDisplayBoundary(messages, assistantIndex, adsorbedIndex, midTurnUserIds);
}
function resolveCompactionRowBoundary(messages, compactionIndex, midTurnUserIds) {
    if (!isTurnBoundaryCompaction(messages, compactionIndex, midTurnUserIds)) {
        return emptyForkDisplayBoundary();
    }
    const anchorIndex = primaryRowIndex(messages, findPrecedingValidAssistantIndex(messages, compactionIndex));
    if (anchorIndex < 0)
        return emptyForkDisplayBoundary();
    return buildForkDisplayBoundary(messages, anchorIndex, compactionIndex, midTurnUserIds);
}
function emptyForkDisplayBoundary() {
    return {
        assistant: undefined,
        assistantIndex: -1,
        assistantCanonicalMessageId: undefined,
        beforeUserMessageId: undefined,
        isLatestConversationMessage: false,
        throughDisplayIndex: -1,
    };
}
function findNextBoundaryUserId(messages, searchAfter, midTurnUserIds) {
    for (let index = searchAfter + 1; index < messages.length; index += 1) {
        const message = messages[index];
        if (message &&
            !isSpecial(message) &&
            message.role === 'user' &&
            isUserMessageId(message.msg_id) &&
            !midTurnUserIds.has(message.msg_id)) {
            return message.msg_id;
        }
    }
    return undefined;
}
function hasSubsequentAssistantMessage(messages, afterIndex) {
    return messages
        .slice(afterIndex + 1)
        .some((candidate) => Boolean(candidate) && !isSpecial(candidate) && candidate.role === 'assistant');
}
function findLastTrailingTurnBoundaryCompactionIndex(messages, afterAssistantIndex, midTurnUserIds) {
    for (let index = messages.length - 1; index > afterAssistantIndex; index -= 1) {
        const candidate = messages[index];
        if (candidate &&
            isSettledCompaction(candidate) &&
            isTurnBoundaryCompaction(messages, index, midTurnUserIds)) {
            return index;
        }
    }
    return -1;
}
function hasSubsequentTurnBoundaryCompaction(messages, compactionIndex, midTurnUserIds) {
    if (compactionIndex < 0)
        return false;
    return messages
        .slice(compactionIndex + 1)
        .some((candidate, offset) => isSettledCompaction(candidate) &&
        isTurnBoundaryCompaction(messages, compactionIndex + 1 + offset, midTurnUserIds));
}
function isLatestForkDisplayBoundary(messages, assistant, compactionIndex, midTurnUserIds) {
    if (!assistant)
        return false;
    if (compactionIndex >= 0) {
        return (findNextBoundaryUserId(messages, compactionIndex, midTurnUserIds) === undefined &&
            !hasSubsequentAssistantMessage(messages, compactionIndex) &&
            !hasSubsequentTurnBoundaryCompaction(messages, compactionIndex, midTurnUserIds));
    }
    const latestConversationMessage = messages.slice().reverse().find(isConversationMessage);
    return latestConversationMessage?.msg_id === assistant.msg_id;
}
function buildForkDisplayBoundary(messages, assistantIndex, compactionIndex, midTurnUserIds) {
    const assistant = messages[assistantIndex];
    const compaction = compactionIndex >= 0 ? messages[compactionIndex] : undefined;
    const throughDisplayIndex = compactionIndex >= 0 ? compactionIndex : assistantIndex;
    const throughDisplayMessage = compaction ?? assistant;
    const throughId = typeof throughDisplayMessage?.msg_id === 'string' && throughDisplayMessage.msg_id.length > 0
        ? throughDisplayMessage.msg_id
        : undefined;
    const isLatest = isLatestForkDisplayBoundary(messages, assistant, compactionIndex, midTurnUserIds);
    return {
        assistant,
        assistantIndex,
        assistantCanonicalMessageId: canonicalMessageId(assistant),
        beforeUserMessageId: findNextBoundaryUserId(messages, throughDisplayIndex, midTurnUserIds),
        isLatestConversationMessage: isLatest,
        ...(compaction ? { compaction, compactionIndex } : {}),
        ...(throughId ? { throughDisplayMessageId: throughId } : {}),
        throughDisplayIndex,
    };
}
function isCompanionOfPrimary(candidate, primaryId) {
    return (Boolean(primaryId) &&
        isBunnyReplyCompanion(candidate) &&
        typeof candidate.msg_id === 'string' &&
        bunnyReplyPrimaryId(candidate.msg_id) === primaryId);
}
function stopsAdsorptionAtConversationRow(candidate, midTurnUserIds) {
    if (candidate.role === 'user' && isUserMessageId(candidate.msg_id)) {
        return !midTurnUserIds.has(candidate.msg_id);
    }
    return candidate.role === 'assistant';
}
/**
 * Finds the last settled turn-boundary `kind === 'compaction'` row between `assistantIndex`
 * and the next non-mid-turn conversation message (or end of history). Returns -1 if none.
 */
function findLastAdsorbedCompactionIndex(messages, assistantIndex, midTurnUserIds) {
    const anchor = messages[assistantIndex];
    if (!anchor || isInvalidForkAssistantDisplayRow(anchor))
        return -1;
    const primaryId = anchor.msg_id;
    let lastCompactionIndex = -1;
    for (let index = assistantIndex + 1; index < messages.length; index += 1) {
        const candidate = messages[index];
        if (!candidate || isCompanionOfPrimary(candidate, primaryId))
            continue;
        if (isSettledCompaction(candidate)) {
            if (isTurnBoundaryCompaction(messages, index, midTurnUserIds)) {
                lastCompactionIndex = index;
            }
            continue;
        }
        if (isSpecial(candidate))
            continue;
        if (stopsAdsorptionAtConversationRow(candidate, midTurnUserIds))
            break;
    }
    return lastCompactionIndex;
}
function isTurnBoundaryCompaction(messages, compactionIndex, midTurnUserIds) {
    for (let index = compactionIndex + 1; index < messages.length; index += 1) {
        const candidate = messages[index];
        if (!candidate || isSpecial(candidate))
            continue;
        if (candidate.role === 'user' && isUserMessageId(candidate.msg_id)) {
            if (midTurnUserIds.has(candidate.msg_id))
                continue;
            return true;
        }
        if (candidate.role === 'assistant') {
            return false;
        }
    }
    return true;
}
function findPrecedingValidAssistantIndex(messages, beforeIndex) {
    for (let index = beforeIndex - 1; index >= 0; index -= 1) {
        const candidate = messages[index];
        if (candidate &&
            !isSpecial(candidate) &&
            candidate.role === 'assistant' &&
            !isInvalidForkAssistantDisplayRow(candidate)) {
            return index;
        }
    }
    return -1;
}
function findMidTurnUserMessageIds(messages) {
    const turnsWithAssistant = new Set();
    const result = new Set();
    for (const message of messages) {
        if (isSpecial(message))
            continue;
        const turnId = message.turnId ?? message.meta?.turnId;
        if (typeof turnId !== 'string' || turnId.length === 0)
            continue;
        if (message.role === 'assistant') {
            turnsWithAssistant.add(turnId);
            continue;
        }
        if (message.role === 'user' &&
            isUserMessageId(message.msg_id) &&
            turnsWithAssistant.has(turnId)) {
            result.add(message.msg_id);
        }
    }
    return result;
}
function isSettledCompaction(message) {
    return isSettledCompactionDisplayRow(message);
}
/** A companion bubble of a multi-part send_to_user reply cuts where its primary row does. */
function primaryRowIndex(messages, index) {
    const picked = index >= 0 ? messages[index] : undefined;
    if (!picked || !isBunnyReplyCompanion(picked) || typeof picked.msg_id !== 'string')
        return index;
    const primary = bunnyReplyPrimaryId(picked.msg_id);
    const primaryIndex = messages.findIndex((message) => message.msg_id === primary);
    return primaryIndex >= 0 ? primaryIndex : index;
}
function canonicalMessageId(message) {
    const value = message?.canonical_message_id;
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}
function findLatestAssistantIndex(messages) {
    const reverseIndex = messages
        .slice()
        .reverse()
        .findIndex((message) => message.role === 'assistant' && !isSpecial(message));
    return reverseIndex < 0 ? -1 : messages.length - reverseIndex - 1;
}
function isConversationMessage(message) {
    if (isSpecial(message))
        return false;
    return (message.role === 'assistant' || (message.role === 'user' && isUserMessageId(message.msg_id)));
}
function isSpecial(message) {
    return isSpecialDisplayMessageRow(message);
}
//# sourceMappingURL=display-boundary.js.map