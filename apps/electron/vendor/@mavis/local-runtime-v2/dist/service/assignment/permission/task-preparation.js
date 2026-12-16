import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
import { ASSIGNMENT_ERROR, assignmentModelUnavailable, takeoverClosed, } from '../../coordinator-text/index.js';
import { isAssignedByBunny } from '../../session-system/index.js';
import { COMPUTER_USE_GRANT_CONFIRMATION, } from '../contracts.js';
import { coded } from '../state/assignment-refusals.js';
import { bindDispatchScopeSession, currentDispatchDecision } from '../text-review/task-text.js';
/**
 * The task a new one takes over (R5.4): one of Bunny's tasks that is still
 * open. Checked before anything is stopped or created.
 */
export async function takeoverOriginal(options, sessionId) {
    if (sessionId === undefined)
        return undefined;
    const session = await options.sessions.get(sessionId);
    const assignment = session && !session.archived ? await options.tasks.get(sessionId) : undefined;
    if (!isAssignedByBunny(assignment))
        throw coded(ASSIGNMENT_ERROR.takeoverNotOwned, 'ASSIGNMENT_TAKEOVER_NOT_OWNED');
    if (assignment.completion)
        throw coded(takeoverClosed(assignment.completion.state), 'ASSIGNMENT_TAKEOVER_CLOSED');
    return { sessionId, assignment };
}
function trimOptionalOverride(value, name) {
    if (value === undefined)
        return undefined;
    const trimmed = value.trim();
    if (!trimmed)
        throw new Error(`${name} must not be empty`);
    return trimmed;
}
function requireToolModelResolver(options, label) {
    if (options.resolveToolModel)
        return options.resolveToolModel;
    throw Object.assign(new Error(`现在读不到可选模型，无法核对“${label ?? ''}”，任务没有派发。`), {
        status: 409,
        code: 'BUNNY_TASK_MODEL_CATALOG_UNAVAILABLE',
    });
}
/**
 * Resolves `model` / `effort` strings passed on `assignment_create` into a concrete
 * `ConversationModelSelection` before pre-write review and Session creation.
 */
export async function resolveToolOverrideModel(options, caller, override) {
    const wantedModel = trimOptionalOverride(override.model, 'model');
    const wantedEffort = trimOptionalOverride(override.effort, 'effort');
    const resolver = requireToolModelResolver(options, wantedModel ?? wantedEffort);
    return resolver(caller.agentName, {
        ...(wantedModel ? { model: wantedModel } : {}),
        ...(wantedEffort ? { effort: wantedEffort } : {}),
    });
}
async function resolveDispatchModel(options, input, caller) {
    const pinned = currentDispatchDecision({ input });
    if (pinned?.modelResolved)
        return pinned.model;
    return options.taskModel ? options.taskModel(caller.agentName, input.model) : input.model;
}
/**
 * The task model, checked before any directory or session exists and before any taken-over task
 * is stopped: an unlogged-in, disabled, retired or invalid model fails closed here instead of
 * silently falling back to the global default or stopping the original task first.
 */
export async function checkedAssignmentModel(options, input, caller, sessionId) {
    if (sessionId)
        bindDispatchScopeSession(input, sessionId);
    const model = await resolveDispatchModel(options, input, caller);
    if (!model || !options.checkModel)
        return model;
    try {
        await options.checkModel(model);
    }
    catch (error) {
        const key = `${model.providerId ?? '?'}/${model.modelId ?? '?'}`;
        const reason = error instanceof Error ? error.message : String(error);
        throw Object.assign(new Error(assignmentModelUnavailable(key, reason)), {
            code: 'ASSIGNMENT_MODEL_INVALID',
        });
    }
    return model;
}
const COMPUTER_USE_UNAVAILABLE = 'Computer Use is unavailable on this host';
/**
 * Everything that can refuse a grant without writing anything: the host has Computer Use, the
 * task does not run as a coordinator (which never holds the operator tools), an IM grant's
 * sender is the Bot's verified creator, and the second confirmation where policy requires one.
 */
export async function checkComputerUseGrant(ports, grant, title, taskAgentName) {
    if (!ports)
        throw new Error(COMPUTER_USE_UNAVAILABLE);
    if (isBunnyAgentName(taskAgentName))
        throw new Error('Computer Use cannot be granted to a task that runs as Bunny itself');
    if (grant.source === 'channel') {
        let verified = false;
        try {
            verified = (await ports.verifyChannelSender?.(grant.channel)) === true;
        }
        catch {
            // An identity store or provider failure cannot authorize anything.
        }
        if (!verified)
            throw new Error('Computer Use was not granted: an IM grant must come from a direct message by the ' +
                'verified creator of this Bunny Bot. Dispatch without computer_use, or ask the user to ' +
                'authorize it from the desktop.');
    }
    const confirmationRequired = ports.confirmationRequired?.(grant) ?? COMPUTER_USE_GRANT_CONFIRMATION[grant.source];
    if (confirmationRequired && (await ports.confirm?.({ grant, title })) !== true)
        throw new Error('Computer Use was not granted: the user did not confirm it for this task.');
}
/** Saves the task Session's Computer Use selection; refuses when it cannot be saved. */
export async function saveComputerUseGrant(ports, sessionId) {
    if (!ports || !(await ports.save(sessionId)))
        throw new Error('Computer Use could not be enabled for this task: it is turned off or unavailable on this ' +
            'computer. Dispatch without computer_use, or ask the user to turn Computer Use on first.');
}
//# sourceMappingURL=task-preparation.js.map