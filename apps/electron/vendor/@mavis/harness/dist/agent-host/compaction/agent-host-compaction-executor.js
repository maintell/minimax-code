import { readSessionAgentExecutionSnapshot } from '../preparation/session-agent-execution-snapshot.js';
import { prepareSessionModelPreflight } from '../preparation/turn-preflight.js';
import { createSecretFreeModelContextAssemblyContext } from '../assembly-context.js';
import { AgentHostDependencyUnavailableError } from '../empty-dependencies.js';
import { hasAcceptedLeaseIdentity, isAbortSignalLike } from '../accepted-lease.js';
import { copyCanonicalHistoryForPiCompatibility, validateCanonicalHistoryChange, } from '../history/canonical-history-validation.js';
import { AgentHostCommittedHistoryWriter } from '../history/committed-history-writer.js';
import { captureSemanticSnapshot } from '../history/semantic-identity.js';
import { captureContextCompactionResult, compactionFailureCode, compactionFailureDisplay, ContextCompactionAttemptFactory, ContextCompactionResultValidationError, createCompactionTokenUsageAccumulator, describeUnknownError, logCheckpointGeneratedBestEffort, logCompactionFailureBestEffort, observeCompactionBestEffort, recordCheckpointAttemptBestEffort, recordHistoryRepairBestEffort, } from './context-compaction.js';
import { recordSharedPrefixFallbackBestEffort, resolveCheckpointRequestShape, } from './checkpoint-request-shape.js';
import { modelKey } from './model/compaction-model-plan.js';
import { persistedCompactionTokenUsage, rememberCompactionModelRole } from './token-usage.js';
import { createManualCompactionRequest, manualBaseRequestPlan, manualRequestPlans, } from './model/manual-compaction-request.js';
import { manualCompactionStreamFn, resolveManualCompactionBinding, } from './model/manual-compaction-model.js';
import { segmentCompactionRoute, withSegmentSessionIdentity } from './segment-turn.js';
import { createCompactionLifecycleMetadata, createManualCompactionChange, } from './compaction-history.js';
import { prepareRequestProviderContext } from '../execution/prompt.js';
import {} from '../assembly/local-turn-plugin-hooks.js';
import {} from '../tools/index.js';
export class AgentHostCompactionLeaseError extends Error {
    reason;
    name = 'AgentHostCompactionLeaseError';
    constructor(reason) {
        super(`AgentHost accepted compaction lease is invalid: ${reason}.`);
        this.reason = reason;
    }
}
export class AgentCompactionCloseError extends Error {
    reason;
    name = 'AgentCompactionCloseError';
    constructor(reason) {
        super(`AgentHost compaction close was refused: ${reason}.`);
        this.reason = reason;
    }
}
export class AgentCompactionAssociationError extends Error {
    field;
    name = 'AgentCompactionAssociationError';
    constructor(field) {
        super(`AgentHost compaction ${field} does not match its accepted snapshot.`);
        this.field = field;
    }
}
export class AgentCompactionSnapshotError extends Error {
    field;
    name = 'AgentCompactionSnapshotError';
    constructor(field) {
        super(`AgentHost compaction ${field} snapshot is unavailable or invalid.`);
        this.field = field;
    }
}
async function manualCompactionHooks(pluginHooks, session, capabilities) {
    return [...(await pluginHooks.loadConfigHooks(session)), ...(capabilities?.hooks ?? [])];
}
async function preCompactHookRejection(plan) {
    const { input, hooks, cwd, runtimeContext } = plan;
    if (!hooks.length)
        return undefined;
    const result = await plan.pluginHooks.coordinator.runEvent(hooks, {
        event: 'PreCompact',
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
        cwd,
        ...runtimeContext,
        matcherValue: 'manual',
        payload: {
            trigger: 'manual',
            ...(input.customInstructions ? { custom_instructions: input.customInstructions } : {}),
        },
    }, input.lease.signal);
    if (result.decision.continue === false) {
        return result.decision.stopReason ?? 'stopped by Plugin Hook';
    }
    if (result.decision.decision !== 'deny' && result.decision.defer !== true)
        return undefined;
    return result.decision.reason ?? 'deferred by Plugin Hook';
}
async function notifyPostCompact(plan) {
    const { input, hooks, cwd, runtimeContext, compactSummary } = plan;
    if (!hooks.length)
        return undefined;
    const coordinator = plan.pluginHooks.coordinator;
    const result = await coordinator.runEvent(hooks, {
        event: 'PostCompact',
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
        cwd,
        ...runtimeContext,
        matcherValue: 'manual',
        payload: {
            trigger: 'manual',
            compact_summary: compactSummary ?? '',
        },
    }, input.lease.signal);
    coordinator.completeAutomaticCompaction(input.lease.sessionId);
    coordinator.markCompacted(input.lease.sessionId, hooks);
    return result.decision.continue === false
        ? (result.decision.stopReason ?? 'Processing stopped by PostCompact Plugin Hook.')
        : undefined;
}
/** The one-shot 'started' observation of a manual compaction. */
function manualStartedObserver(compactionDependencies, context, attemptId) {
    let started = false;
    return () => {
        if (started)
            return;
        started = true;
        observeCompactionBestEffort(compactionDependencies.observer, {
            context,
            attemptId,
            status: 'started',
            reason: 'manual',
        });
    };
}
/**
 * One manual checkpoint attempt on the model the decision picked, and nothing else: a dedicated
 * model that cannot finish it fails this compaction rather than handing it to the Turn's model.
 */
async function runManualCompactionAttempt(input) {
    const { compactionDependencies, state } = input;
    const requestPlan = input.dedicatedRequestPlan ?? input.turnRequestPlan;
    const dedicated = requestPlan.dedicated;
    const requestedModel = dedicated?.model ?? requestPlan.preparation.llm.model;
    const requestModel = modelKey(requestedModel);
    // The checkpoint observers below name the route the request actually went to. The failure
    // record keeps the configured key the decision already named, the way the automatic path
    // does, so both cards show one model for one setting even when an OAuth provider runs it
    // under a different runtime key.
    if (!dedicated)
        state.requestModel = requestModel;
    return captureContextCompactionResult(await compactionDependencies.manual.compactManual(createManualCompactionRequest(requestPlan), {
        ...manualCheckpointObservers({
            logger: input.logger,
            metricsClient: compactionDependencies.metricsClient,
            context: input.context,
            attemptId: input.attemptId,
            // The level the checkpoint request actually carries, which is the dedicated model's
            // own when one runs it.
            thinkingLevel: dedicated?.thinkingLevel ?? input.thinkingLevel,
            requestModel,
            // The protocol of the model the checkpoint request actually went to.
            api: requestedModel.api,
            onCheckpointGenerated: (checkpoint) => {
                state.checkpoint = checkpoint;
            },
            onHistoryRepaired: input.onHistoryRepaired,
            tokenUsage: state.tokenUsage,
        }),
        onStarted: input.observeStarted,
    }), input.messageCount);
}
/** The failure log's `model` field, absent until the attempt named a model. */
function attemptModelField(model) {
    return model === undefined ? {} : { model };
}
/** The checkpoint observers of one manual compaction; each is best effort. */
function manualCheckpointObservers(input) {
    const facts = {
        context: input.context,
        attemptId: input.attemptId,
        phase: 'manual',
        thinkingLevel: input.thinkingLevel,
    };
    return {
        onCheckpointGenerated: (metadata) => {
            input.onCheckpointGenerated(logCheckpointGeneratedBestEffort(input.logger, {
                ...facts,
                checkpoint: metadata,
                model: input.requestModel,
            }));
        },
        onCheckpointAttemptSettled: (metadata) => {
            recordCheckpointAttemptBestEffort(input.logger, input.metricsClient, {
                ...facts,
                checkpoint: metadata,
                model: input.requestModel,
            });
        },
        onCheckpointSharedPrefixFallback: (reason) => recordSharedPrefixFallbackBestEffort(input.logger, input.metricsClient, {
            context: input.context,
            attemptId: input.attemptId,
            phase: 'manual',
            api: input.api,
            reason,
        }),
        onHistoryRepaired: input.onHistoryRepaired,
        onProviderRequestSettled: (event) => input.tokenUsage.observe(event),
        getProviderTokenUsage: input.tokenUsage.snapshot,
    };
}
export class AgentHostCompactionExecutor {
    dependencies;
    committedHistory;
    compactionAttempts;
    constructor(dependencies, committedHistory, compactionAttempts = new ContextCompactionAttemptFactory()) {
        this.dependencies = dependencies;
        this.committedHistory = committedHistory;
        this.compactionAttempts = compactionAttempts;
    }
    async compact(rawInput, desktopCapabilities) {
        const input = captureAcceptedCompactionInput(rawInput);
        this.dependencies.assertReady();
        const compactionDependencies = this.requireCompaction();
        const context = createCompactionContext(input);
        const attemptId = this.compactionAttempts.create(context, input.lease.leaseId, 'manual');
        await compactionDependencies.barrier?.begin(context.sessionId, attemptId, context.turnId);
        try {
            const state = {
                thinkingLevel: 'off',
                tokenUsage: createCompactionTokenUsageAccumulator(),
            };
            if (input.lease.signal.aborted) {
                return await this.failPrepared({
                    context,
                    attemptId,
                    error: abortError(input.lease.signal),
                    abortedReason: abortReason(input),
                });
            }
            const captured = await capture(async () => {
                const session = captureSession(input.lease.sessionId, await this.dependencies.sessions.get(input.lease.sessionId));
                const history = captureSemanticSnapshot(await this.dependencies.history.read(input.lease.sessionId)).value;
                validateHistory(history);
                const piHistory = captureSemanticSnapshot(copyCanonicalHistoryForPiCompatibility(history.messages)).value;
                return { session, history, piHistory };
            });
            if (!captured.ok) {
                logCompactionFailureBestEffort(this.dependencies.logger, {
                    context,
                    attemptId,
                    phase: 'manual',
                    thinkingLevel: state.thinkingLevel,
                    checkpoint: state.checkpoint,
                    ...attemptModelField(state.requestModel),
                    error: captured.error,
                });
                return await this.failPrepared({
                    context,
                    attemptId,
                    error: captured.error,
                    tokenUsage: state.tokenUsage,
                    model: state.requestModel,
                });
            }
            return await this.runManualCompaction({
                input,
                ...captured.value,
                desktopCapabilities,
                context,
                attemptId,
                state,
                compactionDependencies,
            });
        }
        finally {
            compactionDependencies.barrier?.end(context.sessionId, attemptId);
        }
    }
    async runManualCompaction(plan) {
        const { input, session, history, piHistory, desktopCapabilities, context, attemptId, state, compactionDependencies, } = plan;
        const hostPluginHookRuntimeContext = {
            ...(this.dependencies.resolvePluginHookRuntimeContext?.(session) ?? {}),
            ...(session.effectiveModel ? { model: session.effectiveModel } : {}),
            promptId: input.lease.turnId,
        };
        const pluginHooks = this.dependencies.pluginHooks;
        const pluginTranscript = await createManualCompactionHookTranscript(pluginHooks, hostPluginHookRuntimeContext.transcriptPath ??
            hostPluginHookRuntimeContext.codexTranscriptPath, { sessionId: input.lease.sessionId, cwd: session.workspaceDir, messages: piHistory });
        const pluginHookRuntimeContext = pluginTranscript
            ? {
                ...hostPluginHookRuntimeContext,
                transcriptPath: pluginTranscript.path,
                codexTranscriptPath: pluginTranscript.codexPath,
            }
            : {
                ...hostPluginHookRuntimeContext,
                transcriptPath: null,
                codexTranscriptPath: null,
            };
        const hooks = await manualCompactionHooks(pluginHooks, session, desktopCapabilities);
        try {
            const hookRejection = await preCompactHookRejection({
                input,
                hooks,
                cwd: session.workspaceDir,
                runtimeContext: pluginHookRuntimeContext,
                pluginHooks,
            });
            if (hookRejection)
                return { status: 'aborted', reason: hookRejection };
            const prepared = await this.prepareManualCompaction({
                input,
                session,
                history,
                piHistory,
                desktopCapabilities,
                context,
                attemptId,
                state,
                compactionDependencies,
            });
            if (!prepared.ok) {
                const aborted = input.lease.signal.aborted;
                logCompactionFailureBestEffort(this.dependencies.logger, {
                    context,
                    attemptId,
                    phase: 'manual',
                    thinkingLevel: state.thinkingLevel,
                    checkpoint: state.checkpoint,
                    ...attemptModelField(state.requestModel),
                    error: prepared.error,
                    aborted,
                });
                return this.failPrepared({
                    context,
                    attemptId,
                    error: prepared.error,
                    ...(aborted ? { abortedReason: abortReason(input) } : {}),
                    tokenUsage: state.tokenUsage,
                    model: state.requestModel,
                    checkpoint: state.checkpoint,
                });
            }
            if (prepared.value.status === 'unchanged') {
                observeCompactionBestEffort(compactionDependencies.observer, {
                    context,
                    attemptId,
                    status: 'unchanged',
                    reason: prepared.value.compaction.reason,
                });
                return prepared.value.compaction;
            }
            const outcome = await this.commitPrepared({
                input,
                context,
                attemptId,
                compaction: prepared.value.compaction,
                change: prepared.value.change,
                modelRole: state.tokenUsage.role(),
                requestModel: state.requestModel,
            });
            await runSegmentFollowUp(outcome, prepared.value.afterCommit);
            return this.finishCommittedPluginCompaction({
                input,
                hooks,
                cwd: session.workspaceDir,
                runtimeContext: pluginHookRuntimeContext,
                summary: prepared.value.compaction.summary ?? '',
                outcome,
                transcript: pluginTranscript,
                replacementMessages: prepared.value.compaction.replacementMessages,
            });
        }
        finally {
            await pluginTranscript?.cleanup();
        }
    }
    async resolveManualCompactionSnapshot(plan) {
        const { input, session, history, desktopCapabilities, compactionDependencies } = plan;
        const snapshot = await readSessionAgentExecutionSnapshot(this.dependencies.agents, session);
        if (!snapshot)
            throw new AgentCompactionSnapshotError('agent');
        if (snapshot.agentName !== session.agentName) {
            throw new AgentCompactionAssociationError('agentName');
        }
        const { agent, desktopCapabilities: effectiveCapabilities } = await prepareSessionModelPreflight({
            session,
            snapshot,
            ...(desktopCapabilities ? { installedCapabilities: desktopCapabilities } : {}),
            ...(this.dependencies.turnRuntimeFacts
                ? { turnRuntimeFacts: this.dependencies.turnRuntimeFacts }
                : {}),
        });
        const preparation = withSegmentSessionIdentity(await compactionDependencies.preparation.prepareCompaction({
            turnId: input.lease.turnId,
            session,
            agent,
            history,
            ...(effectiveCapabilities ? { desktopCapabilities: effectiveCapabilities } : {}),
        }), await compactionDependencies.segments?.providerSessionId?.(input.lease.sessionId));
        return { agent, effectiveCapabilities, preparation };
    }
    async prepareManualCompaction(plan) {
        const { input, session, history, piHistory, context, attemptId, state, compactionDependencies, } = plan;
        return capture(async () => {
            const { agent, effectiveCapabilities, preparation } = await this.resolveManualCompactionSnapshot(plan);
            const { thinkingLevel = 'off' } = preparation.llm;
            state.thinkingLevel = thinkingLevel;
            const assemblyContext = createSecretFreeModelContextAssemblyContext({
                sessionId: input.lease.sessionId,
                turnId: input.lease.turnId,
                session,
                agent,
                preparation,
                history: piHistory,
            });
            const assembly = await this.dependencies.assembleModelContext(assemblyContext, effectiveCapabilities);
            const streamFn = manualCompactionStreamFn({
                llm: preparation.llm,
                sessionId: input.lease.sessionId,
                turnId: input.lease.turnId,
                metricsClient: compactionDependencies.metricsClient,
                ...(compactionDependencies.llmRetry ? { llmRetry: compactionDependencies.llmRetry } : {}),
            });
            const payloadTransform = this.dependencies.buildRequestPayloadTransform?.({
                agentConfig: preparation.agentConfig,
                llm: preparation.llm,
                sessionId: input.lease.sessionId,
                signal: input.lease.signal,
            });
            const { providerContext: resolvedProviderContext } = prepareRequestProviderContext({
                session,
                preparation,
                assembly,
                policy: compactionDependencies.toolPreparation,
            });
            const providerContext = {
                ...resolvedProviderContext,
                tools: resolvedProviderContext.tools.map(({ def }) => ({
                    name: def.name,
                    description: def.description,
                    parameters: def.schema,
                })),
            };
            const observeStarted = manualStartedObserver(compactionDependencies, context, attemptId);
            const segmentCommit = await compactionDependencies.segments?.compactManual({
                sessionId: input.lease.sessionId,
                turnId: input.lease.turnId,
                route: segmentCompactionRoute({
                    llm: preparation.llm,
                    sessionId: input.lease.sessionId,
                    turnId: input.lease.turnId,
                    ...(payloadTransform ? { payloadTransform } : {}),
                    compaction: compactionDependencies,
                }),
                expectedMessageCount: history.messages.length,
                systemPrompt: providerContext.systemPrompt,
                tools: [...providerContext.tools],
                signal: input.lease.signal,
                onStarted: observeStarted,
            });
            if (segmentCommit) {
                // Bunny profile (spec 12.4): the segment is rebuilt instead of the default checkpoint.
                const captured = captureContextCompactionResult(segmentCommit.result, history.messages.length);
                if (captured.status === 'unchanged') {
                    throw new ContextCompactionResultValidationError('manualStatus');
                }
                const completed = requireManualCompletedCompaction(captured);
                const change = createManualCompactionChange(input, history.messages, completed, attemptId);
                validateCanonicalHistoryChange(change, 'replace');
                return {
                    status: 'completed',
                    compaction: completed,
                    change,
                    afterCommit: segmentCommit.afterCommit,
                };
            }
            const turnRequestShape = resolveCheckpointRequestShape(preparation.llm, compactionDependencies.checkpointSharedPrefixEnabled);
            const binding = await resolveManualCompactionBinding({
                compactionDependencies,
                // Set before the binding is resolved, so a dedicated model that cannot be resolved
                // fails with the role of the model this compaction wanted.
                onModelSelected: (selectedModel) => {
                    state.requestModel = selectedModel;
                    state.tokenUsage.setModelRole('dedicated');
                },
                logger: this.dependencies.logger,
                buildRequestPayloadTransform: this.dependencies.buildRequestPayloadTransform,
                context,
                attemptId,
                lease: input.lease,
                llm: preparation.llm,
                messages: history.messages,
                requestShape: turnRequestShape,
            });
            const baseRequestPlan = manualBaseRequestPlan({
                input,
                messages: piHistory,
                preparation,
                thinkingLevel,
                streamFn,
                payloadTransform,
                providerContext: {
                    systemPrompt: providerContext.systemPrompt,
                    tools: [...providerContext.tools],
                    ...(providerContext.contextUsagePromptRanges === undefined
                        ? {}
                        : { contextUsagePromptRanges: providerContext.contextUsagePromptRanges }),
                },
            });
            const { turnRequestPlan, dedicatedRequestPlan } = manualRequestPlans({
                base: baseRequestPlan,
                turnRequestShape,
                binding,
                turnMaxRequestBodyBytes: preparation.llm.maxRequestBodyBytes,
            });
            // One compaction, one attempt: a dedicated model that cannot finish it fails this
            // compaction rather than handing it to the conversation model.
            const compaction = await runManualCompactionAttempt({
                compactionDependencies,
                logger: this.dependencies.logger,
                context,
                attemptId,
                state,
                turnRequestPlan,
                dedicatedRequestPlan,
                thinkingLevel,
                observeStarted,
                onHistoryRepaired: (repair) => this.recordManualHistoryRepair(plan, repair),
                messageCount: history.messages.length,
            });
            if (compaction.status === 'unchanged')
                return { status: 'unchanged', compaction };
            const completed = requireManualCompletedCompaction(compaction);
            const change = createManualCompactionChange(input, history.messages, completed, attemptId);
            validateCanonicalHistoryChange(change, 'replace');
            return { status: 'completed', compaction: completed, change };
        });
    }
    recordManualHistoryRepair(plan, repair) {
        recordHistoryRepairBestEffort(this.dependencies.logger, plan.compactionDependencies.metricsClient, {
            context: plan.context,
            attemptId: plan.attemptId,
            phase: 'manual',
            repair,
        });
    }
    async finishCommittedPluginCompaction(plan) {
        if (plan.outcome.status !== 'completed')
            return plan.outcome;
        const runtimeContext = await updateManualCompactionHookTranscript(plan.transcript, plan.runtimeContext, plan.input, plan.replacementMessages);
        const hookStopReason = await notifyPostCompact({
            input: plan.input,
            hooks: plan.hooks,
            cwd: plan.cwd,
            runtimeContext,
            compactSummary: plan.summary,
            pluginHooks: this.dependencies.pluginHooks,
        });
        return hookStopReason ? { ...plan.outcome, hookStopReason } : plan.outcome;
    }
    async commitPrepared(plan) {
        const { input, context, attemptId, compaction, change, requestModel } = plan;
        const metadata = createCompactionLifecycleMetadata(compaction, 'manual', attemptId);
        const compactionDependencies = this.requireCompaction();
        if (input.lease.signal.aborted) {
            return this.failPrepared({
                context,
                attemptId,
                error: abortError(input.lease.signal),
                metadata,
                abortedReason: abortReason(input),
                model: requestModel,
                modelRole: plan.modelRole,
            });
        }
        const close = captureSync(() => compactionDependencies.control.beginClose(input.lease));
        if (!close.ok) {
            return this.failPrepared({
                context,
                attemptId,
                error: close.error,
                metadata,
                model: requestModel,
                modelRole: plan.modelRole,
            });
        }
        if (!close.value.closed) {
            const closeError = new AgentCompactionCloseError(close.value.reason);
            if (close.value.reason === 'stale-lease' || close.value.reason === 'aborted') {
                return this.failPrepared({
                    context,
                    attemptId,
                    error: closeError,
                    metadata,
                    abortedReason: close.value.reason === 'aborted'
                        ? (close.value.abortReason ?? 'aborted')
                        : 'stale-lease',
                    model: requestModel,
                    modelRole: plan.modelRole,
                });
            }
            return this.failPrepared({
                context,
                attemptId,
                error: closeError,
                metadata,
                model: requestModel,
                modelRole: plan.modelRole,
            });
        }
        // The metric labels the tokens with the model that sent them; the role travels beside the
        // commit and never becomes part of the change the history persists.
        rememberCompactionModelRole(attemptId, plan.modelRole);
        const committed = await capture(() => this.committedHistory.commit(context, change, {
            compactionAttemptId: attemptId,
        }));
        if (!committed.ok)
            return { status: 'failed', error: committed.error };
        return {
            status: 'completed',
            compactionId: compaction.compactionId,
            messagesBefore: compaction.messagesBefore,
            messagesAfter: compaction.messagesAfter,
            tokensBefore: compaction.tokensBefore,
            tokensAfter: compaction.tokensAfter,
            ...(compaction.contextUsage === undefined ? {} : { contextUsage: compaction.contextUsage }),
        };
    }
    async failPrepared(plan) {
        const { context, attemptId, error, metadata, abortedReason } = plan;
        const compactionDependencies = this.requireCompaction();
        const tokenUsage = metadata?.tokenUsage ?? plan.tokenUsage?.snapshot();
        const failure = compactionFailureDisplay(error, plan.model);
        const lifecycle = await capture(() => compactionDependencies.lifecycle.failCommittedHistory({
            context,
            attemptId,
            error,
            ...(metadata ? { metadata } : {}),
            ...(failure === undefined ? {} : { failure }),
        }));
        observeCompactionBestEffort(compactionDependencies.observer, preparedFailureObservation(plan, tokenUsage));
        if (lifecycle.ok && abortedReason) {
            return { status: 'aborted', ...(abortedReason ? { reason: abortedReason } : {}) };
        }
        const failures = lifecycle.ok
            ? flattenFailure(error)
            : [...flattenFailure(error), ...flattenFailure(lifecycle.error)];
        return { status: 'failed', error: aggregateFailures(failures) };
    }
    requireCompaction() {
        const compaction = this.dependencies.compaction;
        if (!compaction)
            throw new AgentHostDependencyUnavailableError('context-compactor');
        return compaction;
    }
}
/**
 * The fact one failed prepared attempt publishes: the token totals alone, with the model that
 * billed them beside them. A subscriber never sees which model ran the checkpoint.
 */
function preparedFailureObservation(plan, tokenUsage) {
    const { context, attemptId, error, metadata, abortedReason } = plan;
    const modelRole = plan.modelRole ?? plan.tokenUsage?.role();
    return {
        context,
        attemptId,
        status: abortedReason ? 'aborted' : 'failed',
        ...(metadata ? { compactionId: metadata.compactionId } : {}),
        reason: abortedReason ?? describeUnknownError(error),
        errorCode: compactionFailureCode(error, plan.checkpoint, abortedReason !== undefined),
        ...(tokenUsage === undefined ? {} : { tokenUsage: persistedCompactionTokenUsage(tokenUsage) }),
        ...(modelRole === undefined ? {} : { modelRole }),
    };
}
async function createManualCompactionHookTranscript(pluginHooks, hostTranscriptPath, transcript) {
    if (!hostTranscriptPath)
        return undefined;
    try {
        return await pluginHooks.createTranscript(transcript);
    }
    catch {
        // A vendor transcript is optional evidence. Never expose the native Pi
        // transcript as a fallback because neither Compatible nor Codex can parse it.
        return undefined;
    }
}
async function updateManualCompactionHookTranscript(transcript, runtimeContext, input, replacementMessages) {
    if (!transcript)
        return runtimeContext;
    try {
        await transcript.apply({
            sessionId: input.lease.sessionId,
            turnId: input.lease.turnId,
            reason: 'replaceMessages',
            messages: copyCanonicalHistoryForPiCompatibility(replacementMessages),
        });
        return runtimeContext;
    }
    catch {
        return { ...runtimeContext, transcriptPath: null, codexTranscriptPath: null };
    }
}
/** Segment profile follow-up of a committed manual compaction; it never fails the outcome. */
async function runSegmentFollowUp(outcome, afterCommit) {
    if (outcome.status !== 'completed' || !afterCommit)
        return;
    try {
        await afterCommit();
    }
    catch {
        // Media descriptions, delivery baseline and traces are best effort.
    }
}
function requireManualCompletedCompaction(result) {
    if (result.status !== 'completed') {
        throw new ContextCompactionResultValidationError('manualStatus');
    }
    return result;
}
function createCompactionContext(input) {
    return captureSemanticSnapshot({
        sessionId: input.lease.sessionId,
        turnId: input.lease.turnId,
        turnSequence: input.lease.acceptedSequence,
    }).value;
}
/** Captures and validates the accepted lease before any execution capability is acquired. */
export function captureAcceptedCompactionInput(input) {
    if (!input || typeof input !== 'object')
        throw new AgentHostCompactionLeaseError('identity');
    const sourceLease = Reflect.get(input, 'lease');
    if (!sourceLease || typeof sourceLease !== 'object') {
        throw new AgentHostCompactionLeaseError('identity');
    }
    const lease = Object.freeze({
        sessionId: Reflect.get(sourceLease, 'sessionId'),
        turnId: Reflect.get(sourceLease, 'turnId'),
        leaseId: Reflect.get(sourceLease, 'leaseId'),
        busyReason: Reflect.get(sourceLease, 'busyReason'),
        acceptedSequence: Reflect.get(sourceLease, 'acceptedSequence'),
        acceptedAtMs: Reflect.get(sourceLease, 'acceptedAtMs'),
        signal: Reflect.get(sourceLease, 'signal'),
    });
    const reason = normalizeOptionalText(Reflect.get(input, 'reason'));
    const customInstructions = normalizeOptionalText(Reflect.get(input, 'customInstructions'));
    const contextReset = captureContextReset(Reflect.get(input, 'contextReset'));
    const captured = Object.freeze({
        lease,
        ...(reason ? { reason } : {}),
        ...(customInstructions ? { customInstructions } : {}),
        ...(contextReset ? { contextReset } : {}),
    });
    validateCompactionInput(captured);
    return captured;
}
function captureContextReset(value) {
    if (!value || typeof value !== 'object')
        return undefined;
    const requestedAtMs = Reflect.get(value, 'requestedAtMs');
    return Object.freeze({
        hadRunningTurn: Reflect.get(value, 'hadRunningTurn') === true,
        forcedStop: Reflect.get(value, 'forcedStop') === true,
        requestedAtMs: typeof requestedAtMs === 'number' && Number.isFinite(requestedAtMs)
            ? requestedAtMs
            : Date.now(),
    });
}
function validateCompactionInput(input) {
    const { lease } = input;
    if (!hasAcceptedLeaseIdentity(lease)) {
        throw new AgentHostCompactionLeaseError('identity');
    }
    if (lease.busyReason !== 'compaction') {
        throw new AgentHostCompactionLeaseError('busy-reason');
    }
    if (!Number.isFinite(lease.acceptedSequence) ||
        !Number.isSafeInteger(lease.acceptedSequence) ||
        lease.acceptedSequence <= 0) {
        throw new AgentHostCompactionLeaseError('sequence');
    }
    if (!Number.isSafeInteger(lease.acceptedAtMs) ||
        !Number.isFinite(lease.acceptedAtMs) ||
        lease.acceptedAtMs < 0) {
        throw new AgentHostCompactionLeaseError('accepted-at');
    }
    if (!isAbortSignalLike(lease.signal)) {
        throw new AgentHostCompactionLeaseError('signal');
    }
}
function normalizeOptionalText(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
function validateHistory(history) {
    if (typeof history.revision !== 'string' ||
        !history.revision.trim() ||
        !Array.isArray(history.messages)) {
        throw new AgentCompactionSnapshotError('history');
    }
}
function abortReason(input) {
    return typeof input.lease.signal.reason === 'string' && input.lease.signal.reason.trim()
        ? input.lease.signal.reason.trim()
        : 'aborted';
}
function captureSession(expectedSessionId, session) {
    if (!session)
        throw new AgentCompactionSnapshotError('session');
    const snapshot = captureSemanticSnapshot(session).value;
    if (snapshot.sessionId !== expectedSessionId) {
        throw new AgentCompactionAssociationError('sessionId');
    }
    if (!isNonEmptyString(snapshot.agentName) ||
        !isNonEmptyString(snapshot.workspaceDir) ||
        (snapshot.sessionType !== 'root' && snapshot.sessionType !== 'branch')) {
        throw new AgentCompactionSnapshotError('session');
    }
    return snapshot;
}
function isNonEmptyString(value) {
    return typeof value === 'string' && Boolean(value.trim());
}
function abortError(signal) {
    return new Error(typeof signal.reason === 'string' && signal.reason.trim()
        ? signal.reason.trim()
        : 'Compaction aborted.');
}
async function capture(operation) {
    try {
        return { ok: true, value: await operation() };
    }
    catch (error) {
        return { ok: false, error };
    }
}
function captureSync(operation) {
    try {
        return { ok: true, value: operation() };
    }
    catch (error) {
        return { ok: false, error };
    }
}
function flattenFailure(error) {
    return error instanceof AggregateError ? error.errors.flatMap(flattenFailure) : [error];
}
function aggregateFailures(failures) {
    const unique = [...new Set(failures)];
    return unique.length === 1 ? unique[0] : new AggregateError(unique, 'Agent compaction failed.');
}
//# sourceMappingURL=agent-host-compaction-executor.js.map