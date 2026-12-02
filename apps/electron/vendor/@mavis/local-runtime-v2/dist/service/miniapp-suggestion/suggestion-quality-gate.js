import { ToolCallStatus } from '@mavis/agent-core/protocol/agent-message';
import { miniAppSuggestionFromText, readMiniAppSuggestionResult, } from '@mavis/shared/miniapp-suggestion';
import { createHash } from 'node:crypto';
export const REVIEW_NEEDS_TURN = Symbol('miniapp review needs turn');
const REVIEW_TIMEOUT = Symbol('miniapp review timeout');
/**
 * Owns optional review work, outside the account persistence transaction.
 * Returns a provisional source revision. The caller revalidates it against committed
 * messages before marking the recommendation reviewed, including when retrying.
 */
export class SuggestionQualityGate {
    timeoutMs;
    attempts = new Map();
    closed = false;
    constructor(timeoutMs = 30_000) {
        this.timeoutMs = timeoutMs;
    }
    review(input) {
        if (this.closed)
            return Promise.resolve(undefined);
        for (const [key, attempt] of this.attempts) {
            if (Date.now() - attempt.createdAt > 600_000) {
                attempt.controller.abort();
                this.attempts.delete(key);
            }
        }
        const key = JSON.stringify([input.accountId, input.requestId]);
        const binding = JSON.stringify([input.sessionId, input.messageId]);
        const previous = this.attempts.get(key);
        if (previous) {
            if (previous.binding !== binding)
                return Promise.resolve(undefined);
            if (previous.controller.signal.reason !== REVIEW_TIMEOUT)
                return previous.controller.signal.aborted ? Promise.resolve(undefined) : previous.result;
            this.attempts.delete(key);
        }
        if (this.attempts.size >= 512)
            return Promise.resolve(undefined);
        const controller = new AbortController();
        // Defer evaluation until the entry is installed, including for synchronous cancellation.
        const result = (async () => {
            await Promise.resolve();
            const verdict = await this.evaluate(input.readSource, controller);
            if ((verdict === undefined || verdict === REVIEW_NEEDS_TURN) &&
                !controller.signal.aborted &&
                this.attempts.get(key)?.controller === controller)
                this.attempts.delete(key);
            return verdict;
        })();
        this.attempts.set(key, { binding, controller, result, createdAt: Date.now() });
        return result;
    }
    isActive(accountId, requestId) {
        const attempt = this.attempts.get(JSON.stringify([accountId, requestId]));
        return !this.closed && !!attempt && !attempt.controller.signal.aborted;
    }
    cancel(accountId, requestId) {
        this.attempts.get(JSON.stringify([accountId, requestId]))?.controller.abort();
    }
    async close() {
        this.closed = true;
        const attempts = [...this.attempts.values()];
        for (const attempt of attempts)
            attempt.controller.abort();
        await Promise.all(attempts.map((attempt) => attempt.result));
        this.attempts.clear();
    }
    async evaluate(readSource, controller) {
        if (controller.signal.aborted)
            return undefined;
        const timer = setTimeout(() => controller.abort(REVIEW_TIMEOUT), this.timeoutMs);
        let onAbort = () => { };
        const cancelled = new Promise((resolve) => {
            onAbort = () => resolve(undefined);
            controller.signal.addEventListener('abort', onAbort, { once: true });
        });
        const work = async () => {
            const source = await readSource(controller.signal);
            if (!source?.revision || controller.signal.aborted)
                return undefined;
            const verdict = await source.review(controller.signal);
            if (controller.signal.aborted || verdict === 'unavailable')
                return undefined;
            if (verdict === 'needs_turn')
                return REVIEW_NEEDS_TURN;
            return verdict ? source.revision : false;
        };
        const guardedWork = async () => {
            try {
                return await work();
            }
            catch {
                return undefined;
            }
        };
        try {
            // A misbehaving provider that ignores AbortSignal cannot hold admission/shutdown open.
            return await Promise.race([guardedWork(), cancelled]);
        }
        finally {
            clearTimeout(timer);
            controller.signal.removeEventListener('abort', onAbort);
        }
    }
}
function committedMiniAppSuggestion(message) {
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls))
        return undefined;
    const call = message.tool_calls.at(-1);
    return call?.tool_name === 'wrap_up' && call.tool_call_status === ToolCallStatus.Finished
        ? readMiniAppSuggestionResult(call.tool_call_result_data)
        : undefined;
}
/** Only complete text histories are supported; never silently truncate audit evidence. */
export function miniAppReviewMaterial(messages) {
    const latest = messages.at(-1);
    const proposal = latest && committedMiniAppSuggestion(latest);
    const suggestion = proposal ??
        (latest?.finish_reason === 'stop' && typeof latest.msg_content === 'string'
            ? miniAppSuggestionFromText(latest.msg_content)
            : undefined);
    if (!suggestion)
        return undefined;
    const artifact = acceptedArtifact(messages);
    if (!artifact)
        return undefined;
    const requirements = messages.filter((message) => message.role === 'user');
    if (requirements.some((message) => typeof message.msg_content !== 'string' || !message.msg_content.trim()))
        return undefined;
    const tools = artifactTools(messages, artifact.turn_id);
    if (!tools)
        return undefined;
    const original = {
        requirements: requirements.map((message, index) => ({
            id: `U${index + 1}`,
            text: message.msg_content,
        })),
        artifact: artifact.msg_content
            .split('\n')
            .map((text, index) => ({ id: `A${index + 1}`, text }))
            .filter((line) => line.text.trim()),
    };
    const material = JSON.stringify({
        ...original,
        tools,
        suggestion: Object.entries(suggestion).map(([field, text], index) => ({
            id: `B${index + 1}`,
            field,
            text,
        })),
    });
    if (material.length > 100000)
        return undefined;
    return {
        material,
        legacyTag: !proposal,
        revision: createHash('sha256').update(material).digest('hex'),
        authoringReference: JSON.stringify(original),
    };
}
function artifactTools(messages, turnId) {
    const tools = [];
    if (typeof turnId !== 'string')
        return undefined;
    for (const message of messages.filter((row) => row.turn_id === turnId)) {
        if (message.tool_calls === undefined)
            continue;
        if (!Array.isArray(message.tool_calls))
            return undefined;
        for (const call of message.tool_calls) {
            if (!call || typeof call.tool_name !== 'string')
                return undefined;
            tools.push({ id: `T${tools.length + 1}`, name: call.tool_name });
        }
    }
    return tools;
}
function acceptedArtifact(messages) {
    const reversedApprovalIndex = [...messages]
        .reverse()
        .findIndex((message) => message.role === 'user');
    const approvalIndex = reversedApprovalIndex < 0 ? -1 : messages.length - reversedApprovalIndex - 1;
    if (approvalIndex < 1)
        return undefined;
    // A completed recommendation ends the search even if its tool result and
    // acknowledgement occupy separate messages.
    const artifact = messages
        .slice(0, approvalIndex)
        .reverse()
        .find((message) => message.role === 'assistant' &&
        (committedMiniAppSuggestion(message) ||
            (message.finish_reason === 'stop' && typeof message.msg_content === 'string')));
    if (typeof artifact?.msg_content !== 'string' ||
        !artifact.msg_content.trim() ||
        committedMiniAppSuggestion(artifact) ||
        artifact.msg_content.includes('<genui-miniapp-suggestion'))
        return undefined;
    if (!messages.slice(0, messages.indexOf(artifact)).some((row) => row.role === 'user'))
        return undefined;
    return { ...artifact, msg_content: artifact.msg_content };
}
//# sourceMappingURL=suggestion-quality-gate.js.map