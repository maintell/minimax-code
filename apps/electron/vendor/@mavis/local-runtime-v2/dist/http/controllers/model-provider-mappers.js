import { ContextWindowOptionBadgeStyle } from '@mavis/thrift-gen/generated/desktop-service/types';
/** 把运行时的上下文窗口标签转成 DesktopService 契约：style 字符串转成 IDL 枚举，标签对象逐个拷贝。 */
export function toContextWindowOptionBadges(badges) {
    if (!badges)
        return undefined;
    const entries = Object.entries(badges);
    if (entries.length === 0)
        return undefined;
    return Object.fromEntries(entries.map(([key, badge]) => [
        key,
        {
            label: { ...badge.label },
            style: badge.style === 'outline'
                ? ContextWindowOptionBadgeStyle.Outline
                : ContextWindowOptionBadgeStyle.Filled,
            ...(badge.link ? { link: badge.link } : {}),
            ...(badge.tooltip ? { tooltip: { ...badge.tooltip } } : {}),
        },
    ]));
}
export function toDiscoveredModel(model) {
    return {
        modelId: model.modelId,
        ...(model.displayName ? { displayName: model.displayName } : {}),
        ...(model.contextWindow !== undefined ? { contextLimit: model.contextWindow } : {}),
        ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
        // An empty list means the upstream declared "no thinking"; only an absent
        // declaration omits the field, so the form can tell the two apart.
        ...(model.reasoningEfforts !== undefined ? { effortOptions: [...model.reasoningEfforts] } : {}),
        ...(model.input?.length ? { modalities: { input: [...model.input], output: ['text'] } } : {}),
    };
}
export function toModelInfo(record) {
    return {
        providerId: record.providerId,
        modelId: record.modelId,
        ...toModelIdentityFields(record),
        ...toModelCapabilityFields(record),
        ...toModelThinkingFields(record),
        ...toModelProviderFields(record),
    };
}
function toModelIdentityFields(record) {
    return {
        displayName: record.displayName,
        ...(typeof record.hint === 'string' && record.hint.trim() ? { hint: record.hint.trim() } : {}),
        ...(record.configurationSource ? { configurationSource: record.configurationSource } : {}),
        enabled: record.enabled,
        selected: record.selected,
        ...(record.variant !== undefined ? { variant: record.variant } : {}),
        ...(record.supportedVariants ? { supportedVariants: record.supportedVariants } : {}),
    };
}
function toModelCapabilityFields(record) {
    return {
        ...(record.contextLimit !== undefined ? { contextLimit: record.contextLimit } : {}),
        ...(record.defaultContextLimit !== undefined
            ? { defaultContextLimit: record.defaultContextLimit }
            : {}),
        ...(record.contextWindowOptions
            ? { contextWindowOptions: [...record.contextWindowOptions] }
            : {}),
        ...(record.contextWindowOptionHints
            ? { contextWindowOptionHints: { ...record.contextWindowOptionHints } }
            : {}),
        ...contextWindowOptionBadgeFields(record.contextWindowOptionBadges),
        ...(record.selected && record.thinking ? { thinking: { ...record.thinking } } : {}),
        modelConfigId: record.modelConfigId,
        ...(record.effortOptions ? { effortOptions: record.effortOptions } : {}),
        ...(record.defaultEffort ? { defaultEffort: record.defaultEffort } : {}),
        ...toModelModalityFields(record),
        ...(record.maxOutputTokens !== undefined ? { maxOutputTokens: record.maxOutputTokens } : {}),
    };
}
function contextWindowOptionBadgeFields(badges) {
    const contextWindowOptionBadges = toContextWindowOptionBadges(badges);
    return contextWindowOptionBadges ? { contextWindowOptionBadges } : {};
}
function toModelModalityFields(record) {
    return {
        ...(record.modalities
            ? {
                modalities: {
                    ...(record.modalities.input ? { input: [...record.modalities.input] } : {}),
                    ...(record.modalities.output ? { output: [...record.modalities.output] } : {}),
                },
            }
            : {}),
    };
}
function toModelThinkingFields(record) {
    const thinkingConfig = record.thinkingConfig;
    return {
        ...(thinkingConfig?.mode
            ? {
                thinkingConfig: {
                    mode: thinkingConfig.mode,
                    ...(thinkingConfig.default_value ? { defaultValue: thinkingConfig.default_value } : {}),
                },
            }
            : {}),
    };
}
function toModelProviderFields(record) {
    return {
        providerName: record.providerName,
        providerSource: record.providerSource,
        providerKind: record.providerKind,
        ...(record.status ? { status: toModelStatus(record.status) } : {}),
    };
}
export function toModelStatus(status) {
    return {
        state: status.state,
        ...(status.lastTestedAt !== undefined ? { lastTestedAt: status.lastTestedAt } : {}),
        ...(status.lastErrorCode ? { lastErrorCode: status.lastErrorCode } : {}),
        ...(status.lastErrorMessage ? { lastErrorMessage: status.lastErrorMessage } : {}),
    };
}
export function toProviderInfo(view) {
    return {
        providerId: view.providerId,
        name: view.name,
        source: view.source,
        kind: view.kind,
        enabled: view.enabled,
        ...(view.baseUrl ? { baseUrl: view.baseUrl } : {}),
        ...(view.apiFormat ? { apiFormat: view.apiFormat } : {}),
        hasApiKey: view.hasApiKey,
        ...(view.maskedApiKey ? { maskedApiKey: view.maskedApiKey } : {}),
        ...(view.headerNames ? { headerNames: view.headerNames } : {}),
        ...(view.configRevision ? { configRevision: view.configRevision } : {}),
        ...(view.modelAccess ? { modelAccess: toModelAccessProviderInfo(view.modelAccess) } : {}),
        ...(view.apiKeys ? { apiKeys: view.apiKeys.map(toApiKeyInfo) } : {}),
        models: view.models.map(toModelInfo),
        ...(view.status ? { status: toModelStatus(view.status) } : {}),
    };
}
function toModelAccessProviderInfo(access) {
    return {
        installationId: access.installationId,
        providerId: access.providerId,
        bindingKind: access.bindingKind,
        ...(access.groupProviderId ? { groupProviderId: access.groupProviderId } : {}),
        ...(access.accountMasked ? { accountMasked: access.accountMasked } : {}),
        status: access.status,
        ...(access.hostAgentId ? { hostAgentId: access.hostAgentId } : {}),
        ...(access.identityRevision !== undefined ? { identityRevision: access.identityRevision } : {}),
    };
}
export function toCandidateView(candidate) {
    return {
        ...(candidate.providerId !== undefined ? { providerId: candidate.providerId } : {}),
        ...(candidate.expectedRevision !== undefined
            ? { expectedRevision: candidate.expectedRevision }
            : {}),
        ...(candidate.name !== undefined ? { name: candidate.name } : {}),
        baseUrl: candidate.baseUrl,
        ...(candidate.apiKey !== undefined ? { apiKey: candidate.apiKey } : {}),
        ...(candidate.apiFormat !== undefined ? { apiFormat: candidate.apiFormat } : {}),
        ...(candidate.models ? { models: candidate.models.map(toModelInputView) } : {}),
        ...(candidate.headers !== undefined ? { headers: candidate.headers } : {}),
        ...(candidate.removeHeaders !== undefined ? { removeHeaders: candidate.removeHeaders } : {}),
        ...(candidate.apiKeys !== undefined
            ? {
                apiKeys: candidate.apiKeys.map((draft) => ({
                    ...(draft.id !== undefined ? { id: draft.id } : {}),
                    ...(draft.name !== undefined ? { name: draft.name } : {}),
                    ...(draft.key !== undefined ? { key: draft.key } : {}),
                    enabled: draft.enabled,
                })),
            }
            : {}),
    };
}
export function toApiKeyProbe(probe) {
    return {
        ok: probe.ok,
        ...(probe.status !== undefined ? { status: probe.status } : {}),
        ...(probe.error ? { error: probe.error } : {}),
        ...(probe.ms !== undefined ? { ms: probe.ms } : {}),
        ...(probe.modelId ? { modelId: probe.modelId } : {}),
        at: probe.at,
    };
}
export function toApiKeyInfo(key) {
    return {
        id: key.id,
        ...(key.name ? { name: key.name } : {}),
        masked: key.masked,
        enabled: key.enabled,
        ...(key.rest
            ? {
                rest: {
                    reason: key.rest.reason,
                    ...(key.rest.status !== undefined ? { status: key.rest.status } : {}),
                    until: key.rest.until,
                },
            }
            : {}),
        ...(key.lastProbe ? { lastProbe: toApiKeyProbe(key.lastProbe) } : {}),
    };
}
export function toModelInputView(model) {
    return {
        modelId: model.modelId,
        ...toModelInputIdentityFields(model),
        ...toModelInputCapabilityFields(model),
        ...toModelInputStructuredFields(model),
        ...toModelInputThinkingFields(model),
    };
}
function toUserModelInput(model) {
    return {
        modelId: model.modelId,
        ...toUserModelInputIdentityFields(model),
        ...toUserModelInputCapabilityFields(model),
        ...toUserModelInputStructuredFields(model),
        ...toUserModelInputThinkingFields(model),
    };
}
export function toByokPresetModelInput(model) {
    const mapped = toUserModelInput(model);
    delete mapped.configurationSource;
    return mapped;
}
function toUserModelInputIdentityFields(model) {
    return {
        ...(model.displayName !== undefined ? { displayName: model.displayName } : {}),
        ...(model.api !== undefined ? { api: model.api } : {}),
        ...(model.configurationSource !== undefined
            ? { configurationSource: model.configurationSource }
            : {}),
        ...(model.enabled !== undefined ? { enabled: model.enabled } : {}),
    };
}
function toUserModelInputCapabilityFields(model) {
    return {
        ...(model.attachment !== undefined ? { attachment: model.attachment } : {}),
        ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
        ...(model.toolCall !== undefined ? { toolCall: model.toolCall } : {}),
        ...(model.temperature !== undefined ? { temperature: model.temperature } : {}),
    };
}
function toUserModelInputStructuredFields(model) {
    return {
        ...(model.modalities
            ? {
                modalities: {
                    ...(model.modalities.input ? { input: [...model.modalities.input] } : {}),
                    ...(model.modalities.output ? { output: [...model.modalities.output] } : {}),
                },
            }
            : {}),
        ...(model.limit
            ? {
                limit: {
                    ...(model.limit.context !== undefined ? { context: model.limit.context } : {}),
                    ...(model.limit.output !== undefined ? { output: model.limit.output } : {}),
                },
            }
            : {}),
    };
}
function toUserModelInputThinkingFields(model) {
    return {
        ...(model.thinkingConfig
            ? {
                thinkingConfig: {
                    ...(model.thinkingConfig.mode !== undefined ? { mode: model.thinkingConfig.mode } : {}),
                    ...(model.thinkingConfig.defaultValue !== undefined
                        ? { defaultValue: model.thinkingConfig.defaultValue }
                        : {}),
                },
            }
            : {}),
        ...(model.effortOptions !== undefined ? { effortOptions: [...model.effortOptions] } : {}),
    };
}
function toModelInputIdentityFields(model) {
    return {
        ...(model.displayName !== undefined ? { displayName: model.displayName } : {}),
        ...(model.api !== undefined ? { api: model.api } : {}),
        ...(model.configurationSource !== undefined
            ? { configurationSource: model.configurationSource }
            : {}),
        ...(model.enabled !== undefined ? { enabled: model.enabled } : {}),
    };
}
function toModelInputCapabilityFields(model) {
    return {
        ...(model.attachment !== undefined ? { attachment: model.attachment } : {}),
        ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
        ...(model.toolCall !== undefined ? { toolCall: model.toolCall } : {}),
        ...(model.temperature !== undefined ? { temperature: model.temperature } : {}),
    };
}
function toModelInputStructuredFields(model) {
    return {
        ...(model.modalities
            ? {
                modalities: {
                    ...(model.modalities.input ? { input: model.modalities.input } : {}),
                    ...(model.modalities.output ? { output: model.modalities.output } : {}),
                },
            }
            : {}),
        ...(model.limit
            ? {
                limit: {
                    ...(model.limit.context !== undefined ? { context: model.limit.context } : {}),
                    ...(model.limit.output !== undefined ? { output: model.limit.output } : {}),
                },
            }
            : {}),
    };
}
function toModelInputThinkingFields(model) {
    return {
        ...(model.thinkingConfig?.mode
            ? {
                thinkingConfig: {
                    mode: model.thinkingConfig.mode,
                    ...(model.thinkingConfig.defaultValue
                        ? { defaultValue: model.thinkingConfig.defaultValue }
                        : {}),
                },
            }
            : {}),
        ...(model.effortOptions !== undefined ? { effortOptions: model.effortOptions } : {}),
    };
}
//# sourceMappingURL=model-provider-mappers.js.map