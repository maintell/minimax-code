import { resolvePromptCacheTtlMs } from '../../execution/turn-state-layer/prefix-freeze.js';
import { selectCompactionModel, } from './compaction-model-selection.js';
import { ContextCompactionError } from '../../../compaction/contracts.js';
import { logCompactionModelSelectedBestEffort } from './compaction-model-diagnostics.js';
import { reportCompactionModelSelection } from '../../runner/observability/compaction-model-metrics.js';
/** One hour: the config default for a route whose real cache lifetime is unknown. */
const FALLBACK_CACHE_TTL_MS = 60 * 60_000;
/**
 * Decide which model runs one compaction. Synchronous on purpose: an automatic hook must
 * still reach its compactor before its first await, so an install with no dedicated model
 * configured never gains one. Never throws — an unreadable settings read reads as `off`.
 */
export function selectCompactionModelPlan(input) {
    const settings = readSettings(input.source);
    const mode = settings?.mode ?? 'off';
    const turnModelKey = modelKey(input.turnModel);
    const compactionModelKey = settings?.modelKey;
    const runtimeModelKey = settings?.runtimeModelKey;
    const cache = resolveCacheTtl(input, settings);
    const selection = selectCompactionModel({
        mode,
        ...(compactionModelKey === undefined ? {} : { compactionModelKey }),
        ...(runtimeModelKey === undefined ? {} : { compactionModelRuntimeKey: runtimeModelKey }),
        turnModelKey,
        requestShape: input.requestShape,
        cacheTtlMs: cache.ttlMs,
        ttlSource: cache.ttlSource,
        ...(input.lastModelRequestAtMs === undefined
            ? {}
            : { lastModelRequestAtMs: input.lastModelRequestAtMs }),
        ...(input.lastModelRequestModelKey === undefined
            ? {}
            : { lastModelRequestModelKey: input.lastModelRequestModelKey }),
        nowMs: input.nowMs,
    });
    const dedicated = selection.use === 'dedicated' && !!input.source && !!compactionModelKey;
    // `off` is what every build did before a dedicated model existed: it adds no log and no
    // metric, so an install that never opted in keeps exactly the records it had.
    if (mode !== 'off') {
        logSelection(input, selection, { mode, turnModelKey, compactionModelKey });
        // The decision is counted as it is made. A dedicated model that then cannot run is this
        // compaction's own failure, which the compaction failure log records.
        reportCompactionModelSelection(input.metrics, {
            use: selection.use,
            reason: selection.reason,
        });
    }
    return {
        role: selection.use,
        needsBinding: dedicated,
        requestShape: input.requestShape,
        selection,
        mode,
        turnModelKey,
        ...(compactionModelKey === undefined ? {} : { compactionModelKey }),
    };
}
/** The route's own prompt-cache lifetime, or the configured one when it has none. */
function resolveCacheTtl(input, settings) {
    const routeTtlMs = resolvePromptCacheTtlMs({
        api: input.turnModel.api,
        ...(input.turnManagedProvider === undefined
            ? {}
            : { managedProvider: input.turnManagedProvider }),
        ...(input.turnCacheRetention === undefined ? {} : { cacheRetention: input.turnCacheRetention }),
    });
    return {
        ttlMs: routeTtlMs ?? settings?.defaultCacheTtlMs ?? FALLBACK_CACHE_TTL_MS,
        ttlSource: routeTtlMs === undefined ? 'default' : 'route',
    };
}
/** The decision record of one compaction; content-free apart from the two model keys. */
function logSelection(input, selection, facts) {
    logCompactionModelSelectedBestEffort(input.logger, {
        context: input.context,
        attemptId: input.attemptId,
        phase: input.phase,
        mode: facts.mode,
        use: selection.use,
        reason: selection.reason,
        turnModel: facts.turnModelKey,
        ...(facts.compactionModelKey === undefined
            ? {}
            : { compactionModel: facts.compactionModelKey }),
        ...(selection.idleMs === undefined ? {} : { idleMs: selection.idleMs }),
        ttlMs: selection.ttlMs,
        ttlSource: selection.ttlSource,
        requestShape: input.requestShape,
    });
}
/**
 * Resolve the dedicated model's whole call, or fail this compaction.
 *
 * A model that cannot be resolved at all — an unknown provider, a missing credential, a model
 * deleted from the configuration — sends no request and fails the compaction with a
 * content-free code that names the configured key, so the user can change it in settings.
 */
export async function resolveCompactionModelBinding(input) {
    const configuredKey = input.plan.compactionModelKey ?? input.request.modelKey;
    const unavailable = () => new ContextCompactionError('COMPACTION_MODEL_UNAVAILABLE', 'llm_checkpoint', `Compaction model "${configuredKey}" is unavailable; choose another one in settings.`);
    if (!input.source)
        throw unavailable();
    try {
        const binding = await input.source.prepare(input.request);
        if (binding)
            return binding;
    }
    catch {
        // An unresolvable model (no credential, unknown provider, blocked platform model) is
        // exactly the case that fails the compaction below.
    }
    throw unavailable();
}
/**
 * The dedicated model's description as the checkpoint request sees it. Its input has to fit
 * both routes, so the window is the smaller of the two: the candidate ladder then shrinks
 * exactly as it would on the narrower model, and the summary's output cap follows the same
 * effective window.
 */
export function effectiveCheckpointModel(turnModel, dedicatedModel) {
    const contextWindow = Math.min(turnModel.contextWindow, dedicatedModel.contextWindow);
    if (contextWindow === dedicatedModel.contextWindow)
        return dedicatedModel;
    return { ...dedicatedModel, contextWindow };
}
/** `provider/model` of a resolved model, the form `defaultModel` and `compaction.model` use. */
export function modelKey(model) {
    return `${model.provider}/${model.id}`;
}
/** The checkpoint request must fit both routes, so it takes the smaller byte cap. */
export function smallerRequestBodyBytes(turn, dedicated) {
    if (turn === undefined)
        return dedicated;
    if (dedicated === undefined)
        return turn;
    return Math.min(turn, dedicated);
}
function readSettings(source) {
    if (!source)
        return undefined;
    try {
        return source.settings();
    }
    catch {
        // An unreadable settings read must not stop a compaction the Turn needs.
        return undefined;
    }
}
//# sourceMappingURL=compaction-model-plan.js.map