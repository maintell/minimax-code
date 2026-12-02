import { and, eq, sql } from 'drizzle-orm';
import { isMiniAppCreationEndStatus, } from '@mavis/shared/miniapp-launchpad';
import { KeyedOperationLane } from '@mavis/shared/keyed-operation-lane';
import { sessions } from '../../infra/db/schema/sessions.js';
import { logger } from '../../infra/logging/logger.js';
import { miniAppCreations } from '../../infra/db/schema/miniapp-launchpad.js';
import { creationFromRow, readCreationCapacity, readCreationRecords, readCreationSummaries, readLinkedSessionIds, } from './launchpad-queries.js';
/** Shared Runtime database, partitioned by account and deployment like Plugin state. */
export class MiniAppLaunchpadStore {
    db;
    deployment;
    onChanged;
    createObservationSink;
    lane = new KeyedOperationLane();
    snapshots = new WeakMap();
    constructor(db, deployment, onChanged = () => { }, createObservationSink) {
        this.db = db;
        this.deployment = deployment;
        this.onChanged = onChanged;
        this.createObservationSink = createObservationSink;
    }
    /** The existing account lane prevents duplicate hosts on simultaneous opens. */
    ensureHostSession(accountId, create) {
        return this.lane.run(accountId, async () => {
            const purpose = `miniapp-host:${this.deployment}:${accountId}`;
            const existing = this.db
                .select({ id: sessions.sessionId })
                .from(sessions)
                .where(and(eq(sessions.purpose, purpose), sql `${sessions.columnarVersion} = 3 AND ${sessions.archived} = 0 AND ${sessions.visibility} = 'hidden'`))
                .limit(1)
                .get();
            return existing?.id ?? create(purpose);
        });
    }
    async transaction(accountId, selection, operation) {
        return this.lane.run(accountId, async () => operation(await this.read(accountId, selection)));
    }
    async read(accountId, selection) {
        return this.db.transaction((db) => {
            const rows = readCreationRecords(db, accountId, this.deployment, selection);
            const read = rows.map((row) => ({
                item: creationFromRow(row),
                observed: row.statusObserved,
            }));
            const creations = read.map(({ item }) => item);
            const state = {
                creations,
                ...(selection.kind === 'create'
                    ? { capacity: readCreationCapacity(db, accountId, this.deployment) }
                    : {}),
            };
            this.snapshots.set(state, {
                accountId,
                records: new Map(read.map(({ item, observed }) => [item.id, snapshotOf(item, observed)])),
            });
            return state;
        });
    }
    /**
     * `unobserved`: creations whose new status this write inferred rather than observed; it is
     * persisted but not reported. `confirmed`: creations whose current, unchanged status this write
     * read from its source (session state or stream). It matters only when the persisted status was
     * inferred: the status becomes observed, is persisted as such and, being an end status, reported.
     */
    async write(accountId, state, options = {}) {
        const snapshot = this.snapshots.get(state);
        if (!snapshot || snapshot.accountId !== accountId)
            throw new Error('invalid_state');
        const { unobserved, confirmed } = options;
        const old = snapshot.records;
        const next = (state.creations ?? []).map((item) => {
            const previous = old.get(item.id);
            const observed = previous?.status !== item.status
                ? !unobserved?.has(item.id)
                : confirmed?.has(item.id) || previous.observed;
            return { item, previous, persisted: snapshotOf(item, observed) };
        });
        const serialized = new Map(next.map(({ item, persisted }) => [item.id, persisted]));
        // The single definition of what this write changes: persisted below and observed after commit.
        // An inferred status this write confirmed is a change even though the record reads the same.
        const changed = next.filter(({ item, previous, persisted }) => previous?.json !== persisted.json ||
            (confirmed?.has(item.id) === true && previous.observed === false));
        if (changed.length === 0 && serialized.size === old.size)
            return;
        this.db.transaction((db) => {
            for (const [id] of old) {
                if (serialized.has(id))
                    continue;
                db.delete(miniAppCreations).where(this.recordScope(accountId, id)).run();
            }
            for (const { item, persisted } of changed) {
                const row = {
                    ...creationColumns(item),
                    statusObserved: persisted.observed,
                    accountId,
                    deployment: this.deployment,
                };
                db.insert(miniAppCreations)
                    .values(row)
                    .onConflictDoUpdate({
                    target: [miniAppCreations.accountId, miniAppCreations.deployment, miniAppCreations.id],
                    set: row,
                })
                    .run();
            }
        });
        this.snapshots.set(state, { accountId, records: serialized });
        try {
            this.onChanged(accountId);
        }
        catch {
            /* Reconnect/focus reads recover missed events. */
        }
        this.observeEndStates(accountId, changed);
    }
    summaries(accountId) {
        return this.db.transaction((db) => readCreationSummaries(db, accountId, this.deployment));
    }
    linkedSessionIds(accountId, candidates) {
        return readLinkedSessionIds(this.db, accountId, this.deployment, candidates);
    }
    /**
     * Product observation is a weak dependency: it never changes what was committed. A host that
     * wires no sink is the normal case for CLI and tests, so that is silent; a sink that fails is
     * logged once per store so a missing `miniapp_create_result` can be told apart from a quiet day.
     */
    observationFailureLogged = false;
    observeEndStates(accountId, changed) {
        if (!this.createObservationSink)
            return;
        const events = endStatesOf(changed, Date.now());
        if (events.length === 0)
            return;
        try {
            const sink = this.createObservationSink(accountId);
            if (!sink)
                return;
            for (const event of events) {
                try {
                    sink(event);
                }
                catch (error) {
                    this.logObservationFailure(error);
                }
            }
        }
        catch (error) {
            this.logObservationFailure(error);
        }
    }
    logObservationFailure(error) {
        if (this.observationFailureLogged)
            return;
        this.observationFailureLogged = true;
        logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'Mini App creation observation sink failed; further failures in this process are not logged');
    }
    recordScope(accountId, id) {
        return and(eq(miniAppCreations.accountId, accountId), eq(miniAppCreations.deployment, this.deployment), eq(miniAppCreations.id, id));
    }
}
function creationColumns(item) {
    return {
        ...item,
        sessionId: item.sessionId ?? null,
        sourceSessionId: item.sourceSessionId ?? null,
        recommendationId: item.recommendationId ?? null,
        sourceSummary: item.sourceSummary ?? null,
        sourceTitle: item.sourceTitle ?? null,
        sourceCapturedAt: item.sourceCapturedAt ?? null,
        workspaceDir: item.workspaceDir ?? null,
        error: item.error ?? null,
    };
}
function snapshotOf(item, observed) {
    return { json: JSON.stringify(item), status: item.status, observed };
}
/**
 * End states this write reached, taken from the records `write` persisted: a changed record whose
 * terminal status was observed and that the previous snapshot did not already hold as observed.
 * An inferred status is persisted but not reported; once observed, the same status is reported
 * once. Using `write`'s own change set keeps observation from reporting a transition that was not
 * persisted, or missing one.
 */
function endStatesOf(changed, at) {
    const observations = [];
    for (const { item, previous, persisted } of changed) {
        if (!isMiniAppCreationEndStatus(item.status) || !persisted.observed)
            continue;
        if (previous?.status === item.status && previous.observed)
            continue;
        observations.push({ creationId: item.id, pluginId: item.pluginId, status: item.status, at });
    }
    return observations;
}
//# sourceMappingURL=launchpad-store.service.js.map