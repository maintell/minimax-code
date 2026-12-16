import { boundaryNotFound, HistoryMutationError } from '../history-mutation-error.js';
import { createIncrementalHistoryHasher, semanticHistoryRevision, withoutHistoryArtifact, } from './canonical-record.js';
const EXTERNAL_USER_ID = /^msg-user-v1-.+$/u;
const EMPTY_RECORDS = Object.freeze([]);
/** A lineage the rules cannot trust. Host readers raise the storage codes. */
export class HistoryLineageError extends Error {
    code;
    constructor(code, cause) {
        super(`Canonical history scan failed: ${code}`, { cause });
        this.code = code;
        this.name = 'HistoryLineageError';
    }
}
const CHAIN_CORRUPTION_CODES = new Set([
    'artifact-revision-mismatch',
    'parent-mismatch',
    'parent-snapshot-missing',
    'invalid-generation-marker',
    'malformed-jsonl',
    'sequence-corruption',
    'unsafe-artifact',
]);
/**
 * The History mutation error a lineage failure surfaces as, keyed by the error
 * `code` so Host readers may raise the storage codes with their own classes.
 * Other errors pass through.
 */
export function historyMutationErrorOf(error) {
    if (error instanceof HistoryMutationError)
        return error;
    const code = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
    if (code === 'duplicate-external-user-id' || code === 'external-user-lineage-conflict') {
        return new HistoryMutationError('identity-conflict', 'Canonical history contains a duplicate external user identity', { cause: error });
    }
    if (CHAIN_CORRUPTION_CODES.has(code)) {
        return new HistoryMutationError('chain-corrupt', 'Canonical history chain is corrupt', {
            cause: error,
        });
    }
    return error;
}
/**
 * Builds a single-pass archive summary scanner: feed each decoded canonical record
 * via `push(record)` and immediately drop its message body; `finish()` yields the
 * exact semantic revision, leading record, envelope identities, and external-user
 * fingerprints required by `verifyHistoryLineage` and `indexHistoryLineage`.
 */
export function createHistoryArchiveScanner() {
    const hasher = createIncrementalHistoryHasher();
    let first;
    const records = [];
    const users = [];
    return {
        push(record) {
            if (first === undefined)
                first = record;
            hasher.push(record);
            records.push({ message_id: record.message_id, turn_id: record.turn_id });
            for (const occurrence of externalUsers([record])) {
                users.push(occurrence);
            }
        },
        finish() {
            return {
                revision: hasher.digest(),
                headRecords: first ? [first] : EMPTY_RECORDS,
                records,
                users,
            };
        },
    };
}
/**
 * Walks parent pointers from the active history. Each parent must be listed,
 * plain, reached once and match the revision its pointer stores; external user
 * identities must keep their payload from one generation to the next.
 */
export async function resolveHistoryLineage(source) {
    const walk = await walkHistoryLineage(source, (link) => link);
    const chain = walk.links.map((link, generation) => ({ ...link, generation }));
    validateExternalUserLineage([...chain.map(({ records }) => records), source.active].map((records, generation) => ({
        generation,
        users: externalUsers(records),
    })));
    return { activeGeneration: chain.length, chain, orphans: walk.orphans };
}
/**
 * Runs every check of `resolveHistoryLineage` with the same result and errors, but
 * drops each archive once its revision, parent pointer and external user identities
 * are read, so at most one archive is held at a time.
 */
export async function verifyHistoryLineage(source) {
    const verified = await scanVerifiedLineage(source, ({ entry, revision, users }) => ({
        entry,
        revision,
        users,
    }));
    return {
        activeGeneration: verified.links.length,
        chain: verified.links.map(({ entry, revision }, generation) => ({
            entry,
            generation,
            revision,
        })),
        orphans: verified.orphans,
    };
}
/**
 * Same streaming checks and O(1)-archive memory bound as `verifyHistoryLineage`,
 * additionally retaining each archive's envelope identities and leading summary id.
 */
export async function indexHistoryLineage(source) {
    const indexed = await indexVerifiedHistoryLineage(source);
    return {
        activeGeneration: indexed.activeGeneration,
        chain: indexed.chain.map(({ users: _users, ...link }) => link),
        orphans: indexed.orphans,
    };
}
export async function indexVerifiedHistoryLineage(source) {
    const verified = await scanVerifiedLineage(source, ({ entry, revision, headRecords, records, users }) => {
        const first = headRecords[0];
        const summaryId = first?.message.role === 'compactionSummary' ? first.message_id : undefined;
        return {
            entry,
            revision,
            ...(summaryId === undefined ? {} : { summaryId }),
            records,
            users,
        };
    });
    return {
        activeGeneration: verified.links.length,
        chain: verified.links.map((link, generation) => ({ ...link, generation })),
        orphans: verified.orphans,
    };
}
/**
 * Validates a staged active history and its already-verified ancestor chain
 * `0..generation - 1` with the exact lineage and external-user errors of
 * `resolveHistoryLineage`, without re-reading archive records.
 */
export function assertIndexedStagedLineage(codec, keptLinks, archives, plan) {
    assertSequentialArchives(keptLinks, archives, plan.generation);
    const entries = archives.map((archive) => codec.archiveEntry({ ...archive, records: EMPTY_RECORDS }));
    const claimed = codec.storedGeneration?.(plan.active);
    const pointer = codec.parentOf(plan.active, claimed, entries);
    verifyStagedParentLink(entries, archives, pointer, plan.generation);
    validateExternalUserLineage([
        ...keptLinks.map(({ users }, generation) => ({ generation, users })),
        { generation: plan.generation, users: externalUsers(plan.active) },
    ]);
}
function assertSequentialArchives(keptLinks, archives, generation) {
    if (archives.length !== generation ||
        keptLinks.length !== generation ||
        archives.some((archive, index) => archive.generation !== index)) {
        throw new Error('Staged canonical history generation is not reachable');
    }
}
function verifyStagedParentLink(entries, archives, pointer, generation) {
    if (generation === 0) {
        if (pointer !== undefined) {
            throw new Error('Staged canonical history generation is not reachable');
        }
        return;
    }
    if (!pointer)
        throw new Error('Staged canonical history generation is not reachable');
    const entry = parentEntry(entries, pointer);
    if (entry.regular === false)
        throw new HistoryLineageError('unsafe-artifact');
    if (entry !== entries[generation - 1]) {
        throw new Error('Staged canonical history generation is not reachable');
    }
    const expectedArchive = archives[generation - 1];
    if (!expectedArchive)
        throw new Error('Staged canonical history generation is not reachable');
    assertPointerMatchesArchive(pointer, expectedArchive);
}
function assertPointerMatchesArchive(pointer, archive) {
    if (pointer.generation !== undefined && pointer.generation !== archive.generation) {
        throw new HistoryLineageError('invalid-generation-marker');
    }
    if (pointer.revision !== undefined && pointer.revision !== archive.revision) {
        throw new HistoryLineageError('artifact-revision-mismatch');
    }
}
async function scanVerifiedLineage(source, keep) {
    const walk = source.scanArchive
        ? await walkScannedHistoryLineage(source, source.scanArchive, keep)
        : await walkHistoryLineage(source, ({ entry, revision, records }) => keep({
            entry,
            revision,
            headRecords: records[0] ? [records[0]] : EMPTY_RECORDS,
            records: records.map(({ message_id, turn_id }) => ({ message_id, turn_id })),
            users: [...externalUsers(records)],
        }));
    validateExternalUserLineage([
        ...walk.links.map(({ users }, generation) => ({ generation, users })),
        { generation: walk.links.length, users: externalUsers(source.active) },
    ]);
    return walk;
}
async function walkScannedHistoryLineage(source, scanArchive, keep) {
    const entries = await source.listArchives();
    const claimed = source.codec.storedGeneration?.(source.active);
    let pointer = source.codec.parentOf(source.active, claimed, entries);
    const reached = new Set();
    const links = [];
    while (pointer) {
        const entry = parentEntry(entries, pointer);
        if (entry.regular === false)
            throw new HistoryLineageError('unsafe-artifact');
        if (reached.has(entry))
            throw new HistoryLineageError('invalid-generation-marker');
        reached.add(entry);
        let scanned = await scanArchive(entry);
        if (pointer.revision !== undefined && scanned.revision !== pointer.revision) {
            throw new HistoryLineageError('artifact-revision-mismatch');
        }
        links.unshift(keep({ entry, ...scanned }));
        pointer = source.codec.parentOf(scanned.headRecords, pointer.generation, entries);
        scanned = undefined;
    }
    return { links, orphans: entries.filter((entry) => !reached.has(entry)) };
}
/** Reachable parents oldest first, each reduced by `keep` before the next one is read. */
async function walkHistoryLineage(source, keep) {
    const entries = await source.listArchives();
    const claimed = source.codec.storedGeneration?.(source.active);
    let pointer = source.codec.parentOf(source.active, claimed, entries);
    const reached = new Set();
    const links = [];
    while (pointer) {
        let link = await readReachableParent(source, entries, pointer, reached);
        links.unshift(keep(link));
        pointer = source.codec.parentOf(link.records, pointer.generation, entries);
        link = undefined;
    }
    return { links, orphans: entries.filter((entry) => !reached.has(entry)) };
}
async function readReachableParent(source, entries, pointer, reached) {
    const entry = parentEntry(entries, pointer);
    if (entry.regular === false)
        throw new HistoryLineageError('unsafe-artifact');
    if (reached.has(entry))
        throw new HistoryLineageError('invalid-generation-marker');
    reached.add(entry);
    const records = await source.readArchive(entry);
    const revision = source.verifiedRevision?.(entry) ?? semanticHistoryRevision(records);
    if (pointer.revision !== undefined && revision !== pointer.revision) {
        throw new HistoryLineageError('artifact-revision-mismatch');
    }
    return { entry, records, revision };
}
/** The first listed archive a parent pointer names; a missing parent fails closed. */
function parentEntry(entries, pointer) {
    const entry = entries.find((candidate) => pointerNames(pointer, candidate));
    if (!entry)
        throw new HistoryLineageError('parent-snapshot-missing');
    return entry;
}
/** True when `pointer` names `entry`: the same id, and the same generation where both store one. */
export function pointerNames(pointer, entry) {
    return (entry.compactionId === pointer.compactionId &&
        (pointer.generation === undefined ||
            entry.generation === undefined ||
            entry.generation === pointer.generation));
}
/**
 * A user message keeps its `msg-user-v1-` identity across compaction generations.
 * Every occurrence must be a user message, and a repeated occurrence must carry the
 * same payload in the next generation; otherwise the reachable chain is corrupt.
 */
function validateExternalUserLineage(artifacts) {
    const lineage = new Map();
    for (const artifact of artifacts) {
        for (const { messageId, fingerprint } of artifact.users) {
            if (fingerprint === undefined) {
                throw new HistoryLineageError('external-user-lineage-conflict');
            }
            const previous = lineage.get(messageId);
            if (previous &&
                (previous.fingerprint !== fingerprint ||
                    previous.lastGeneration + 1 !== artifact.generation)) {
                throw new HistoryLineageError('external-user-lineage-conflict');
            }
            lineage.set(messageId, { fingerprint, lastGeneration: artifact.generation });
        }
    }
}
/** External user identities of `records` in order, fingerprinted lazily as the check reaches them. */
function* externalUsers(records) {
    for (const record of records) {
        if (!EXTERNAL_USER_ID.test(record.message_id))
            continue;
        yield record.message.role === 'user'
            ? {
                messageId: record.message_id,
                fingerprint: semanticHistoryRevision([withoutHistoryArtifact(record)]),
            }
            : { messageId: record.message_id };
    }
}
/**
 * Locates an anchor for share continuation: the active history first, then the
 * archives oldest first. A duplicate identity in a searched artifact fails closed.
 */
export function locateHistoryMessage(source, messageId) {
    const artifacts = [
        { generation: source.activeGeneration, records: source.active, archived: false },
        ...[...source.snapshots]
            .sort((left, right) => left.generation - right.generation)
            .map(({ generation, records }) => ({ generation, records, archived: true })),
    ];
    for (const artifact of artifacts) {
        const index = uniqueIndex(artifact.records, messageId);
        const record = artifact.records[index];
        if (record) {
            return { generation: artifact.generation, index, record, archived: artifact.archived };
        }
    }
    return boundaryNotFound(messageId);
}
/** Same lookup and duplicate-id check as `locateHistoryMessage` over indexed archives. */
export function locateIndexedHistoryMessage(source, messageId) {
    const artifacts = [
        { generation: source.activeGeneration, records: source.active, archived: false },
        ...[...source.snapshots]
            .sort((left, right) => left.generation - right.generation)
            .map(({ generation, records }) => ({ generation, records, archived: true })),
    ];
    for (const artifact of artifacts) {
        const index = uniqueIndex(artifact.records, messageId);
        if (index >= 0) {
            return { generation: artifact.generation, index, archived: artifact.archived };
        }
    }
    return boundaryNotFound(messageId);
}
function uniqueIndex(records, messageId) {
    const identities = new Set();
    let found = -1;
    records.forEach((record, index) => {
        if (identities.has(record.message_id)) {
            throw new HistoryMutationError('identity-conflict', `duplicate message id ${record.message_id}`);
        }
        identities.add(record.message_id);
        if (record.message_id === messageId)
            found = index;
    });
    return found;
}
//# sourceMappingURL=history-lineage.js.map