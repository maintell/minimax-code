import { deletePreferenceValue, readPreferenceValue, upsertPreferenceValue, } from '../../../infra/db/preference-values.js';
const STANDALONE_SKILL_STATE_KEY = 'standalone-skill-disabled-state';
/** V2-owned enabled-state capability injected into the V1 discovery engine. */
export class SkillEnabledState {
    db;
    mutationTail = Promise.resolve();
    constructor(db) {
        this.db = db;
    }
    async getDisabledLocationUris() {
        return this.read(this.db);
    }
    async setEnabled(locationUri, enabled) {
        await this.mutate((disabled) => {
            if (enabled)
                disabled.delete(locationUri);
            else
                disabled.add(locationUri);
        });
    }
    async forget(locationUri) {
        await this.mutate((disabled) => disabled.delete(locationUri));
    }
    async mutate(update) {
        const previous = this.mutationTail;
        let release;
        this.mutationTail = new Promise((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            // Read and write inside one immediate transaction so concurrent runtimes
            // sharing a dataDir database do not overwrite each other's skill toggles.
            this.db.transaction((tx) => {
                const next = this.read(tx);
                update(next);
                this.write(tx, next);
            }, { behavior: 'immediate' });
        }
        finally {
            release();
        }
    }
    read(db) {
        const parsed = readPreferenceValue(db, STANDALONE_SKILL_STATE_KEY);
        const values = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed.disabledLocationUris
            : undefined;
        return new Set(Array.isArray(values)
            ? values.filter((value) => typeof value === 'string' && value.length > 0)
            : []);
    }
    write(db, disabled) {
        if (disabled.size === 0) {
            deletePreferenceValue(db, STANDALONE_SKILL_STATE_KEY);
            return;
        }
        upsertPreferenceValue(db, STANDALONE_SKILL_STATE_KEY, {
            version: 1,
            disabledLocationUris: [...disabled].sort(),
        });
    }
}
//# sourceMappingURL=enabled-state.js.map