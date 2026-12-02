import { WORK_SHARE_CODE_PATTERN } from '@mavis/shared/work-share';
import { and, asc, eq } from 'drizzle-orm';
import { shareInstallations } from '../../infra/db/schema/share.js';
const CONTENT_DIGEST_PATTERN = /^sha256-tree-v1:[0-9a-f]{64}$/u;
/**
 * Work Share provenance. Keys are validated so a malformed share response can never
 * be persisted; one row per local Plugin name or Skill `SKILL.md` location.
 */
export class SqliteShareInstallationRepository {
    db;
    constructor(db) {
        this.db = db;
    }
    list() {
        return this.db
            .select()
            .from(shareInstallations)
            .orderBy(asc(shareInstallations.kind), asc(shareInstallations.localKey))
            .all();
    }
    find(kind, localKey) {
        return this.db
            .select()
            .from(shareInstallations)
            .where(and(eq(shareInstallations.kind, kind), eq(shareInstallations.localKey, localKey)))
            .get();
    }
    upsert(record) {
        assertRecord(record);
        this.db
            .insert(shareInstallations)
            .values(record)
            .onConflictDoUpdate({
            target: [shareInstallations.kind, shareInstallations.localKey],
            set: {
                shareCode: record.shareCode,
                versionId: record.versionId,
                contentDigest: record.contentDigest,
                sharerProfileId: record.sharerProfileId,
                installedAtMs: record.installedAtMs,
            },
        })
            .run();
    }
    delete(kind, localKey) {
        this.db
            .delete(shareInstallations)
            .where(and(eq(shareInstallations.kind, kind), eq(shareInstallations.localKey, localKey)))
            .run();
    }
    /** `SkillShareInstallationsPort`: the Skill at this location was deleted. */
    forgetSkill(locationUri) {
        this.delete('skill', locationUri);
    }
    /** Replaces the row for `(kind, localKey)` and returns an undo restoring the prior state. */
    replace(record) {
        const prior = this.find(record.kind, record.localKey);
        this.upsert(record);
        return () => {
            if (prior)
                this.upsert(prior);
            else
                this.delete(record.kind, record.localKey);
        };
    }
}
function assertRecord(record) {
    if (!record.localKey ||
        !WORK_SHARE_CODE_PATTERN.test(record.shareCode) ||
        !record.versionId ||
        !CONTENT_DIGEST_PATTERN.test(record.contentDigest) ||
        !Number.isSafeInteger(record.installedAtMs)) {
        throw new TypeError('Invalid share installation record');
    }
}
//# sourceMappingURL=installation.repository.js.map