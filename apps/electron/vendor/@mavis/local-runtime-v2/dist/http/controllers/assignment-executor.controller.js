import { AssignmentExecutorError, USER_UPLOAD_HEADER, } from '../../service/assignment/index.js';
import { SessionServiceError, } from '../../service/session-system/index.js';
import { normalizeModelSelection } from '../../service/turn-system/index.js';
import { AppError } from '../errors.js';
import { AssignmentExecutorControllerBase } from '../generated/assignment-executor-controller-base.gen.js';
function userUploadReceipts(ctx) {
    const receipts = !ctx.fromRemoteControl && ctx.requestHeaders?.get(USER_UPLOAD_HEADER);
    return receipts ? { userUploadReceipts: receipts } : {};
}
const VALID_DELIVERIES = new Set(['steer', 'queue']);
const VALID_CLOSE_STATES = new Set(['completed', 'cancelled', 'taken_over']);
const VALID_RUN_LOCATIONS = new Set(['current', 'new-worktree']);
/**
 * DesktopService HTTP controller for SSH Bunny external assignment execution.
 * Validates request payloads, delegates business logic to {@link ExternalAssignmentExecutor},
 * and maps structured executor errors into HTTP status + AppError keys.
 */
export class AssignmentExecutorController extends AssignmentExecutorControllerBase {
    executor;
    constructor(executor) {
        super();
        this.executor = executor;
    }
    async executeAssignment(_ctx, req) {
        const sessionId = requireNonEmptyString(req.sessionId, 'session_id');
        const projectDir = requireNonEmptyString(req.projectDir, 'project_dir');
        const title = requireNonEmptyString(req.title, 'title');
        const content = requireNonEmptyString(req.content, 'content');
        const coordinator = parseCoordinator(req.coordinator);
        const reminder = parseReminder(req.reminder);
        const runLocation = parseRunLocation(req.runLocation);
        const model = parseModelSelection(req.model);
        const result = await invokeExecutor(() => this.executor.execute({
            sessionId,
            coordinator,
            projectDir,
            ...(runLocation ? { runLocation } : {}),
            title,
            content,
            reminder,
            ...(req.agentName ? { agentName: req.agentName } : {}),
            ...(model ? { model } : {}),
            ...(req.permissionMode ? { permissionMode: req.permissionMode } : {}),
            ...(req.attachmentPaths ? { attachmentPaths: req.attachmentPaths } : {}),
            ...userUploadReceipts(_ctx),
            ...(req.skills ? { skills: req.skills } : {}),
            ...(req.reuseWorkspaceDir?.trim()
                ? { reuseWorkspaceDir: req.reuseWorkspaceDir.trim() }
                : {}),
        }));
        return {
            sessionId: result.sessionId,
            workspaceDir: result.workspaceDir,
            runLocation: result.runLocation,
            reused: result.reused,
            executorId: result.executorId,
        };
    }
    async continueAssignment(_ctx, req) {
        const sessionId = requireNonEmptyString(req.sessionId, 'session_id');
        const content = requireNonEmptyString(req.content, 'content');
        const idempotencyKey = requireNonEmptyString(req.idempotencyKey, 'idempotency_key');
        const delivery = parseDelivery(req.delivery);
        const reminder = req.reminder ? parseReminder(req.reminder) : undefined;
        const result = await invokeExecutor(() => this.executor.continue({
            sessionId,
            content,
            delivery,
            idempotencyKey,
            ...(req.attachmentPaths ? { attachmentPaths: req.attachmentPaths } : {}),
            ...userUploadReceipts(_ctx),
            ...(reminder ? { reminder } : {}),
        }));
        return {
            mode: result.mode,
            ...(result.turnId ? { turnId: result.turnId } : {}),
        };
    }
    async closeAssignment(_ctx, req) {
        const sessionId = requireNonEmptyString(req.sessionId, 'session_id');
        const state = parseCloseState(req.state);
        const result = await invokeExecutor(() => this.executor.close({
            sessionId,
            state,
            interrupt: Boolean(req.interrupt),
        }));
        return {
            closed: result.closed,
            interrupted: result.interrupted,
        };
    }
    async pullAssignmentEvents(_ctx, req) {
        const coordinatorId = requireNonEmptyString(req.coordinatorId, 'coordinator_id');
        const afterSeq = requireNonNegativeInt(req.afterSeq, 'after_seq');
        const limit = requirePositiveInt(req.limit, 'limit');
        const result = await invokeExecutor(() => this.executor.pullEvents({ coordinatorId, afterSeq, limit }));
        return {
            events: result.events.map(toWireEvent),
            gap: result.gap,
            lastSeq: result.lastSeq,
            executorId: result.executorId,
        };
    }
    async ackAssignmentEvents(_ctx, req) {
        const coordinatorId = requireNonEmptyString(req.coordinatorId, 'coordinator_id');
        const upToSeq = requireNonNegativeInt(req.upToSeq, 'up_to_seq');
        const result = await invokeExecutor(() => this.executor.ackEvents({ coordinatorId, upToSeq }));
        return { ok: result.ok };
    }
    async getAssignmentExecution(_ctx, req) {
        if (!Array.isArray(req.sessionIds)) {
            throw new AppError(400, 'ASSIGNMENT_INVALID_ARGUMENT', 'session_ids must be an array');
        }
        const sessionIds = req.sessionIds
            .filter((id) => typeof id === 'string' && id.trim().length > 0)
            .map((id) => id.trim());
        const result = await invokeExecutor(() => this.executor.execution(sessionIds));
        return {
            executions: result.executions.map(toWireExecution),
            executorId: result.executorId,
        };
    }
}
function mapSessionServiceError(error) {
    const statusByReason = {
        'agent-not-found': 404,
        'parent-not-found': 404,
        'session-not-found': 404,
        'session-busy': 409,
        'session-id-conflict': 409,
        'maintenance-lease-lost': 503,
        'workspace-required': 400,
        'invalid-session-kind': 400,
        'parent-required': 400,
        'run-location-invalid': 422,
        'runtime-unsupported': 422,
        'content-policy-rejected': 422,
        'memory-recall-locked': 422,
        'task-agent-capture-unavailable': 422,
    };
    const status = statusByReason[error.reason] ?? 422;
    const key = `ASSIGNMENT_${error.reason.replaceAll('-', '_').toUpperCase()}`;
    return new AppError(status, key, error.message);
}
async function invokeExecutor(run) {
    try {
        return await run();
    }
    catch (error) {
        if (error instanceof AppError)
            throw error;
        if (error instanceof AssignmentExecutorError) {
            const detailSuffix = error.details ? ` ${JSON.stringify(error.details)}` : '';
            throw new AppError(error.status, error.code, `${error.message}${detailSuffix}`);
        }
        if (error instanceof SessionServiceError) {
            throw mapSessionServiceError(error);
        }
        throw error;
    }
}
function requireNonEmptyString(value, field) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new AppError(400, 'ASSIGNMENT_INVALID_ARGUMENT', `${field} is required`);
    }
    return value.trim();
}
function requireNonNegativeInt(value, field) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new AppError(400, 'ASSIGNMENT_INVALID_ARGUMENT', `${field} must be a non-negative integer`);
    }
    return value;
}
function requirePositiveInt(value, field) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
        throw new AppError(400, 'ASSIGNMENT_INVALID_ARGUMENT', `${field} must be a positive integer`);
    }
    return value;
}
function parseRunLocation(value) {
    if (value === undefined || value === '')
        return undefined;
    if (typeof value !== 'string' || !VALID_RUN_LOCATIONS.has(value)) {
        throw new AppError(400, 'ASSIGNMENT_INVALID_ARGUMENT', 'run_location must be current or new-worktree');
    }
    return value;
}
function parseDelivery(value) {
    if (typeof value !== 'string' || !VALID_DELIVERIES.has(value)) {
        throw new AppError(400, 'ASSIGNMENT_INVALID_ARGUMENT', 'delivery must be steer or queue');
    }
    return value;
}
function parseCloseState(value) {
    if (typeof value !== 'string' || !VALID_CLOSE_STATES.has(value)) {
        throw new AppError(400, 'ASSIGNMENT_INVALID_ARGUMENT', 'state must be completed, cancelled, or taken_over');
    }
    return value;
}
function parseCoordinator(value) {
    if (!value || typeof value !== 'object') {
        throw new AppError(400, 'ASSIGNMENT_INVALID_ARGUMENT', 'coordinator is required');
    }
    return {
        coordinatorId: requireNonEmptyString(value.coordinatorId, 'coordinator.coordinator_id'),
        deviceName: typeof value.deviceName === 'string' ? value.deviceName : '',
        sessionId: requireNonEmptyString(value.sessionId, 'coordinator.session_id'),
        agentName: requireNonEmptyString(value.agentName, 'coordinator.agent_name'),
        agentDisplayName: typeof value.agentDisplayName === 'string' ? value.agentDisplayName : '',
    };
}
const REMINDER_OPTIONAL_STRING_KEYS = [
    'userWords',
    'worklineName',
    'reviewOfTitle',
    'overallGoal',
    'conventions',
    'contextExcerpt',
];
function parseReminder(value) {
    if (!value || typeof value !== 'object') {
        throw new AppError(400, 'ASSIGNMENT_INVALID_ARGUMENT', 'reminder is required');
    }
    const optional = {};
    for (const key of REMINDER_OPTIONAL_STRING_KEYS) {
        const v = value[key];
        if (typeof v === 'string' && v)
            optional[key] = v;
    }
    return {
        title: requireNonEmptyString(value.title, 'reminder.title'),
        doneWhen: Array.isArray(value.doneWhen)
            ? value.doneWhen.filter((item) => typeof item === 'string')
            : [],
        ...optional,
        ...(Array.isArray(value.globalConstraints)
            ? {
                globalConstraints: value.globalConstraints.filter((item) => typeof item === 'string'),
            }
            : {}),
    };
}
function parseModelSelection(input) {
    if (!input)
        return undefined;
    const providerId = input.providerId?.trim();
    const modelId = input.modelId?.trim();
    if (!providerId && !modelId)
        return undefined;
    if (!providerId || !modelId) {
        throw new AppError(400, 'ASSIGNMENT_INVALID_ARGUMENT', 'model requires both provider_id and model_id');
    }
    try {
        return normalizeModelSelection({ ...input, providerId, modelId });
    }
    catch (error) {
        throw new AppError(400, 'ASSIGNMENT_INVALID_ARGUMENT', String(error));
    }
}
function toWireEvent(event) {
    return {
        seq: event.seq,
        sessionId: event.sessionId,
        ...(event.turnId ? { turnId: event.turnId } : {}),
        kind: event.kind,
        atMs: event.atMs,
        payloadJson: event.payloadJson,
    };
}
function toWireExecution(view) {
    return {
        sessionId: view.sessionId,
        sessionStatus: view.sessionStatus,
        archived: view.archived,
        title: view.title,
        workspaceDir: view.workspaceDir,
        state: view.state,
        pendingPermissionCount: view.pendingPermissionCount,
        pendingQuestionCount: view.pendingQuestionCount,
        ...(view.waitingDetail ? { waitingDetail: view.waitingDetail } : {}),
        ...(view.turnStartedAt !== undefined ? { turnStartedAt: view.turnStartedAt } : {}),
        ...(view.turnEndedAt !== undefined ? { turnEndedAt: view.turnEndedAt } : {}),
        ...(view.error ? { error: view.error } : {}),
        runningBackgroundTask: view.runningBackgroundTask,
        closed: view.closed,
        ...(view.gitBranch ? { gitBranch: view.gitBranch } : {}),
        ...(view.gitAheadCount !== undefined ? { gitAheadCount: view.gitAheadCount } : {}),
        ...(view.gitDirtyCount !== undefined ? { gitDirtyCount: view.gitDirtyCount } : {}),
    };
}
//# sourceMappingURL=assignment-executor.controller.js.map