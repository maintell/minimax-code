import { formatModelKey, formatRuntimeModelIdentity, } from '../../service/model-system/index.js';
import { buildLocalRequestPayloadTransform, readSessionAgentExecutionSnapshot, } from '../../service/turn-system/index.js';
import { AdvisorCaptureStore, createAdvisorExtension } from './advisor-capture.js';
import { createAdvisorReviewHooks } from './advisor-review.js';
import { createAdvisorTool, shortReason, } from './advisor-tool.js';
/**
 * Connects the advisor to Turn execution. Tool mode: the tool in every Turn's raw inventory (the
 * catalog offers it only when the Turn bound an advisor in tool mode), plus the one extension that
 * tells the main model when to call it and captures what the main model sees. Proactive mode: the
 * review hooks consult the advisor every N steps with the same model resolution and payload
 * transform as a tool call. Apply it where the product is composed, not only at the AgentHost:
 * Task capture reads the same inventory to freeze an explicit `advisor` selection.
 *
 * An advisor request never writes a row into the Session's `local_runtime_token_usage` table, so
 * the Session's cumulative token count and cache hit rate show the main conversation's requests
 * alone. Its cost is charged to a Goal's token budget where there is one and logged per
 * consultation; its own tokens and duration stay on the `advisor` / `advisor_review` row.
 */
export function withAdvisorAgentProduct(product, dependencies) {
    const captures = new AdvisorCaptureStore();
    // The runtime options the Turn executor gives its own requests' payload transform.
    const payloadRuntime = {
        fileApi: dependencies.fileApi,
        ...(dependencies.nowMs ? { nowMs: dependencies.nowMs } : {}),
    };
    const consultation = {
        resolveModel: (input) => resolveAdvisorRequestModel(product, dependencies, input),
        buildPayloadTransform: (input) => buildLocalRequestPayloadTransform(input, payloadRuntime),
        // A Goal charges the advisor's tokens like its compaction: counted, never admitted.
        usageRecorder: (turn) => product.turnUsageRecorder?.(turn),
        logger: dependencies.logger,
        ...(dependencies.nowMs ? { nowMs: dependencies.nowMs } : {}),
    };
    const tool = createAdvisorTool({ ...consultation, captures });
    return {
        ...product,
        executor: {
            ...product.executor,
            productRequestHooks: createAdvisorReviewHooks({
                ...consultation,
                logger: dependencies.logger,
            }),
        },
        toolSources: {
            resolve: async (input) => {
                const base = await product.toolSources.resolve(input);
                return input.toolsDisabled ? base : { ...base, nativeTools: [...base.nativeTools, tool] };
            },
        },
        normalExtensions: [createAdvisorExtension(captures), ...(product.normalExtensions ?? [])],
    };
}
/**
 * Resolves the advisor's model with credentials through the same AgentConfig and model resolver
 * path as a Turn, pinned to the selection with a frozen override. A result for any other
 * provider or model counts as unavailable: the advisor never falls back to the main model.
 * Every unavailable result is logged with its cause.
 */
async function resolveAdvisorRequestModel(product, dependencies, input) {
    const unavailable = (code, reason) => {
        dependencies.logger.warn({
            session_id: input.sessionId,
            turn_id: input.turnId,
            advisor_model: formatModelKey(input.binding.providerId, input.binding.modelId),
            code,
            reason,
        }, '[advisor] the selected advisor model cannot be resolved; this call returns no advice');
        return undefined;
    };
    try {
        const session = await dependencies.sessions().getExecutionSnapshot(input.sessionId);
        if (!session)
            return unavailable('session_missing', 'the Session no longer exists');
        const agent = await readSessionAgentExecutionSnapshot(product.agents, session);
        if (!agent)
            return unavailable('agent_missing', "the Session's Agent cannot be read");
        const preparation = dependencies.preparation();
        const { binding } = input;
        const agentConfig = await preparation.buildAgentConfig({
            session,
            agent,
            model: {
                provider_id: binding.providerId,
                model_id: binding.modelId,
                ...(binding.effort === undefined ? {} : { thinking: { effort: binding.effort } }),
                contextLimit: binding.contextWindow,
                frozen: true,
            },
            isSessionFirstTurn: false,
        });
        if (!isSelectedModel(agentConfig.model, binding)) {
            const resolved = formatRuntimeModelIdentity(agentConfig.model) ?? 'no model';
            return unavailable('model_mismatch', `resolved to ${resolved}`);
        }
        const llm = await preparation.resolveModel({
            sessionId: input.sessionId,
            turnId: advisorTurnId(input.turnId),
            agentConfig,
        });
        return { agentConfig: { ...agentConfig }, llm };
    }
    catch (error) {
        return unavailable('resolution_failed', shortReason(error));
    }
}
function isSelectedModel(model, binding) {
    return formatRuntimeModelIdentity(model) === formatModelKey(binding.providerId, binding.modelId);
}
/** The advisor request's own identity for model resolution. */
function advisorTurnId(turnId) {
    return `${turnId}:advisor`;
}
//# sourceMappingURL=advisor-agent-product.js.map