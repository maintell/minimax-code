import { settleInBackground } from '../../service/plugin-system/index.js';
import { buildBackgroundTaskDeliveryPrompt } from '../../service/background-task/index.js';
import { createHash, randomUUID } from 'node:crypto';
import { ConversationTurnRejectedError, } from '@mavis/conversation-contract';
import { backgroundTaskNotificationReceiptId, } from '@mavis/agent-tools/desktop';
export async function startConversationBackgroundTaskDeliveryTurn(input) {
    let held;
    try {
        const steered = await input.conversation.ingress.steer(buildSteerRequest(input, (decision) => {
            held = decision;
        }));
        // Delivery only needs the admission ACK; the owner Turn keeps running.
        if (steered.mode === 'activated') {
            observeActivatedDeliveryTurn(input.host, input.ownerSessionId, steered, input.onActivatedTurnFailed);
        }
        return held ?? 'delivered';
    }
    catch (error) {
        if (held)
            return held;
        return classifyDeliveryError(input.host, input.ownerSessionId, input.batchTaskIds, error);
    }
}
function buildSteerRequest(input, onHeld) {
    const { holdAtAdmission } = input;
    const base = buildBackgroundTaskDeliveryInput({
        ownerSessionId: input.ownerSessionId,
        tasks: input.tasks,
        batchTaskIds: input.batchTaskIds,
        observedTerminalCount: input.observedTerminalCount,
        requestedTurnId: `turn_task_delivery_${randomUUID()}`,
        ...(input.replyChannel ? { replyChannel: input.replyChannel } : {}),
        ...(input.deliveryAttempt ? { deliveryAttempt: input.deliveryAttempt } : {}),
    });
    if (!holdAtAdmission)
        return base;
    return {
        ...base,
        preDelivery: {
            accept: async (admission) => {
                const decision = await holdAtAdmission(admission);
                if (decision) {
                    onHeld(decision);
                    throw new BackgroundDeliveryWithheldError(decision);
                }
            },
        },
    };
}
function observeActivatedDeliveryTurn(host, ownerSessionId, steered, onActivatedTurnFailed) {
    settleInBackground((async () => {
        try {
            const settled = await steered.completion;
            if (settled &&
                typeof settled === 'object' &&
                settled.status === 'failed') {
                const detail = typeof settled.errorMessage === 'string'
                    ? settled.errorMessage
                    : 'Activated background delivery turn settled as failed';
                host.matrixLogger?.warn({ sessionId: ownerSessionId, turnId: steered.turnId }, `Background task delivery Turn failed: ${detail}`);
                onActivatedTurnFailed?.(new Error(detail));
            }
        }
        catch (error) {
            host.matrixLogger?.warn({ sessionId: ownerSessionId, turnId: steered.turnId }, `Background task delivery Turn failed: ${String(error)}`);
            if (error?.name !== 'AbortError') {
                onActivatedTurnFailed?.(error);
            }
        }
    })());
}
function classifyDeliveryError(host, ownerSessionId, batchTaskIds, error) {
    if (error instanceof ConversationTurnRejectedError)
        return 'busy';
    try {
        host.matrixLogger?.warn({ sessionId: ownerSessionId, turnId: batchDeliveryIdentity(batchTaskIds) }, `Local background task delivery failed for ${batchTaskIds.join(', ')}: ${error instanceof Error ? error.message : String(error)}`);
    }
    catch {
        // Diagnostic failures must not change the transport result or abandon retries.
    }
    return 'failed';
}
class BackgroundDeliveryWithheldError extends Error {
    result;
    name = 'AbortError';
    constructor(result) {
        super('Background task delivery was withheld at final admission');
        this.result = result;
    }
}
export function buildBackgroundTaskDeliveryInput(input) {
    const displayTasks = input.tasks
        .filter((task) => task.kind === 'bash')
        .map((task) => ({
        taskId: task.taskId,
        name: task.description?.trim() || task.taskId,
        status: task.status,
    }));
    const continuedFromTurnId = backgroundTaskOriginTurnId(input.tasks);
    const retrySuffix = input.deliveryAttempt && input.deliveryAttempt > 0 ? `:retry${input.deliveryAttempt}` : '';
    return {
        sessionId: input.ownerSessionId,
        source: 'background-task',
        requestedTurnId: input.requestedTurnId,
        producerId: 'background-task-delivery',
        idempotencyKey: `${batchDeliveryIdentity(input.batchTaskIds)}${retrySuffix}`,
        receiptAliases: input.tasks.map((task) => `${backgroundTaskNotificationReceiptId(task.taskId)}${retrySuffix}`),
        ...(displayTasks.length
            ? {
                activationDisplayContent: displayTasks
                    .map((task) => `Background task “${task.name}”: ${task.status}.`)
                    .join('\n'),
            }
            : {}),
        message: {
            content: buildBackgroundTaskDeliveryPrompt(input.tasks),
            attachments: [],
            hideUserMessage: true,
            origin: {
                kind: 'background-task-terminal',
                taskIds: input.tasks.map((task) => task.taskId),
                observedTerminalCount: input.observedTerminalCount,
                ...(displayTasks.length ? { tasks: displayTasks } : {}),
                // Read back by the final-reply observer from the Turn's source; AgentHost drops it.
                ...(input.replyChannel ? { replyChannel: input.replyChannel } : {}),
                ...(continuedFromTurnId ? { continuedFromTurnId } : {}),
            },
        },
    };
}
function taskOriginTurnId(task) {
    const continued = task.metadata?.['continuedFromTurnId'];
    if (typeof continued === 'string' && continued.length > 0)
        return continued;
    const parent = task.metadata?.['parentTurnId'];
    return typeof parent === 'string' && parent.length > 0 ? parent : undefined;
}
/**
 * Attributes a delivery batch only when every task in the batch shares the same
 * origin turn. Mixed-origin batches stay unattributed so a Bunny-dispatched task
 * is never silently closed as a user round.
 */
function backgroundTaskOriginTurnId(tasks) {
    let sharedOrigin;
    for (const task of tasks) {
        const origin = taskOriginTurnId(task);
        if (!origin)
            return undefined;
        if (sharedOrigin === undefined) {
            sharedOrigin = origin;
        }
        else if (sharedOrigin !== origin) {
            return undefined;
        }
    }
    return sharedOrigin;
}
function batchDeliveryIdentity(taskIds) {
    if (taskIds.length === 1 && taskIds[0])
        return taskIds[0];
    const digest = createHash('sha256')
        .update(JSON.stringify([...taskIds].sort()))
        .digest('hex');
    return `background-task-batch:${digest}`;
}
//# sourceMappingURL=background-task-conversation-delivery.js.map