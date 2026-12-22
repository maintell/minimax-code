import { isAdvisorCallTimeoutMs, isAdvisorReviewIntervalMs, } from '@mavis/shared/advisor-call';
import { AGENT_PROFILE_COORDINATION_KEY, readAgentCoordinationConfig, } from '@mavis/shared/agent-coordination';
import { readPromptOverrideTurnFacts } from '../preparation/prompt-override-turn-fields.js';
export function createLocalTurnToolCatalogInput(context, desktopCapabilities, 
/** See `LocalTurnToolCatalogBuildInput.sendsUserMessage`; a Turn states it on its context. */
sendsUserMessage = true) {
    const modelCapabilities = readModelCapabilities(context.model);
    const builtinCapabilities = readBuiltinCapabilities(context.agentConfig);
    const agentProfile = readAgentProfile(context.agentConfig);
    return {
        sessionId: context.sessionId,
        turnId: context.turnId,
        agentName: context.agentName,
        resourceAgentName: readString(context.agentConfig, 'resourceAgentName') ?? context.agentName,
        ...(builtinCapabilities ? { builtinCapabilities } : {}),
        ...readComputerUseCatalogFlags(context.agentConfig),
        workspaceDir: context.workspaceDir,
        llmModel: readResolvedModel(context.model),
        effectivePluginSkills: readEffectivePluginSkills(context.agentConfig),
        ...(context.userInput ? { userText: context.userInput.text } : {}),
        ...readTurnBindings(context.agentConfig),
        ...(modelCapabilities ? { modelCapabilities } : {}),
        ...(agentProfile ? { agentProfile } : {}),
        ...(desktopCapabilities ? { desktopCapabilities } : {}),
        ...(context.history.length === 0 ? { sessionFirstTurn: true } : {}),
        sendsUserMessage,
    };
}
function readComputerUseCatalogFlags(agentConfig) {
    return {
        computerUseActive: agentConfig.computerUseActive === true,
        ...(agentConfig.hostCapabilityNeedsTools === true ? { hostCapabilityNeedsTools: true } : {}),
        ...(agentConfig.computerUseGrantable === true ? { computerUseGrantable: true } : {}),
        ...(agentConfig.operatorToolsBlocked === true ? { operatorToolsBlocked: true } : {}),
    };
}
/** Frozen per-Turn facts of the built AgentConfig that decide what this catalog offers. */
function readTurnBindings(agentConfig) {
    const remindersOff = [...readPromptOverrideTurnFacts(agentConfig).remindersOff];
    return {
        // The Session mode alone: the prompt prefix must not change with what started the Turn.
        ...(agentConfig.ptc_enabled === true ? { ptcEnabled: true } : {}),
        ...(readAdvisorToolBinding(agentConfig.advisor) ? { advisorBound: true } : {}),
        // A lightweight root sends no tools, so no Tool Search notice has anything to explain.
        ...(agentConfig.lightweightRoot === true ? { commitWindow: false } : {}),
        ...(agentConfig.isDefaultWorkspace === true ? { isDefaultWorkspace: true } : {}),
        ...(remindersOff.length > 0 ? { remindersOff } : {}),
    };
}
function readEffectivePluginSkills(agentConfig) {
    const value = agentConfig.desktopPluginSkills;
    if (!Array.isArray(value))
        return [];
    return value.flatMap((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry))
            return [];
        const pluginName = Reflect.get(entry, 'pluginName');
        const name = Reflect.get(entry, 'name');
        return typeof pluginName === 'string' && typeof name === 'string' ? [{ pluginName, name }] : [];
    });
}
function readBuiltinCapabilities(agentConfig) {
    const value = agentConfig.builtinCapabilities;
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : undefined;
}
/** The Agent profile facts the tool catalog gates on, read from a built AgentConfig. */
export function readAgentProfile(config) {
    const ceiling = readRecord(config.capability_ceiling);
    const features = readRecord(ceiling.features);
    if (!hasValidCapabilityCeiling(ceiling, features))
        return undefined;
    const profile = readRecord(config.agent_profile);
    const { trustedBuiltin, canonicalViewName, coordination } = readTrustedBuiltinAgentProfileIdentity(profile);
    const configSelection = readConfigSelection(profile);
    return {
        capabilityCeiling: toCapabilityCeiling(ceiling, features),
        ...agentProfileResourceFacts(profile),
        ...agentProfileIdentityFacts(profile, canonicalViewName, trustedBuiltin),
        trustedBuiltin,
        ...(coordination ? { coordination } : {}),
        ...agentProfileMemoryFacts(profile),
        ...(configSelection ? { configSelection } : {}),
    };
}
function agentProfileResourceFacts(profile) {
    const expectedAgentInstanceId = readString(profile, 'expected_agent_instance_id');
    return {
        ...(profile.exclude_agent_resources === true ? { excludeAgentResources: true } : {}),
        ...(profile.skip_agent_resolution === true ? { skipAgentResolution: true } : {}),
        ...(expectedAgentInstanceId ? { expectedAgentInstanceId } : {}),
    };
}
function agentProfileIdentityFacts(profile, canonicalViewName, trustedBuiltin) {
    let surface = 'interactive';
    if (profile.surface === 'task-child')
        surface = 'task-child';
    else if (profile.surface === 'cli')
        surface = 'cli';
    return {
        ...(canonicalViewName && trustedBuiltin ? { canonicalRole: canonicalViewName } : {}),
        surface,
    };
}
function agentProfileMemoryFacts(profile) {
    const agentMemoryReadNames = readStringArray(profile, 'memory_read_agent_names');
    return {
        ...(typeof profile.memory_agent_scope_enabled === 'boolean'
            ? { agentMemoryEnabled: profile.memory_agent_scope_enabled }
            : {}),
        ...(agentMemoryReadNames ? { agentMemoryReadNames } : {}),
    };
}
function readConfigSelection(profile) {
    const source = readRecord(profile.config_selection);
    const selection = {
        ...optionalStringArray(source, 'tools'),
        ...optionalStringArray(source, 'disallowedTools'),
        ...optionalStringArray(source, 'mcpServers'),
        ...optionalStringArray(source, 'skills'),
        ...frozenSelectorVersion(source.frozenSelectorVersion),
    };
    return Object.keys(selection).length > 0 ? selection : undefined;
}
/** Diagnostics only: present when the profile was rendered from a Task snapshot. */
function frozenSelectorVersion(value) {
    return value === 2 || value === 'legacy' ? { frozenSelectorVersion: value } : {};
}
function optionalStringArray(record, key) {
    const value = record[key];
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string'))
        return {};
    return { [key]: value.map((entry) => entry.trim()).filter(Boolean) };
}
function readStringArray(record, key) {
    const value = record[key];
    return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
        ? value.map((entry) => entry.trim()).filter(Boolean)
        : undefined;
}
function hasValidCapabilityCeiling(ceiling, features) {
    return (typeof ceiling.personaEnabled === 'boolean' &&
        typeof features.mavis === 'boolean' &&
        typeof features.delegation === 'boolean' &&
        typeof features.webSearch === 'boolean');
}
export function readTrustedBuiltinAgentProfileIdentity(value) {
    const profile = readRecord(value);
    const canonicalViewName = readString(profile, 'canonical_view_name');
    const trustedBuiltin = typeof profile.trusted_builtin === 'boolean'
        ? profile.trusted_builtin
        : profile.creation_source === 'builtin' &&
            (profile.provenance_source === 'builtin' ||
                profile.provenance_source === 'legacy-read-through');
    const coordination = trustedBuiltin
        ? readAgentCoordinationConfig(profile[AGENT_PROFILE_COORDINATION_KEY])
        : undefined;
    return {
        trustedBuiltin,
        ...(canonicalViewName ? { canonicalViewName } : {}),
        ...(coordination ? { coordination } : {}),
    };
}
/** Coordinator capabilities frozen into this Turn's trusted Agent profile. */
export function readTrustedAgentCoordination(agentConfig) {
    return readTrustedBuiltinAgentProfileIdentity(agentConfig.agent_profile).coordination;
}
function toCapabilityCeiling(ceiling, features) {
    return {
        personaEnabled: ceiling.personaEnabled,
        ...(Array.isArray(ceiling.tools) ? { tools: ceiling.tools } : {}),
        ...(Array.isArray(ceiling.builtinTools) ? { builtinTools: ceiling.builtinTools } : {}),
        ...(Array.isArray(ceiling.skills) ? { skills: ceiling.skills } : {}),
        features: {
            mavis: features.mavis,
            delegation: features.delegation,
            webSearch: features.webSearch,
        },
    };
}
function readRecord(value) {
    return isRecord(value) ? value : {};
}
function isRecord(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
/**
 * The secret-free advisor binding preparation put on the AgentConfig (see assembly-context.ts).
 * The one reader for it: the catalog offers the advisor tool, and the advisor extension adds its
 * guidance and captures the conversation, exactly when this returns a binding.
 */
export function readAdvisorBinding(value) {
    if (!isRecord(value))
        return undefined;
    const { providerId, modelId, effort, contextWindow, maxOutputTokens, reviewEverySteps, reviewIntervalMs, timeoutMs, } = value;
    if (!isNonEmptyString(providerId) || !isNonEmptyString(modelId))
        return undefined;
    if (!isPositiveNumber(contextWindow) || !isPositiveNumber(maxOutputTokens))
        return undefined;
    return {
        providerId,
        modelId,
        ...(isNonEmptyString(effort) ? { effort } : {}),
        contextWindow,
        maxOutputTokens,
        ...(isPositiveSafeInteger(reviewEverySteps) ? { reviewEverySteps } : {}),
        ...(isAdvisorReviewIntervalMs(reviewIntervalMs) ? { reviewIntervalMs } : {}),
        ...(isAdvisorCallTimeoutMs(timeoutMs) ? { timeoutMs } : {}),
    };
}
/**
 * The binding of a Turn that offers the `advisor` tool: an advisor in tool mode. In proactive mode
 * (`reviewEverySteps` or `reviewIntervalMs`) the runtime consults the advisor itself and the main
 * model gets no tool and no guidance on calling it.
 */
export function readAdvisorToolBinding(value) {
    const binding = readAdvisorBinding(value);
    return binding && binding.reviewEverySteps === undefined && binding.reviewIntervalMs === undefined
        ? binding
        : undefined;
}
function isPositiveSafeInteger(value) {
    return Number.isSafeInteger(value) && value > 0;
}
function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}
function isPositiveNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
function readResolvedModel(model) {
    const provider = readString(model, 'provider');
    const id = readString(model, 'model_id', 'modelId', 'id');
    const contextWindow = readPositiveNumber(model, 'context_window', 'contextWindow');
    if (!provider || !id || !contextWindow) {
        throw new Error('Local tool assembly requires a resolved provider, model id, and context window.');
    }
    return { provider, id, contextWindow };
}
function readModelCapabilities(model) {
    const value = model.capabilities;
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : undefined;
}
function readString(record, ...keys) {
    return keys
        .map((key) => record[key])
        .find((value) => typeof value === 'string' && value.trim().length > 0)
        ?.trim();
}
function readPositiveNumber(record, ...keys) {
    return keys
        .map((key) => record[key])
        .find((value) => typeof value === 'number' && value > 0);
}
//# sourceMappingURL=local-turn-tool-catalog-source.js.map