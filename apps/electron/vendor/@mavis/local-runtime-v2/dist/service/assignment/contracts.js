import { resolveArtifactRole, sameArtifactPath, workspaceAssetPathKey, } from '@mavis/shared/asset-markup';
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
export const USER_TYPED_SOURCES = new Set(['api', 'conversation-mutation', 'miniapp']);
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
function taskArtifactKey(path, scope) {
    const prefix = scope.executorRuntimeId && `${scope.executorRuntimeId}:`;
    const value = prefix && path.startsWith(`${prefix}/`) ? path.slice(prefix.length) : path;
    return workspaceAssetPathKey(value, scope.workspaceDir);
}
/** Keep first-delivery order and spelling, but prefer the last explicit role across aliases. */
export function taskArtifactsByKey(delivered, scope) {
    const files = new Map();
    for (const asset of delivered) {
        const key = taskArtifactKey(asset.path, scope);
        const previous = files.get(key);
        if (!previous)
            files.set(key, asset);
        else if (asset.role)
            files.set(key, { path: previous.path, role: asset.role });
    }
    return files;
}
function namedArtifactPaths(paths, named, scope) {
    const indexed = new Map(paths.map((path) => [taskArtifactKey(path, scope), path]));
    const selected = new Map();
    for (const entry of named) {
        const key = taskArtifactKey(entry, scope);
        const match = indexed.get(key);
        // Legacy calls without a workspace can match an absolute path only if it is unambiguous.
        if (match || scope.workspaceDir || scope.executorRuntimeId) {
            selected.set(key, match ?? entry);
            continue;
        }
        const candidates = paths.filter((path) => sameArtifactPath(path, entry));
        const path = candidates.length === 1 ? candidates[0] : entry;
        selected.set(taskArtifactKey(path, scope), path);
    }
    return [...selected.values()];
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
export async function deliveredArtifacts(assets, sessionId, named, scope = {}) {
    const delivered = [...taskArtifactsByKey(await assets(sessionId), scope).values()];
    const paths = delivered.map((asset) => asset.path);
    const declared = new Map(delivered.map((asset) => [asset.path, asset.role]));
    const deliverables = named
        ? namedArtifactPaths(paths, named, scope)
        : paths.filter((path) => declared.get(path) === 'deliverable');
    const selected = new Set(deliverables.map((path) => taskArtifactKey(path, scope)));
    const evidence = paths.filter((path) => !selected.has(taskArtifactKey(path, scope)) &&
        resolveArtifactRole({
            path,
            ...(named ? { completion: { deliverables: [], namedByBunny: true } } : {}),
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
export async function deliverableCount(assets, sessionId, assignment, workspaceDir) {
    const delivered = await assets(sessionId);
    if (!isAssignedByBunny(assignment))
        return delivered.length;
    const context = await artifactRoleContextFor(assignment.completion, delivered, () => assets(assignment.assignerSessionId));
    const scope = { workspaceDir, executorRuntimeId: assignment.executorRuntimeId };
    const key = (path) => taskArtifactKey(path, scope);
    const recorded = context.completion?.deliverables?.map(key);
    if (context.completion?.namedByBunny)
        return new Set(recorded).size;
    const normalized = {
        ...context,
        ...(recorded ? { completion: { deliverables: recorded } } : {}),
        attachedByBunny: context.attachedByBunny.map(key),
    };
    const declared = taskArtifactsByKey(delivered, scope);
    const candidates = new Set([...declared.keys(), ...(recorded ?? [])]);
    return [...candidates].filter((path) => artifactRoleOf(normalized, { path, role: declared.get(path)?.role }).role === 'deliverable').length;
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