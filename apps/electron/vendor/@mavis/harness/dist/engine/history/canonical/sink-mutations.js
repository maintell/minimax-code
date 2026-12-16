import { HistoryMutationError } from '../history-mutation-error.js';
import { bindIndexedPortMethod } from '../history-records.js';
import { leadingSummaryId, linkHistoryArchives } from './archive-plan.js';
import { semanticHistoryRevision } from './canonical-record.js';
import { assertIndexedStagedLineage, HistoryLineageError, historyMutationErrorOf, indexVerifiedHistoryLineage, resolveHistoryLineage, verifyHistoryLineage, } from './history-lineage.js';
const EMPTY_RECORDS = Object.freeze([]);
/**
 * Rewind and Fork publish a staged chain as one sink commit; the stage stays as
 * the operation receipt, so a repeated publication reaches the same history.
 */
export function createSinkHistoryMutations(sink) {
    const indexedCache = new WeakMap();
    const read = (sessionId) => readSinkHistory(sink, sessionId);
    const stageRewindFn = (request) => stageRewind(sink, request);
    const stageForkFn = (request) => stageFork(sink, request);
    return {
        read,
        readIndexed: bindIndexedPortMethod((sessionId) => readIndexedSinkHistory(sink, sessionId, indexedCache), read),
        stageRewind: stageRewindFn,
        stageIndexedRewind: bindIndexedPortMethod((request) => stageIndexedRewind(sink, request, indexedCache), stageRewindFn),
        resumeRewind: async ({ sessionId, operationId }) => {
            const stage = await sink.loadRewindStage(sessionId, operationId);
            if (!stage)
                return undefined;
            assertStageIntegrity(stage);
            return rewindHandle(sink, sessionId, stage);
        },
        stageFork: stageForkFn,
        ...(sink.supportsArchiveStream === true
            ? {
                stageIndexedFork: bindIndexedPortMethod((request) => stageIndexedFork(sink, request, indexedCache), stageForkFn),
            }
            : {}),
    };
}
/** The active history and its reachable chain; a corrupt chain fails classified. */
async function readSinkHistory(sink, sessionId) {
    try {
        const head = await sink.readActive(sessionId);
        const lineage = await sinkLineage(sink, sessionId, head.records);
        return {
            activeGeneration: lineage.activeGeneration,
            active: head.records,
            snapshots: lineage.chain.map(linkSnapshot),
            revision: head.revision,
        };
    }
    catch (error) {
        throw historyMutationErrorOf(error);
    }
}
/**
 * Streams the Session lineage one archive at a time and attaches a one-shot
 * WeakMap token so the paired `stageIndexed*` call reuses the verified chain
 * without retaining unconsumed entries across preflight or failed calls.
 */
export async function readIndexedSinkHistory(sink, sessionId, cache) {
    try {
        const head = await sink.readActive(sessionId);
        const lineage = await indexVerifiedHistoryLineage(lineageSource(sink, sessionId, head.records));
        const lineageToken = {};
        cache?.set(lineageToken, { sessionId, revision: head.revision, lineage });
        return {
            activeGeneration: lineage.activeGeneration,
            active: head.records,
            revision: head.revision,
            lineageToken,
            snapshots: lineage.chain.map((link) => ({
                generation: link.generation,
                records: link.records,
                readRecords: () => readVerifiedSinkArchive(sink, sessionId, link),
            })),
        };
    }
    catch (error) {
        throw historyMutationErrorOf(error);
    }
}
async function readVerifiedSinkArchive(sink, sessionId, link) {
    try {
        const records = await sink.readArchive(sessionId, link.entry);
        if (semanticHistoryRevision(records) !== link.revision) {
            throw new HistoryLineageError('artifact-revision-mismatch');
        }
        return records;
    }
    catch (error) {
        throw historyMutationErrorOf(error);
    }
}
async function resolveIndexedSourceLineage(sink, sessionId, lineageToken, cache) {
    const cached = lineageToken ? cache?.get(lineageToken) : undefined;
    if (lineageToken)
        cache?.delete(lineageToken);
    const current = await sink.readActive(sessionId);
    if (cached && cached.sessionId === sessionId && cached.revision === current.revision) {
        return cached.lineage;
    }
    return indexVerifiedHistoryLineage(lineageSource(sink, sessionId, current.records));
}
function sinkLineage(sink, sessionId, active) {
    return resolveHistoryLineage(lineageSource(sink, sessionId, active));
}
/** `sinkLineage` without archive records: the same checks, one archive in memory at a time. */
export function verifySinkLineage(sink, sessionId, active) {
    return verifyHistoryLineage(lineageSource(sink, sessionId, active));
}
function lineageSource(sink, sessionId, active) {
    const scan = sink.scanArchive;
    return {
        active,
        codec: sink.codec,
        listArchives: () => sink.listArchives(sessionId),
        readArchive: (entry) => sink.readArchive(sessionId, entry),
        ...(scan ? { scanArchive: (entry) => scan.call(sink, sessionId, entry) } : {}),
    };
}
/** Stores a Rewind whose snapshots are the source chain up to `generation`. */
async function stageRewind(sink, request) {
    const archives = await stagedChain(sink, request.sessionId, request);
    const stage = {
        operationId: request.operationId,
        sourceRevision: request.expectedRevision,
        sourceGeneration: request.sourceGeneration,
        generation: request.generation,
        active: request.active,
        archives,
        ...(request.operationData === undefined ? {} : { operationData: request.operationData }),
    };
    await sink.saveRewindStage(request.sessionId, stage);
    return rewindHandle(sink, request.sessionId, stage);
}
/**
 * Stages a Rewind without materializing archive payloads: ancestor archives
 * `0..generation - 1` are already stored in `sessionId`, so only their verified
 * metadata is recorded on the stage.
 */
export async function stageIndexedRewind(sink, request, cache) {
    const { archives } = await stagedIndexedChain(sink, request.sessionId, request, cache);
    const stage = {
        operationId: request.operationId,
        sourceRevision: request.expectedRevision,
        sourceGeneration: request.sourceGeneration,
        generation: request.generation,
        active: request.active,
        archives,
        ...(request.operationData === undefined ? {} : { operationData: request.operationData }),
    };
    await sink.saveRewindStage(request.sessionId, stage);
    return rewindHandle(sink, request.sessionId, stage);
}
async function stageFork(sink, request) {
    const archives = await stagedChain(sink, request.sourceSessionId, request);
    let publication;
    return {
        publish: async () => {
            publication ??= await publishFork(sink, request, archives);
            return publication;
        },
    };
}
async function stageIndexedFork(sink, request, cache) {
    const { keptLinks, archives } = await stagedIndexedChain(sink, request.sourceSessionId, request, cache);
    let publication;
    return {
        publish: async () => {
            publication ??= await publishIndexedFork(sink, request, keptLinks, archives);
            return publication;
        },
    };
}
/**
 * Validates a staged plan against the source chain: each snapshot must be the
 * source archive of its generation, and the staged active history must reach
 * exactly those archives once they are listed, at the planned generation.
 */
async function stagedChain(sink, sourceSessionId, plan) {
    validateStagePlan(plan.generation, plan.snapshots);
    const source = await sink.readActive(sourceSessionId);
    const lineage = await sinkLineage(sink, sourceSessionId, source.records);
    const links = [...plan.snapshots]
        .sort((left, right) => left.generation - right.generation)
        .map((snapshot) => sourceLink(lineage, snapshot));
    const archives = linkHistoryArchives(links.map((link) => ({
        generation: link.generation,
        compactionId: link.entry.compactionId,
        records: link.records,
        revision: link.revision,
    })), plan.active);
    await assertStagedReachable(sink.codec, archives, plan);
    return archives;
}
async function stagedIndexedChain(sink, sourceSessionId, plan, cache) {
    validateStagePlan(plan.generation, plan.snapshots);
    const lineage = await resolveIndexedSourceLineage(sink, sourceSessionId, plan.lineageToken, cache);
    const keptLinks = [...plan.snapshots]
        .sort((left, right) => left.generation - right.generation)
        .map((snapshot) => indexedSourceLink(lineage, snapshot.generation));
    const archives = indexedArchiveDescriptors(keptLinks, plan.active);
    assertIndexedStagedLineage(sink.codec, keptLinks, archives, plan);
    return { keptLinks, archives };
}
function indexedSourceLink(lineage, generation) {
    const link = lineage.chain.find((candidate) => candidate.generation === generation);
    if (!link) {
        throw new Error(`Invalid canonical snapshot identity: g${String(generation)}`);
    }
    return link;
}
function indexedArchiveDescriptors(links, active) {
    const activeSummaryId = leadingSummaryId(active);
    return links.map((link, index) => {
        const successorSummaryId = index + 1 < links.length ? links[index + 1]?.summaryId : activeSummaryId;
        return {
            generation: link.generation,
            compactionId: link.entry.compactionId,
            revision: link.revision,
            ...(link.summaryId === undefined ? {} : { summaryId: link.summaryId }),
            ...(successorSummaryId === undefined ? {} : { successorSummaryId }),
        };
    });
}
function sourceLink(lineage, snapshot) {
    const link = lineage.chain.find(({ generation }) => generation === snapshot.generation);
    if (!link) {
        throw new Error(`Invalid canonical snapshot identity: g${String(snapshot.generation)}`);
    }
    if (semanticHistoryRevision(snapshot.records) !== link.revision) {
        throw new Error(`Canonical snapshot revision mismatch: g${String(snapshot.generation)}`);
    }
    return link;
}
async function assertStagedReachable(codec, archives, plan) {
    const entries = archives.map((archive) => codec.archiveEntry(archive));
    const records = new Map(entries.map((entry, index) => [entry, archives[index]?.records ?? []]));
    const verified = new Map(entries.map((entry, index) => [entry, archives[index]?.revision]));
    const staged = await resolveHistoryLineage({
        active: plan.active,
        codec,
        listArchives: async () => entries,
        readArchive: async (entry) => records.get(entry) ?? [],
        verifiedRevision: (entry) => verified.get(entry),
    });
    if (staged.orphans.length > 0 || staged.activeGeneration !== plan.generation) {
        throw new Error('Staged canonical history generation is not reachable');
    }
}
function validateStagePlan(generation, snapshots) {
    if (!Number.isSafeInteger(generation) || generation < 0) {
        throw new Error('Invalid history generation');
    }
    if (new Set(snapshots.map((snapshot) => snapshot.generation)).size !== snapshots.length) {
        throw new Error('Duplicate snapshot generation');
    }
}
/** A loaded stage must still hold the chain it was validated with. */
function assertStageIntegrity(stage) {
    validateStagePlan(stage.generation, stage.archives);
    stage.archives.forEach((archive, index) => {
        if (archive.records !== undefined &&
            semanticHistoryRevision(archive.records) !== archive.revision) {
            throw new Error(`Canonical snapshot revision mismatch: g${String(archive.generation)}`);
        }
        if (archive.generation !== index) {
            throw new Error('Staged canonical history generation is not reachable');
        }
    });
    if (stage.archives.length !== stage.generation) {
        throw new Error('Staged canonical history generation is not reachable');
    }
}
function rewindHandle(sink, sessionId, stage) {
    let publication;
    return {
        ...(stage.sourceGeneration === undefined ? {} : { sourceGeneration: stage.sourceGeneration }),
        generation: stage.generation,
        active: stage.active,
        snapshots: stage.archives.map(archiveSnapshot),
        sourceRevision: stage.sourceRevision,
        ...(stage.operationData === undefined ? {} : { operationData: stage.operationData }),
        publish: async (options) => {
            publication ??= await publishRewind(sink, sessionId, stage, options?.allowRevisionChange);
            return publication;
        },
    };
}
async function publishRewind(sink, sessionId, stage, allowRevisionChange) {
    const current = await sink.readActive(sessionId);
    const changed = !sameRecords(current.records, stage.active);
    if (allowRevisionChange !== true && current.revision !== stage.sourceRevision && changed) {
        throw new HistoryMutationError('revision-conflict', 'Canonical history revision changed before Rewind publication');
    }
    if (changed) {
        await sink.commit(sessionId, {
            expectedRevision: current.revision,
            active: stage.active,
            archives: materializeCommitArchives(stage.archives),
        });
    }
    return verifyPublished(sink, sessionId, stage);
}
function materializeCommitArchives(archives) {
    if (archives.length === 0 || archives.some((archive) => archive.records === undefined)) {
        return [];
    }
    return archives.flatMap((archive) => archive.records === undefined ? [] : [{ ...archive, records: archive.records }]);
}
async function publishFork(sink, request, archives) {
    const target = await assertEmptyOrMatchingForkTarget(sink, request);
    if (target.changed) {
        await sink.commit(request.targetSessionId, {
            expectedRevision: target.revision,
            active: request.active,
            archives,
        });
    }
    return verifyPublished(sink, request.targetSessionId, {
        generation: request.generation,
        archives,
    });
}
async function publishIndexedFork(sink, request, keptLinks, archives) {
    const target = await assertEmptyOrMatchingForkTarget(sink, request);
    if (target.changed) {
        await sink.commit(request.targetSessionId, {
            expectedRevision: target.revision,
            active: request.active,
            archives: [],
            ...(keptLinks.length > 0
                ? {
                    archiveStream: () => streamSourceArchives(sink, request.sourceSessionId, keptLinks, archives),
                }
                : {}),
        });
    }
    return verifyPublished(sink, request.targetSessionId, {
        generation: request.generation,
        archives,
    });
}
async function assertEmptyOrMatchingForkTarget(sink, request) {
    const target = await sink.readActive(request.targetSessionId);
    const changed = !sameRecords(target.records, request.active);
    if (changed && target.records.length > 0) {
        throw new Error('Fork target canonical history already contains a different revision');
    }
    return { revision: target.revision, changed };
}
async function* streamSourceArchives(sink, sourceSessionId, links, descriptors) {
    for (let index = 0; index < links.length; index += 1) {
        const link = links[index];
        const descriptor = descriptors[index];
        if (!link || !descriptor)
            continue;
        let archive = {
            ...descriptor,
            records: await readVerifiedSinkArchive(sink, sourceSessionId, link),
        };
        yield archive;
        archive = undefined;
    }
}
/**
 * The published active history must reach the expected chain. Archives it no
 * longer reaches go to the Host for best-effort removal.
 */
async function verifyPublished(sink, sessionId, expected) {
    const head = await sink.readActive(sessionId);
    const lineage = await verifySinkLineage(sink, sessionId, head.records);
    if (lineage.activeGeneration !== expected.generation ||
        lineage.chain.some((link, index) => link.revision !== expected.archives[index]?.revision)) {
        throw new Error('Published canonical history generation is not reachable');
    }
    await deleteArchivesBestEffort(sink, sessionId, lineage.orphans);
    return { revision: head.revision };
}
async function deleteArchivesBestEffort(sink, sessionId, entries) {
    if (entries.length === 0 || !sink.deleteArchives)
        return;
    try {
        await sink.deleteArchives(sessionId, entries);
    }
    catch {
        // An unreachable archive is never read; removal failure cannot affect the history.
    }
}
export function sameRecords(left, right) {
    return semanticHistoryRevision(left) === semanticHistoryRevision(right);
}
function linkSnapshot(link) {
    return {
        generation: link.generation,
        records: link.records,
        compactionId: link.entry.compactionId,
        revision: link.revision,
    };
}
function archiveSnapshot(archive) {
    return {
        generation: archive.generation,
        records: archive.records ?? EMPTY_RECORDS,
        compactionId: archive.compactionId,
        revision: archive.revision,
    };
}
//# sourceMappingURL=sink-mutations.js.map