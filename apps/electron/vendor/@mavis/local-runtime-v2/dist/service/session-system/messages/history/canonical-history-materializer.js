import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalActiveHistoryRevision, selectCanonicalHistorySource, verifyCanonicalHistorySnapshotFile, } from '../../sessions/representation/canonical-history-contract.js';
import { repairCanonicalHistory } from './canonical-history-recovery.js';
import { normalizeLegacyHistoryForMessages, } from './legacy-history-normalizer.js';
import { canonicalSnapshotCodec, listSnapshotNames, } from './mutation/canonical-history-scanner.js';
export async function ensureCanonicalHistoryMaterialized(options) {
    if (!options.legacyHistory) {
        if (!(await targetExists(options)))
            await options.files.publishInitial(options.paths.messages, []);
        return;
    }
    const checkpoint = await options.legacyHistory.checkpoints.getCheckpoint(options.sessionId);
    if (checkpoint) {
        if (!(await targetExists(options))) {
            throw new Error(`Canonical history target is missing after migration: ${options.sessionId}`);
        }
        return;
    }
    const target = await options.files.readTarget(options.paths.messages);
    const selected = await selectLegacySource(options);
    const normalized = normalizeSelectedHistory(options.sessionId, selected.records);
    const materialized = target === undefined
        ? await publishInitialTarget(options, normalized.items)
        : await verifyExistingTarget(options, target, normalized.items);
    const verified = await verifyMaterializedTarget(options, materialized.records);
    const revision = canonicalActiveHistoryRevision(verified);
    await writeMaterializationReport(options, {
        source: selected.source,
        inputMessageCount: selected.records.length,
        targetMessageCount: verified.length,
        targetRevision: revision,
        materialization: materialized.materialization,
        normalization: normalized,
    });
    await options.legacyHistory.checkpoints.upsertCheckpoint({
        sessionId: options.sessionId,
        migratedAtMs: options.nowMs(),
        source: selected.source,
        messageCount: verified.length,
        targetRevision: revision,
    });
}
async function targetExists(options) {
    return options.files.targetExists
        ? options.files.targetExists(options.paths.messages)
        : (await options.files.readTarget(options.paths.messages)) !== undefined;
}
async function selectLegacySource(options) {
    const legacy = options.legacyHistory;
    if (!legacy)
        return { source: 'empty', records: [] };
    const selected = await selectCanonicalHistorySource({
        readTarget: async () => undefined,
        readAuthoritativeLedgerSnapshot: () => legacy.sources.readLedgerSnapshot(options.sessionId),
        readSqliteRows: () => legacy.sources.readSqliteRows(options.sessionId),
        readSqliteBlob: () => legacy.sources.readSqliteBlob(options.sessionId),
    });
    if (selected.source === 'target') {
        throw new Error(`Canonical history source selection is invalid: ${options.sessionId}`);
    }
    return { source: selected.source, records: selected.records };
}
function normalizeSelectedHistory(sessionId, records) {
    return normalizeLegacyHistoryForMessages(records, {
        message: (envelope) => envelope.message,
        replaceAssistantContent: (envelope, content) => ({
            ...envelope,
            message: { ...envelope.message, content },
        }),
    }, { tag: sessionId });
}
async function publishInitialTarget(options, candidate) {
    const publication = await options.files.publishInitial(options.paths.messages, candidate);
    if (publication.status === 'published') {
        return { records: publication.records, materialization: 'published' };
    }
    return verifyExistingTarget(options, publication.records, candidate);
}
async function verifyExistingTarget(options, observedTarget, candidate) {
    const decoded = await options.files.readEnvelopesStrict(options.paths.messages);
    const observed = repairCanonicalHistory(observedTarget, { allowPendingToolCallTail: true });
    const recovery = repairCanonicalHistory(decoded, { allowPendingToolCallTail: true });
    const target = recovery.records;
    if (canonicalActiveHistoryRevision(observed.records) !== canonicalActiveHistoryRevision(target)) {
        throw new Error(`Canonical history target changed during materialization: ${options.sessionId}`);
    }
    const materialization = await classifyExistingTarget(options, target, candidate);
    if (!materialization) {
        throw new Error(`Canonical history materialization is ambiguous: ${options.sessionId}`);
    }
    if (recovery.issues.length > 0) {
        await options.files.replaceActive(options.paths.messages, target);
    }
    return { records: target, materialization };
}
async function classifyExistingTarget(options, target, candidate) {
    if (canonicalActiveHistoryRevision(target) === canonicalActiveHistoryRevision(candidate)) {
        return 'matched-target';
    }
    if (target.length === 0)
        return undefined;
    if (candidate.length === 0)
        return 'target-only';
    if (isTargetContainedBaseline(target, candidate))
        return 'target-contained-baseline';
    if (await hasCompactedLineageFromCandidate(options, target, candidate)) {
        return 'target-contained-baseline';
    }
    return undefined;
}
function isTargetContainedBaseline(target, candidate) {
    if (target.length < candidate.length)
        return false;
    return (canonicalActiveHistoryRevision(target.slice(0, candidate.length)) ===
        canonicalActiveHistoryRevision(candidate));
}
async function hasCompactedLineageFromCandidate(options, target, candidate) {
    const generation = target[0]?.history_artifact?.generation;
    if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) {
        return false;
    }
    const codec = canonicalSnapshotCodec(options.paths.snapshots);
    const entries = await listSnapshotNames(options.paths.snapshots);
    let currentHead = target;
    for (let currentGen = generation; currentGen > 0; currentGen -= 1) {
        const step = await readVerifiedParentSnapshot({
            codec,
            entries,
            currentHead,
            currentGen,
            candidateLength: candidate.length,
        });
        if (!step)
            return false;
        if (step.generation === 0)
            return isTargetContainedBaseline(step.captured, candidate);
        currentHead = step.captured;
    }
    return false;
}
async function readVerifiedParentSnapshot(input) {
    const pointer = input.codec.parentOf(input.currentHead, input.currentGen, input.entries);
    const entry = pointer
        ? input.entries.find((item) => item.generation === pointer.generation && item.compactionId === pointer.compactionId)
        : undefined;
    if (!pointer?.revision || !entry)
        return undefined;
    if (!entry.regular)
        throw new Error(`Unsafe canonical history snapshot: ${entry.path}`);
    const limit = entry.generation === 0 ? input.candidateLength : 1;
    const captured = [];
    await verifyCanonicalHistorySnapshotFile(entry.path, pointer.revision, (envelope, index) => {
        if (index < limit)
            captured.push(envelope);
    });
    return { generation: entry.generation, captured };
}
async function verifyMaterializedTarget(options, expected) {
    const verified = await options.files.readActiveStrict(options.paths.messages);
    if (canonicalActiveHistoryRevision(verified) !== canonicalActiveHistoryRevision(expected)) {
        throw new Error(`Canonical history materialization verification failed: ${options.sessionId}`);
    }
    return verified;
}
async function writeMaterializationReport(options, report) {
    if (report.source === 'empty' &&
        report.materialization === 'published' &&
        report.normalization.warnings.length === 0) {
        return;
    }
    await mkdir(options.paths.reports, { recursive: true, mode: 0o700 });
    const path = join(options.paths.reports, 'history-materialization.json');
    const temporary = `${path}.${String(process.pid)}.${randomUUID()}.tmp`;
    try {
        const handle = await open(temporary, 'wx', 0o600);
        try {
            await handle.write(`${JSON.stringify({
                schemaVersion: 1,
                sessionId: options.sessionId,
                source: report.source,
                migratedAtMs: options.nowMs(),
                inputMessageCount: report.inputMessageCount,
                targetMessageCount: report.targetMessageCount,
                targetRevision: report.targetRevision,
                materialization: report.materialization,
                normalization: {
                    stats: report.normalization.stats,
                    warnings: report.normalization.warnings,
                },
            }, null, 2)}\n`);
            await handle.sync();
        }
        finally {
            await handle.close();
        }
        await rename(temporary, path);
    }
    catch (error) {
        await rm(temporary, { force: true });
        throw error;
    }
}
//# sourceMappingURL=canonical-history-materializer.js.map