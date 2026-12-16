import { createHash } from 'node:crypto';
import { sanitizeDisplayAttachment } from '../session-system/index.js';
import { parseBackgroundTaskDeliveryOrigin, } from '../turn-system/index.js';
/**
 * Maps the neutral v1 consumer contract into TurnSystem message delivery.
 */
export function createV1CompatibleTurnSubmission(options) {
    return {
        submit: async (input) => {
            const materialized = await options.attachmentMaterializer.materialize({
                sessionId: input.sessionId,
                ...(input.requestedTurnId ? { turnId: input.requestedTurnId } : {}),
                message: input.message,
            });
            const message = materialized.message;
            return retainAcceptedRegistration(() => options.turns.submit({
                sessionId: input.sessionId,
                input: toAgentInput(message, false),
                provenance: turnProvenance(input),
                allowQueue: input.allowQueue,
                ...(input.queuePlacement ? { queuePlacement: input.queuePlacement } : {}),
                ...(input.requestedTurnId ? { requestedTurnId: input.requestedTurnId } : {}),
                ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
                ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
                ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
                delivery: toDeliveryOptions(message),
            }), (result) => result.accepted, materialized.discardCreated);
        },
        resumeUserInput: async (input) => {
            const materialized = await options.attachmentMaterializer.materialize({
                sessionId: input.sessionId,
                message: input.message,
            });
            const message = materialized.message;
            return retainAcceptedRegistration(() => options.turns.resumeUserInput({
                sessionId: input.sessionId,
                input: toAgentInput(message, false),
                provenance: questionnaireProvenance(input),
                resume: {
                    kind: 'questionnaire',
                    requestId: input.requestId,
                    ...(input.owner ? { owner: input.owner } : {}),
                },
                ...(input.requestedTurnId ? { requestedTurnId: input.requestedTurnId } : {}),
                delivery: toDeliveryOptions(message),
            }), (result) => result.accepted, materialized.discardCreated);
        },
        steer: async (input) => {
            const materialized = await options.attachmentMaterializer.materialize({
                sessionId: input.sessionId,
                ...(input.requestedTurnId ? { turnId: input.requestedTurnId } : {}),
                message: input.message,
            });
            const message = materialized.message;
            const request = {
                sessionId: input.sessionId,
                input: toAgentInput(message, isTrustedBackgroundDelivery(input)),
                provenance: turnProvenance(input),
                producerId: input.producerId,
                idempotencyKey: input.idempotencyKey,
                ...(input.activationDisplayContent !== undefined
                    ? { activationDisplayContent: input.activationDisplayContent }
                    : {}),
                ...(input.requestedTurnId ? { requestedTurnId: input.requestedTurnId } : {}),
                preDelivery: input.preDelivery,
                ...(input.receiptAliases?.length ? { receiptAliases: input.receiptAliases } : {}),
                delivery: toDeliveryOptions(message),
            };
            return retainAcceptedRegistration(async () => input.raceFallback === 'queue'
                ? toV1SteerResult(await options.turns.deliverSideMessage(request))
                : options.turns.steer(request), 
            // A recorded undelivered row keeps its attachments for a later retry.
            (result) => result.delivered || ('undeliveredMessageId' in result && !!result.undeliveredMessageId), materialized.discardCreated);
        },
    };
}
/** Undelivered keeps today's race rejection; a recorded row is named for attachment retention. */
function toV1SteerResult(result) {
    if (result.status === 'delivered')
        return result.result;
    if (result.status === 'queued') {
        // The queued Turn reports through the Session stream; its completion never rejects.
        return { delivered: true, mode: 'queued', turnId: result.turnId, queue: result.queue };
    }
    if (result.status === 'rejected')
        return { delivered: false, reason: result.reason };
    if (result.record) {
        return { delivered: false, reason: result.race, undeliveredMessageId: result.record.messageId };
    }
    return { delivered: false, reason: result.race };
}
async function retainAcceptedRegistration(operation, accepted, discardCreated) {
    try {
        const result = await operation();
        if (!accepted(result))
            await discardCreated();
        return result;
    }
    catch (error) {
        await discardCreated();
        throw error;
    }
}
function toDeliveryOptions(message) {
    return {
        ...(message.hideUserMessage ? { hideUserMessage: true } : {}),
        ...(message.displayContent !== undefined ? { displayContent: message.displayContent } : {}),
        ...(message.attachments
            ? {
                displayAttachments: message.attachments.map(toDisplayAttachment),
            }
            : {}),
    };
}
function toDisplayAttachment(attachment) {
    return sanitizeDisplayAttachment(Object.fromEntries(Object.entries(attachment)));
}
/** A Goal-owned answer is marked so the Turn assembly can tell it from a person's answer. */
function questionnaireProvenance(input) {
    const provenance = { ...turnProvenance(input), source: 'questionnaire' };
    if (input.owner?.kind !== 'thread-goal')
        return provenance;
    return {
        ...provenance,
        sourceContext: { ...(provenance.sourceContext ?? {}), questionnaireOwner: input.owner },
    };
}
function turnProvenance(input) {
    const review = input.source === 'code_review' ? reviewOrigin(input.message.origin) : undefined;
    const continuedFromTurnId = input.source === 'background-task' || input.source === 'questionnaire'
        ? originContinuedFromTurnId(input.message.origin)
        : undefined;
    const sourceContext = {
        ...(input.message.origin !== undefined ? { origin: input.message.origin } : {}),
        ...(review ? { review } : {}),
        ...(continuedFromTurnId ? { continuedFromTurnId } : {}),
        ...(input.message.channelContext ? { channelContext: input.message.channelContext } : {}),
    };
    return {
        source: input.source,
        routingFingerprint: digest({
            sessionId: input.sessionId,
            source: input.source,
            ...routingIdentity(input),
            ...('requestedTurnId' in input ? { requestedTurnId: input.requestedTurnId } : {}),
            message: input.message,
        }),
        ...(Object.keys(sourceContext).length > 0 ? { sourceContext } : {}),
    };
}
function routingIdentity(input) {
    if ('requestId' in input)
        return { requestId: input.requestId };
    if ('producerId' in input) {
        return { producerId: input.producerId, idempotencyKey: input.idempotencyKey };
    }
    return input.clientRequestId ? { clientRequestId: input.clientRequestId } : {};
}
function reviewOrigin(value) {
    if (!isRecord(value))
        return undefined;
    const review = Reflect.get(value, 'review');
    if (!isRecord(review))
        return undefined;
    const trigger = Reflect.get(review, 'trigger');
    const scope = Reflect.get(review, 'scope');
    if (scope !== 'local_changes' || !isReviewTrigger(trigger))
        return undefined;
    return { trigger, scope };
}
function originContinuedFromTurnId(value) {
    if (!isRecord(value))
        return undefined;
    const originTurnId = Reflect.get(value, 'continuedFromTurnId');
    return typeof originTurnId === 'string' && originTurnId.length > 0 ? originTurnId : undefined;
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isReviewTrigger(value) {
    return value === 'slash' || value === 'natural_language' || value === 'subagent';
}
function toAgentInput(message, trustBackgroundOrigin) {
    // Same contract as the Queue dispatcher: the Bash display snapshot (`tasks`) stays on the
    // display row; dropping the whole origin would turn the hidden notice into a real user.
    const origin = trustBackgroundOrigin
        ? parseBackgroundTaskDeliveryOrigin(message.origin)
        : undefined;
    return {
        text: message.content,
        ...(message.attachments ? { attachments: message.attachments.map(toAgentAttachment) } : {}),
        ...(message.model ? { model: { ...message.model } } : {}),
        ...(origin ? { origin } : {}),
        ...(message.channelContext ? { channelContext: { ...message.channelContext } } : {}),
        ...(message.quotedMessage ? { quotedMessage: { ...message.quotedMessage } } : {}),
    };
}
function toAgentAttachment(attachment) {
    // 展示元数据留在 displayAttachments，执行输入只投影 AgentHost 契约字段。
    const { type, filePath, fileName, mimeType, desktopPath, dataUrl, assetId, error } = attachment;
    return {
        type,
        filePath,
        fileName,
        mimeType,
        desktopPath,
        dataUrl,
        assetId,
        error,
        ...assetReferenceFields(attachment),
    };
}
function assetReferenceFields(attachment) {
    // 资产库引用没有本地内容，节点、路径和大小就是它的执行输入。
    const { driveNodeId, drivePath, sizeBytes } = attachment;
    if (!driveNodeId)
        return {};
    return {
        driveNodeId,
        ...(drivePath ? { drivePath } : {}),
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    };
}
function isTrustedBackgroundDelivery(input) {
    return input.source === 'background-task' && input.producerId === 'background-task-delivery';
}
function digest(value) {
    return `sha256:${createHash('sha256')
        .update(JSON.stringify(canonicalValue(value)))
        .digest('hex')}`;
}
function canonicalValue(value) {
    if (Array.isArray(value))
        return value.map(canonicalValue);
    if (!value || typeof value !== 'object')
        return value;
    return Object.fromEntries(Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalValue(entry)]));
}
//# sourceMappingURL=v1-compatible-turn-submission.service.js.map