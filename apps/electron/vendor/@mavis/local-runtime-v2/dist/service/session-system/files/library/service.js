import { settleInBackground } from '../../../../infra/async/settle.js';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { markBunnyFirstUse } from '../../../../infra/db/bunny-store.js';
import { bunnyAssignmentTasks, bunnySpaces, bunnySpaceSessions, } from '../../../../infra/db/schema/bunny-store.js';
import { findArtifactCatalogRow, spaceArtifactCounts, spaceSourceSessions, } from '../repo/artifact-catalog.js';
import { readBunnyAssignedSessionIds } from '../../assignment-tasks/repo/assigned-by-bunny.js';
import { parseArtifactId } from './paths.js';
import { createImportedArtifacts, executeImportSpaceFile } from './imports.js';
import { ArtifactCatalogError } from './errors.js';
import { checkTidiedSpaceContext, currentSpaceContext, extractChangedByokPanelBriefFields, mergeRefreshedSpaceContextSummary, nextSpaceContextSummary, readSpaceContext, syncSpaceContextGoal, writeSpaceContext, writeTidiedSpaceContext, } from './space-context.js';
import { LEGACY_DEFAULT_SPACE_ID, SPACE_ARTIFACTS_DIR, resolveSpaceDirectory, spaceDirectoryName, spaceStagingDirectory, spacesRoot, } from './space-directory.js';
import { readSpaceMeta, spaceMetaMatches, spaceMetaOf, writeSpaceMeta, writeSpaceMetaIn, } from './space-meta.js';
import { executeReconcileSpaceMirrors } from './reconcile.js';
import { appendSpaceLedger, deleteSpaceBriefDigestedSeq, listSpaceLedgerPage, readSpaceBriefDigestedSeq, recentSpaceLedger, recordSpaceTaskHistoryEvents, shouldTriggerSpaceBriefRefresh, spaceLedgerAfterSeq, trackTemporaryIds, writeSpaceBriefDigestedSeq, } from './atomic-ops/space-ledger.js';
import { codedCatalogError, executeMoveSpaceTasks, readOpenDispatchedTaskIdsInSpace, runLockedLinkOrdinarySession, runLockedUnlinkOrdinarySession, writeUnderFreeName, } from './atomic-ops/task-relocation.js';
import { executeMergeSpaces, } from './atomic-ops/merge-and-split.js';
import { executeSplitSpace } from './atomic-ops/split-space.js';
import { KeyedOperationQueue } from '../../../../infra/util/keyed-operation-queue.js';
import { WriteReviewBlockedError, } from '../../../write-review/index.js';
import { logger } from '../../../../infra/logging/logger.js';
import { spaceChanges } from './validation.js';
const META_WRITE_FAILED = 'Space meta.json mirror write failed; startup reconciliation will repair it';
const CONTEXT_SYNC_FAILED = 'Space context.md goal sync failed';
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
export class ArtifactLibraryService {
    db;
    bunny;
    dataDir;
    options;
    spaceWrites = new KeyedOperationQueue();
    softDeletingSpaces = new Set();
    retiringSpaces = new Set();
    stagingSpaces = new Set();
    knownLinkedSessions = new Set();
    linkedSessionsLoaded = false;
    runtimeHooks = {};
    constructor(db, bunny, dataDir, options) {
        this.db = db;
        this.bunny = bunny;
        this.dataDir = dataDir;
        this.options = options;
        this.reloadLinkedSessions();
    }
    storeEmpty() {
        return this.options.storeHasData?.() === false;
    }
    nowMs() {
        return this.options.nowMs ? this.options.nowMs() : Date.now();
    }
    bindRuntimeHooks(hooks) {
        this.runtimeHooks = { ...this.runtimeHooks, ...hooks };
        if (!this.linkedSessionsLoaded)
            this.reloadLinkedSessions();
    }
    /**
     * Reloads the in-memory session-link membership set so ordinary unlinked conversations never
     * query `bunny.sqlite` or rebuild session file indexes on every turn.
     */
    reloadLinkedSessions() {
        if (this.storeEmpty()) {
            this.knownLinkedSessions = new Set();
            this.linkedSessionsLoaded = true;
            return;
        }
        try {
            this.knownLinkedSessions = new Set(this.bunny
                .select({ sessionId: bunnySpaceSessions.sessionId })
                .from(bunnySpaceSessions)
                .all()
                .map((row) => row.sessionId));
            this.linkedSessionsLoaded = true;
        }
        catch {
            /* keep previous index when store is unavailable */
        }
    }
    hasKnownLinkedSession(sessionId) {
        if (this.storeEmpty())
            return false;
        return this.knownLinkedSessions.has(sessionId);
    }
    get rootAgents() {
        return this.options.rootAgents;
    }
    get writeReview() {
        return this.options.writeReview;
    }
    directory(id) {
        return resolveSpaceDirectory(this.dataDir, id);
    }
    spacesRoot() {
        return spacesRoot(this.dataDir);
    }
    isHiddenSpace(id) {
        return this.softDeletingSpaces.has(id) || this.stagingSpaces.has(id);
    }
    activeSpaceIds() {
        if (this.storeEmpty())
            return new Set();
        return new Set(this.bunny
            .select({ id: bunnySpaces.id })
            .from(bunnySpaces)
            .where(isNull(bunnySpaces.deletedAtMs))
            .all()
            .map((row) => row.id)
            .filter((id) => !this.isHiddenSpace(id)));
    }
    deletedSpaceIds() {
        if (this.storeEmpty())
            return new Set();
        const ids = new Set(this.bunny
            .select({ id: bunnySpaces.id })
            .from(bunnySpaces)
            .where(isNotNull(bunnySpaces.deletedAtMs))
            .all()
            .map((row) => row.id));
        for (const deletingId of this.softDeletingSpaces)
            ids.add(deletingId);
        return ids;
    }
    isActiveSpace(spaceId) {
        if (this.storeEmpty() || this.isHiddenSpace(spaceId))
            return false;
        return Boolean(this.bunny
            .select({ id: bunnySpaces.id })
            .from(bunnySpaces)
            .where(and(eq(bunnySpaces.id, spaceId), isNull(bunnySpaces.deletedAtMs)))
            .get());
    }
    /** True when the space is active and not retiring inside an in-flight merge or deleteSource split. */
    isSpaceAcceptingTasks(spaceId) {
        if (this.retiringSpaces.has(spaceId))
            return false;
        return this.isActiveSpace(spaceId);
    }
    /** Dispatched task session IDs belonging to soft-deleted spaces. */
    deletedAssignedSessionIds(preloadedDeleted) {
        if (this.storeEmpty())
            return [];
        const deleted = preloadedDeleted ?? this.deletedSpaceIds();
        if (deleted.size === 0)
            return [];
        const assignedSet = new Set(this.bunnyAssignedSessionIds());
        if (assignedSet.size === 0)
            return [];
        return this.bunny
            .select({ sessionId: bunnySpaceSessions.sessionId, spaceId: bunnySpaceSessions.spaceId })
            .from(bunnySpaceSessions)
            .all()
            .filter((row) => deleted.has(row.spaceId) && assignedSet.has(row.sessionId))
            .map((row) => row.sessionId);
    }
    rawSessionSpace(sessionId) {
        if (this.storeEmpty())
            return undefined;
        return this.bunny
            .select({ spaceId: bunnySpaceSessions.spaceId })
            .from(bunnySpaceSessions)
            .where(eq(bunnySpaceSessions.sessionId, sessionId))
            .get()?.spaceId;
    }
    isDeletedAssignedSession(sessionId) {
        if (this.storeEmpty())
            return false;
        const spaceId = this.rawSessionSpace(sessionId);
        if (!spaceId || this.isActiveSpace(spaceId))
            return false;
        return Boolean(this.bunny
            .select({ taskId: bunnyAssignmentTasks.taskId })
            .from(bunnyAssignmentTasks)
            .where(eq(bunnyAssignmentTasks.sessionId, sessionId))
            .get());
    }
    sessionSpace(sessionId) {
        if (this.storeEmpty())
            return undefined;
        const spaceId = this.rawSessionSpace(sessionId);
        return spaceId && this.isActiveSpace(spaceId) ? spaceId : undefined;
    }
    /** Active session -> space links (soft-deleted spaces excluded). */
    spaceLinks() {
        if (this.storeEmpty())
            return new Map();
        const active = this.activeSpaceIds();
        if (active.size === 0)
            return new Map();
        return new Map(this.bunny
            .select({ sessionId: bunnySpaceSessions.sessionId, spaceId: bunnySpaceSessions.spaceId })
            .from(bunnySpaceSessions)
            .all()
            .filter((row) => active.has(row.spaceId))
            .map((row) => [row.sessionId, row.spaceId]));
    }
    bunnyAssignedSessionIds() {
        if (this.storeEmpty())
            return [];
        return readBunnyAssignedSessionIds(this.bunny);
    }
    catalogVisibility() {
        if (this.storeEmpty())
            return { assigned: [], rootAgents: this.rootAgents };
        const deletedAssigned = this.deletedAssignedSessionIds();
        const deletedSet = new Set(deletedAssigned);
        return {
            assigned: this.bunnyAssignedSessionIds().filter((id) => !deletedSet.has(id)),
            rootAgents: this.rootAgents,
            ...(deletedAssigned.length > 0 ? { excludedSessions: deletedAssigned } : {}),
        };
    }
    catalogFacts() {
        if (this.storeEmpty()) {
            return {
                links: new Map(),
                imports: { page: () => [], find: () => undefined, countsBySpace: () => [] },
                assigned: [],
                rootAgents: this.rootAgents,
            };
        }
        const active = this.activeSpaceIds();
        const legacyDefault = active.has(LEGACY_DEFAULT_SPACE_ID) ? LEGACY_DEFAULT_SPACE_ID : undefined;
        return {
            links: this.spaceLinks(),
            imports: createImportedArtifacts(this.bunny, active),
            ...(legacyDefault ? { rootSpaceId: legacyDefault } : {}),
            ...this.catalogVisibility(),
        };
    }
    summary() {
        if (this.storeEmpty())
            return { spaces: [] };
        const counts = new Map(spaceArtifactCounts(this.db, this.catalogFacts()).map((row) => [row.spaceId, row.count]));
        const spaces = this.bunny
            .select()
            .from(bunnySpaces)
            .where(isNull(bunnySpaces.deletedAtMs))
            .orderBy(desc(bunnySpaces.createdAtMs), bunnySpaces.id)
            .all()
            .filter((space) => !this.isHiddenSpace(space.id))
            .map((space) => ({
            ...space,
            count: counts.get(space.id) ?? 0,
        }));
        return { spaces };
    }
    recordSpaceEvent(input, options = {}) {
        if (!options.tx && options.touchSpace) {
            const result = this.bunny.transaction((tx) => {
                const appended = appendSpaceLedger(tx, input);
                if (appended.inserted && !options.spaceDeleted) {
                    this.touchSpaceRow(tx, input.spaceId, appended.entry.createdAtMs);
                }
                return appended;
            });
            if (result.inserted) {
                if (!options.spaceDeleted)
                    settleInBackground(this.mirror(input.spaceId));
                this.emitSpaceChanged(result.entry, options.spaceDeleted === true, options.sourceContextSnapshots);
            }
            return result;
        }
        const targetDb = options.tx ?? this.bunny;
        const result = appendSpaceLedger(targetDb, input);
        if (result.inserted && !options.tx) {
            this.emitSpaceChanged(result.entry, options.spaceDeleted === true, options.sourceContextSnapshots);
        }
        return result;
    }
    emitSpaceChanged(entry, spaceDeleted, sourceContextSnapshots) {
        const effectivelyDeleted = spaceDeleted ||
            this.softDeletingSpaces.has(entry.spaceId) ||
            !this.isActiveSpace(entry.spaceId);
        try {
            this.runtimeHooks.onSpaceChanged?.({
                entry,
                triggerBriefRefresh: shouldTriggerSpaceBriefRefresh(entry.action, effectivelyDeleted),
                ...(sourceContextSnapshots?.length ? { sourceContextSnapshots } : {}),
            });
        }
        catch (error) {
            logger.warn({ spaceId: entry.spaceId, action: entry.action, error: errorMessage(error) }, 'Space change observer failed after ledger commit');
        }
    }
    readLedger(input) {
        this.requireSpace(input.spaceId);
        return listSpaceLedgerPage(this.bunny, input);
    }
    recentLedger(spaceId, limit = 10) {
        this.requireSpace(spaceId);
        return recentSpaceLedger(this.bunny, spaceId, limit);
    }
    ledgerAfterSeq(spaceId, afterSeq) {
        return spaceLedgerAfterSeq(this.bunny, spaceId, afterSeq);
    }
    readBriefDigestedSeq(spaceId) {
        if (this.storeEmpty())
            return undefined;
        return readSpaceBriefDigestedSeq(this.bunny, spaceId);
    }
    writeBriefDigestedSeq(spaceId, seq) {
        writeSpaceBriefDigestedSeq(this.bunny, spaceId, seq);
    }
    deleteBriefDigestedSeq(spaceId) {
        if (this.storeEmpty())
            return;
        deleteSpaceBriefDigestedSeq(this.bunny, spaceId);
    }
    /**
     * Synchronously records dispatched-task lifecycle actions into the owning space's ledger inside
     * the same Bunny-store transaction that committed the task history.
     */
    recordTaskHistoryEvents(tx, events) {
        const insertedEntries = recordSpaceTaskHistoryEvents(tx, this.rootAgents, events);
        if (insertedEntries.length > 0) {
            queueMicrotask(() => {
                for (const entry of insertedEntries) {
                    this.emitSpaceChanged(entry, this.softDeletingSpaces.has(entry.spaceId));
                }
            });
        }
    }
    async saveSpace(input, callOptions = {}) {
        const id = input.id ?? randomUUID();
        await this.reviewSpaceText(this.spaceValues(input, callOptions.ignoreSpaceIds));
        const commit = async () => this.saveSpaceNow(id, input, callOptions);
        return callOptions.lockAlreadyHeld ? commit() : this.spaceWrites.run(id, commit);
    }
    spaceValues(input, ignoreSpaceIds) {
        const current = input.id ? this.requireSpace(input.id) : undefined;
        const values = spaceChanges(input, current);
        const existing = this.bunny
            .select()
            .from(bunnySpaces)
            .where(isNull(bunnySpaces.deletedAtMs))
            .all()
            .find((space) => space.id !== current?.id && !ignoreSpaceIds?.has(space.id) && space.name === values.name);
        if (existing)
            throw Object.assign(new ArtifactCatalogError(`Workline already exists: ${existing.id}`, 409, 'WORKLINE_ALREADY_EXISTS'), { worklineId: existing.id });
        return { current, values };
    }
    async reviewSpaceText({ current, values }) {
        const review = this.options.itemReview;
        if (!review)
            return;
        const en = isBunnyEnglishLocale();
        const checks = [];
        if (values.name !== current?.name)
            checks.push(review.name.assertWritable(values.name, en ? 'Item name' : '事项名称'));
        if (values.objective !== (current?.objective ?? ''))
            checks.push(review.goal.assertWritable(values.objective, en ? 'Item goal' : '事项目标'));
        const refused = (await Promise.allSettled(checks)).find((result) => result.status === 'rejected');
        if (refused)
            throw refused.reason;
    }
    buildSpaceUpsertPayload(current, values) {
        if (!current)
            return { name: values.name, goal: values.objective, projects: values.projects };
        return {
            ...(current.name !== values.name ? { previousName: current.name, name: values.name } : {}),
            ...(current.objective !== values.objective
                ? { previousGoal: current.objective, goal: values.objective }
                : {}),
            ...(JSON.stringify(current.projects) !== JSON.stringify(values.projects)
                ? { projects: values.projects }
                : {}),
        };
    }
    async saveSpaceNow(id, input, callOptions = {}) {
        const { current, values } = this.spaceValues(input, callOptions.ignoreSpaceIds);
        const now = this.nowMs();
        const actor = callOptions.actor ?? 'user';
        let ledgerEntry;
        const upsert = () => this.bunny.transaction((tx) => {
            this.bunny
                .insert(bunnySpaces)
                .values({ id, ...values, createdAtMs: now, updatedAtMs: now })
                .onConflictDoUpdate({ target: bunnySpaces.id, set: { ...values, updatedAtMs: now } })
                .run();
            if (!callOptions.suppressLedger) {
                ledgerEntry = appendSpaceLedger(tx, {
                    spaceId: id,
                    action: current ? 'space.updated' : 'space.created',
                    actor,
                    payload: this.buildSpaceUpsertPayload(current, values),
                    createdAtMs: now,
                }).entry;
            }
            callOptions.afterUpsertInTx?.(tx, now);
        });
        if (current) {
            upsert();
            await this.mirror(id);
            if (current.objective !== values.objective)
                await this.syncContextGoal(id, values.objective, { create: false });
        }
        else {
            await this.createSpaceDirectory({ id, ...values, createdAtMs: now, updatedAtMs: now, deletedAtMs: null }, () => {
                upsert();
                markBunnyFirstUse(this.bunny, 'space', now);
            });
        }
        if (ledgerEntry)
            this.emitSpaceChanged(ledgerEntry, false);
        const saved = this.summary().spaces.find((space) => space.id === id);
        if (!saved)
            throw new Error(`Saved space missing from summary: ${id}`);
        return { space: saved };
    }
    /** Only updates `deletedAtMs` and `updatedAtMs`; never modifies item `name` or `objective`. */
    softDeleteSpaceRow(tx, id, nowMs) {
        tx.update(bunnySpaces)
            .set({ deletedAtMs: nowMs, updatedAtMs: nowMs })
            .where(eq(bunnySpaces.id, id))
            .run();
    }
    /** Monotonically advances `updatedAtMs` on an active space; never rewinds it or modifies item text. */
    touchSpaceRow(tx, id, nowMs) {
        tx.update(bunnySpaces)
            .set({ updatedAtMs: sql `MAX(${bunnySpaces.updatedAtMs}, ${nowMs})` })
            .where(and(eq(bunnySpaces.id, id), isNull(bunnySpaces.deletedAtMs)))
            .run();
    }
    async createSpaceDirectory(space, commit) {
        const staging = spaceStagingDirectory(this.dataDir, space.id);
        await rm(staging, { recursive: true, force: true });
        try {
            await mkdir(path.join(staging, SPACE_ARTIFACTS_DIR), { recursive: true });
            await this.stageSpaceFiles(staging, space);
            commit();
        }
        catch (error) {
            await rm(staging, { recursive: true, force: true });
            throw error;
        }
        const target = path.join(this.spacesRoot(), spaceDirectoryName(space.id, space.name));
        try {
            await rename(staging, target);
        }
        catch (error) {
            logger.error({ spaceId: space.id, staging, target, error: errorMessage(error) }, 'Space directory could not be moved into place; startup reconciliation will build it');
        }
    }
    async stageSpaceFiles(staging, space) {
        try {
            await writeSpaceMetaIn(staging, space, { nowMs: Date.now() });
        }
        catch (error) {
            logger.warn({ spaceId: space.id, error: errorMessage(error) }, META_WRITE_FAILED);
        }
        try {
            await syncSpaceContextGoal(staging, space.objective, { create: true });
        }
        catch (error) {
            logger.warn({ spaceId: space.id, error: errorMessage(error) }, CONTEXT_SYNC_FAILED);
        }
    }
    readContext(id) {
        const space = this.requireSpace(id);
        const directory = this.directory(id);
        return { goal: space.objective, ...readSpaceContext(directory), directory };
    }
    async writeContext(input) {
        this.requireSpace(input.id);
        const current = currentSpaceContext(this.directory(input.id), input);
        const nextSummary = nextSpaceContextSummary(current.summary, input);
        await this.reviewContext(input, {
            previousSummary: current.summary,
            nextSummary,
            callerSessionId: input.callerSessionId,
        });
        input.signal?.throwIfAborted();
        const result = await this.spaceWrites.run(input.id, async () => {
            const space = this.requireSpace(input.id);
            const directory = this.directory(input.id);
            const written = await writeSpaceContext(directory, {
                goal: space.objective,
                revision: input.revision,
                ...(input.sections ? { sections: input.sections } : { summary: input.summary }),
            });
            return { ...written, goal: space.objective, directory };
        });
        const now = this.nowMs();
        if (input.callerSessionId) {
            this.runtimeHooks.onBunnyContextWritten?.(input.id, now);
        }
        else if (result.changed) {
            this.recordSpaceEvent({
                spaceId: input.id,
                action: 'context.user_edited',
                actor: 'user',
                payload: { revision: result.revision },
                createdAtMs: now,
            });
        }
        return result;
    }
    /**
     * Background silent brief refresher write path: preserves `约定 / 已定事项 / 待定问题` on regular
     * changes, passes `reviewContext`, and commits under optimistic `revision` locking without
     * emitting a self-triggering change event.
     */
    async refreshContext(input) {
        this.requireSpace(input.id);
        const current = currentSpaceContext(this.directory(input.id), {
            revision: input.revision,
            summary: input.summary,
        });
        const mergedSummary = mergeRefreshedSpaceContextSummary(current.summary, input.summary, {
            preserveLockedDecisions: input.preserveLockedDecisions,
        });
        await this.reviewContext({ summary: mergedSummary }, { previousSummary: current.summary, nextSummary: mergedSummary, allowRootByokFallback: true });
        input.signal?.throwIfAborted();
        return this.spaceWrites.run(input.id, async () => {
            const space = this.requireSpace(input.id);
            const directory = this.directory(input.id);
            const written = await writeSpaceContext(directory, {
                goal: space.objective,
                revision: input.revision,
                summary: mergedSummary,
            });
            return { ...written, goal: space.objective, directory, space };
        });
    }
    async isByokCaller(callerSessionId) {
        try {
            if (callerSessionId !== undefined) {
                return (await this.options.isByokSession?.(callerSessionId)) === true;
            }
            return (await this.options.isByokSession?.(undefined, { allowRootFallback: true })) === true;
        }
        catch {
            return false;
        }
    }
    async reviewContext(input, opts) {
        const gate = this.writeReview;
        if (!gate)
            return;
        const checkByok = opts.callerSessionId !== undefined || opts.allowRootByokFallback === true;
        if (checkByok && (await this.isByokCaller(opts.callerSessionId))) {
            const visible = extractChangedByokPanelBriefFields(opts.previousSummary, opts.nextSummary);
            if (visible.length > 0)
                await gate.assertAllWritable(visible);
            return;
        }
        const en = isBunnyEnglishLocale();
        const fields = input.sections
            ? input.sections.flatMap((section, k) => [
                [
                    section.heading,
                    en ? `context.md section ${k + 1} (heading)` : `context.md 第 ${k + 1} 段（标题）`,
                ],
                [
                    section.content,
                    en ? `context.md section ${k + 1} (body)` : `context.md 第 ${k + 1} 段（正文）`,
                ],
            ])
            : [[input.summary, en ? 'Space context.md brief' : '空间 context.md 简报']];
        await gate.assertAllWritable(fields.map(([text, label]) => ({ text, label })));
    }
    async tidyContext(input) {
        this.requireSpace(input.id);
        const current = currentSpaceContext(this.directory(input.id), input);
        checkTidiedSpaceContext(current.summary, input.summary);
        await this.reviewTidied(input, current.summary);
        return this.spaceWrites.run(input.id, async () => {
            const space = this.requireSpace(input.id);
            const directory = this.directory(input.id);
            const written = await writeTidiedSpaceContext(directory, {
                goal: space.objective,
                revision: input.revision,
                summary: input.summary,
                nowMs: input.nowMs,
            });
            return { ...written, goal: space.objective, directory };
        });
    }
    async reviewTidied(input, previousSummary) {
        const gate = this.writeReview;
        if (!gate)
            return;
        const byok = await this.isByokCaller();
        try {
            if (byok) {
                const visible = extractChangedByokPanelBriefFields(previousSummary, input.summary);
                if (visible.length > 0)
                    await gate.assertAllWritable(visible);
                return;
            }
            await gate.assertWritable(input.summary, isBunnyEnglishLocale() ? 'Space context.md tidied draft' : '空间 context.md 整理稿');
        }
        catch (error) {
            if (error instanceof WriteReviewBlockedError)
                logger.warn({ spaceId: input.id, length: input.summary.length }, 'bunny.space_tidy.review_blocked');
            throw error;
        }
    }
    async syncContextGoal(id, goal, options) {
        try {
            await syncSpaceContextGoal(this.directory(id), goal, options);
        }
        catch (error) {
            logger.warn({ spaceId: id, error: errorMessage(error) }, CONTEXT_SYNC_FAILED);
        }
    }
    getSpace(id) {
        this.requireSpace(id);
        const space = this.summary().spaces.find((item) => item.id === id);
        if (!space)
            throw codedCatalogError('Space not found', 404, 'SPACE_NOT_FOUND', { spaceId: id });
        const linked = this.bunny
            .select({ sessionId: bunnySpaceSessions.sessionId })
            .from(bunnySpaceSessions)
            .where(eq(bunnySpaceSessions.spaceId, id))
            .all()
            .map((row) => row.sessionId);
        return {
            space,
            sessions: spaceSourceSessions(this.db, id, { ...this.catalogFacts(), linked }),
        };
    }
    async linkSession(input) {
        return runLockedLinkOrdinarySession({
            spaceWrites: this.spaceWrites,
            rawSessionSpace: (sid) => this.rawSessionSpace(sid),
            requireSpace: (sid) => {
                this.requireSpace(sid);
            },
            onLinked: (sid) => {
                this.knownLinkedSessions.add(sid);
            },
            touchSpaceRow: (tx, spaceId, atMs) => this.touchSpaceRow(tx, spaceId, atMs),
            mirrorSpaces: async (spaceIds) => {
                for (const sid of spaceIds)
                    await this.mirror(sid);
            },
            db: this.db,
            bunnyDb: this.bunny,
            rootAgents: this.rootAgents,
            isActiveSpace: (spaceId) => this.isActiveSpace(spaceId),
            emitChanged: (entry) => this.emitSpaceChanged(entry, false),
            nowMs: () => this.nowMs(),
            spaceId: input.id,
            sessionId: input.sessionId,
            actor: input.actor ?? 'user',
        });
    }
    async unlinkSession(input) {
        return runLockedUnlinkOrdinarySession({
            spaceWrites: this.spaceWrites,
            rawSessionSpace: (sid) => this.rawSessionSpace(sid),
            requireSpace: (sid) => {
                this.requireSpace(sid);
            },
            onUnlinked: (sid) => {
                this.knownLinkedSessions.delete(sid);
            },
            touchSpaceRow: (tx, spaceId, atMs) => this.touchSpaceRow(tx, spaceId, atMs),
            mirrorSpaces: async (spaceIds) => {
                for (const sid of spaceIds)
                    await this.mirror(sid);
            },
            db: this.db,
            bunnyDb: this.bunny,
            isActiveSpace: (spaceId) => this.isActiveSpace(spaceId),
            emitChanged: (entry) => this.emitSpaceChanged(entry, false),
            nowMs: () => this.nowMs(),
            sessionId: input.sessionId,
            expectedSpaceId: input.spaceId,
            actor: input.actor,
        });
    }
    async moveTasks(input) {
        const targetTrimmed = input.targetSpaceId.trim();
        const lockKeys = new Set(targetTrimmed ? [targetTrimmed] : []);
        for (const rawSid of input.sessionIds) {
            const trimmedSid = typeof rawSid === 'string' ? rawSid.trim() : '';
            if (!trimmedSid)
                continue;
            const sourceSpaceId = this.rawSessionSpace(trimmedSid);
            if (sourceSpaceId)
                lockKeys.add(sourceSpaceId);
        }
        return this.spaceWrites.runMany(lockKeys, async () => {
            this.requireSpace(targetTrimmed);
            return executeMoveSpaceTasks({
                db: this.db,
                bunnyDb: this.bunny,
                dataDir: this.dataDir,
                activeSpaceIds: this.activeSpaceIds(),
                isSessionTurnActive: this.runtimeHooks.isSessionTurnActive,
                ensureSessionFilesReady: this.runtimeHooks.ensureSessionFilesReady,
                onTasksMoved: this.runtimeHooks.onTasksMoved,
                touchSpaceRow: (tx, spaceId, atMs) => this.touchSpaceRow(tx, spaceId, atMs),
                mirrorSpaces: async (spaceIds) => {
                    for (const sid of spaceIds)
                        await this.mirror(sid);
                },
                emitChanged: (entry) => this.emitSpaceChanged(entry, false),
                nowMs: this.nowMs(),
                targetSpaceId: targetTrimmed,
                sessionIds: input.sessionIds,
                actor: input.actor,
            });
        });
    }
    atomicMutationPort(lockedSpaceIds) {
        return {
            db: this.db,
            bunnyDb: this.bunny,
            dataDir: this.dataDir,
            rootAgents: this.rootAgents,
            nowMs: this.nowMs(),
            activeSpaceIds: this.activeSpaceIds(),
            assignedSessionIds: new Set(this.bunnyAssignedSessionIds()),
            isSessionTurnActive: this.runtimeHooks.isSessionTurnActive,
            ensureSessionFilesReady: this.runtimeHooks.ensureSessionFilesReady,
            onTasksMoved: this.runtimeHooks.onTasksMoved,
            rewriteCronSpaceMarkers: this.runtimeHooks.rewriteCronSpaceMarkers,
            restoreCronSpaceMarkers: this.runtimeHooks.restoreCronSpaceMarkers,
            onSpaceSoftDeleted: this.runtimeHooks.onSpaceSoftDeleted,
            markRetiringSpaces: (ids) => trackTemporaryIds(this.retiringSpaces, ids),
            markStagingSpaces: (ids) => trackTemporaryIds(this.stagingSpaces, ids),
            writeUnderFreeName,
            requireSpace: (spaceId) => this.requireSpace(spaceId),
            directoryOf: (spaceId) => this.directory(spaceId),
            readContextSummary: (spaceId) => this.readContext(spaceId).summary,
            summarySpaceOf: (spaceId) => this.summary().spaces.find((s) => s.id === spaceId),
            validateAndReviewSpace: async (input, ignoreSpaceIds) => this.reviewSpaceText(this.spaceValues(input, ignoreSpaceIds)),
            saveSpaceInternal: (input, options) => this.saveSpace(input, {
                actor: options.actor,
                suppressLedger: true,
                ignoreSpaceIds: options.ignoreSpaceIds,
                lockAlreadyHeld: options.lockAlreadyHeld === true && Boolean(input.id && lockedSpaceIds?.has(input.id)),
                afterUpsertInTx: options.afterUpsertInTx,
            }),
            softDeleteSpaceRow: (tx, spaceId, nowMs) => this.softDeleteSpaceRow(tx, spaceId, nowMs),
            mirrorDeleted: async (spaceId) => {
                await this.mirror(spaceId, 'deleted');
            },
            emitSpaceChanged: (entry, spaceDeleted, sourceSnapshots) => this.emitSpaceChanged(entry, spaceDeleted, sourceSnapshots),
        };
    }
    async mergeSpaces(input) {
        const lockKeys = new Set();
        const targetTrimmed = input.targetSpaceId.trim();
        if (targetTrimmed)
            lockKeys.add(targetTrimmed);
        for (const rawId of input.sourceSpaceIds) {
            const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
            if (trimmed)
                lockKeys.add(trimmed);
        }
        return this.spaceWrites.runMany(lockKeys, async () => executeMergeSpaces(this.atomicMutationPort(lockKeys), input));
    }
    async splitSpace(input) {
        const sourceTrimmed = input.sourceSpaceId.trim();
        const lockKeys = new Set(sourceTrimmed ? [sourceTrimmed] : []);
        return this.spaceWrites.runMany(lockKeys, async () => executeSplitSpace(this.atomicMutationPort(lockKeys), input));
    }
    openDispatchedTaskIdsInSpace(spaceId) {
        return this.storeEmpty() ? [] : readOpenDispatchedTaskIdsInSpace(this.bunny, spaceId);
    }
    async deleteSpace(id, options = {}) {
        this.requireSpace(id);
        const actor = options.actor ?? 'user';
        return this.spaceWrites.run(id, async () => {
            this.requireStoredActiveSpace(id);
            this.softDeletingSpaces.add(id);
            const cancelledSet = new Set();
            const drainOpenTasks = async () => {
                if (!this.runtimeHooks.cancelSpaceOpenTasks)
                    return;
                for (let pass = 0; pass < 8; pass += 1) {
                    const batch = await this.runtimeHooks.cancelSpaceOpenTasks(id, actor);
                    for (const taskId of batch)
                        cancelledSet.add(taskId);
                    if (this.openDispatchedTaskIdsInSpace(id).length === 0)
                        break;
                }
            };
            try {
                await drainOpenTasks();
                return await this.deleteSpaceNow(id, actor, [...cancelledSet]);
            }
            finally {
                this.softDeletingSpaces.delete(id);
            }
        });
    }
    async deleteSpaceNow(id, actor, cancelledTaskIds) {
        const spaceRow = this.requireStoredActiveSpace(id);
        const now = this.nowMs();
        let ledgerEntry;
        this.bunny.transaction((tx) => {
            ledgerEntry = appendSpaceLedger(tx, {
                spaceId: id,
                action: 'space.deleted',
                actor,
                payload: {
                    ...(cancelledTaskIds.length > 0 ? { cancelledTaskIds } : {}),
                },
                createdAtMs: now,
            }).entry;
            this.softDeleteSpaceRow(tx, id, now);
        });
        this.deleteBriefDigestedSeq(id);
        await this.mirror(id, 'deleted');
        this.runtimeHooks.onSpaceSoftDeleted?.(id, {
            ...spaceRow,
            deletedAtMs: now,
            updatedAtMs: now,
        });
        if (ledgerEntry)
            this.emitSpaceChanged(ledgerEntry, true);
        return { deletedSpaceId: id, cancelledTaskIds };
    }
    async importFile(input, options = {}) {
        const spaceId = input.spaceId?.trim();
        if (!spaceId)
            throw new ArtifactCatalogError('Space required');
        this.requireSpace(spaceId);
        return this.spaceWrites.run(spaceId, () => executeImportSpaceFile({
            bunnyDb: this.bunny,
            spaceId,
            input,
            actor: options.actor ?? 'user',
            nowMs: this.nowMs(),
            requireSpace: (sid) => this.requireSpace(sid),
            directoryOf: (sid) => this.directory(sid),
            resolveArtifact: (aid) => this.resolve(aid),
            emitChanged: (entry) => this.emitSpaceChanged(entry, false),
        }));
    }
    requireStoredActiveSpace(id) {
        const space = this.bunny
            .select()
            .from(bunnySpaces)
            .where(and(eq(bunnySpaces.id, id), isNull(bunnySpaces.deletedAtMs)))
            .get();
        if (!space)
            throw codedCatalogError('Space not found', 404, 'SPACE_NOT_FOUND', { spaceId: id });
        return space;
    }
    requireSpace(id) {
        if (this.isHiddenSpace(id)) {
            throw codedCatalogError('Space not found', 404, 'SPACE_NOT_FOUND', { spaceId: id });
        }
        return this.requireStoredActiveSpace(id);
    }
    async reconcileSpaceMirrors(options = {}) {
        return executeReconcileSpaceMirrors({
            db: this.db,
            bunnyDb: this.bunny,
            dataDir: this.dataDir,
            spaceWrites: this.spaceWrites,
            sessionLinks: options.sessionLinks,
            isSessionTurnActive: this.runtimeHooks.isSessionTurnActive,
            directoryOf: (spaceId) => this.directory(spaceId),
            reconcileSpace: (space) => this.reconcileSpace(space),
            reloadLinkedSessions: () => this.reloadLinkedSessions(),
        });
    }
    async reconcileSpace(space) {
        const directory = this.directory(space.id);
        if (!existsSync(directory)) {
            await this.createSpaceDirectory(space, () => undefined);
            return true;
        }
        const stored = readSpaceMeta(directory);
        if (spaceMetaMatches(stored, spaceMetaOf(space, { syncedAtMs: 0 })))
            return false;
        return this.mirror(space.id);
    }
    async mirror(id, status) {
        const space = this.bunny.select().from(bunnySpaces).where(eq(bunnySpaces.id, id)).get();
        if (!space)
            return false;
        try {
            await writeSpaceMeta(this.dataDir, space, { status, nowMs: Date.now() });
            return true;
        }
        catch (error) {
            logger.warn({ spaceId: id, error: errorMessage(error) }, META_WRITE_FAILED);
            return false;
        }
    }
    resolve(id) {
        const parts = parseArtifactId(id);
        if (!parts)
            throw new ArtifactCatalogError('Invalid artifact id');
        const row = findArtifactCatalogRow(this.db, this.catalogFacts(), parts[0], parts[1]);
        if (!row)
            throw new ArtifactCatalogError('Artifact not found', 404);
        return row;
    }
}
//# sourceMappingURL=service.js.map