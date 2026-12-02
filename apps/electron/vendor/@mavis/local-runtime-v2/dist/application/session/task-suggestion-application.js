import { SideChatMutationState, } from '@mavis/thrift-gen/generated/desktop-service/types';
import { SuggestionError, TaskSuggestionService, } from '../../service/session-system/index.js';
/** What each stable failure says; the desktop card shows its code in the user's language instead. */
const FAILURE_MESSAGES = {
    STALE: '建议已变化，请刷新后重试。',
    IMMUTABLE: '建议状态已变化，不能执行此操作。',
    NOT_FOUND: '建议不存在。',
    LIMIT: '建议数量已达上限。',
    INVALID: '建议内容不完整或无效。',
    RECEIPT_CONFLICT: '启动回执不一致，请核对已有任务。',
    UNAVAILABLE: '仅支持当前账号的桌面本地会话。',
    UNCONFIRMED: '任务提交还没确认，可能已经开始执行。请先在侧边栏或已有任务里核对，不要换个执行位置重试。',
};
/**
 * The answer to a stable failure: its code, which the desktop card names in the user's language. The
 * routes give the same answer when they serve no task suggestions to the caller.
 */
export function taskSuggestionFailure(code, cause) {
    const message = FAILURE_MESSAGES[code];
    return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), {
        getResponse: () => new Response(JSON.stringify({ error: message, code: `TASK_SUGGESTION_${code}` }), {
            status: 409,
            headers: { 'Content-Type': 'application/json' },
        }),
    });
}
/** DTO and error boundary of the Desktop task suggestion routes; business state remains in Session System. */
export class TaskSuggestionApplication {
    service;
    constructor(service) {
        this.service = service;
    }
    async listTaskSuggestions(req) {
        return this.invoke(async () => ({ suggestions: await this.service.list(req.sessionId) }));
    }
    async updateTaskSuggestion(req) {
        return this.invoke(async () => ({ suggestion: await this.service.update(req) }));
    }
    async invoke(run) {
        try {
            return await run();
        }
        catch (cause) {
            // Anything else is internal: the error boundary logs it and answers without its message.
            if (!(cause instanceof SuggestionError))
                throw cause;
            throw taskSuggestionFailure(cause.code, cause);
        }
    }
}
/** Long enough for a busy Main conversation, short enough that the card stops spinning. */
const SIDE_CHAT_LAUNCH_TIMEOUT_MS = 60_000;
export function bindTaskSuggestionSubmission(suggestions, turnSystem, sideChat, options = {}) {
    // The same use case as starting a side chat from the composer: it inherits Main's history and
    // takes the side chat default model. Pending answers are polled like the Desktop client does,
    // bounded so a launch that never commits fails instead of holding the request and the card.
    suggestions.bindCreateSideChat(async ({ sourceSessionId, text, clientRequestId }) => {
        const deadline = Date.now() + (options.sideChatTimeoutMs ?? SIDE_CHAT_LAUNCH_TIMEOUT_MS);
        for (;;) {
            const { result } = await sideChat.createSideChat({}, { id: sourceSessionId, content: text, clientRequestId });
            if (result.state === SideChatMutationState.Committed)
                return result.sessionId;
            // Only an explicit Pending is retried; every other state is a response we cannot interpret.
            if (result.state !== SideChatMutationState.Pending)
                throw new SuggestionError('INVALID');
            // The side chat may still commit after this; its first message is not reconciled (README).
            if (Date.now() >= deadline)
                throw new SuggestionError('UNCONFIRMED');
            const delayMs = Math.min(Math.max(Number(result.retryAfterMs ?? 100), 50), 1000);
            await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
    });
    suggestions.bindSubmitTask(async ({ sessionId, text, clientRequestId }) => {
        const result = await turnSystem.turns.submit({
            sessionId,
            allowQueue: true,
            input: { text },
            clientRequestId,
            provenance: { source: 'api', routingFingerprint: `task-suggestion:${clientRequestId}` },
        });
        if (!result.accepted || result.mode !== 'queued')
            throw new SuggestionError('UNCONFIRMED');
        return { itemId: result.queue.itemId };
    });
}
/** Cards render only in the Desktop app, so only its Electron-owned Runtime offers them. */
export function createTaskSuggestionService(host, owner) {
    return new TaskSuggestionService({
        db: host.db,
        owner: () => {
            const current = owner();
            if (!current)
                throw new Error('Session System not ready');
            return current;
        },
        account: () => host.taskSuggestionAccount?.(),
        enabled: () => host.runtimeOwnerKind === 'electron',
        generationEnabled: () => host.modelConfig.read().taskSuggestion?.enabled === true,
    });
}
//# sourceMappingURL=task-suggestion-application.js.map