import { resolveProviderAuthMode } from '@mavis/config';
import { isUnmanagedCatalogModel, resolveBuiltinCatalogProviderKind, resolveCustomCatalogProviderKind, } from '@mavis/shared/byok-model-policy';
import { SAFETY_SCENE } from '../../service/content-safety/index.js';
import { isLegacyMinimaxProvider, MANAGED_MINIMAX_PROVIDER_ID, parseSourceQualifiedModelKey, } from '../../service/model-system/index.js';
/** 会话标题审不审跟着会话选的模型走：BYOK 不送 MiniMax 审核（桌面端、TUI、CLI 一致），不依赖推理凭证。 */
export function createSessionTitlePolicy(input) {
    return {
        blocks: async (title, session) => {
            if (!title.trim())
                return false;
            if (await isUnmanagedSessionModel(session, input.config(), input.readDefinition))
                return false;
            // Missing/ambiguous provider context retains the existing gate, as do all
            // managed routes. In particular, auth and local errors still block.
            return input.safety.blocks(title, SAFETY_SCENE.ConfigField);
        },
    };
}
/**
 * Whether a Session currently runs on an unmanaged (BYOK / custom / oauth / own-key) model.
 * Missing or ambiguous provider context returns `false` so write reviews fail closed onto
 * normal review rather than silently skipping a managed session.
 */
async function isUnmanagedSessionModel(session, config, readDefinition) {
    if (!session)
        return false;
    const model = await selectedModel(session, config, readDefinition);
    return Boolean(model && isUnmanagedProvider(config, model));
}
/**
 * Whether an explicit or runtime-default model selection resolves to an unmanaged BYOK provider.
 * Missing, malformed or disabled provider selections fail closed (`false`).
 */
export function isUnmanagedModelSelection(config, selection) {
    let raw;
    if (selection) {
        raw =
            selection.providerId && selection.modelId
                ? `${selection.providerId}/${selection.modelId}`
                : undefined;
    }
    else {
        raw = config.defaultModel;
    }
    const model = parseSourceQualifiedModelKey(raw);
    return Boolean(model && isUnmanagedProvider(config, model));
}
/**
 * Checks by `sessionId` whether the target Session currently selects an unmanaged BYOK model.
 * Omits root fallback unless `options.allowRootFallback` is explicitly set, and catches any
 * session/definition/root lookup errors so write reviews fail closed onto full review rather than
 * aborting the caller's write.
 *
 * @internal
 */
export function createByokSessionChecker(input) {
    return async (sessionId, options) => {
        try {
            const id = sessionId ?? (options?.allowRootFallback ? await input.fallbackSessionId?.() : undefined);
            if (!id)
                return false;
            const session = await input.getSession(id);
            return await isUnmanagedSessionModel(session, input.config(), input.readDefinition);
        }
        catch {
            return false;
        }
    };
}
/**
 * Shared SessionSystem adapter for {@link createByokSessionChecker}: reads Session records and
 * task definitions from `getSessionSystem()`, falling back to `rootAgents[0]` only when a
 * background caller explicitly sets `allowRootFallback: true`.
 */
export function createSessionSystemByokChecker(input) {
    return createByokSessionChecker({
        config: input.config,
        getSession: async (id) => input.getSessionSystem()?.repositories.sessions.get(id),
        readDefinition: async (id) => input.getSessionSystem()?.repositories.sessions.getSessionAgentDefinition(id),
        fallbackSessionId: async () => {
            const rootAgent = input.rootAgents?.[0];
            if (!rootAgent)
                return undefined;
            return (await input.getSessionSystem()?.sessions.root.getRootSessionByAgent(rootAgent))
                ?.sessionId;
        },
    });
}
async function selectedModel(session, config, readDefinition) {
    // 渠道（IM）会话的模型跟着绑定的 Agent 走，不记在会话上；这里拿不到准确模型，照常送审。
    if (session.sessionKind === 'channel')
        return undefined;
    if (session.sessionKind === 'task') {
        const binding = await readDefinition(session.sessionId);
        if (binding?.definition.definitionVersion !== 2)
            return undefined;
        const { providerId, modelId } = binding.definition.model;
        return parseSourceQualifiedModelKey(`${providerId}/${modelId}`);
    }
    return parseSourceQualifiedModelKey(session.effectiveModel ?? config.defaultModel);
}
function isUnmanagedProvider(config, model) {
    if (isLegacyMinimaxProvider(config, model.providerId))
        return false;
    if (model.source === 'minimax_api') {
        return isUnmanagedCatalogModel({ providerSource: 'minimax_api' });
    }
    if (model.source === 'custom_provider') {
        const provider = config.custom_provider?.[model.providerKey];
        if (!provider || provider.enabled === false)
            return false;
        return isUnmanagedCatalogModel({
            providerSource: 'custom_provider',
            providerKind: resolveCustomCatalogProviderKind({
                providerKey: model.providerKey,
                baseURL: provider.options?.baseURL,
                kind: provider.kind,
                authMode: provider.options?.authMode,
            }),
        });
    }
    const usesMinimaxApiKeyRoute = model.providerId === MANAGED_MINIMAX_PROVIDER_ID &&
        config.minimaxModelSource === 'minimax_api_key';
    const provider = config.provider?.[model.providerId];
    if (!provider && !usesMinimaxApiKeyRoute)
        return false;
    const authMode = provider
        ? resolveProviderAuthMode({
            authMode: provider.options?.authMode,
            baseURL: provider.options?.baseURL,
        }).authMode
        : 'api-key';
    return isUnmanagedCatalogModel({
        providerSource: 'provider',
        providerKind: resolveBuiltinCatalogProviderKind({ authMode, usesMinimaxApiKeyRoute }),
    });
}
//# sourceMappingURL=session-title-policy.js.map