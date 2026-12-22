import { safeCompactionId } from '@mavis/harness';
import { isSettledCompactionDisplayRow } from '../shared/user-message-id.js';
import { logger } from '../../../infra/logging/logger.js';
import { resolveForkDisplayBoundary } from './display-boundary.js';
import { resolveSideHistoryBoundary } from './side-history-boundary.js';
const SNAPSHOT_COMPACTION_ID_RE = /^g\d{12}--([A-Za-z0-9][A-Za-z0-9._-]*)\.jsonl$/u;
function snapshotCompactionId(fileName) {
    return SNAPSHOT_COMPACTION_ID_RE.exec(fileName)?.[1];
}
/** Session-owned Display boundary and projection operations used by Application Fork. */
export function createSessionForkDisplayCapability(messages, historyMutation) {
    return {
        list: async (sessionId) => (await messages.list(sessionId)).messages,
        boundary: {
            resolve: ({ sessionId, assistantDisplayMessageId, sideHistory, }) => resolveForkBoundary({
                messages,
                historyMutation,
                sessionId,
                assistantDisplayMessageId,
                sideHistory,
            }),
        },
        probePrefix: (input) => probeDisplayPrefix(messages, input),
        copyPrefix: (input) => messages.copyPrefix(input),
        copyPrefixAndAppendForkOrigin: (input) => messages.copyPrefixAndAppendForkOrigin(input),
        appendForkOrigin: (input) => messages.appendForkOrigin(input),
        latestRevision: (sessionId) => messages.latestDisplayRowId(sessionId),
        deleteSession: (sessionId) => messages.deleteSessionData(sessionId),
    };
}
async function resolveForkBoundary({ messages, historyMutation, sessionId, assistantDisplayMessageId, sideHistory, }) {
    const display = (await messages.list(sessionId)).messages;
    const boundary = resolveForkDisplayBoundary(display, assistantDisplayMessageId);
    if (!boundary.assistant || boundary.assistantIndex < 0)
        return undefined;
    if (sideHistory) {
        return resolveSideHistoryResult({
            historyMutation,
            sessionId,
            display,
            boundary,
            throughMessageId: sideHistory.throughMessageId,
        });
    }
    return resolveStandardBoundaryResult(historyMutation, sessionId, display, boundary);
}
async function resolveSideHistoryResult({ historyMutation, sessionId, display, boundary, throughMessageId, }) {
    const history = await historyMutation.read(sessionId);
    const messageId = await resolveReadableSideHistoryBoundary(historyMutation, sessionId, history, throughMessageId);
    return {
        ...baseBoundaryFields(display, boundary),
        canonicalBoundaryReachable: messageId !== undefined,
        ...(messageId ? { sideHistoryMessageId: messageId } : {}),
    };
}
async function resolveStandardBoundaryResult(historyMutation, sessionId, display, boundary) {
    const candidates = [boundary.assistantCanonicalMessageId, boundary.beforeUserMessageId].filter((candidate) => Boolean(candidate));
    const needsHistory = Boolean(boundary.compaction) || candidates.length > 0;
    const history = needsHistory ? await historyMutation.read(sessionId) : undefined;
    const canonical = resolveCanonicalBoundary(history, display, boundary);
    const reachable = boundary.compaction
        ? canonical.reachable
        : candidates.length === 0 || canonical.reachable || boundary.isLatestConversationMessage;
    return {
        ...baseBoundaryFields(display, boundary),
        canonicalBoundaryReachable: reachable,
        ...(canonical.targetGeneration !== undefined
            ? { targetGeneration: canonical.targetGeneration }
            : {}),
        ...(canonical.assistantMessageId
            ? { assistantCanonicalMessageId: canonical.assistantMessageId }
            : {}),
        ...(canonical.beforeUserMessageId
            ? { beforeUserMessageId: canonical.beforeUserMessageId }
            : {}),
    };
}
function baseBoundaryFields(display, boundary) {
    return {
        messages: display,
        assistant: boundary.assistant,
        assistantIndex: boundary.assistantIndex,
        throughDisplayIndex: boundary.throughDisplayIndex,
        ...(boundary.throughDisplayMessageId
            ? { throughDisplayMessageId: boundary.throughDisplayMessageId }
            : {}),
        isLatestConversationMessage: boundary.isLatestConversationMessage,
    };
}
async function resolveReadableSideHistoryBoundary(historyMutation, sessionId, history, throughMessageId) {
    try {
        return await resolveSideHistoryBoundary(history, throughMessageId, (snapshot) => historyMutation.readSnapshotRecords(sessionId, snapshot));
    }
    catch (error) {
        logger.warn({ sessionId, error: error instanceof Error ? error.message : String(error) }, 'Side history boundary snapshot could not be read');
        return undefined;
    }
}
function resolveCanonicalBoundary(history, display, boundary) {
    if (boundary.compaction) {
        return resolveCompactedCanonicalBoundary(history, display, boundary, boundary.compaction);
    }
    if (hasCanonicalBoundary(history, boundary.assistantCanonicalMessageId)) {
        return {
            reachable: true,
            assistantMessageId: boundary.assistantCanonicalMessageId,
            beforeUserMessageId: undefined,
        };
    }
    if (hasCanonicalBoundary(history, boundary.beforeUserMessageId)) {
        return {
            reachable: true,
            assistantMessageId: undefined,
            beforeUserMessageId: boundary.beforeUserMessageId,
        };
    }
    return {
        reachable: false,
        assistantMessageId: boundary.assistantCanonicalMessageId,
        beforeUserMessageId: boundary.assistantCanonicalMessageId
            ? undefined
            : boundary.beforeUserMessageId,
    };
}
function resolveCompactedCanonicalBoundary(history, display, boundary, compaction) {
    const targetGeneration = resolveCompactionTargetGeneration(history, display, compaction);
    if (targetGeneration === undefined) {
        return {
            reachable: false,
            assistantMessageId: boundary.assistantCanonicalMessageId,
            beforeUserMessageId: boundary.beforeUserMessageId,
        };
    }
    if (hasCanonicalBoundaryInGeneration(history, targetGeneration, boundary.assistantCanonicalMessageId)) {
        return {
            reachable: true,
            targetGeneration,
            assistantMessageId: boundary.assistantCanonicalMessageId,
            beforeUserMessageId: undefined,
        };
    }
    if (hasCanonicalBoundaryInGeneration(history, targetGeneration, boundary.beforeUserMessageId)) {
        return {
            reachable: true,
            targetGeneration,
            assistantMessageId: undefined,
            beforeUserMessageId: boundary.beforeUserMessageId,
        };
    }
    return {
        reachable: true,
        targetGeneration,
        assistantMessageId: undefined,
        beforeUserMessageId: undefined,
    };
}
function hasHistoryGeneration(history, generation) {
    return (generation === history.activeGeneration ||
        history.snapshots.some((snapshot) => snapshot.generation === generation));
}
function extractCandidateCompactionIds(compaction) {
    const rawMetadata = typeof compaction.metadata === 'object' && compaction.metadata !== null
        ? compaction.metadata
        : undefined;
    const metaId = typeof rawMetadata?.compactionId === 'string' && rawMetadata.compactionId.length > 0
        ? safeCompactionId(rawMetadata.compactionId)
        : undefined;
    const opId = typeof compaction.operationId === 'string' && compaction.operationId.length > 0
        ? compaction.operationId
        : undefined;
    return [metaId, opId, opId ? safeCompactionId(opId) : undefined].filter((id) => Boolean(id));
}
function matchGenerationByCompactionId(history, compaction) {
    for (const candidateId of extractCandidateCompactionIds(compaction)) {
        const archived = history.snapshots.find((snapshot) => snapshotCompactionId(snapshot.fileName) === candidateId);
        if (archived && hasHistoryGeneration(history, archived.generation + 1)) {
            return archived.generation + 1;
        }
    }
    return undefined;
}
function matchGenerationByCommittedRevision(history, compaction) {
    const revision = typeof compaction.committedRevision === 'string' && compaction.committedRevision.length > 0
        ? compaction.committedRevision
        : undefined;
    if (!revision)
        return undefined;
    if (history.revision === revision)
        return history.activeGeneration;
    return history.snapshots.find((snapshot) => snapshot.revision === revision)?.generation;
}
function matchGenerationByPosition(history, display, compaction) {
    if (history.activeGeneration <= 0)
        return undefined;
    const completedCompactions = display.filter(isSettledCompactionDisplayRow);
    const index = completedCompactions.findIndex((message) => message.msg_id === compaction.msg_id);
    if (index < 0)
        return undefined;
    const trailingCount = completedCompactions.length - 1 - index;
    const candidate = Math.max(1, history.activeGeneration - trailingCount);
    return hasHistoryGeneration(history, candidate) ? candidate : undefined;
}
function resolveCompactionTargetGeneration(history, display, compaction) {
    if (!history)
        return undefined;
    return (matchGenerationByCompactionId(history, compaction) ??
        matchGenerationByCommittedRevision(history, compaction) ??
        matchGenerationByPosition(history, display, compaction));
}
function hasCanonicalBoundaryInGeneration(history, generation, messageId) {
    if (!history || !messageId)
        return false;
    if (generation === history.activeGeneration) {
        return history.active.some((envelope) => envelope.message_id === messageId);
    }
    const snapshot = history.snapshots.find((entry) => entry.generation === generation);
    return snapshot ? snapshot.entries.some((entry) => entry.messageId === messageId) : false;
}
function hasCanonicalBoundary(history, messageId) {
    if (!history || !messageId)
        return false;
    return (history.active.some((envelope) => envelope.message_id === messageId) ||
        history.snapshots.some((snapshot) => snapshot.entries.some((entry) => entry.messageId === messageId)));
}
async function probeDisplayPrefix(messages, input) {
    const [source, target] = await Promise.all([
        messages.list(input.sourceSessionId),
        messages.list(input.targetSessionId),
    ]);
    const through = source.messages.findIndex((message) => message.msg_id === input.throughMessageId);
    if (through < 0)
        return false;
    const prefix = source.messages.slice(0, through + 1).filter((message) => !isForkOrigin(message));
    const copied = target.messages.slice(0, prefix.length);
    if (copied.length !== prefix.length ||
        copied.some((message, index) => message.msg_id !== prefix[index]?.msg_id)) {
        return false;
    }
    return target.messages.some((message) => isForkOrigin(message) && message.forkOrigin?.sourceSessionId === input.sourceSessionId);
}
function isForkOrigin(message) {
    return message.kind === 'fork-origin' || message.displayKind === 'fork-origin';
}
//# sourceMappingURL=display-data-capability.js.map