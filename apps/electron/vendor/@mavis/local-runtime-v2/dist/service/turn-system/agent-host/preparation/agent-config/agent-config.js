/**
 * The AgentConfig a Turn preparation produces from its resolved facts. The
 * config builder resolves the facts; this file only shapes them.
 */
import { promptOverrideTurnFields, } from '@mavis/harness';
import { AGENT_PROFILE_COORDINATION_KEY } from '@mavis/shared/agent-coordination';
import { isCoordinatorProfile, trustedProfileCoordination } from './profile-coordination.js';
import { toPluginSkillRefs, toSkillRefs } from './skill-refs.js';
/** What the Turn's reminder owners read from the development override. */
function overrideTurnFields(promptOverride) {
    return promptOverrideTurnFields(promptOverride && {
        remindersOff: promptOverride.remindersOff,
        memoryOff: !promptOverride.layers.memory,
        extensionPromptsOff: promptOverride.extensionPromptsOff,
    });
}
export function createAgentConfig(scope) {
    const { input, model, layers, displayName, systemPrompt, contextUsagePromptRanges, runtimeFacts, profile, promptOverride, } = scope;
    const agentConfig = {
        system_prompt: systemPrompt,
        ...profilePromptMetadata(profile, promptOverride),
        ...overrideTurnFields(promptOverride),
        contextUsagePromptRanges,
        model,
        tools: [],
        skills: [
            ...toSkillRefs(layers.skills.skills),
            ...toPluginSkillRefs(input.desktopCapabilities?.skills ?? [], layers.desktopPluginSkills),
        ],
        title: input.agent.agentName,
        display_name: displayName,
        resourceAgentName: runtimeFacts.resourceAgentName,
        builtinCapabilities: runtimeFacts.builtinCapabilities,
        computerUseActive: runtimeFacts.computerUseActive,
        desktopPluginSkills: layers.desktopPluginSkills,
        ...(typeof input.agent.metadata?.id === 'string' ? { agent_id: input.agent.metadata.id } : {}),
        ...profileAgentConfig(profile),
    };
    if (runtimeFacts.ptcEnabled)
        agentConfig.ptc_enabled = true;
    if (runtimeFacts.hostCapabilityNeedsTools)
        agentConfig.hostCapabilityNeedsTools = true;
    // Only the coordinator itself holds the assignment tools a grant is for; its task Sessions
    // share the coordinator scope but not the tools.
    if (runtimeFacts.hostCapabilityNeedsTools &&
        input.agent.computerUseGrantSource &&
        isCoordinatorProfile(profile)) {
        agentConfig.computerUseGrantable = true;
    }
    // The profile's own declaration, the same one the tool catalog filters on.
    if (trustedProfileCoordination(profile)?.blockOperatorTools === true) {
        agentConfig.operatorToolsBlocked = true;
    }
    if (input.session.isDefaultWorkspace)
        agentConfig.isDefaultWorkspace = true;
    return agentConfig;
}
function profilePromptMetadata(profile, promptOverride) {
    const override = promptOverride
        ? {
            system_prompt_override: {
                digest: promptOverride.digest,
                mode: promptOverride.mode,
                layers_off: layersOff(promptOverride),
                reminders_off: [...promptOverride.remindersOff],
            },
        }
        : {};
    if (!profile?.promptMetadata) {
        return promptOverride ? { prompt_metadata: override } : {};
    }
    return {
        prompt_metadata: {
            ...profile.promptMetadata,
            agent_name: profile.canonicalViewName,
            surface: profile.surface,
            capability_ceiling: profile.capabilityCeiling,
            ...override,
        },
    };
}
/** Layer switches only mean something to a modules prompt; a raw prompt replaces them all. */
function layersOff(promptOverride) {
    if (promptOverride.rawSystemPrompt)
        return [];
    return [
        ...Object.entries(promptOverride.layers)
            .filter(([, kept]) => !kept)
            .map(([name]) => name),
        ...(promptOverride.extensionPromptsOff ? ['extensionPrompts'] : []),
    ];
}
function profileAgentConfig(profile) {
    if (!profile)
        return {};
    return {
        capability_ceiling: profile.capabilityCeiling,
        agent_profile: {
            ...(profile.excludeAgentResources ? { exclude_agent_resources: true } : {}),
            ...(profile.skipAgentResolution ? { skip_agent_resolution: true } : {}),
            ...(profile.expectedAgentInstanceId
                ? { expected_agent_instance_id: profile.expectedAgentInstanceId }
                : {}),
            exact_owner_name: profile.exactOwnerName,
            canonical_view_name: profile.canonicalViewName,
            agent_role: profile.agentRole,
            creation_source: profile.creationSource,
            surface: profile.surface,
            ...(profile.taskExecutionMode ? { task_execution_mode: profile.taskExecutionMode } : {}),
            provenance_source: profile.provenance.source,
            ...(profile.provenance.appMode ? { app_mode: profile.provenance.appMode } : {}),
            trusted_builtin: profile.creationSource === 'builtin',
            memory_agent_scope_enabled: profile.memoryReadAgentNames.length > 0,
            memory_read_agent_names: profile.memoryReadAgentNames,
            ...(profile.configSelection ? { config_selection: profile.configSelection } : {}),
            ...coordinationAgentConfig(profile),
        },
    };
}
/** Frozen into the Turn only for a trusted built-in owner; readers re-check trust. */
function coordinationAgentConfig(profile) {
    const coordination = trustedProfileCoordination(profile);
    return coordination ? { [AGENT_PROFILE_COORDINATION_KEY]: coordination } : {};
}
//# sourceMappingURL=agent-config.js.map