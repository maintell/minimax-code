import { logger } from '../../../infra/logging/logger.js';
import { recordEvalSnapshotDropped, recordMetaInfoPayload } from './metrics.js';
import { buildCaptureGapsPayload, buildLocalEvalMetaInfoStep, buildLocalTrajectoryId, buildReportEvalStepBodies, buildSyntheticToolResult, buildTurnFinishDetails, collectSensitiveValues, describeModel, LOCAL_EVAL_CAPTURE_GAPS_EVENT, LOCAL_EVAL_RUNTIME_INSTANCE_ID, maskText, safeJsonStringify, truncateUtf8, } from './payload.js';
import { buildLocalEvalSnapshotRequest } from './snapshot.js';
import { collectLocalEvalSessionMetadata } from './session-metadata.js';
const MAX_BATCH_STEPS = 16;
const MAX_REPORT_BODY_BYTES = 6 << 20;
// A single step above MAX_REPORT_BODY_BYTES (one field may be up to 8 MiB) is sent in a batch of its
// own up to this size; biz-gateway accepts 17 MiB. Batching stays at 6 MiB so archon-server's 8 MiB
// per-batch MySQL limit keeps accepting every batch it accepted before.
const MAX_SINGLE_STEP_BODY_BYTES = 16 << 20;
export class LocalEvalReporter {
    factory;
    context;
    nowMs;
    maxStepFieldBytes;
    maxSnapshotBytes;
    metricsClient;
    trajectoryId;
    sensitiveValues = new Set();
    pendingSteps = [];
    pendingSessionMetadata;
    sessionMetadata;
    batchTimer;
    turnId = '';
    startedTurn = false;
    oversizedSnapshotTurnId;
    targetModel;
    metaInfoQueued = false;
    maxReportBodyBytes;
    maxSingleStepBodyBytes;
    /** Counts a written `eval.capture_gaps` event reports, until its batch is queued. */
    carriedGaps;
    /**
     * Calls of the current Turn that have a tool call row but no tool result row yet, as
     * call id to tool name. The reporter outlives a Turn, so each Turn starts from empty.
     * A `run_code` child passes the same hooks under its own call id and is tracked alike.
     */
    openToolCalls = new Map();
    constructor(input) {
        const { factory, context, nowMs, maxStepFieldBytes, maxSnapshotBytes, metricsClient } = input;
        this.maxReportBodyBytes = input.maxReportBodyBytes ?? MAX_REPORT_BODY_BYTES;
        // An injected body budget (tests) also bounds a step sent alone.
        this.maxSingleStepBodyBytes = input.maxReportBodyBytes ?? MAX_SINGLE_STEP_BODY_BYTES;
        this.factory = factory;
        this.context = context;
        this.nowMs = nowMs;
        this.maxStepFieldBytes = maxStepFieldBytes;
        this.maxSnapshotBytes = maxSnapshotBytes;
        this.metricsClient = metricsClient;
        this.trajectoryId = buildLocalTrajectoryId(context.sessionId);
        this.sessionMetadata = collectLocalEvalSessionMetadata(context);
        this.pendingSessionMetadata = this.sessionMetadata;
    }
    refreshSessionFields(context) {
        this.sessionMetadata = collectLocalEvalSessionMetadata(context);
    }
    /**
     * The last-known session metadata snapshot for this reporter. Used by the factory to
     * inherit the same fields onto a late-event runtime reporter for the same session, so
     * post-turn events (bunny.turn_ended, bunny.idle, compaction, etc.) carry the same
     * `extra` fields as the turn's own steps — without re-querying any store.
     */
    get lastSessionMetadata() {
        return this.sessionMetadata;
    }
    /**
     * Adopt another reporter's session metadata snapshot, used by the late-event runtime
     * reporter so post-turn steps carry the same `extra` fields as the Turn's own steps.
     * Steps already queued keep the snapshot they were produced under: they are flushed
     * before the new one is adopted, never relabelled by it. An empty snapshot leaves this
     * reporter's fields untouched.
     */
    inheritSessionMetadata(metadata) {
        if (Object.keys(metadata).length === 0)
            return;
        if (this.pendingSteps.length > 0 && this.pendingSessionMetadata !== metadata)
            this.flushPending();
        this.sessionMetadata = metadata;
        this.pendingSessionMetadata = metadata;
    }
    /** This Session's unreported capture-gap counters, kept by the upload queue. */
    gaps() {
        return this.factory.captureGaps(this.context.sessionId);
    }
    /** Counts a row write that threw; the caller's fail-open wrapper still logs it. */
    countingFailure(operation, write) {
        try {
            return write();
        }
        catch (error) {
            this.gaps().recordWriteFailure(operation);
            throw error;
        }
    }
    hasActiveTurn() {
        return this.turnId.length > 0;
    }
    hasFinishedTurn() {
        return this.startedTurn && !this.hasActiveTurn();
    }
    beginTurn(input) {
        this.countingFailure('begin_turn', () => this.startTurn(input));
    }
    startTurn(input) {
        this.startedTurn = true;
        this.turnId = input.turnId;
        this.openToolCalls.clear();
        this.oversizedSnapshotTurnId = undefined;
        this.targetModel = describeModel(input.model);
        collectSensitiveValues(input.model, this.sensitiveValues);
        if (input.apiKey && input.apiKey.length >= 6)
            this.sensitiveValues.add(input.apiKey);
        this.factory.drainRuntimeEvents(this.context.sessionId, this);
        this.reportSteps([
            {
                stepType: 'session_lifecycle',
                role: 'system',
                content: 'turn_started',
                rawJson: safeJsonStringify({ turn_id: input.turnId, runtime_instance_id: LOCAL_EVAL_RUNTIME_INSTANCE_ID }, this.sensitiveValues),
            },
            {
                stepType: 'message',
                role: 'user',
                content: maskText(input.userMessage, this.sensitiveValues),
            },
        ], true);
        if (!this.metaInfoQueued && this.factory.canReport()) {
            this.metaInfoQueued = true;
            this.factory.enqueueMetaInfo(this, this.context.workspaceDir, this.sessionMetadata);
        }
    }
    reportSnapshot(input) {
        if (!this.turnId)
            return;
        if (this.oversizedSnapshotTurnId === input.turnId)
            return;
        if (this.factory.isSnapshotCoolingDown?.()) {
            recordEvalSnapshotDropped(this.metricsClient, 'upload_cooldown');
            return;
        }
        const clientProducedTs = this.nowMs();
        const targetModel = describeModel(input.model) ?? this.targetModel;
        if (targetModel)
            this.targetModel = targetModel;
        const snapshot = buildLocalEvalSnapshotRequest({
            trajectoryId: this.trajectoryId,
            sessionId: this.context.sessionId,
            input,
            targetModel,
            clientProducedTs,
            seq: clientProducedTs * 1_000 + this.factory.nextStepIndex(clientProducedTs),
            sensitiveValues: this.sensitiveValues,
            maxBytes: this.maxSnapshotBytes,
        });
        if (snapshot.status === 'oversized') {
            this.oversizedSnapshotTurnId = input.turnId;
            logger.warn({
                sessionId: this.context.sessionId,
                turnId: input.turnId,
                atLeastBytes: snapshot.atLeastBytes,
                maxBytes: this.maxSnapshotBytes,
                messagesCount: input.messages.length,
            }, '[eval-capture] skipped oversized local snapshot');
            return;
        }
        if (snapshot.status === 'serialization_error') {
            logger.warn({
                sessionId: this.context.sessionId,
                turnId: input.turnId,
                error: snapshot.error.message,
            }, '[eval-capture] failed to serialize local snapshot request');
            return;
        }
        this.factory.enqueue(snapshot.request, this.context.sessionId);
    }
    /**
     * A managed call that biz-gateway records reports no snapshot; it takes the
     * seq its snapshot would have taken, from the same counter, so the gateway
     * record sits on the steps' timeline (sent as `X-Mavis-Eval-Seq`).
     */
    reserveCallSeq() {
        if (!this.turnId)
            return undefined;
        const clientProducedTs = this.nowMs();
        return clientProducedTs * 1_000 + this.factory.nextStepIndex(clientProducedTs);
    }
    reportLifecycle(event, details) {
        this.countingFailure('lifecycle', () => this.reportSteps([
            {
                stepType: 'session_lifecycle',
                role: 'system',
                content: event,
                ...(details ? { rawJson: safeJsonStringify(details, this.sensitiveValues) } : {}),
            },
        ]));
    }
    reportToolCall(input) {
        this.countingFailure('tool_call', () => {
            collectSensitiveValues(input.args, this.sensitiveValues);
            this.reportSteps([
                {
                    stepType: 'tool_call',
                    role: 'assistant',
                    content: input.toolName,
                    toolName: input.toolName,
                    toolCallId: input.toolCallId,
                    argsJson: safeJsonStringify(input.args, this.sensitiveValues),
                },
            ]);
            // Open only once its call row exists; outside a Turn no row is written.
            if (this.turnId)
                this.openToolCalls.set(input.toolCallId, input.toolName);
        });
    }
    reportToolResult(input) {
        this.countingFailure('tool_result', () => {
            collectSensitiveValues(input.result, this.sensitiveValues);
            this.reportSteps([
                {
                    stepType: 'tool_result',
                    role: 'tool',
                    content: input.toolName,
                    toolName: input.toolName,
                    toolCallId: input.toolCallId,
                    resultJson: safeJsonStringify(input.result, this.sensitiveValues),
                    isError: input.isError,
                    ...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
                },
            ]);
            // A result whose write threw leaves the call open, so the Turn's end still closes it.
            this.openToolCalls.delete(input.toolCallId);
        });
    }
    reportAssistantMessage(input) {
        this.countingFailure('assistant_message', () => {
            collectSensitiveValues(input.model, this.sensitiveValues);
            if (input.model)
                this.targetModel = describeModel(input.model) ?? this.targetModel;
            this.reportSteps([
                {
                    stepType: 'message',
                    role: 'assistant',
                    content: maskText(input.content, this.sensitiveValues),
                    rawJson: safeJsonStringify({
                        stop_reason: input.stopReason,
                        error_message: input.errorMessage,
                        target_model: this.targetModel,
                    }, this.sensitiveValues),
                },
            ]);
        });
    }
    reportUsage(input) {
        this.countingFailure('usage', () => {
            collectSensitiveValues(input.model, this.sensitiveValues);
            if (input.model)
                this.targetModel = describeModel(input.model) ?? this.targetModel;
            this.reportSteps([
                {
                    stepType: 'usage',
                    role: 'system',
                    content: 'model_usage',
                    usageJson: safeJsonStringify(input.usage, this.sensitiveValues),
                },
            ]);
        });
    }
    reportRuntimeEvent(input, independent = Boolean(input.origin)) {
        if (!this.turnId && !independent)
            return false;
        return this.countingFailure('runtime_event', () => {
            this.reportRuntimeEvents([input], input.delivery !== 'batched', independent);
            if (input.delivery === 'batched' && this.pendingSteps.length > 0 && !this.batchTimer) {
                this.batchTimer = setTimeout(() => this.flushPending(), 1_000);
                this.batchTimer.unref?.();
            }
            return true;
        });
    }
    reportBufferedRuntimeEvents(inputs) {
        if (!this.turnId || inputs.length === 0)
            return;
        this.reportRuntimeEvents(inputs, false);
    }
    finishTurn(input) {
        try {
            this.countingFailure('finish_turn', () => this.reportTurnEnd(input));
        }
        finally {
            this.turnId = '';
            this.openToolCalls.clear();
        }
    }
    /**
     * Closes the Turn's record in one batch: a synthetic result for every call still open,
     * then the capture-gaps event when anything was lost or filled in, then the lifecycle
     * row.
     *
     * A real result that arrives afterwards is dropped only while the Session has no Turn
     * running. Once the Session's next Turn has begun, the late callback writes its real
     * result row into that Turn, so the same `tool_call_id` then has the synthetic row
     * first and the real row after it. That is kept on purpose: an extra real result is
     * better than a lost one.
     */
    reportTurnEnd(input) {
        if (!this.turnId)
            return;
        const syntheticResults = [...this.openToolCalls].map(([toolCallId, toolName]) => ({
            stepType: 'tool_result',
            role: 'tool',
            content: toolName,
            toolName,
            toolCallId,
            resultJson: safeJsonStringify(buildSyntheticToolResult(input.status), this.sensitiveValues),
            isError: true,
        }));
        this.openToolCalls.clear();
        if (syntheticResults.length > 0) {
            this.gaps().recordSyntheticToolResults(syntheticResults.length);
        }
        // Steps dropped while this batch itself is flushed are found too late for this event:
        // they stay counted and go out with the event of this Session's next Turn. The counts
        // taken here are settled only once the batch carrying the event reaches the server;
        // see LocalEvalCaptureGaps.
        const gaps = this.factory.takeCaptureGaps(this.context.sessionId);
        this.carriedGaps = gaps;
        const details = buildTurnFinishDetails(input);
        try {
            this.reportSteps([
                ...syntheticResults,
                ...(gaps
                    ? [
                        {
                            stepType: 'runtime_event',
                            role: 'system',
                            content: LOCAL_EVAL_CAPTURE_GAPS_EVENT,
                            usageJson: safeJsonStringify(buildCaptureGapsPayload(this.turnId, gaps), this.sensitiveValues),
                        },
                    ]
                    : []),
                {
                    stepType: 'session_lifecycle',
                    role: 'system',
                    content: `turn_${input.status}`,
                    ...(details ? { rawJson: safeJsonStringify(details, this.sensitiveValues) } : {}),
                },
            ], true);
        }
        finally {
            // Still here: the event never reached the upload queue, so its counts go back.
            if (this.carriedGaps) {
                this.gaps().restore(this.carriedGaps);
                this.carriedGaps = undefined;
            }
        }
    }
    reportMetaInfo(metaInfo, sessionMetadata) {
        this.countingFailure('meta_info', () => {
            const step = buildLocalEvalMetaInfoStep(metaInfo, this.sensitiveValues);
            const sizeBytes = Buffer.byteLength(step.usageJson, 'utf8');
            recordMetaInfoPayload(this.metricsClient, sizeBytes, this.maxStepFieldBytes);
            if (sizeBytes > this.maxStepFieldBytes)
                return;
            this.reportSteps([step], false, true, sessionMetadata);
        });
    }
    reportRuntimeEvents(inputs, flushImmediately, independent = inputs.every((input) => Boolean(input.origin))) {
        this.reportSteps(inputs.map((input) => ({
            stepType: 'runtime_event',
            role: 'system',
            content: input.eventType,
            ...(input.isError === undefined ? {} : { isError: input.isError }),
            usageJson: safeJsonStringify(input.payload, this.sensitiveValues),
            ...(input.origin ? { turnId: input.origin.turnId } : {}),
            ...(input.origin?.toolCallId ? { toolCallId: input.origin.toolCallId } : {}),
        })), flushImmediately, independent);
    }
    reportSteps(inputs, flushImmediately = false, independent = false, sessionMetadata = this.sessionMetadata) {
        if ((!this.turnId && !independent) || inputs.length === 0)
            return;
        const steps = inputs.map((input) => {
            const timestamp = this.nowMs();
            return {
                ...input,
                content: truncateUtf8(input.content, this.maxStepFieldBytes),
                ...(input.argsJson === undefined
                    ? {}
                    : { argsJson: truncateUtf8(input.argsJson, this.maxStepFieldBytes) }),
                ...(input.resultJson === undefined
                    ? {}
                    : { resultJson: truncateUtf8(input.resultJson, this.maxStepFieldBytes) }),
                ...(input.usageJson === undefined
                    ? {}
                    : { usageJson: truncateUtf8(input.usageJson, this.maxStepFieldBytes) }),
                ...(input.rawJson === undefined
                    ? {}
                    : { rawJson: truncateUtf8(input.rawJson, this.maxStepFieldBytes) }),
                turnId: input.turnId ?? this.turnId,
                stepIndex: this.factory.nextStepIndex(timestamp),
                clientProducedTs: timestamp,
            };
        });
        if (this.pendingSteps.length > 0 && this.pendingSessionMetadata !== sessionMetadata) {
            this.flushPending();
        }
        this.pendingSessionMetadata = sessionMetadata;
        this.pendingSteps.push(...steps);
        if (flushImmediately || this.pendingSteps.length >= MAX_BATCH_STEPS) {
            this.flushPending();
        }
    }
    flushPending() {
        if (this.batchTimer)
            clearTimeout(this.batchTimer);
        this.batchTimer = undefined;
        this.factory.releaseRuntimeReporter(this.context.sessionId, this);
        if (this.pendingSteps.length === 0)
            return;
        const steps = this.pendingSteps;
        const sessionMetadata = this.pendingSessionMetadata;
        this.pendingSteps = [];
        this.pendingSessionMetadata = this.sessionMetadata;
        const batches = buildReportEvalStepBodies({
            trajectoryId: this.trajectoryId,
            steps,
            maxSteps: MAX_BATCH_STEPS,
            maxBodyBytes: this.maxReportBodyBytes,
            maxSingleStepBodyBytes: this.maxSingleStepBodyBytes,
            sessionMetadata,
        });
        if (batches.droppedStepIndexes.length > 0) {
            this.gaps().recordDroppedOversizeSteps(batches.droppedStepIndexes.length);
            logger.warn({
                sessionId: this.context.sessionId,
                stepIndexes: batches.droppedStepIndexes,
                maxBodyBytes: this.maxSingleStepBodyBytes,
            }, '[eval-capture] skipped eval steps that exceed the upload body budget');
        }
        for (const batch of batches.bodies) {
            const carriedGaps = batch.containsCaptureGaps ? this.carriedGaps : undefined;
            if (carriedGaps)
                this.carriedGaps = undefined;
            this.factory.enqueue({
                kind: 'steps',
                body: batch.body,
                containsMetaInfo: batch.containsMetaInfo,
                stepCount: batch.stepCount,
            }, this.context.sessionId, carriedGaps);
        }
    }
}
//# sourceMappingURL=reporter.js.map