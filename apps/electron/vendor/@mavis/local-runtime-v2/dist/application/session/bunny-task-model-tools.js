import { modelConfigForRef, normalizeModelThinkingEffortOptions, selectableEfforts, } from '../../service/model-system/index.js';
const modelRef = (model) => `${model.providerId}/${model.modelId}`;
const describeModel = (model) => `${model.displayName}（${modelRef(model)}）`;
export function taskModelError(code, message, candidates) {
    return Object.assign(new Error(message), {
        status: 409,
        code,
        ...(candidates ? { candidates } : {}),
    });
}
/** Selectable thinking efforts for a task model entry, matching runtime dispatch validation. */
export function taskModelEfforts(model, config) {
    const modelCfg = config ? modelConfigForRef(config, model.providerId, model.modelId) : undefined;
    if (modelCfg?.parameterErrors?.effortOptions ||
        modelCfg?.thinking_config?.mode === 'forced_off' ||
        model.thinkingConfig?.mode === 'forced_off') {
        return undefined;
    }
    const raw = (config ? selectableEfforts(config, model, modelCfg) : undefined) ??
        normalizeModelThinkingEffortOptions(model.effortOptions) ??
        (model.thinkingConfig?.mode === 'switchable' ? ['on', 'off'] : undefined);
    const filtered = raw?.filter((effort) => effort !== 'default');
    return filtered?.length ? filtered : undefined;
}
function toTaskModelCandidate(entry, config) {
    const efforts = taskModelEfforts(entry, config);
    return {
        name: entry.displayName,
        providerId: entry.providerId,
        modelId: entry.modelId,
        ...(efforts ? { efforts } : {}),
    };
}
export async function readEnabledTaskModelCatalog(listModels, logger) {
    try {
        return ((await listModels?.()) ?? []).filter((model) => model.enabled);
    }
    catch (error) {
        logger.warn({ error }, 'Bunny task model catalog read failed');
        return [];
    }
}
/**
 * Exact match against enabled catalog models by `providerId/modelId`, `displayName`, or `modelId`.
 * Never picks a nearby model on Bunny's behalf; unfound or ambiguous names throw with candidates.
 */
export async function matchTaskModelCatalog(input) {
    const wanted = input.model.trim();
    const models = await readEnabledTaskModelCatalog(input.listModels, input.logger);
    const config = input.modelConfig?.();
    if (!models.length)
        throw taskModelError('BUNNY_TASK_MODEL_CATALOG_UNAVAILABLE', `现在读不到可选模型，无法核对“${wanted}”，${input.unchangedNotice}。`);
    const byRef = models.filter((entry) => modelRef(entry) === wanted);
    const matches = byRef.length
        ? byRef
        : models.filter((entry) => entry.displayName === wanted || entry.modelId === wanted);
    const [match] = matches;
    if (!match)
        throw taskModelError('BUNNY_TASK_MODEL_NOT_FOUND', `没找到模型“${wanted}”，${input.unchangedNotice}。可选的模型：${models.map(describeModel).join('、')}`, models.map((entry) => toTaskModelCandidate(entry, config)));
    if (matches.length > 1)
        throw taskModelError('BUNNY_TASK_MODEL_AMBIGUOUS', `“${wanted}”对应多个模型，${input.unchangedNotice}。请用户选一个：${matches.map(describeModel).join('、')}`, matches.map((entry) => toTaskModelCandidate(entry, config)));
    return match;
}
/**
 * Bunny's read and write of the global task model. A name is saved only when it is
 * exactly an enabled catalog model's name, id or provider/model, never the nearest one.
 */
export function taskModelTools(options) {
    const { bunny, listModels, modelConfig, requireCaller, logger } = options;
    return {
        listTaskModels: async ({ callerSessionId }) => {
            await requireCaller(callerSessionId);
            const [current, models] = await Promise.all([
                bunny.taskModel(),
                readEnabledTaskModelCatalog(listModels, logger),
            ]);
            const config = modelConfig?.();
            return {
                ...(current
                    ? { current: { providerId: current.providerId, modelId: current.modelId } }
                    : {}),
                models: models.map((entry) => toTaskModelCandidate(entry, config)),
            };
        },
        setTaskModel: async ({ callerSessionId, model }) => {
            await requireCaller(callerSessionId);
            const match = await matchTaskModelCatalog({
                model,
                listModels,
                modelConfig,
                logger,
                unchangedNotice: '任务模型没有改',
            });
            const { providerId, modelId } = match;
            const saved = await bunny.taskModel();
            // Choosing the saved model again keeps the effort the user set for it.
            if (saved?.providerId !== providerId || saved.modelId !== modelId)
                await bunny.setTaskModel({ providerId, modelId });
            const readBack = await bunny.taskModel();
            if (readBack?.providerId !== providerId || readBack.modelId !== modelId)
                throw taskModelError('BUNNY_TASK_MODEL_READBACK_FAILED', `任务模型保存后回读对不上：想存 ${modelRef(match)}，读到 ${readBack ? modelRef(readBack) : '空'}。`);
            return { model: { name: match.displayName, providerId, modelId }, confirmed: true };
        },
    };
}
//# sourceMappingURL=bunny-task-model-tools.js.map