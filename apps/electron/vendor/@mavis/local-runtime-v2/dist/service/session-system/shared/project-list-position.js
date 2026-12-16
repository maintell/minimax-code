import { sql } from 'drizzle-orm';
import { projects } from '../../../infra/db/schema/projects.js';
/**
 * Position of a project in the sidebar list, the latest first: when it joined the list
 * (`listed_at_ms`, m0070), otherwise when it was created. Adding, moving or running tasks never
 * changes it, so the list stays where the user left it.
 */
export const projectListPositionExpression = sql `COALESCE(${projects.listedAtMs}, ${projects.createdAtMs})`;
/**
 * Column values that list a project first again, as a newly created one: a project the user
 * creates again, or a removed project that comes back. The position stays above every other
 * project even when a stored one is ahead of the clock; with `unhide` the project is shown again
 * too. Every write that brings a project back spreads these, so showing a project again always
 * lists it first.
 */
export function listedFirstValues(db, nowMs, { unhide = false } = {}) {
    const top = db
        .select({ position: sql `MAX(${projectListPositionExpression})` })
        .from(projects)
        .get()?.position;
    return {
        listedAtMs: Math.max(nowMs, Number(top ?? 0) + 1),
        ...(unhide ? { hidden: 0 } : {}),
    };
}
//# sourceMappingURL=project-list-position.js.map