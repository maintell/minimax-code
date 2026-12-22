import { MANAGED_MINIMAX_PROVIDER_ID, isManagedProviderBaseUrl, } from '@mavis/config';
import { parseSourceQualifiedModelKey } from '../../model-system/index.js';
/**
 * 把本地会话选中的官方托管模型、思考开关与思考强度透传给云端。
 *
 * - 官方托管模型（`minimax/<model>` 且未切换为本地 API Key / 自定义网关）原样透传；
 *   即便遇到双端模型目录短暂不同步，云端也会按已存模型自动降级到云端默认对话模型。
 * - BYOK（`custom_provider:*`、`minimax_api/*`、自配 API Key / baseURL）或本地会话尚未
 *   选定模型时返回 `undefined`，不传 `session_spec.model`，交由云端采用当前默认模型。
 */
export function handoffCloudModel(session, config) {
    const parsed = parseSourceQualifiedModelKey(session.effectiveModel?.trim());
    if (!parsed || !isManagedCloudHandoffRoute(parsed.providerId, config)) {
        return undefined;
    }
    const variant = cloudVariant(session.effectiveModelVariant);
    const thinking = cloudThinking(session.effectiveModelThinking, variant?.variant);
    return {
        providerId: parsed.providerId,
        modelId: parsed.modelId,
        ...(variant ?? {}),
        ...(thinking ? { thinking } : {}),
    };
}
function isManagedCloudHandoffRoute(providerId, config) {
    if (providerId !== MANAGED_MINIMAX_PROVIDER_ID)
        return false;
    if (!config)
        return true;
    if (config.minimaxModelSource === 'minimax_api_key')
        return false;
    return !hasUnmanagedProviderOverride(config.provider?.[providerId]?.options);
}
function hasUnmanagedProviderOverride(options) {
    if (!options)
        return false;
    if (options.authMode === 'api-key' || options.authMode === 'oauth')
        return true;
    const baseURL = typeof options.baseURL === 'string' ? options.baseURL.trim() : '';
    return baseURL.length > 0 && !isManagedProviderBaseUrl(baseURL);
}
// 端上把「关闭思考」编码成空串(catalog 把 `none-thinking` 规范化成 ''),而云端的
// 空串是另一个意思 —— assembler 的 VariantNone 表示"模型本身无 variant 概念,沿用
// Host 默认",显式关闭是字面量 VariantNoneThinking(`none-thinking`)。
// 没选 variant 时本地存的是 null,与显式的空串可区分,不会误伤单档模型。
const CLOUD_VARIANT_NONE_THINKING = 'none-thinking';
function cloudVariant(value) {
    if (typeof value !== 'string')
        return undefined;
    const normalized = value.trim();
    if (normalized === '' || normalized === CLOUD_VARIANT_NONE_THINKING) {
        return { variant: CLOUD_VARIANT_NONE_THINKING };
    }
    return { variant: normalized };
}
function cloudThinking(thinking, variant) {
    if (!thinking)
        return undefined;
    const effort = cloudThinkingEffort(thinking.effort, variant);
    const offBehavior = cloudThinkingOffBehavior(thinking.off_behavior);
    const budgets = cloudThinkingBudgets(thinking.budgets);
    if (!effort && !offBehavior && !budgets)
        return undefined;
    return {
        ...(effort ? { effort } : {}),
        ...(offBehavior ? { offBehavior } : {}),
        ...(budgets ? { budgets } : {}),
    };
}
function cloudThinkingEffort(rawEffort, variant) {
    if (variant === CLOUD_VARIANT_NONE_THINKING || typeof rawEffort !== 'string') {
        return undefined;
    }
    const trimmed = rawEffort.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}
function cloudThinkingOffBehavior(value) {
    return value === 'disabled' || value === 'omit' ? value : undefined;
}
const BUDGET_KEYS = ['minimal', 'low', 'medium', 'high'];
function cloudThinkingBudgets(budgets) {
    if (!budgets)
        return undefined;
    const normalized = {};
    let hasEntry = false;
    for (const key of BUDGET_KEYS) {
        const parsed = positiveSafeInteger(budgets[key]);
        if (parsed !== undefined) {
            normalized[key] = parsed;
            hasEntry = true;
        }
    }
    return hasEntry ? normalized : undefined;
}
function positiveSafeInteger(value) {
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value > 0 ? value : undefined;
    }
    if (typeof value === 'string' && /^\d+$/u.test(value.trim())) {
        const parsed = Number(value.trim());
        return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
    }
    return undefined;
}
//# sourceMappingURL=model-selection.js.map