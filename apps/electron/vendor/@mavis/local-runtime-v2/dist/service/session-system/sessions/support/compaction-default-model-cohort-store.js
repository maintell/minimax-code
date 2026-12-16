import { insertPreferenceValueIfAbsent, readPreferenceValue, upsertPreferenceValue, } from '../../../../infra/db/preference-values.js';
import { sessions } from '../../../../infra/db/schema/sessions.js';
export const COMPACTION_DEFAULT_MODEL_COHORT_KEY = 'compaction-default-model-cohort';
export function createCompactionDefaultModelCohortStore(db) {
    /**
     * Closes the device's one chance to be written. A record that already exists keeps its own
     * cohort, decision time and app version; a device with none (a non-Desktop host, or a user
     * who saved a compaction model before the first decision ran) becomes `existing`.
     */
    const markApplied = (patch, fallback) => {
        const stored = readPreferenceValue(db, COMPACTION_DEFAULT_MODEL_COHORT_KEY);
        const decided = decidedRecord(stored, fallback);
        upsertPreferenceValue(db, COMPACTION_DEFAULT_MODEL_COHORT_KEY, {
            ...decided,
            applied: true,
            ...patch,
        });
    };
    return {
        read: () => readPreferenceValue(db, COMPACTION_DEFAULT_MODEL_COHORT_KEY),
        writeIfAbsent: (record) => insertPreferenceValueIfAbsent(db, COMPACTION_DEFAULT_MODEL_COHORT_KEY, record),
        markApplied,
        /**
         * The user saved a compaction model themselves. A settled device keeps every field of the
         * first write — appliedResult, appliedVersion and appliedModel included — and only gains
         * userOverridden, so what Apollo wrote stays auditable after a later save.
         */
        markUserOverridden: (fallback) => {
            const stored = readPreferenceValue(db, COMPACTION_DEFAULT_MODEL_COHORT_KEY);
            if (isSettledRecord(stored)) {
                if (stored.userOverridden === true)
                    return;
                upsertPreferenceValue(db, COMPACTION_DEFAULT_MODEL_COHORT_KEY, {
                    ...stored,
                    applied: true,
                    userOverridden: true,
                });
                return;
            }
            markApplied({ appliedResult: 'user_configured', userOverridden: true }, fallback);
        },
        /** Any row counts: archived and deleted Sessions still prove the device was used. */
        hasSessions: () => db.select({ id: sessions.sessionId }).from(sessions).limit(1).get() !== undefined,
    };
}
/**
 * The model Apollo's one-shot first write put in `config.yaml`, or nothing once the user chose a
 * compaction model themselves. Only that first write may step aside for a missing official
 * credential, so a device whose settings row saved a model reads as "not Apollo's own write";
 * an unreadable store reads the same way.
 */
export function readApolloWrittenCompactionModel(db) {
    try {
        const stored = readPreferenceValue(db, COMPACTION_DEFAULT_MODEL_COHORT_KEY);
        if (typeof stored !== 'object' || stored === null)
            return undefined;
        const record = stored;
        // The user saved a model themselves: from here on it is not Apollo's own write, whatever
        // the first write ended as.
        if (record.userOverridden === true)
            return undefined;
        if (record.appliedResult !== 'written')
            return undefined;
        const model = record.appliedModel;
        return typeof model === 'string' && model.trim() !== '' ? model.trim() : undefined;
    }
    catch {
        return undefined;
    }
}
function decidedRecord(stored, fallback) {
    const decidedAt = fallback?.nowMs ?? Date.now();
    const appVersion = fallback?.appVersion ?? '';
    if (!isRecord(stored))
        return { cohort: 'existing', decidedAt, appVersion };
    return {
        cohort: stored.cohort === 'new' ? 'new' : 'existing',
        decidedAt: typeof stored.decidedAt === 'number' ? stored.decidedAt : decidedAt,
        appVersion: typeof stored.appVersion === 'string' ? stored.appVersion : appVersion,
    };
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** A device whose cohort is existing, or whose single write already happened, is settled. */
function isSettledRecord(value) {
    if (!isRecord(value))
        return false;
    return value.applied === true || value.cohort === 'existing';
}
//# sourceMappingURL=compaction-default-model-cohort-store.js.map