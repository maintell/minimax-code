import { lookupLocalModelLimits, parseSourceQualifiedModelKey, sanitizeStoredModelParameters, } from '../../service/model-system/index.js';
import { initializeGoalService, isGoalVerifierChildSession, } from '../../service/goal/index.js';
import { createRuntimeAgentProduct } from '../agent/runtime-agent-product.js';
import { hasPendingBackgroundTaskDelivery } from './background-task-delivery.js';
import { createRuntimeGoalPort } from './runtime-goal-port.js';
import { describeError } from './turn-message-delivery.js';
/** Build the single Goal owner over the product it borrows turn infrastructure from. */
export function composeGoalOwner(input, baseProduct, ports) {
    let goalCronOwnerReader;
    const committedQueue = () => ports().sessionSystem?.queue.committed;
    const goal = initializeGoalService({
        db: input.db,
        legacyQueueItems: committedQueue,
        stoppedQueue: committedQueue,
        nowMs: input.nowMs,
        publishGlobalEvent: input.publishGlobalEvent,
        configGetter: baseProduct.preparation.configBuilder.config,
        reportFailure: (sessionId, message) => baseProduct.executor.reportFailure?.(sessionId, message),
        formatError: describeError,
        resolveContextWindowLimits: (sessionId) => resolveGoalSessionContextWindowLimits(sessionId, ports()),
        hasPendingBackgroundTaskDelivery: (sessionId) => hasPendingBackgroundTaskDelivery(sessionId),
        ...(input.subscriptionQuota ? { subscriptionQuota: input.subscriptionQuota } : {}),
        ...(input.usesBuiltinAccountModel
            ? { usesBuiltinAccountModel: input.usesBuiltinAccountModel }
            : {}),
        host: {
            ...input.goalHost,
            hasAutomationOwnerConflict: async (sessionId) => (await input.goalHost.hasActiveTeamOwner(sessionId)) ||
                goalCronOwnerReader?.(sessionId) === true,
            isGoalVerifierChildSession: async (sessionId) => isGoalVerifierChildSession(await input.goalHost.readSessionFacts(sessionId)),
            sessionExists: async (sessionId) => (await input.goalHost.readSessionFacts(sessionId)) !== undefined,
            promptSnapshots: () => input.promptSnapshots,
            internalTurnPromptReads: () => input.internalTurnPromptReads,
        },
    });
    const goalPort = createRuntimeGoalPort(goal);
    input.goalHost.bindQuestionnaireWorkOwner(goal.questionnaireOwner);
    input.goalHost.bindSubSessionRoundAttribution({
        attributeRound: (round) => goal.service.attributeSubSessionRound(round),
        forgetRound: (childTurnId) => goal.service.forgetSubSessionRound(childTurnId),
    });
    return {
        goal,
        goalPort,
        bindGoalCronOwnerReader: (reader) => {
            goalCronOwnerReader = reader;
        },
    };
}
function positiveSafeInt(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
function resolveSessionModelLimits(session, parsed, cfg) {
    // An existing model-bound Session preserves its accepted frozen parameters
    // (both context window and max output tokens) without re-filtering against
    // a later catalog option change, matching real Turn execution.
    if (session.effectiveModel?.trim()) {
        const contextWindow = positiveSafeInt(session.effectiveModelContextWindow);
        const maxOutputTokens = positiveSafeInt(session.effectiveModelMaxOutputTokens);
        return {
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        };
    }
    const defaultWindow = positiveSafeInt(cfg.defaultModelContextWindow);
    if (defaultWindow === undefined)
        return {};
    const sanitized = sanitizeStoredModelParameters(cfg, parsed.providerId, parsed.modelId, {
        contextLimit: defaultWindow,
    }).contextLimit;
    return sanitized !== undefined ? { contextWindow: sanitized } : {};
}
async function resolveGoalSessionContextWindowLimits(sessionId, ports) {
    if (!ports.sessionSystem || !ports.modelSystem || !ports.modelProviderApplication) {
        return undefined;
    }
    const [session, key] = await Promise.all([
        ports.sessionSystem.repositories.sessions.get(sessionId),
        ports.modelProviderApplication.sessionModel(sessionId),
    ]);
    const parsed = parseSourceQualifiedModelKey(key);
    if (!session || !key || !parsed)
        return undefined;
    const chosen = resolveSessionModelLimits(session, parsed, ports.modelConfig());
    return ((await tryResolveLiveModelLimits(ports.modelSystem, sessionId, parsed, chosen)) ??
        fallbackModelLimits(parsed, chosen));
}
function fallbackModelLimits(parsed, chosen) {
    const fallback = lookupLocalModelLimits(parsed.providerId, parsed.modelId);
    const maxOut = chosen.maxOutputTokens ?? (fallback.maxTokens > 0 ? fallback.maxTokens : undefined);
    return {
        contextWindow: chosen.contextWindow ?? fallback.contextWindow,
        ...(maxOut !== undefined ? { configuredMaxOutputTokens: maxOut } : {}),
    };
}
async function tryResolveLiveModelLimits(modelSystem, sessionId, parsed, chosen) {
    try {
        const resolved = await modelSystem.resolver.resolveModel({
            sessionId,
            turnId: `goal:context-window:${sessionId}`,
            agentConfig: {
                system_prompt: '',
                model: {
                    provider: parsed.providerId,
                    model_id: parsed.modelId,
                    ...(chosen.contextWindow !== undefined ? { context_window: chosen.contextWindow } : {}),
                    ...(chosen.maxOutputTokens !== undefined ? { max_tokens: chosen.maxOutputTokens } : {}),
                },
                tools: [],
                skills: [],
            },
        });
        if (resolved.model.contextWindow > 0) {
            return {
                contextWindow: resolved.model.contextWindow,
                ...(resolved.model.maxTokens > 0
                    ? { configuredMaxOutputTokens: resolved.model.maxTokens }
                    : {}),
            };
        }
    }
    catch {
        // Fall back to catalog limits when credentials or live resolution are unavailable.
    }
    return undefined;
}
//# sourceMappingURL=goal-owner-composition.js.map