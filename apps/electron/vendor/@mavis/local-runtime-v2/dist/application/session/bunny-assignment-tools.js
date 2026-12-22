import { resolveApprovalProject, sessionCreateProject, } from '../../service/assignment/index.js';
import { resolveSpaceContextNoticeHint } from '../../service/coordinator-text/index.js';
import { toAssignmentStateView } from './wire.js';
/**
 * The assignment lifecycle tools bound for Bunny's mavis commands. `called` hears a send once its
 * message was admitted (a rejected one is rolled back) and a stop that took effect.
 * @internal Exported only for focused tests.
 */
export function assignmentTools(service, callbacks = {}) {
    const { dispatched = () => undefined, called = () => undefined, triggerOf = () => 'unknown', summarized = () => undefined, } = callbacks;
    return {
        summarizeAssignments: async (input) => {
            const result = await service.summarize(input);
            summarized(input);
            return result;
        },
        claimAssignmentVerdict: (input) => service.claimVerdict(input),
        cancelAssignment: async ({ reason, ...input }) => ({
            assignment: toAssignmentStateView(await service.setCompletion({
                ...input,
                summary: reason,
                state: 'cancelled',
                by: 'assigner',
            })),
        }),
        stopAssignment: async (input) => {
            const stopped = await service.stop(input);
            called('stop');
            return { assignment: toAssignmentStateView(stopped) };
        },
        resolveAssignmentProject: (caller, toolName, args) => resolveApprovalProject(service, caller, toolName, args),
        // Not a Bunny tool: session_create of any Agent names its project through it.
        resolveSessionProject: (project) => sessionCreateProject(service, project),
        createAssignment: async (input, signal) => {
            signal?.throwIfAborted();
            const accepted = await service.createFromTool({
                ...input,
                trigger: triggerOf(input.callerTurnId),
            });
            if (!accepted.reused)
                dispatched(input);
            return accepted;
        },
        prepareAssignment: async (input, signal) => {
            signal?.throwIfAborted();
            const prepared = await service.prepareSend(input);
            // The session adapter calls this once the message was admitted.
            const admitted = () => called('send', input.reason);
            return Object.assign(prepared, { admitted });
        },
    };
}
/** A changed summary lists the space's open tasks so Bunny notifies each one itself (S9). */
async function openSpaceTasks(assignments, spaceId) {
    return (await assignments.list('bunny', 10000))
        .filter((task) => task.worklineId === spaceId && !task.assignment?.completion && task.state !== 'stopped')
        .map((task) => ({
        sessionId: task.session.sessionId,
        title: task.session.title,
        state: task.state,
    }));
}
/** context.md's `<summary>` is Bunny's to write; a stale revision is a conflict, never an overwrite. */
export function spaceContextTools(options) {
    const { worklines, requireCaller } = options;
    const space = async (callerSessionId, spaceId) => {
        await requireCaller(callerSessionId);
        return (await worklines.get(spaceId)).space.id;
    };
    return {
        readSpaceContext: async ({ callerSessionId, spaceId }) => {
            const { goal, summary, revision, directory } = worklines.readContext(await space(callerSessionId, spaceId));
            return { goal, summary, revision, directory };
        },
        writeSpaceContext: async ({ callerSessionId, spaceId, signal, ...input }) => {
            const id = await space(callerSessionId, spaceId);
            const { summary, sections, revision } = input;
            const written = await worklines.writeContext(id, {
                ...(sections ? { sections, revision } : { summary: summary ?? '', revision }),
                ...(signal ? { signal } : {}),
                callerSessionId,
            });
            options.written(id, { summary: written.summary, revision: written.revision });
            if (!written.changed)
                return { revision: written.revision, changed: false };
            let openTasks = [];
            try {
                openTasks = await openSpaceTasks(options.assignments, id);
            }
            catch (error) {
                options.logger?.warn({ spaceId: id, error: error instanceof Error ? error.message : String(error) }, 'Failed to list open tasks after writing space context; returning written revision');
            }
            return openTasks.length
                ? {
                    revision: written.revision,
                    changed: true,
                    openTasks,
                    hint: resolveSpaceContextNoticeHint(),
                }
                : { revision: written.revision, changed: true, openTasks };
        },
    };
}
//# sourceMappingURL=bunny-assignment-tools.js.map