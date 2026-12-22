// Contract admission rules: ./global-events/README.md
export const GLOBAL_EVENT_TYPES = [
    'miniapp.launchpad.updated',
    'quota.auto_resume.updated',
    'background_task.updated',
    'bunny.greeting.updated',
    'assignment.updated',
    'workline.updated',
    'agent.created',
    'agent.updated',
    'project.icon_updated',
    'project.metadata_updated',
    'sidebar.changed',
    'ui.request',
    'ui.request.cancelled',
    'session.created',
    'session.visibility_updated',
    'session.deleted',
    'session.pinned_updated',
    'session.title_updated',
    'session.model_updated',
    'session.workspace_updated',
    'session.interaction_mode.changed',
    'session.start',
    'session.finish',
    'session.error',
    'session.abort',
    'subagent.execution',
    'session.queue.updated',
    'session.compaction.started',
    'session.compaction.completed',
    'session.compaction.failed',
    'session.llm_retry',
    'session.background_task_wait',
    'permission.ask',
    'permission.resolved',
    'config.permission_mode.changed',
    'config.browser_use_tooling.changed',
    'questionnaire.ask',
    'questionnaire.state',
    'questionnaire.dismiss',
    'questionnaire.superseded',
    'message.rewind',
    'turn.prompt_suggestion.generated',
    'turn.prompt_suggestion.status',
    'notification.read',
    'notification.refresh',
    'content.retry.exceeded',
    'content.review.slow',
    'rotation.completed',
    'thread_goal.updated',
    'thread_goal.cleared',
    'thread_goal.objective_updated_steering',
    'workspace.git.changed',
    'workspace.worktree.progress',
    'model_access.dev_requests_updated',
    'mcp.auth_updated',
    'mcp.auth_required',
    'merge_request.updated',
];
/** A committed business result remains primary when event publication or reporting fails. */
export function publishBestEffort(publisher, event, onFailure) {
    try {
        publisher(event);
    }
    catch (error) {
        try {
            onFailure?.(event, error);
        }
        catch {
            // A committed business result remains primary.
        }
    }
}
const GLOBAL_EVENT_TYPE_SET = new Set(GLOBAL_EVENT_TYPES);
export function isGlobalEventType(value) {
    return typeof value === 'string' && GLOBAL_EVENT_TYPE_SET.has(value);
}
/** Decode the generated Thrift/SSE frame without duplicating every payload schema at runtime. */
export function decodeGlobalEventFrame(frame) {
    if (!isRecord(frame) || !isTimestamp(frame.timestamp))
        return undefined;
    if (frame.kind === 'heartbeat') {
        return { kind: 'heartbeat', timestamp: frame.timestamp };
    }
    if (frame.kind !== 'event' ||
        frame.source !== 'local-runtime' ||
        !isGlobalEventType(frame.type) ||
        typeof frame.payloadJson !== 'string') {
        return undefined;
    }
    let payload;
    try {
        payload = JSON.parse(frame.payloadJson);
    }
    catch {
        return undefined;
    }
    if (!isRecord(payload))
        return undefined;
    return {
        kind: 'event',
        event: {
            type: frame.type,
            timestamp: frame.timestamp,
            source: 'local-runtime',
            payload,
        },
    };
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isTimestamp(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
//# sourceMappingURL=global-events.js.map