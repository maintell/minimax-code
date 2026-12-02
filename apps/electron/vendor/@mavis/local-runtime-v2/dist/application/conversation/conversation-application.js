import { toUserModelSelection } from './model-selection.js';
import { TurnContinuationState as TurnContinuationStateView } from '@mavis/thrift-gen/generated/desktop-service/types';
import { normalizeAbortSource } from '@mavis/agent-core/pi-turn-runner';
import { isServerOwnedTurnId } from '@mavis/shared/turn-identity';
import { isSameSessionAgentName, QueueServiceError, } from '../../service/session-system/index.js';
import { BunnyContextResetError, DEFAULT_RETRY_CONTINUATION_PROMPT, } from '../../service/turn-system/index.js';
import { AttachmentRegistrationError, attachmentRegistrationResponse, materializeLocalAttachmentInputs, } from './attachment-registration.js';
import { ApplicationError, turnAdmissionError } from './errors.js';
import { outputContractField } from './output-contract.js';
import { queueServiceApplicationError } from './queue-service-error.js';
import { countApplicationMetric } from '../session/metrics.js';
import { mapV2TurnStreamResult, openV2SessionStream, } from './session-stream-delivery.js';
import { openUndeliveredSideMessageAction } from './undelivered-side-message-send.js';
import { WorkspaceInitialSnapshotGateError, WORKSPACE_INITIAL_SNAPSHOT_FAILED, WORKSPACE_INITIAL_SNAPSHOT_FAILED_MESSAGE, } from './workspace-snapshot-gate.js';
/** Owns the conversation use cases migrated from SessionController. */
export class ConversationApplication {
    options;
    constructor(options) {
        this.options = options;
    }
    getActiveTurn(sessionId) {
        return this.options.turnInspection?.activeTurn(sessionId) ?? Promise.resolve(undefined);
    }
    steer(input) {
        return this.options.steer(input);
    }
    async steerSession(_ctx, req) {
        const result = await this.options.queueSteer.execute({
            sessionId: req.id,
            ...(req.queueItemId ? { queueItemId: req.queueItemId } : {}),
        });
        return { success: true, queueItemId: result.queueItemId, turnId: result.turnId };
    }
    async sendMessage(ctx, req, options = {}) {
        const gateError = await this.sendMessageGateError(req, options);
        if (gateError)
            return gateError;
        const { undeliveredMessages, directSend } = this.options;
        const action = await openUndeliveredSideMessageAction(req, undeliveredMessages, directSend);
        if (action)
            return action;
        let prepared;
        try {
            prepared = await toDirectSendInput(req, this.options.attachmentRegistration);
        }
        catch (error) {
            const mapped = sendMessagePreparationError(error);
            if (mapped) {
                return streamOpenError(mapped.status, mapped.key, mapped.message);
            }
            throw error;
        }
        const submission = prepared.submission && {
            ...prepared.submission,
            provenance: remoteControlProvenance(ctx, prepared.submission.provenance),
        };
        if (!submission) {
            await prepared.discardCreated();
            return streamOpenError(400, 'local_message_content_required', 'Local message content or attachments are required.');
        }
        try {
            const result = await this.options.directSend.open({
                ...submission,
                ...(options.pausedQueueAction ? { resumePausedQueue: true } : {}),
            });
            await this.afterDirectSend(req.id, result, prepared);
            return mapV2TurnStreamResult(result, streamWireOptions(req));
        }
        catch (error) {
            await prepared.discardCreated();
            if (error instanceof WorkspaceInitialSnapshotGateError) {
                return streamOpenError(500, WORKSPACE_INITIAL_SNAPSHOT_FAILED, WORKSPACE_INITIAL_SNAPSHOT_FAILED_MESSAGE);
            }
            throw error;
        }
    }
    async sendMessageGateError(req, options) {
        const deadlineError = executionDeadlineAdmissionError(req, options);
        if (deadlineError) {
            return streamOpenError(deadlineError.status, deadlineError.key, deadlineError.message);
        }
        if (options.pausedQueueAction === 'clear' || req.clientIntent === 'paused-queue-clear') {
            try {
                await this.options.queue.clearUserManageable(req.id);
            }
            catch (error) {
                if (error instanceof QueueServiceError) {
                    const mapped = queueServiceApplicationError(error);
                    return streamOpenError(mapped.status, mapped.key, mapped.message);
                }
                throw error;
            }
        }
        if (req.turnId && isServerOwnedTurnId(req.turnId)) {
            return streamOpenError(400, 'local_turn_id_reserved', 'The requested Turn identity is reserved for an internal workflow.');
        }
        return this.reviewGateError(req);
    }
    /**
     * Slash Review admission checks. v1 enforced both in `routes/sessions.ts`
     * before the turn was admitted; the Agent owner cutover retired that route,
     * so they live here now.
     */
    async reviewGateError(req) {
        const error = await this.reviewAdmissionError(req);
        return error ? streamOpenError(error.status, error.key, error.message) : undefined;
    }
    async reviewAdmissionError(req) {
        return reviewAdmissionError(req, (id) => this.options.sessionReader.find(id));
    }
    async resumeSession(_ctx, req) {
        return this.withSessionLifecycle('resume', async () => {
            const activeSide = this.options.sideChats.relation(req.id) !== undefined;
            const session = await this.options.sessionReader.find(req.id);
            if (!session) {
                return streamOpenError(404, 'local_session_not_found', `Session not found: ${req.id}`);
            }
            const frames = this.options.stream.resume({
                sessionId: req.id,
                ...resumeAnchors(req, activeSide),
                waitForTerminal: activeSide
                    ? async (lastTerminalTurnId) => {
                        const pending = await this.options.queue.snapshot(req.id);
                        const current = await this.options.sessionReader.find(req.id);
                        if (!current)
                            return false;
                        if (shouldWaitForTerminal(req.drainQueued === true ||
                            req.continuePausedQueue === true ||
                            (pending.pendingCount > 0 && !pending.pause), current.status))
                            return true;
                        // Admission precedes Session started, but terminal projection also
                        // precedes lease release. Only wait for a Turn whose terminal was
                        // not already captured at the subscription's replay boundary.
                        const activeTurn = await this.getActiveTurn(req.id);
                        return activeTurn !== undefined && activeTurn.turnId !== lastTerminalTurnId;
                    }
                    : shouldWaitForTerminal(req.drainQueued === true || req.continuePausedQueue === true, session.status),
            });
            try {
                if (req.continuePausedQueue) {
                    const result = await this.options.turn.dispatchSessionQueue(req.id);
                    if (result.status !== 'started')
                        throw queueContinueApplicationError(result, req.id);
                }
                else if (req.drainQueued) {
                    await this.options.turn.dispatchQueue(req.id);
                }
            }
            catch (error) {
                await frames.return?.();
                throw error;
            }
            return openV2SessionStream(frames, streamWireOptions(req));
        });
    }
    async inspectTurnContinuation(_ctx, req) {
        if (!(await this.options.sessionReader.find(req.id)))
            throw sessionNotFound(req.id);
        const result = await this.options.turn.inspectContinuation(req.id);
        return { state: turnContinuationStateView(result.state) };
    }
    async continueTurn(_ctx, req) {
        if (!(await this.options.sessionReader.find(req.id))) {
            return streamOpenError(404, 'local_session_not_found', `Session not found: ${req.id}`);
        }
        return mapV2TurnStreamResult(await this.options.continuation.open(req.id), streamWireOptions(req));
    }
    /**
     * Cancels the optional next-message suggestion for one exact settled Turn.
     * It never aborts the main agent Turn, and a stale Turn id cannot cancel a
     * newer Turn of the same Session.
     */
    async cancelPromptSuggestion(_ctx, req) {
        const turnId = req.turnId.trim();
        if (!turnId)
            throw new ApplicationError(400, 'local_prompt_suggestion_turn_required', `turn_id is required to cancel a prompt suggestion: ${req.id}`);
        // The tombstone is recorded even when nothing is in flight, so a cancel that
        // beats its own schedule still blocks that late schedule.
        return { cancelled: this.options.turn.promptSuggestion?.cancel(req.id, turnId) === true };
    }
    /**
     * Restores the optional next-message suggestion for one exact settled Turn.
     * This is a pure read of an existing result: it issues no model request and
     * spends no quota. An empty suggestion is a normal response, not an error, so
     * the status explains every case where nothing is returned.
     */
    async getPromptSuggestion(_ctx, req) {
        const turnId = req.turnId.trim();
        if (!turnId)
            throw new ApplicationError(400, 'local_prompt_suggestion_turn_required', `turn_id is required to read a prompt suggestion: ${req.id}`);
        if (!(await this.options.sessionReader.find(req.id)))
            throw sessionNotFound(req.id);
        const result = this.options.turn.promptSuggestion?.read(req.id, turnId);
        // Absent suggestion is expressed by omission, so the wire shape never
        // implies an available suggestion the runtime refused to return.
        return {
            status: result?.status ?? 'absent',
            ...(result?.suggestion
                ? {
                    suggestion: result.suggestion,
                    promptVersion: result.promptVersion,
                    generatedAt: result.generatedAt,
                    elapsedMs: result.elapsedMs,
                    usage: result.usage
                        ? {
                            inputTokens: result.usage.inputTokens,
                            outputTokens: result.usage.outputTokens,
                        }
                        : undefined,
                }
                : {}),
        };
    }
    async abortSession(_ctx, req) {
        const abortSource = normalizeAbortSource(req.reason);
        // A user stop lands when its Goal pause has run: the Goal is paused and the
        // stop cascade owns the background work, even while the Turn still closes.
        let stopLanded = false;
        const result = await this.withSessionLifecycle('abort', async () => {
            if (!(await this.options.sessionReader.find(req.id)))
                throw sessionNotFound(req.id);
            if ((await this.getActiveTurn(req.id))?.ownedByOtherRuntime) {
                // Only the Runtime holding the lease can stop this Turn. Leaving the
                // Session is a no-op here; an explicit stop must not report success or
                // pause a Goal that the other Runtime is still driving. Archiving differs
                // on purpose (SessionLifecycleApplication.pauseActiveGoalForArchive): it
                // ends the Session for the user, so it pauses the Goal whoever runs it.
                if (abortSource === 'session_leave')
                    return { status: 'not-running' };
                throw turnOwnedByOtherRuntimeError();
            }
            return this.options.turn.abort({
                sessionId: req.id,
                ...(req.turnId ? { turnId: req.turnId } : {}),
                reason: req.reason ?? 'user',
                ...(abortSource === 'user_stop' || abortSource === 'session_leave'
                    ? {
                        // Leaving a conversation pauses its Goal exactly like an explicit
                        // stop; only `user_stop` additionally cascades into background work.
                        onAccepted: async () => {
                            await this.pauseActiveGoalForAbort(req.id);
                            stopLanded = true;
                        },
                    }
                    : {}),
            });
        });
        if (result.status === 'aborted' ||
            result.status === 'released' ||
            result.status === 'not-running' ||
            // The Turn keeps closing after the wait; the stop itself has landed, and
            // the Turn's terminal event reports the close (see CONTEXT.md, 正在停止).
            (result.status === 'abort-timeout' && stopLanded)) {
            return { success: true };
        }
        const timeout = result.status === 'abort-timeout';
        throw new ApplicationError(409, timeout ? 'local_turn_abort_timeout' : 'local_turn_not_active', timeout ? 'Abort was signalled but the Turn is still closing' : 'Turn is not active');
    }
    async pauseActiveGoalForAbort(sessionId) {
        try {
            await this.options.threadGoal.pauseActiveForAbort(sessionId);
        }
        catch {
            // Turn abort is authoritative; Goal pause remains a best-effort side effect.
        }
    }
    /**
     * A side message that only joined the Queue is accepted too, and starts no Turn
     * that could report the user came back. Attachments the send did not keep are
     * released here as well.
     */
    async afterDirectSend(sessionId, result, prepared) {
        if (result.accepted)
            await this.noteUserMessageAccepted(sessionId);
        if (!keepsCreatedAttachments(result))
            await prepared.discardCreated();
    }
    /**
     * A message the user submitted means the user is attending this Session again,
     * so a pending Token Plan auto-resume plan must not outlive it. Best effort:
     * the submitted message is authoritative either way.
     */
    async noteUserMessageAccepted(sessionId) {
        try {
            await this.options.noteUserMessageAccepted?.(sessionId);
        }
        catch {
            // The submission stands; dropping a pending plan is a side effect.
        }
    }
    async enqueueMessage(ctx, req) {
        const reviewError = await this.reviewAdmissionError(req);
        if (reviewError)
            throw reviewError;
        let result;
        let discardCreated = async () => undefined;
        try {
            const input = await toEnqueueMessageInput(req, this.options.attachmentRegistration);
            discardCreated = input.discardCreated;
            result = await this.options.turn.submit({
                sessionId: input.sessionId,
                allowQueue: true,
                input: input.input,
                provenance: remoteControlProvenance(ctx, enqueueMessageProvenance(req)),
                ...enqueueSubmissionMetadata(input),
            });
        }
        catch (error) {
            await discardCreated();
            throw enqueueApplicationError(error);
        }
        if (!result.accepted) {
            await discardCreated();
            throw submissionApplicationError(result.reason, req.id);
        }
        if (result.mode !== 'queued') {
            throw new Error('Queue-enabled submit returned a non-queued result');
        }
        // A Queue entry starts no Turn, so nothing else tells the Runtime the user
        // is attending this Session again.
        await this.noteUserMessageAccepted(req.id);
        return { itemId: result.queue.itemId, status: 'queued', position: result.queue.position };
    }
    async requestCompaction(_ctx, req) {
        return this.countBuiltinCommand('compact', async () => {
            validateCompactionName(req);
            await validateCompactionSession(req, this.options.sessionReader);
            const result = await this.options.turn.requestCompaction({
                sessionId: req.id,
                ...(req.reason ? { reason: req.reason } : {}),
                ...(req.customInstructions ? { customInstructions: req.customInstructions } : {}),
            });
            return compactionResponse(result, req.id);
        });
    }
    async withSessionLifecycle(action, run) {
        try {
            const result = await run();
            countApplicationMetric(this.options.metrics, 'session_lifecycle_total', {
                action,
                status: lifecycleSucceeded(result) ? 'ok' : 'error',
            });
            return result;
        }
        catch (error) {
            countApplicationMetric(this.options.metrics, 'session_lifecycle_total', {
                action,
                status: 'error',
            });
            throw error;
        }
    }
    async countBuiltinCommand(command, operation) {
        countApplicationMetric(this.options.metrics, 'builtin_command_total', {
            command,
            status: 'started',
        });
        try {
            const result = await operation();
            countApplicationMetric(this.options.metrics, 'builtin_command_total', {
                command,
                status: 'succeeded',
            });
            return result;
        }
        catch (error) {
            countApplicationMetric(this.options.metrics, 'builtin_command_total', {
                command,
                status: 'failed',
            });
            throw error;
        }
    }
}
function queueContinueApplicationError(result, sessionId) {
    if (result.status === 'rejected')
        return compactionRejectionError(result.reason, sessionId);
    if (result.status === 'not-claimed') {
        return new ApplicationError(409, 'local_queue_continue_not_claimed', 'The paused Queue head is no longer available');
    }
    return new ApplicationError(409, 'local_queue_continue_not_ready', 'The paused Queue head could not be started');
}
function resumeAnchors(req, activeSide) {
    return {
        ...(req.afterMsgId ? { afterMsgId: req.afterMsgId } : {}),
        ...(req.afterCursor ? { afterCursor: req.afterCursor } : {}),
        ...(activeSide && !req.afterMsgId && !req.afterCursor ? { replayFromStart: true } : {}),
    };
}
function shouldWaitForTerminal(drainQueued, status) {
    return drainQueued === true || status === 'started';
}
function turnContinuationStateView(state) {
    switch (state) {
        case 'available':
            return TurnContinuationStateView.Available;
        case 'running':
            return TurnContinuationStateView.Running;
        case 'waiting-for-user':
            return TurnContinuationStateView.WaitingForUser;
        default:
            return TurnContinuationStateView.Unavailable;
    }
}
export function createConversationApplication(options) {
    return new ConversationApplication(options);
}
function requireNonEmpty(value) {
    if (typeof value !== 'string')
        return undefined;
    return value.trim().length === 0 ? undefined : value;
}
/** Admissions and recorded undelivered rows keep attachments; a duplicate reuses the original's. */
function keepsCreatedAttachments(result) {
    if (!result.accepted)
        return 'undelivered' in result && result.undelivered !== undefined;
    return !('outcome' in result && result.outcome === 'duplicate');
}
export async function toDirectSendInput(req, registration) {
    const executionOptions = directExecutionOptions(req);
    const materialized = await materializeLocalAttachmentInputs(registration, {
        sessionId: req.id,
        ...(req.turnId ? { turnId: req.turnId } : {}),
        attachments: req.attachments,
    });
    const attachments = materialized.executionAttachments;
    const clientIntent = normalizedRetryClientIntent(req.clientIntent, req.content, attachments.length > 0);
    const retryContinuation = clientIntent === 'retry-continuation';
    const text = directSendText(req.content, retryContinuation, attachments.length > 0);
    if (text === undefined) {
        return { submission: undefined, discardCreated: materialized.discardCreated };
    }
    return {
        submission: {
            sessionId: req.id,
            input: toAgentHostUserInput(req, text, attachments),
            ...executionOptions,
            provenance: messageProvenance(req),
            ...(req.displayContent !== undefined ? { displayContent: req.displayContent } : {}),
            ...(materialized.displayAttachments.length > 0
                ? { displayAttachments: materialized.displayAttachments }
                : {}),
            ...(req.turnId ? { requestedTurnId: req.turnId } : {}),
            ...(clientIntent ? { clientIntent } : {}),
            ...(retryContinuation ? { hideUserMessage: true } : {}),
        },
        discardCreated: materialized.discardCreated,
    };
}
function directExecutionOptions(req) {
    const outputContract = outputContractField(req);
    const deadlineError = executionDeadlineAdmissionError(req);
    if (deadlineError)
        throw deadlineError;
    const executionDeadlineAtMs = req.executionDeadlineAtMs;
    return {
        ...outputContract,
        ...(executionDeadlineAtMs !== undefined ? { executionDeadlineAtMs } : {}),
    };
}
function executionDeadlineAdmissionError(req, options = {}) {
    const deadline = req.executionDeadlineAtMs;
    if (deadline === undefined)
        return undefined;
    if (!Number.isSafeInteger(deadline) || deadline <= 0) {
        return new ApplicationError(400, 'local_execution_deadline_invalid', 'executionDeadlineAtMs must be a positive safe integer in Unix milliseconds.');
    }
    if (options.pausedQueueAction !== undefined ||
        ['paused-queue-clear', 'paused-queue-keep', 'composer-steer'].includes(req.clientIntent ?? '')) {
        return new ApplicationError(400, 'local_turn_invalid_input', 'Execution deadlines require an immediate Turn without steering or paused Queue intents.');
    }
    return undefined;
}
function messageProvenance(req) {
    if (req.clientIntent === 'cloud-handoff') {
        return {
            source: 'api',
            routingFingerprint: `cloud_handoff:${req.id}`,
            sourceContext: { cloudHandoff: { trigger: 'slash' } },
        };
    }
    if (!req.reviewRequest) {
        return {
            source: 'api',
            routingFingerprint: `api:${req.id}`,
            ...(req.executionDiagnostics === true
                ? { sourceContext: { executionDiagnostics: true } }
                : {}),
        };
    }
    return {
        source: 'code_review',
        routingFingerprint: `code_review:${req.id}`,
        sourceContext: {
            ...(req.executionDiagnostics === true ? { executionDiagnostics: true } : {}),
            review: {
                trigger: 'slash',
                scope: 'local_changes',
            },
        },
    };
}
/**
 * Marks a message a paired phone sent over Remote Control (the bridge sets this header, see
 * http/app.ts): nobody at this computer answers questions such as the background desktop card.
 */
function remoteControlProvenance(ctx, provenance) {
    const headers = ctx.requestHeaders;
    if (headers?.get('X-MCode-Request-Source') !== 'remote-control')
        return provenance;
    return {
        ...provenance,
        sourceContext: { ...provenance.sourceContext, remoteControl: true },
    };
}
function enqueueMessageProvenance(req) {
    if (req.reviewRequest || req.clientIntent === 'cloud-handoff')
        return messageProvenance(req);
    return {
        source: 'api',
        routingFingerprint: `api:${req.id}:${req.clientRequestId ?? 'queue'}`,
    };
}
function directSendText(content, retryContinuation, hasAttachments) {
    const text = content ?? '';
    if (text.trim().length > 0 || hasAttachments)
        return text;
    return retryContinuation ? DEFAULT_RETRY_CONTINUATION_PROMPT : undefined;
}
function normalizedRetryClientIntent(clientIntent, content, hasAttachments) {
    if (clientIntent !== 'retry-continuation')
        return clientIntent;
    return content?.trim() || hasAttachments ? 'retry-message' : clientIntent;
}
function toAgentHostUserInput(req, text, attachments) {
    return {
        text,
        ...(req.computerUse ? { computerUse: structuredClone(req.computerUse) } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(req.model ? { model: toUserModelSelection(req.model) } : {}),
        ...(req.computerUse ? { computerUse: { enable: req.computerUse.enable } } : {}),
    };
}
function enqueueSubmissionMetadata(input) {
    return {
        ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
        ...(input.clientIntent ? { clientIntent: input.clientIntent } : {}),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        delivery: {
            ...(input.displayAttachments ? { displayAttachments: input.displayAttachments } : {}),
        },
    };
}
function toComputerUseInput(computerUse) {
    return computerUse ? { computerUse: { enable: computerUse.enable } } : undefined;
}
async function toEnqueueMessageInput(req, registration) {
    const content = req.content ?? '';
    validateReservedQueueIdentity(req);
    const materialized = await materializeLocalAttachmentInputs(registration, {
        sessionId: req.id,
        attachments: req.attachments,
    });
    const attachments = materialized.executionAttachments;
    if (content.trim().length === 0 && attachments.length === 0) {
        throw new ApplicationError(400, 'local_queue_invalid', 'Queue message is invalid');
    }
    return {
        sessionId: req.id,
        input: {
            text: content,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(req.model ? { model: toUserModelSelection(req.model) } : {}),
            ...toComputerUseInput(req.computerUse),
        },
        ...(materialized.displayAttachments.length > 0
            ? { displayAttachments: materialized.displayAttachments }
            : {}),
        ...(req.clientRequestId ? { clientRequestId: req.clientRequestId } : {}),
        ...(req.expiresAt !== undefined ? { expiresAt: req.expiresAt } : {}),
        ...(req.clientIntent ? { clientIntent: req.clientIntent } : {}),
        discardCreated: materialized.discardCreated,
    };
}
function validateReservedQueueIdentity(req) {
    if (req.clientRequestId && isServerOwnedTurnId(req.clientRequestId)) {
        throw new ApplicationError(400, 'local_client_request_id_reserved', 'The Queue request identity is reserved for an internal workflow.');
    }
}
function validateCompactionName(req) {
    if (!requireNonEmpty(req.name)) {
        throw new ApplicationError(400, 'VALIDATION_ERROR', 'name is required');
    }
}
async function validateCompactionSession(req, sessionReader) {
    const session = await sessionReader.find(req.id);
    if (!session)
        throw sessionNotFound(req.id);
    // The caller-supplied Agent name is a page identity, never the owner of
    // record. A main-owned primary Session is still the same Agent as mavis.
    if (!isSameSessionAgentName(session.agentName, req.name)) {
        throw new ApplicationError(403, 'FORBIDDEN', 'sessionId does not belong to this agent');
    }
}
function compactionResponse(result, sessionId) {
    if (!result.accepted)
        throw compactionRejectionError(result.reason, sessionId);
    const outcome = result.outcome;
    if (outcome.status === 'completed') {
        return {
            success: true,
            sessionId,
            compactionId: outcome.compactionId,
            messagesBefore: outcome.messagesBefore,
            messagesAfter: outcome.messagesAfter,
            tokensBefore: outcome.tokensBefore,
            tokensAfter: outcome.tokensAfter,
        };
    }
    if (outcome.status === 'unchanged') {
        throw new ApplicationError(400, 'NOTHING_TO_COMPACT', 'Nothing to compact');
    }
    if (outcome.status === 'failed') {
        const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
        // Bunny context reset spec 5.4: a file that could not be written has its own prompt.
        if (outcome.error instanceof BunnyContextResetError &&
            outcome.error.category === 'write_failed') {
            throw new ApplicationError(500, 'local_bunny_reset_write_failed', message);
        }
        throw new ApplicationError(500, 'local_compaction_failed', message);
    }
    throw new ApplicationError(409, 'local_compaction_aborted', outcome.reason ?? 'Compaction aborted');
}
function lifecycleSucceeded(result) {
    if (!result || typeof result !== 'object')
        return true;
    if ('status' in result)
        return result.status === 'aborted' || result.status === 'released';
    return true;
}
function sessionNotFound(sessionId) {
    return new ApplicationError(404, 'local_session_not_found', `Session not found: ${sessionId}`);
}
/** Reuses the existing busy key so every client already recognizes it. */
function turnOwnedByOtherRuntimeError() {
    return new ApplicationError(409, 'local_session_busy', 'Session is running in another MCode process. Stop it from that process.');
}
function enqueueApplicationError(error) {
    if (error instanceof QueueServiceError)
        return queueServiceApplicationError(error);
    if (error instanceof AttachmentRegistrationError) {
        const mapped = attachmentRegistrationResponse(error);
        return new ApplicationError(mapped.status, mapped.key, mapped.message);
    }
    return error;
}
function sendMessagePreparationError(error) {
    if (error instanceof ApplicationError)
        return error;
    if (!(error instanceof AttachmentRegistrationError))
        return undefined;
    const mapped = attachmentRegistrationResponse(error);
    return new ApplicationError(mapped.status, mapped.key, mapped.message);
}
function streamOpenError(status, key, message) {
    return { ok: false, status, body: { sseErrorCode: 0, code: status, key, message } };
}
function submissionApplicationError(reason, sessionId) {
    if (reason === 'invalid-input') {
        return new ApplicationError(400, 'local_queue_invalid', 'Queue message is invalid');
    }
    return compactionRejectionError(reason, sessionId);
}
function compactionRejectionError(...args) {
    const admissionError = turnAdmissionError(args[0]);
    return admissionError
        ? new ApplicationError(admissionError.status, admissionError.key, admissionError.message)
        : genericRejectionError(...args);
}
function genericRejectionError(reason, sessionId) {
    if (reason === 'invalid-session')
        return sessionNotFound(sessionId);
    if (reason === 'invalid-input') {
        return new ApplicationError(400, 'local_turn_invalid_input', 'Turn input is invalid');
    }
    if (reason === 'priority-blocked') {
        return new ApplicationError(409, 'local_session_has_queued_messages', 'An earlier queued message has priority');
    }
    if (reason === 'ingress-conflict') {
        return new ApplicationError(409, 'local_turn_ingress_conflict', 'Turn ingress conflicts');
    }
    const policyError = policyRejectionError(reason);
    if (policyError)
        return policyError;
    if (reason === 'duplicate') {
        return new ApplicationError(409, 'local_turn_duplicate', 'Turn was already accepted');
    }
    if (reason === 'session-deleting') {
        return new ApplicationError(409, 'local_session_deleting', 'Session is being deleted');
    }
    if (reason === 'session-mutating') {
        return new ApplicationError(409, 'local_session_mutating', 'Session conversation is being changed');
    }
    if (reason === 'compaction-active') {
        return new ApplicationError(409, 'local_session_compacting', 'Session compaction is active');
    }
    return new ApplicationError(409, 'local_session_busy', 'Session already has an active Turn. Retry with queueing enabled to deliver it later.');
}
function policyRejectionError(reason) {
    if (reason === 'policy:runtime:draining') {
        return new ApplicationError(503, 'local_runtime_draining', 'MCode is preparing to restart. Retry after reconnecting.');
    }
    if (reason === 'policy:plan:lifecycle-active') {
        return new ApplicationError(409, 'local_plan_lifecycle_active', 'Plan review processing must finish before this request can run');
    }
    if (reason === 'policy:plan:questionnaire-active') {
        return new ApplicationError(409, 'local_plan_questionnaire_active', 'Resolve the pending questionnaire before entering Plan Mode');
    }
    if (reason === 'policy:plan:entry-disabled') {
        return new ApplicationError(409, 'local_plan_entry_disabled', 'New Plan Mode entry is temporarily disabled');
    }
    if (reason === 'policy:plan:mode-conflict') {
        return new ApplicationError(409, 'local_plan_mode_conflict', 'Session mode changed before Plan Mode entry');
    }
    return undefined;
}
/** Wire options of a stream opened by this request; each stream keeps its own budget. */
function streamWireOptions(req) {
    return req.toolResultInlineBytes === undefined
        ? {}
        : { toolResultInlineBytes: req.toolResultInlineBytes };
}
export async function reviewAdmissionError(req, findSession) {
    if (!req.reviewRequest)
        return undefined;
    if (req.reviewRequest.scope !== 'local_changes') {
        return new ApplicationError(400, 'local_review_scope_unsupported', 'Only reviewRequest.scope="local_changes" is supported.');
    }
    const session = await findSession(req.id);
    if (session && (session.appMode ?? 'coding') !== 'coding') {
        return new ApplicationError(400, 'local_review_coding_mode_required', 'Built-in code review is only available in coding mode.');
    }
    return undefined;
}
//# sourceMappingURL=conversation-application.js.map