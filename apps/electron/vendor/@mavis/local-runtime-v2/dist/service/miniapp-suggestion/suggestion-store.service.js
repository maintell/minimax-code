import { inArray } from 'drizzle-orm';
import { KeyedOperationLane } from '@mavis/shared/keyed-operation-lane';
import { readPreferenceValue, upsertPreferenceValue } from '../../infra/db/preference-values.js';
import { sessions } from '../../infra/db/schema/sessions.js';
import { checkNewSuggestionPolicy } from './suggestion-policy.js';
const DAY_MS = 86_400_000;
const DELETED_SESSION_RETENTION_MS = 30 * DAY_MS;
const lanes = new WeakMap();
/** Frequency decisions only: no conversation text, proposals or new database tables. */
export class MiniAppSuggestionStore {
    db;
    deployment;
    lane;
    constructor(db, deployment) {
        this.db = db;
        this.deployment = deployment;
        this.lane = lanes.get(db) ?? new KeyedOperationLane();
        lanes.set(db, this.lane);
    }
    key(accountId) {
        return `miniapp-suggestion.policy.v1:${JSON.stringify([this.deployment, accountId])}`;
    }
    readState(key) {
        const state = readPreferenceValue(this.db, key) ?? {};
        if (state.suggestionPolicy &&
            (!Array.isArray(state.suggestionPolicy.entries) ||
                typeof state.suggestionPolicy.timeZone !== 'string'))
            throw new Error('invalid_state');
        return state;
    }
    /** Checks without claiming quota, persisting a changed history cooldown if necessary. */
    async canGenerate(accountId, sessionId, now) {
        const key = this.key(accountId);
        return this.lane.run(key, async () => {
            const state = this.readState(key);
            const policy = state.suggestionPolicy;
            if (!policy)
                return true;
            const previous = policy.historyUnusableSince;
            const lastCleanup = policy.lastHistoryCleanupAt;
            this.cleanDeletedSessionHistory(state, now);
            const reason = checkNewSuggestionPolicy(policy, sessionId, now);
            if (policy.historyUnusableSince !== previous || policy.lastHistoryCleanupAt !== lastCleanup)
                upsertPreferenceValue(this.db, key, state);
            return !reason && !policy.generated?.some((entry) => entry.sessionId === sessionId);
        });
    }
    /** A committed candidate consumes the session's generation chance, not its display quota. */
    async recordGeneration(accountId, sessionId) {
        await this.transaction(accountId, async (state) => {
            const policy = (state.suggestionPolicy ??= {
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                entries: [],
            });
            if (policy.entries.some((entry) => entry?.sessionId === sessionId))
                return;
            const generated = (policy.generated ??= []);
            if (!generated.some((entry) => entry.sessionId === sessionId))
                generated.push({ sessionId, generatedAt: Date.now() });
        });
    }
    async getEntry(accountId, requestId) {
        const key = this.key(accountId);
        return this.lane.run(key, async () => this.readState(key).suggestionPolicy?.entries.find((entry) => entry?.requestId === requestId));
    }
    cleanDeletedSessionHistory(state, now = Date.now()) {
        const policy = state.suggestionPolicy;
        if (!policy || now - (policy.lastHistoryCleanupAt ?? 0) < DAY_MS)
            return;
        const cutoff = now - DELETED_SESSION_RETENTION_MS;
        const expired = (entry) => entry?.sessionId &&
            Number.isFinite(entry.exposedAt) &&
            entry.exposedAt < cutoff &&
            (entry.dismissedAt ?? 0) < cutoff;
        const candidates = [
            ...new Set([
                ...policy.entries.filter(expired).map((entry) => entry.sessionId),
                ...(policy.generated ?? [])
                    .filter((entry) => entry.generatedAt < cutoff)
                    .map((entry) => entry.sessionId),
            ]),
        ];
        const retained = new Set();
        for (let offset = 0; offset < candidates.length; offset += 200) {
            for (const row of this.db
                .select({ id: sessions.sessionId })
                .from(sessions)
                .where(inArray(sessions.sessionId, candidates.slice(offset, offset + 200)))
                .all()) {
                retained.add(row.id);
            }
        }
        policy.entries = policy.entries.filter((entry) => !expired(entry) || retained.has(entry.sessionId));
        if (policy.generated)
            policy.generated = policy.generated.filter((entry) => entry.generatedAt >= cutoff || retained.has(entry.sessionId));
        policy.lastHistoryCleanupAt = now;
    }
    async transaction(accountId, operation) {
        const key = this.key(accountId);
        return this.lane.run(key, async () => {
            const state = this.readState(key);
            this.cleanDeletedSessionHistory(state);
            const result = await operation(state);
            upsertPreferenceValue(this.db, key, state);
            return result;
        });
    }
}
//# sourceMappingURL=suggestion-store.service.js.map