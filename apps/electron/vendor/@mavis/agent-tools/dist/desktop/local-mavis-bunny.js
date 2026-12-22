import { z } from 'zod';
import { RETIRED_SPACE_UPDATE_FIELD_ERROR } from './local-mavis-coordinator-text.js';
import { idString, LocalMavisValidationError, optionalString, requireSessionAdapter, success, } from './local-mavis-shared.js';
const worklineCreateSchema = z
    .object({
    name: idString,
    goal: optionalString,
    projects: z.array(idString).optional(),
})
    .strict();
/**
 * The space memory fields `space update` used to take. They now live in context.md's
 * `<summary>`; passing one is a clear error instead of a silent drop.
 */
const RETIRED_SPACE_UPDATE_FIELDS = ['instructions', 'decisions', 'next_steps'];
// The create shape with every field optional. Written out instead of
// `.partial()`, which would wrap the already-optional goal and projects a
// second time, a construct the JSON Schema conversion cannot express.
const worklineUpdateSchema = z
    .object({ space_id: idString, ...worklineCreateSchema.shape, name: optionalString })
    .passthrough()
    .superRefine((value, context) => {
    const retired = RETIRED_SPACE_UPDATE_FIELDS.filter((field) => field in value);
    if (retired.length)
        context.addIssue({
            code: z.ZodIssueCode.custom,
            path: [retired[0]],
            message: RETIRED_SPACE_UPDATE_FIELD_ERROR,
        });
    const unknown = Object.keys(value).filter((key) => key !== 'space_id' &&
        !(key in worklineCreateSchema.shape) &&
        !RETIRED_SPACE_UPDATE_FIELDS.includes(key));
    if (unknown.length)
        context.addIssue({ code: z.ZodIssueCode.unrecognized_keys, keys: unknown });
});
const contextReadSchema = z.object({ space_id: idString }).strict();
/** Same limit and the same count (string length) as the runtime's SPACE_CONTEXT_SUMMARY_LIMIT. */
export const SPACE_CONTEXT_SUMMARY_MAX = 32000;
/**
 * An over-long summary says how long it is and how much to cut, so Bunny can shorten it in
 * one go instead of guessing. The error map keeps `.max()` as a plain check, so the JSON
 * schema the run_code SDK prints still carries maxLength.
 */
const contextSummarySchema = z
    .string({
    errorMap: (issue, ctx) => issue.code === z.ZodIssueCode.too_big && typeof ctx.data === 'string'
        ? { message: spaceContextSummaryTooLong(ctx.data.length) }
        : { message: ctx.defaultError },
})
    .max(SPACE_CONTEXT_SUMMARY_MAX);
const contextSectionSchema = z
    .object({ heading: z.string().trim().min(1), content: z.string() })
    .strict();
const contextWriteSchema = z
    .object({
    space_id: idString,
    summary: contextSummarySchema.optional(),
    sections: z.array(contextSectionSchema).min(1).optional(),
    revision: idString,
    end_turn: z.boolean().optional(),
})
    .strict()
    .refine((value) => (value.summary === undefined) !== (value.sections === undefined), {
    message: 'summary 和 sections 只给一个：整份改写用 summary，只改几节用 sections',
});
function spaceContextSummaryTooLong(length) {
    return `当前 ${length} 个字符，上限 ${SPACE_CONTEXT_SUMMARY_MAX}，至少要删掉 ${length - SPACE_CONTEXT_SUMMARY_MAX} 个字符`;
}
const worklineDeleteSchema = z.object({ space_id: idString }).strict();
const worklineMergeSchema = z
    .object({
    source_space_ids: z.array(idString.describe('Active source space ID to merge from')).min(1),
    target_space_id: idString,
    name: optionalString,
    goal: optionalString,
    projects: z.array(idString.describe('Associated project path')).optional(),
})
    .strict();
const splitTargetSchema = z
    .object({
    name: idString.describe('Name of the new split target space'),
    goal: optionalString.describe('Optional goal for the new split target space'),
    projects: z
        .array(idString.describe('Associated project path'))
        .optional()
        .describe('Optional associated projects; defaults to inheriting source space projects'),
    session_ids: z
        .array(idString.describe('Dispatched task or linked ordinary session ID to move'))
        .optional()
        .describe('Task or linked ordinary session IDs from source_space_id to allocate to this target'),
    import_ids: z
        .array(idString.describe('Imported material ID or asset key to move'))
        .optional()
        .describe('Space-level imported material IDs from source_space_id to allocate to this target'),
})
    .strict();
const worklineSplitSchema = z
    .object({
    source_space_id: idString,
    targets: z.array(splitTargetSchema).min(1),
    source_name: optionalString,
    source_goal: optionalString,
    delete_source: z.boolean().optional(),
})
    .strict();
const worklineMoveTaskSchema = z
    .object({
    target_space_id: idString,
    session_ids: z.array(idString.describe('Dispatched task session ID to move')).min(1),
})
    .strict();
const worklineLinkSessionSchema = z
    .object({
    space_id: idString,
    session_id: idString,
})
    .strict();
const worklineUnlinkSessionSchema = z
    .object({
    session_id: idString,
    space_id: optionalString,
})
    .strict();
const worklineLedgerReadSchema = z
    .object({
    space_id: idString,
    limit: z.number().int().min(1).max(100).optional(),
    cursor: optionalString,
})
    .strict();
const taskModelSetSchema = z.object({ model: idString }).strict();
export const BUNNY_MAVIS_COMMAND_SCHEMAS = {
    'space create': worklineCreateSchema.pick({ name: true, goal: true, projects: true }),
    'space update': worklineUpdateSchema,
    'space delete': worklineDeleteSchema,
    'space merge': worklineMergeSchema,
    'space split': worklineSplitSchema,
    'space move task': worklineMoveTaskSchema,
    'space link session': worklineLinkSessionSchema,
    'space unlink session': worklineUnlinkSessionSchema,
    'space ledger read': worklineLedgerReadSchema,
    'space list': z.object({}).strict(),
    'space get': z.object({ space_id: idString }).strict(),
    'space context read': contextReadSchema,
    'space context write': contextWriteSchema,
    'task model list': z.object({}).strict(),
    'task model set': taskModelSetSchema,
};
export const BUNNY_MAVIS_COMMAND_HANDLERS = {
    'space create': handleWorklineCreate,
    'space update': handleWorklineUpdate,
    'space delete': handleWorklineDelete,
    'space merge': handleWorklineMerge,
    'space split': handleWorklineSplit,
    'space move task': handleWorklineMoveTask,
    'space link session': handleWorklineLinkSession,
    'space unlink session': handleWorklineUnlinkSession,
    'space ledger read': handleWorklineLedgerRead,
    'space list': handleWorklineList,
    'space get': handleWorklineGet,
    'space context read': handleContextRead,
    'space context write': handleContextWrite,
    'task model list': handleTaskModelList,
    'task model set': handleTaskModelSet,
};
/**
 * The createAssignment request of `assignment_create`.
 * `project` is passed through as given; the other optional fields are sent only when set,
 * and an empty string counts as unset.
 */
export function buildCreateAssignmentRequest(input) {
    return {
        callerSessionId: input.callerSessionId,
        project: input.project,
        ...(input.space ? { space: input.space } : {}),
        ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
        title: input.title,
        content: input.content,
        ...(input.attachments !== undefined ? { attachments: [...input.attachments] } : {}),
        userWords: input.userWords,
        ...(input.doneWhen !== undefined ? { doneWhen: input.doneWhen } : {}),
        ...(input.agent ? { agent: input.agent } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.reportBack !== undefined ? { reportBack: input.reportBack } : {}),
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ...(input.closesQuestionIds?.length
            ? { closesQuestionIds: [...input.closesQuestionIds] }
            : {}),
        ...(input.reviewOf ? { reviewOf: input.reviewOf } : {}),
        ...(input.callerTurnId ? { callerTurnId: input.callerTurnId } : {}),
        ...(input.originChannel ? { originChannel: input.originChannel } : {}),
        ...(input.computerUse ? { computerUse: input.computerUse } : {}),
    };
}
function requireBunnyCaller(ctx, message) {
    if (ctx.currentCoordinator !== true || !ctx.currentSessionId)
        throw new LocalMavisValidationError(message);
    return ctx.currentSessionId;
}
export const WORKLINE_CALLER_ERROR = 'Only bunny sessions can manage worklines';
function assertNonBlankId(value, fieldName) {
    const trimmed = value.trim();
    if (!trimmed) {
        throw new LocalMavisValidationError(`${fieldName} must be a non-empty string`, {
            field: fieldName,
        });
    }
    return trimmed;
}
function assertNonBlankIdList(values, fieldName) {
    return values.map((item, idx) => assertNonBlankId(item, `${fieldName}[${idx}]`));
}
/** The adapter's optional handler, or an error naming the unavailable capability. */
function requireHandler(ctx, name, unavailable) {
    const handler = requireSessionAdapter(ctx)[name];
    if (!handler)
        throw new Error(unavailable);
    return handler;
}
async function handleWorklineCreate(ctx, args) {
    const callerSessionId = requireBunnyCaller(ctx, WORKLINE_CALLER_ERROR);
    const handler = requireHandler(ctx, 'createWorkline', 'Workline creation is unavailable');
    return success(ctx.command, await handler({ ...args, callerSessionId }));
}
async function handleWorklineUpdate(ctx, args) {
    const callerSessionId = requireBunnyCaller(ctx, WORKLINE_CALLER_ERROR);
    const handler = requireHandler(ctx, 'updateWorkline', 'Workline update is unavailable');
    const { space_id, ...changes } = args;
    return success(ctx.command, await handler({
        callerSessionId,
        workline_id: space_id,
        ...(changes.name !== undefined ? { name: changes.name } : {}),
        ...(changes.goal !== undefined ? { goal: changes.goal } : {}),
        ...(changes.projects !== undefined ? { projects: changes.projects } : {}),
    }));
}
// get and project list report an unavailable handler before checking the caller.
async function handleWorklineGet(ctx, args) {
    const handler = requireHandler(ctx, 'getWorkline', 'Space details are unavailable');
    return success(ctx.command, await handler({
        callerSessionId: requireBunnyCaller(ctx, WORKLINE_CALLER_ERROR),
        spaceId: args.space_id,
    }));
}
async function handleContextRead(ctx, args) {
    const handler = requireHandler(ctx, 'readSpaceContext', 'Space context is unavailable');
    return success(ctx.command, await handler({
        callerSessionId: requireBunnyCaller(ctx, WORKLINE_CALLER_ERROR),
        spaceId: args.space_id,
    }));
}
async function handleContextWrite(ctx, args, signal) {
    const handler = requireHandler(ctx, 'writeSpaceContext', 'Space context is unavailable');
    return success(ctx.command, await handler({
        callerSessionId: requireBunnyCaller(ctx, WORKLINE_CALLER_ERROR),
        spaceId: args.space_id,
        ...(args.summary !== undefined ? { summary: args.summary } : {}),
        ...(args.sections ? { sections: args.sections } : {}),
        revision: args.revision,
        ...(signal ? { signal } : {}),
    }));
}
export const TASK_MODEL_CALLER_ERROR = 'Only bunny sessions can manage the task model';
export function bunnyCommandCallerRefusal(command) {
    return command === 'task model list' || command === 'task model set'
        ? TASK_MODEL_CALLER_ERROR
        : WORKLINE_CALLER_ERROR;
}
async function handleTaskModelList(ctx) {
    const handler = requireHandler(ctx, 'listTaskModels', 'Task model listing is unavailable');
    return success(ctx.command, await handler({ callerSessionId: requireBunnyCaller(ctx, TASK_MODEL_CALLER_ERROR) }));
}
async function handleTaskModelSet(ctx, args) {
    const handler = requireHandler(ctx, 'setTaskModel', 'Task model update is unavailable');
    return success(ctx.command, await handler({
        callerSessionId: requireBunnyCaller(ctx, TASK_MODEL_CALLER_ERROR),
        model: args.model,
    }));
}
async function handleWorklineList(ctx) {
    const callerSessionId = requireBunnyCaller(ctx, WORKLINE_CALLER_ERROR);
    const handler = requireHandler(ctx, 'listWorklines', 'Workline listing is unavailable');
    return success(ctx.command, await handler({ callerSessionId }));
}
async function handleWorklineDelete(ctx, args) {
    const callerSessionId = requireBunnyCaller(ctx, WORKLINE_CALLER_ERROR);
    const handler = requireHandler(ctx, 'deleteWorkline', 'Space deletion is unavailable');
    const spaceId = assertNonBlankId(args.space_id, 'space_id');
    return success(ctx.command, await handler({ callerSessionId, spaceId }));
}
async function handleWorklineMerge(ctx, args) {
    const callerSessionId = requireBunnyCaller(ctx, WORKLINE_CALLER_ERROR);
    const handler = requireHandler(ctx, 'mergeWorklines', 'Space merge is unavailable');
    const sourceSpaceIds = assertNonBlankIdList(args.source_space_ids, 'source_space_ids');
    const targetSpaceId = assertNonBlankId(args.target_space_id, 'target_space_id');
    return success(ctx.command, await handler({
        callerSessionId,
        sourceSpaceIds,
        targetSpaceId,
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.goal !== undefined ? { goal: args.goal } : {}),
        ...(args.projects !== undefined ? { projects: args.projects } : {}),
    }));
}
async function handleWorklineSplit(ctx, args) {
    const callerSessionId = requireBunnyCaller(ctx, WORKLINE_CALLER_ERROR);
    const handler = requireHandler(ctx, 'splitWorkline', 'Space split is unavailable');
    const sourceSpaceId = assertNonBlankId(args.source_space_id, 'source_space_id');
    const targets = args.targets.map((target, idx) => ({
        name: assertNonBlankId(target.name, `targets[${idx}].name`),
        ...(target.goal !== undefined ? { goal: target.goal } : {}),
        ...(target.projects !== undefined ? { projects: target.projects } : {}),
        ...(target.session_ids !== undefined
            ? { sessionIds: assertNonBlankIdList(target.session_ids, `targets[${idx}].session_ids`) }
            : {}),
        ...(target.import_ids !== undefined
            ? { importIds: assertNonBlankIdList(target.import_ids, `targets[${idx}].import_ids`) }
            : {}),
    }));
    return success(ctx.command, await handler({
        callerSessionId,
        sourceSpaceId,
        targets,
        ...(args.source_name !== undefined ? { sourceName: args.source_name } : {}),
        ...(args.source_goal !== undefined ? { sourceGoal: args.source_goal } : {}),
        ...(args.delete_source !== undefined ? { deleteSource: args.delete_source } : {}),
    }));
}
function formatMoveTasksResponse(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return raw;
    const record = raw;
    const targetSpaceId = record.target_space_id ?? record.targetSpaceId;
    const movedSessionIds = record.moved_session_ids ?? record.movedSessionIds;
    const unchangedSessionIds = record.unchanged_session_ids ?? record.unchangedSessionIds;
    return {
        ...record,
        ...(targetSpaceId !== undefined ? { target_space_id: targetSpaceId } : {}),
        ...(movedSessionIds !== undefined ? { moved_session_ids: movedSessionIds } : {}),
        ...(unchangedSessionIds !== undefined ? { unchanged_session_ids: unchangedSessionIds } : {}),
    };
}
async function handleWorklineMoveTask(ctx, args) {
    const callerSessionId = requireBunnyCaller(ctx, WORKLINE_CALLER_ERROR);
    const handler = requireHandler(ctx, 'moveWorklineTasks', 'Task move is unavailable');
    const targetSpaceId = assertNonBlankId(args.target_space_id, 'target_space_id');
    const sessionIds = assertNonBlankIdList(args.session_ids, 'session_ids');
    const result = await handler({
        callerSessionId,
        targetSpaceId,
        sessionIds,
    });
    return success(ctx.command, formatMoveTasksResponse(result));
}
async function handleWorklineLinkSession(ctx, args) {
    const callerSessionId = requireBunnyCaller(ctx, WORKLINE_CALLER_ERROR);
    const handler = requireHandler(ctx, 'linkWorklineSession', 'Session linking is unavailable');
    const spaceId = assertNonBlankId(args.space_id, 'space_id');
    const sessionId = assertNonBlankId(args.session_id, 'session_id');
    return success(ctx.command, await handler({
        callerSessionId,
        spaceId,
        sessionId,
    }));
}
async function handleWorklineUnlinkSession(ctx, args) {
    const callerSessionId = requireBunnyCaller(ctx, WORKLINE_CALLER_ERROR);
    const handler = requireHandler(ctx, 'unlinkWorklineSession', 'Session unlinking is unavailable');
    const sessionId = assertNonBlankId(args.session_id, 'session_id');
    const spaceId = args.space_id !== undefined ? assertNonBlankId(args.space_id, 'space_id') : undefined;
    return success(ctx.command, await handler({
        callerSessionId,
        sessionId,
        ...(spaceId !== undefined ? { spaceId } : {}),
    }));
}
async function handleWorklineLedgerRead(ctx, args) {
    const callerSessionId = requireBunnyCaller(ctx, WORKLINE_CALLER_ERROR);
    const handler = requireHandler(ctx, 'readWorklineLedger', 'Space ledger is unavailable');
    const spaceId = assertNonBlankId(args.space_id, 'space_id');
    return success(ctx.command, await handler({
        callerSessionId,
        spaceId,
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
    }));
}
/** First prompt line that ties a coordinator schedule to one of its task spaces; stored as is. */
const SPACE_MARKER = /^<!-- bunny-space:[A-Za-z0-9_-]+ -->\r?\n/;
/**
 * Prompt of a schedule the coordinator creates with `space`: the marker line ties it to that
 * task space. Only the coordinator passes `space` (the dispatcher rejects it for any other
 * Agent), and only for a schedule that wakes the coordinator itself.
 */
export function coordinatorSchedulePrompt(ctx, agentName, prompt, space) {
    if (space === undefined)
        return prompt;
    if (ctx.currentCoordinator !== true || agentName !== ctx.currentAgentName)
        throw new LocalMavisValidationError('space is only supported for Bunny schedules');
    return `<!-- bunny-space:${space} -->\n${prompt}`;
}
/**
 * The task space of a coordinator schedule lives only in its stored prompt, so replacing that
 * prompt carries the existing marker over, whoever makes the edit; otherwise one edit silently
 * unlinks the space. Whether the schedule is a coordinator's comes from its owner's trusted
 * capability, not from the caller; a host without such Agents never reads the stored schedule.
 */
export async function keepScheduleSpaceMarker(adapter, cronId, prompt, signal) {
    if (!adapter.targetsMainConversation || SPACE_MARKER.test(prompt))
        return prompt;
    const current = (await adapter.getCron({ cronId }, signal)).task;
    if (!current?.agentName || !adapter.targetsMainConversation(current.agentName))
        return prompt;
    const marker = SPACE_MARKER.exec(current.prompt ?? '');
    return marker ? `${marker[0]}${prompt}` : prompt;
}
//# sourceMappingURL=local-mavis-bunny.js.map