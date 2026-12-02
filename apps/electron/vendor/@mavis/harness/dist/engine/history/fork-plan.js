import { boundaryNotFound } from './history-mutation-error.js';
import { assistantToolCallIds, createContinuationRecord, createHiddenContextBoundaryRecord, findHistoryArtifact, findIndexedHistoryArtifact, historyRecords, indexedSnapshotsBefore, loadIndexedHistoryArtifact, snapshotsBefore, toolResultCallId, unique, withoutSourceBackgroundReminders, withoutUnpairedToolCalls, } from './history-records.js';
/** Inclusive boundaries win over the legacy exclusive user boundary. */
export function forkBoundary(input) {
    return input.throughMessageId ?? input.throughAssistantMessageId ?? input.beforeUserMessageId;
}
/**
 * Single source of the Fork prefix rule shared by `fork()` and its preflight. The prefix drops
 * unpaired tool calls, so it is always settled.
 */
export function selectForkPrefix(input, source) {
    const boundary = forkBoundary(input);
    const artifact = findHistoryArtifact(source, boundary, Boolean(input.throughMessageId));
    if (!artifact)
        boundaryNotFound(boundary);
    return {
        source,
        artifact,
        boundary,
        prefix: sliceSelectedPrefix(artifact.records, boundary, input),
    };
}
export async function selectIndexedForkPrefix(input, source) {
    const boundary = forkBoundary(input);
    const located = findIndexedHistoryArtifact(source, boundary, Boolean(input.throughMessageId));
    if (!located)
        boundaryNotFound(boundary);
    const artifact = await loadIndexedHistoryArtifact(source, located);
    return {
        source,
        artifact,
        boundary,
        prefix: sliceSelectedPrefix(artifact.records, boundary, input),
    };
}
function sliceSelectedPrefix(records, boundary, input) {
    const index = boundary
        ? records.findIndex((record) => record.message_id === boundary)
        : records.length;
    if (index < 0)
        boundaryNotFound(boundary);
    return withoutUnpairedToolCalls(withoutSourceBackgroundReminders(records.slice(0, forkPrefixEnd(records, index, input))));
}
function forkPrefixEnd(records, index, input) {
    if (input.throughMessageId)
        return index + 1;
    if (input.throughAssistantMessageId)
        return assistantBoundaryEnd(records, index);
    return index;
}
/**
 * An Assistant boundary owns the results of its own tool calls. Pi commits each result as a
 * separate record right after the call, so cutting between them would leave an unsettled prefix
 * (e.g. Fork from a `task_output` or ask_user card). Only contiguous results for this Assistant's
 * calls are included; any other record ends the boundary.
 */
function assistantBoundaryEnd(records, index) {
    const pendingCallIds = new Set(assistantToolCallIds(records[index]?.message));
    let end = index + 1;
    while (pendingCallIds.size > 0) {
        const callId = toolResultCallId(records[end]?.message);
        if (!callId || !pendingCallIds.delete(callId))
            break;
        end += 1;
    }
    return end;
}
export function planFork(input, selected) {
    return buildPlannedFork(input, selected.artifact.generation, selected.prefix, snapshotsBefore(selected.source, selected.artifact.generation));
}
export function planIndexedFork(input, selected) {
    return buildPlannedFork(input, selected.artifact.generation, selected.prefix, indexedSnapshotsBefore(selected.source, selected.artifact.generation));
}
function buildPlannedFork(input, generation, prefix, snapshots) {
    return {
        generation,
        active: [
            ...prefix,
            ...(input.continuation
                ? [createContinuationRecord(input.operationId, input.continuation)]
                : []),
            ...(input.hiddenContextBoundary
                ? [createHiddenContextBoundaryRecord(input.operationId, input.hiddenContextBoundary)]
                : []),
        ],
        snapshots,
        retainedTurnIds: unique(historyRecords(snapshots, prefix).map((record) => record.turn_id)),
    };
}
//# sourceMappingURL=fork-plan.js.map