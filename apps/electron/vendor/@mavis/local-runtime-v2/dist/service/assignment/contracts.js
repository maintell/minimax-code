import { resolveArtifactRole, sameArtifactPath, } from '@mavis/shared/asset-markup';
import { artifactRoleContextFor, artifactRoleOf, isAssignedByBunny, } from '../session-system/index.js';
/** States in which a task executes and holds one of the user's concurrent slots. */
export const EXECUTING_ASSIGNMENT_STATES = new Set([
    'queued',
    'running',
]);
/** States in which a task waits for the user's approval or answer and holds no slot. */
export const WAITING_ASSIGNMENT_STATES = new Set([
    'waiting_approval',
    'waiting_answer',
]);
/**
 * States in which a task waits for the user. A stopped round has ended instead: the desktop task
 * list puts it under 已结束 and Bunny's state block counts it as 刚结束, so neither asks the user.
 */
export const ATTENTION_ASSIGNMENT_STATES = new Set([
    'waiting_approval',
    'waiting_answer',
    'failed',
    'review_failed',
]);
/**
 * Tasks one user (one data directory, across all of its task spaces) executes at once;
 * further tasks wait for a free slot. Spaces have no limit of their own.
 */
export const MAX_ACTIVE_ASSIGNMENTS = 20;
/**
 * Whether a grant also needs the user's second confirmation before it takes effect, by grant path.
 *
 * Current values: `false` for both — optional, not decided. The grant operates the real desktop
 * of this computer and an IM user may be away from it (locked screen, stolen focus, a real window
 * clicked), so a confirmation (for IM, a Feishu card through the channel permission bridge) can be
 * required here. Setting a value to `true` without wiring `computerUseGrants.confirm` refuses
 * every grant on that path (fail closed).
 */
export const COMPUTER_USE_GRANT_CONFIRMATION = Object.freeze({ desktop: false, channel: false });
/** A fresh dispatch's answer: where it could not run as asked, and which files the task got. */
export function acceptedWith(accepted, locationHint, attachments) {
    return {
        ...accepted,
        ...(locationHint ? { locationHint } : {}),
        ...(attachments.length ? { attachments } : {}),
    };
}
export function isAssignmentOrigin(value) {
    if (typeof value !== 'object' || value === null)
        return false;
    return 'assignment' in value || 'assignmentReport' in value;
}
/**
 * The files a task delivered over all its rounds, each path once, for the
 * completion of a task that closes as done. Paths stay as delivered: absolute,
 * or relative to the task's workspace.
 *
 * Deliverables are the ones Bunny named, when it named any (a list, even empty, replaces the
 * task's own declarations); otherwise the ones the task declared. Undeclared artifacts never
 * become deliverables; process material (code, logs, configuration) is in neither list.
 */
export async function deliveredArtifacts(assets, sessionId, named) {
    const delivered = await assets(sessionId);
    const paths = [...new Set(delivered.map((asset) => asset.path))];
    const declared = new Map(delivered.map((asset) => [asset.path, asset.role]));
    const deliverables = named
        ? [
            ...new Set(named.map((entry) => paths.find((path) => sameArtifactPath(path, entry)) ?? entry)),
        ]
        : paths.filter((path) => declared.get(path) === 'deliverable');
    const evidence = paths.filter((path) => !deliverables.includes(path) &&
        resolveArtifactRole({
            path,
            ...(named ? { completion: { deliverables, namedByBunny: true } } : {}),
            ...(declared.get(path) ? { declared: declared.get(path) } : {}),
        }).role !== 'process');
    const artifacts = [...new Set([...paths, ...deliverables])];
    return {
        ...(artifacts.length ? { artifacts } : {}),
        deliverables,
        evidence,
        ...(named ? { deliverablesNamed: true } : {}),
    };
}
/**
 * Only deliverables count, by the same rules the file lists resolve roles with
 * ({@link artifactRoleContextFor}). A task Bunny did not assign carries no roles, so every
 * file it delivered counts, as before roles existed.
 */
export async function deliverableCount(assets, sessionId, assignment) {
    const delivered = await assets(sessionId);
    if (!isAssignedByBunny(assignment))
        return delivered.length;
    const context = await artifactRoleContextFor(assignment.completion, delivered, () => assets(assignment.assignerSessionId));
    const declared = new Map(delivered.map((asset) => [asset.path, asset.role]));
    const candidates = [
        ...new Set([...declared.keys(), ...(context.completion?.deliverables ?? [])]),
    ];
    return candidates.filter((path, index) => !candidates.slice(0, index).some((earlier) => sameArtifactPath(earlier, path)) &&
        artifactRoleOf(context, { path, ...(declared.get(path) ? { role: declared.get(path) } : {}) })
            .role === 'deliverable').length;
}
/**
 * The space link a task is opened with.
 *
 * Every optional field is written only when it applies, so a task that was not queued, was not
 * dispatched by a known Turn or was not woken by a known trigger records none of them.
 */
export function spaceLinkOf(input, spaceId, isProject, queuePosition) {
    return {
        spaceId,
        ...(queuePosition === undefined ? {} : { queuePosition }),
        ...(input.callerTurnId ? { dispatchTurnId: input.callerTurnId } : {}),
        execLocation: isProject ? 'project' : 'space',
        ...(input.trigger ? { trigger: input.trigger } : {}),
    };
}
export class AssignmentCursorError extends Error {
}
//# sourceMappingURL=contracts.js.map