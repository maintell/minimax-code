import { desc, isNull } from 'drizzle-orm';
import { bunnySpaces } from '../../../infra/db/schema/bunny-store.js';
function workline(space) {
    return {
        id: space.id,
        name: space.name,
        goal: space.objective,
        projects: space.projects,
        context: space.context,
        createdAt: space.createdAtMs,
        updatedAt: space.updatedAtMs,
    };
}
/** Active spaces live in the Bunny database only (soft-deleted rows excluded). */
export async function readBunnyWorklines(db) {
    return db
        .select()
        .from(bunnySpaces)
        .where(isNull(bunnySpaces.deletedAtMs))
        .orderBy(desc(bunnySpaces.createdAtMs), bunnySpaces.id)
        .all()
        .map(workline);
}
/** Bunny and mavis space share the artifact catalog's space owner. */
export class BunnyWorklineService {
    library;
    changed;
    constructor(library, changed) {
        this.library = library;
        this.changed = changed;
    }
    async list() {
        return this.library.summary().spaces.map(workline);
    }
    directory(id) {
        return this.library.directory(id);
    }
    isActive(id) {
        return this.library.isActiveSpace(id);
    }
    activeIds() {
        return [...this.library.activeSpaceIds()];
    }
    readBriefDigestedSeq(spaceId) {
        return this.library.readBriefDigestedSeq(spaceId);
    }
    writeBriefDigestedSeq(spaceId, seq) {
        this.library.writeBriefDigestedSeq(spaceId, seq);
    }
    deleteBriefDigestedSeq(spaceId) {
        this.library.deleteBriefDigestedSeq(spaceId);
    }
    isDeletedSpaceTask(sessionId) {
        return this.library.isDeletedAssignedSession(sessionId);
    }
    deletedSpaceIds() {
        return this.library.deletedSpaceIds();
    }
    deletedSpaceTaskIds(deletedSpaces) {
        return new Set(this.library.deletedAssignedSessionIds(deletedSpaces));
    }
    mayHaveLinkedSpace(sessionId) {
        return this.library.hasKnownLinkedSession(sessionId);
    }
    rawSessionSpace(sessionId) {
        return this.library.rawSessionSpace(sessionId);
    }
    sessionSpace(sessionId) {
        return this.library.sessionSpace(sessionId);
    }
    sessionSpaces() {
        return this.library.spaceLinks();
    }
    async get(id) {
        const detail = this.library.getSpace(id);
        const context = this.library.readContext(id);
        const recentLedger = this.library.recentLedger(id, 10);
        return {
            space: workline(detail.space),
            directory: context.directory,
            context: { summary: context.summary, revision: context.revision, source: context.source },
            sessions: detail.sessions,
            recentLedger,
        };
    }
    readContext(id) {
        return this.library.readContext(id);
    }
    async writeContext(id, input) {
        const written = await this.library.writeContext({ id, ...input });
        if (written.changed)
            this.publish(this.library.getSpace(id).space);
        return written;
    }
    async refreshContext(input) {
        const written = await this.library.refreshContext(input);
        if (written.changed)
            this.publish(written.space);
        return written;
    }
    async create(input) {
        return this.publish((await this.library.saveSpace({ ...input, objective: input.goal }, { actor: 'bunny' })).space);
    }
    async update(id, input) {
        const current = this.library.getSpace(id).space;
        const saved = await this.library.saveSpace({
            ...input,
            id,
            name: input.name ?? current.name,
            objective: input.goal,
        }, { actor: 'bunny' });
        return this.publish(saved.space);
    }
    async delete(id) {
        return this.library.deleteSpace(id, { actor: 'bunny' });
    }
    async merge(input) {
        const merged = await this.library.mergeSpaces({ ...input, actor: 'bunny' });
        const published = this.publish(merged.space);
        return { ...merged, space: published };
    }
    async split(input) {
        const split = await this.library.splitSpace({ ...input, actor: 'bunny' });
        const sourceSpace = split.sourceSpace ? this.publish(split.sourceSpace) : undefined;
        const targets = split.targets.map((target) => ({
            ...target,
            space: this.publish(target.space),
        }));
        return {
            sourceSpaceId: split.sourceSpaceId,
            sourceDeleted: split.sourceDeleted,
            ...(sourceSpace ? { sourceSpace } : {}),
            targets,
            ...(split.movedCronIds ? { movedCronIds: split.movedCronIds } : {}),
        };
    }
    async moveTasks(input) {
        const moved = await this.library.moveTasks({ ...input, actor: 'bunny' });
        if (moved.movedSessionIds.length > 0 && this.library.isActiveSpace(input.targetSpaceId)) {
            this.publish(this.library.getSpace(input.targetSpaceId).space);
        }
        return moved;
    }
    async linkSession(id, sessionId) {
        await this.library.linkSession({ id, sessionId, actor: 'bunny' });
    }
    async linkOrdinarySession(id, sessionId) {
        return this.library.linkSession({ id, sessionId, actor: 'bunny' });
    }
    async unlinkOrdinarySession(sessionId, spaceId) {
        return this.library.unlinkSession({ sessionId, spaceId, actor: 'bunny' });
    }
    async readLedger(input) {
        return this.library.readLedger(input);
    }
    ledgerAfterSeq(spaceId, afterSeq) {
        return this.library.ledgerAfterSeq(spaceId, afterSeq);
    }
    publishIfActive(spaceId) {
        if (!this.library.isActiveSpace(spaceId))
            return;
        try {
            this.publish(this.library.getSpace(spaceId).space);
        }
        catch {
            /* space may have been deleted concurrently */
        }
    }
    publish(space) {
        const value = workline(space);
        try {
            this.changed(value);
        }
        catch {
            /* durable state already committed */
        }
        return value;
    }
}
//# sourceMappingURL=workline.service.js.map