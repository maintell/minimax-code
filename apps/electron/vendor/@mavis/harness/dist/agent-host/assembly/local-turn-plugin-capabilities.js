import { formatPluginId, LOCAL_PLUGIN_MARKETPLACE } from '@mavis/shared';
import { isBrowserUseHostCapability } from '@mavis/shared/agent-coordination';
import { buildPluginId, CANVAS_PLUGIN_NAME, isCanvasHostCapability, isCanvasDocumentCapability, parsePluginMentions, } from '@mavis/shared/plugin-mention';
import { incrementMetric } from '@mavis/shared/local-runtime-logging/metric-registry';
import { attachPluginCapabilityAttribution, normalizedPluginSkillAttributionKey, selectPreferredAppPluginOwners, } from '@mavis/agent-core/event-bridge';
import { authorizeMcpInvokeReference, buildToolLoadingCatalog, createMcpInvokeTool, getMcpInvokeRegistries, revokeMcpInvokeReferenceAuthorization, resolveMcpInvokeTarget, } from '@mavis/agent-tools/mcp-disclosure';
import { mavisHookMatcherAliases, namespaceMetricLabel, PTC_TOP_LEVEL_NAMESPACED_TOOL_NAMES, } from '@mavis/agent-tools/namespaced-tools';
import { buildPluginReferenceReminder, detectPluginReferencesForMessages, } from '@mavis/system-reminder';
import { InstalledPluginSource, PluginCapabilityType, } from '@mavis/protocol';
import { pluginMcpRuleSubject, } from './turn-capability-lifecycle.js';
import { getHostCapabilityTarget } from './host-capability/registry.js';
import { withHostSkillContracts } from './host-capability/skill-disclosure.js';
/**
 * Concrete mcp gateway adapter kept at the AgentHost assembly boundary.
 *
 * The gateway resolves a target and nothing else: a namespaced tool that stands
 * for a Desktop mavis command runs as itself, so the permission gate, the
 * Plugin hooks, history and the display all see that tool with its own
 * arguments on this route exactly as on every other one.
 */
/**
 * The legacy matcher values a Plugin Hook event offers for this tool, spreadable
 * into the event. A hook written against `mavis` keeps matching the tools that
 * command became, while the payload carries the tool's own name and input.
 * Every event kind uses it: PreToolUse, PostToolUse and PermissionRequest.
 */
export function matcherAliasesFor(toolName) {
    const aliases = mavisHookMatcherAliases(toolName);
    return aliases ? { matcherAliases: aliases } : {};
}
export function resolveDelegatedToolTarget(tool, input) {
    return resolveMcpInvokeTarget(tool, input);
}
/** One-shot Host admission for a delegated Host Binding call. */
export function authorizeDelegatedToolReference(tool, input) {
    return authorizeMcpInvokeReference(tool, input);
}
/** Removes a Host admission that cannot cross the final delivery seam. */
export function revokeDelegatedToolReferenceAuthorization(tool, input) {
    revokeMcpInvokeReferenceAuthorization(tool, input);
}
/** Resolve Hook ownership from the selected implementation, including hidden named targets. */
export function exactPluginMcpToolOwners(bindings, tools) {
    const selected = new Map(tools.map((tool) => [tool.def.name, tool]));
    const gateway = selected.get('mcp_invoke');
    const deferred = gateway ? getMcpInvokeRegistries(gateway)?.registry : undefined;
    const owners = new Map();
    const ambiguous = new Set();
    for (const binding of bindings) {
        if (binding.kind !== 'mcp' || !binding.pluginName?.trim())
            continue;
        const toolName = binding.tool.def.name;
        const target = selected.get(toolName) ?? deferred?.get(toolName);
        if (target?.impl !== binding.tool.impl)
            continue;
        const existing = owners.get(toolName);
        if (existing && existing !== binding.pluginName) {
            owners.delete(toolName);
            ambiguous.add(toolName);
            continue;
        }
        if (!ambiguous.has(toolName))
            owners.set(toolName, binding.pluginName);
    }
    return owners;
}
/**
 * Rule subject of every exactly-owned Plugin MCP tool, from the activation that publishes it
 * (two.md §1.5). A session preview publishes under the names of the Plugin it replaces, so rules
 * match by runtime name and by identity alike; its tier decides whether it inherits allow.
 */
function pluginMcpRuleSubjects(bindings, tools) {
    const owners = exactPluginMcpToolOwners(bindings, tools);
    const subjects = new Map();
    for (const binding of bindings) {
        const toolName = binding.tool.def.name;
        const { activation, mcpToolName } = binding;
        if (binding.kind !== 'mcp' || !activation || !mcpToolName)
            continue;
        if (owners.get(toolName) !== binding.pluginName)
            continue;
        subjects.set(toolName, pluginMcpRuleSubject(activation, binding.source, mcpToolName));
    }
    return subjects;
}
/** The execution-input field for `pluginMcpRuleSubjects`; absent when no tool has an identity. */
export function pluginMcpRuleSubjectsInput(bindings, tools) {
    const subjects = pluginMcpRuleSubjects(bindings, tools);
    return subjects.size > 0 ? { pluginMcpRuleSubjects: subjects } : {};
}
/**
 * An official or builtin Plugin that declares the host capability. The Skill catalog
 * (local-runtime-v2 config builder), reference detection and the capability inventory all
 * read this one rule.
 */
export function isTrustedHostCapabilityPlugin(plugin, capability) {
    return ((plugin.source === 'official' || plugin.source === 'builtin') &&
        plugin.hostCapabilities?.includes(capability) === true);
}
/** Resolves explicit references to trusted official or builtin host capabilities. */
export function detectReferencedOfficialHostCapabilityPlugins(input) {
    const candidates = input.capabilities?.plugins
        .filter((plugin) => isTrustedHostCapabilityPlugin(plugin, input.capability))
        .map((plugin) => ({
        name: plugin.name,
        pluginId: turnPluginId(plugin),
        appTools: [],
        mcpTools: [],
        skills: [],
    })) ?? [];
    if (candidates.length === 0)
        return [];
    const messages = [input.userInput, ...(input.userInput.queuedMessages ?? [])].map((message) => ({
        content: message.text,
    }));
    return detectPluginReferencesForMessages(messages, input.userInput.text, candidates).map((plugin) => plugin.name);
}
/** The trusted official Plugin the Host names for a host capability; no id admits none. */
export function findTrustedHostCapabilityPlugin(input) {
    if (input.pluginId === undefined)
        return undefined;
    return input.capabilities?.plugins.find((plugin) => plugin.source === 'official' &&
        turnPluginId(plugin) === input.pluginId &&
        plugin.hostCapabilities?.includes(input.capability) === true);
}
export function filterCanvasHostBindings(capabilities, access) {
    const bindings = capabilities?.hostBindings;
    if (!capabilities || !bindings)
        return capabilities;
    const retained = bindings.filter((binding) => !isCanvasHostCapability(binding.hostCapability.id) ||
        (binding.pluginName === CANVAS_PLUGIN_NAME &&
            binding.hostCapability.version === 1 &&
            (access === 'interactive' ||
                ((access === 'read' || access === 'background-read') &&
                    binding.hostCapability.id === 'canvas.read') ||
                (access === 'document' && isCanvasDocumentCapability(binding.hostCapability.id)))));
    if ((access === 'document' || access === 'background-read') &&
        retained.some((binding) => isCanvasHostCapability(binding.hostCapability.id))) {
        return { ...capabilities, hostBindings: retained, canvasDocumentOnly: true };
    }
    return retained.length === bindings.length
        ? capabilities
        : { ...capabilities, hostBindings: retained };
}
/** Applies the v1 final-catalog precedence and explicit @Plugin reminder semantics in v2. */
export function mergeAgentHostTurnCapabilities(input) {
    const merged = mergeTools(input);
    const capabilities = input.capabilities;
    if (!capabilities) {
        const reminder = buildPluginReferenceReminder([], parsePluginMentions(input.userText ?? '').map((mention) => mention.pluginId));
        return { ...merged, ...(reminder ? { reminder } : {}) };
    }
    const attributedTools = attachPluginCapabilityAttribution(merged.tools, buildAttributionIndex({
        capabilities,
        effectivePluginSkills: input.effectivePluginSkills,
        finalTools: merged.tools,
        plan: merged.plan,
    }));
    // Attribution maps one to one; a wrapper is a different object at the same index.
    const wrappers = new Map(merged.tools.flatMap((tool, index) => {
        const wrapper = attributedTools[index];
        return wrapper && wrapper !== tool ? [[tool, wrapper]] : [];
    }));
    const attributed = {
        ...merged,
        tools: attributedTools,
        ...(wrappers.size > 0 ? { attributed: wrappers } : {}),
    };
    if (input.userText === undefined)
        return attributed;
    const inventory = buildCapabilityInventory({
        capabilities,
        effectivePluginSkills: input.effectivePluginSkills,
        // Attribution decorates relevant tools with cloned wrapper objects.
        // Inventory filtering retains pre-decoration binding identities.
        finalTools: merged.tools,
        plan: merged.plan,
    });
    const delegable = delegablePluginIds(capabilities.agents, merged.tools);
    // Where the Host asks for it (a coordinator's Sessions and its tasks), a host-capability Plugin
    // (Computer Use) is its host tools: without them in this Turn's final catalog it is unavailable,
    // even though its Skill may still be listed or readable. Elsewhere its Skill alone still counts.
    const hostCapabilityUnavailable = new Set(input.hostCapabilityNeedsTools === true
        ? inventory.flatMap((plugin) => plugin.pluginId && hostCapabilityWithoutTools(plugin) ? [plugin.pluginId] : [])
        : []);
    // A coordinator that blocks operator tools never owns Browser tools itself, while every task
    // it dispatches has them by default: the reference is answered with that, not with a refusal.
    const operatorDelegable = operatorDelegablePluginIds(capabilities, input.operatorToolsBlocked === true);
    const unavailable = [
        ...new Set(parsePluginMentions(input.userText).map((mention) => mention.pluginId)),
    ].filter((id) => !delegable.has(id) &&
        (operatorDelegable.has(id) ||
            hostCapabilityUnavailable.has(id) ||
            !inventory.some((plugin) => plugin.pluginId === id &&
                (plugin.skills.length > 0 ||
                    plugin.appCliProviders?.length ||
                    plugin.appTools.length > 0 ||
                    plugin.mcpTools.length > 0 ||
                    plugin.hostTools?.some((group) => group.tools.length > 0)))));
    const unavailableHostCapabilities = unavailable.filter((id) => hostCapabilityUnavailable.has(id));
    const reminder = [
        buildPluginReferenceReminder(detectPluginReferencesForMessages([{ content: input.userText }], input.userText, inventory.filter((plugin) => !plugin.pluginId ||
            (!hostCapabilityUnavailable.has(plugin.pluginId) &&
                !operatorDelegable.has(plugin.pluginId)))), unavailable, pluginReminderOptions(input, unavailableHostCapabilities, [...operatorDelegable])),
        input.pluginAgentRoster === false
            ? undefined
            : renderPluginAgentRoster(capabilities.agents, merged.tools),
    ]
        .filter(Boolean)
        .join('\n\n');
    return { ...attributed, ...(reminder ? { reminder } : {}) };
}
/**
 * PTC Turn: Tool Search results are called inside run_code, not via mcp_invoke. A host capability
 * this Session cannot run is delegable when the Turn froze a grant for its tasks.
 */
function pluginReminderOptions(input, unavailableHostCapabilities, operatorDelegable) {
    const hostCapabilityIds = unavailableHostCapabilities.length > 0;
    return {
        ...(input.ptc ? { ptc: true } : {}),
        ...(hostCapabilityIds
            ? { hostCapabilityUnavailablePluginIds: unavailableHostCapabilities }
            : {}),
        ...(hostCapabilityIds && input.computerUseGrantable === true
            ? { hostCapabilityDelegablePluginIds: unavailableHostCapabilities }
            : {}),
        ...(operatorDelegable.length > 0 ? { operatorDelegablePluginIds: operatorDelegable } : {}),
    };
}
/**
 * Plugin ids whose Host Binding is Browser Use, for a Session that blocks operator tools: the
 * browser tools are not in this Turn's catalog and never will be here, while the tasks this
 * Session dispatches have them by default and need no grant.
 */
function operatorDelegablePluginIds(capabilities, operatorToolsBlocked) {
    if (!operatorToolsBlocked)
        return new Set();
    const names = new Set((capabilities.hostBindings ?? [])
        .filter((binding) => isBrowserUseHostCapability(binding.hostCapability))
        .map((binding) => normalizedName(binding.pluginName)));
    if (names.size === 0)
        return new Set();
    return new Set(capabilities.plugins
        .filter((plugin) => names.has(normalizedName(plugin.name)))
        .map((plugin) => turnPluginId(plugin)));
}
/**
 * A trusted Plugin that declares a host capability gets a `hostTools` entry in the inventory
 * (see {@link buildCapabilityInventory}); it is usable only when that entry lists a tool.
 */
function hostCapabilityWithoutTools(plugin) {
    return (plugin.hostTools !== undefined && !plugin.hostTools.some((group) => group.tools.length > 0));
}
/** Plugin Agents are callable only through `task`; the id keeps each Agent's source. */
function delegablePluginIds(agents, tools) {
    if (!agents?.length || !tools.some((tool) => tool.def.name === 'task'))
        return new Set();
    return new Set(agents.map((agent) => agent.origin === 'local'
        ? localPluginId(agent.pluginName, agent.pluginMarketplace)
        : buildPluginId(agent.pluginName, agent.origin)));
}
/** `@` mentions address Plugins by id; LOCAL ids carry their marketplace. */
function turnPluginId(plugin) {
    return plugin.source === 'local'
        ? localPluginId(plugin.name, plugin.marketplace)
        : buildPluginId(plugin.name, plugin.source);
}
function localPluginId(name, marketplace) {
    return formatPluginId({
        name: name.trim(),
        marketplace: marketplace ?? LOCAL_PLUGIN_MARKETPLACE,
    });
}
const PLUGIN_AGENT_DESCRIPTION_LIMIT = 200;
/**
 * @internal Exported only for focused roster tests.
 * Stable Plugin Agent roster; emitted only when this Turn can call `task`.
 */
export function renderPluginAgentRoster(agents, tools) {
    if (!agents?.length || !tools.some((tool) => tool.def.name === 'task'))
        return undefined;
    const lines = [...agents]
        .sort((left, right) => (left.scopedName < right.scopedName ? -1 : 1))
        .map((agent) => `- \`${agent.scopedName}\`: ${rosterDescription(agent.description)}`);
    return [
        '<plugin-agents>',
        'Enabled Plugin subagents. To delegate, call `task` with `agent_name` set to the scoped name.',
        ...lines,
        '</plugin-agents>',
    ].join('\n');
}
function rosterDescription(description) {
    const flat = description.replace(/\s+/gu, ' ').trim();
    const clipped = flat.length > PLUGIN_AGENT_DESCRIPTION_LIMIT
        ? `${flat.slice(0, PLUGIN_AGENT_DESCRIPTION_LIMIT - 1)}…`
        : flat;
    return clipped.replace(/[<>&]/gu, (char) => ROSTER_ESCAPES[char] ?? char);
}
const ROSTER_ESCAPES = { '<': '&lt;', '>': '&gt;', '&': '&amp;' };
function buildAttributionIndex(input) {
    const plugins = new Map(input.capabilities.plugins.map((plugin) => [normalizedName(plugin.name), plugin]));
    const finalTools = new Set(input.finalTools);
    const deferredRegistry = input.plan.deferred ? input.plan.deferredRegistry : undefined;
    const directTools = new Map();
    const deferredTools = new Map();
    function addToolOwners(tool, owners, type) {
        if (owners.length === 0)
            return;
        const name = tool.def.name;
        const values = owners.map((plugin) => provenance(plugin, type, name));
        if (finalTools.has(tool))
            appendProvenances(directTools, name, values);
        if (deferredRegistry?.get(name) === tool)
            appendProvenances(deferredTools, name, values);
    }
    for (const binding of input.capabilities.runtimeToolBindings) {
        addToolOwners(binding.tool, bindingOwners(binding, plugins, input.capabilities.plugins), binding.kind === 'mcp' ? PluginCapabilityType.MCP : PluginCapabilityType.APP);
    }
    const computerOwners = input.capabilities.plugins.filter((plugin) => (plugin.source === 'official' || plugin.source === 'builtin') &&
        plugin.hostCapabilities?.includes('computer-use'));
    // The protocol represents host tools as MCP capabilities.
    new Set([...finalTools, ...(deferredRegistry?.values() ?? [])]).forEach((tool) => {
        const target = getHostCapabilityTarget(tool);
        if (target) {
            const owner = plugins.get(normalizedName(target.pluginName));
            if (owner)
                addToolOwners(tool, [owner], PluginCapabilityType.MCP);
        }
        else if (tool.def.name.startsWith('computer_')) {
            addToolOwners(tool, computerOwners, PluginCapabilityType.MCP);
        }
    });
    const skills = new Map();
    for (const skill of input.effectivePluginSkills) {
        const plugin = plugins.get(normalizedName(skill.pluginName));
        if (!plugin)
            continue;
        appendProvenances(skills, normalizedPluginSkillAttributionKey(skill.name), [
            provenance(plugin, PluginCapabilityType.SKILL, skill.name),
        ]);
    }
    const appProviders = new Map();
    for (const provider of new Set(input.capabilities.plugins.flatMap((plugin) => plugin.appProviders))) {
        const owners = appProviderOwners(provider, input.capabilities.plugins);
        appProviders.set(provider, owners.map((plugin) => provenance(plugin, PluginCapabilityType.APP, provider)));
    }
    return {
        directTools,
        deferredTools,
        skills,
        appProviders,
        hostReferences: buildHostReferenceProvenances(input.finalTools, plugins),
    };
}
function buildHostReferenceProvenances(tools, plugins) {
    const owners = new Map();
    const gateway = tools.find((tool) => tool.def.name === 'mcp_invoke');
    const references = gateway && getMcpInvokeRegistries(gateway)?.referenceRegistry;
    for (const [toolRef, target] of references ?? []) {
        const plugin = plugins.get(normalizedName(target.pluginName));
        if (plugin) {
            owners.set(toolRef, [provenance(plugin, PluginCapabilityType.MCP, target.tool.def.name)]);
        }
    }
    return owners;
}
function bindingOwners(binding, plugins, allPlugins) {
    if (binding.kind === 'mcp') {
        if (!binding.pluginName)
            return [];
        const plugin = plugins.get(normalizedName(binding.pluginName));
        return plugin ? [plugin] : [];
    }
    return appProviderOwners(binding.source, allPlugins);
}
/**
 * Official declarations own an App before local ones, so a user-authored Plugin cannot take an
 * official App's attribution by naming itself after the provider.
 */
function appProviderOwners(provider, plugins) {
    const declaring = plugins.filter((plugin) => plugin.appProviders.includes(provider));
    const official = declaring.filter((plugin) => plugin.source === 'official');
    return selectPreferredAppPluginOwners(provider, official.length > 0 ? official : declaring);
}
function provenance(plugin, capabilityType, capabilityName) {
    return {
        plugin_name: plugin.name,
        ...(plugin.version ? { plugin_version: plugin.version } : {}),
        source: plugin.source === 'local' ? InstalledPluginSource.LOCAL : InstalledPluginSource.OFFICIAL,
        capability_type: capabilityType,
        capability_name: capabilityName,
        ...(plugin.iconUrl ? { icon_url: plugin.iconUrl } : {}),
        ...(plugin.darkIconUrl ? { dark_icon_url: plugin.darkIconUrl } : {}),
    };
}
function appendProvenances(target, key, values) {
    target.set(key, [...(target.get(key) ?? []), ...values]);
}
function mergeTools(input) {
    const capabilities = input.capabilities;
    const baseNames = new Set();
    const baseTools = input.tools.filter((tool) => {
        const name = toolNameKey(tool.def.name);
        if (!name || baseNames.has(name))
            return false;
        baseNames.add(name);
        return true;
    });
    const ptcFacts = ptcCapabilityFacts(input);
    const preparedHost = input.hostCapabilityRegistry?.prepare({
        tools: baseTools,
        bindings: capabilities?.hostBindings ?? [],
        surface: input.surface ?? 'interactive',
        availableSkillRuntimeNames: new Set(input.effectivePluginSkills.map((skill) => skill.name)),
        ...ptcFacts,
    });
    const hostReferences = preparedHost?.referenceRegistry ?? new Map();
    // A PTC Turn publishes an undeclared capability under its own name; the gateway
    // routes nothing, but loading its Skill still discloses how to call it.
    const disclosedReferences = preparedHost?.disclosedReferences ?? hostReferences;
    const hostTools = preparedHost?.publicTools ?? baseTools;
    const tools = withHostSkillContracts(replaceMcpInvoke(hostTools, hostReferences), disclosedReferences, ptcFacts);
    const bindingByTool = new Map(capabilities?.runtimeToolBindings.map((binding) => [binding.tool, binding]));
    const usedNames = new Set(tools.map((tool) => toolNameKey(tool.def.name)));
    const selected = capabilities?.runtimeTools.filter((tool) => {
        // Use source identity, not a name prefix: a Plugin MCP may use the same name.
        if (bindingByTool.get(tool)?.kind === 'app')
            return false;
        const name = toolNameKey(tool.def.name);
        if (!name || usedNames.has(name))
            return false;
        usedNames.add(name);
        return true;
    }) ?? [];
    return buildToolLoadingCatalog({
        tools: [...tools, ...selected],
        entries: [
            ...(input.mcpEntries ?? []),
            ...selected.map((tool) => ({ tool, source: 'configured' })),
        ],
        model: input.model,
        options: input.options,
        alwaysExpose: true,
        // A PTC Turn lists the promoted namespaced tools at the top level, so the
        // loading plan keeps them inline instead of deferring them behind
        // mcp_invoke. Their definitions stay `loading: 'on_demand'`, so the Skill
        // gate and the appended unlock block are unchanged.
        ...(input.ptc
            ? {
                ptc: true,
                inlineOnDemandToolNames: PTC_TOP_LEVEL_NAMESPACED_TOOL_NAMES,
                ...(input.ptcDataTypes ? { ptcDataTypes: input.ptcDataTypes } : {}),
            }
            : {}),
        ...toolSearchObservations(input),
    });
}
/**
 * The PTC facts the Host capability prepare and its Skill disclosure share. Kept
 * out of mergeTools so the switch does not add to its complexity budget.
 */
function ptcCapabilityFacts(input) {
    return input.ptc ? { ptc: true } : {};
}
/**
 * The optional Tool Search wiring one Turn contributes: the namespace counter
 * this branch added, plus the window and observer preview_train introduced.
 * Kept in one place so mergeTools stays within the complexity budget as the
 * three independent switches grow.
 */
function toolSearchObservations(input) {
    return {
        ...(input.disabledSkillNames?.length ? { disabledSkillNames: input.disabledSkillNames } : {}),
        ...(input.metricsClient
            ? { onNamespaceSearch: namespaceSearchCounter(input.metricsClient) }
            : {}),
        ...(input.window ? { window: input.window } : {}),
        ...(input.onToolSearch ? { onToolSearch: input.onToolSearch } : {}),
    };
}
/**
 * Counts one `tool_search` namespace query. `match` separates a group lookup
 * from a prefix sweep, and `with_query` says whether the model also ranked by
 * keyword; without both, a rising count cannot tell discovery from guessing.
 */
function namespaceSearchCounter(metrics) {
    return (input) => {
        // Metrics are diagnostic and never change the search result: incrementMetric
        // is a no-op without a client and contains a throwing one.
        incrementMetric(metrics, 'tool_search_namespace_total', 1, {
            namespace: namespaceMetricLabel(input.namespace),
            match: input.match,
            with_query: input.withQuery ? 'true' : 'false',
        });
    };
}
function replaceMcpInvoke(tools, hostReferences) {
    const invoke = createMcpInvokeTool(new Map(), hostReferences);
    const hasInvoke = tools.some((tool) => tool.def.name === 'mcp_invoke');
    if (!hasInvoke && hostReferences.size === 0)
        return tools;
    let replaced = false;
    const result = tools.map((tool) => {
        if (tool.def.name !== 'mcp_invoke')
            return tool;
        replaced = true;
        return invoke;
    });
    return replaced ? result : [...result, invoke];
}
function buildCapabilityInventory(input) {
    const finalTools = new Set(input.finalTools);
    const searchableToolsAvailable = input.finalTools.some((tool) => tool.def.name === 'tool_search') &&
        input.finalTools.some((tool) => tool.def.name === 'mcp_invoke');
    const access = (tool) => {
        if (finalTools.has(tool))
            return 'direct';
        if (searchableToolsAvailable &&
            input.plan.deferred &&
            input.plan.deferredRegistry.get(tool.def.name) === tool) {
            return 'tool_search';
        }
        return undefined;
    };
    return input.capabilities.plugins.map((plugin) => ({
        name: plugin.name,
        ...(plugin.displayName ? { displayName: plugin.displayName } : {}),
        pluginId: turnPluginId(plugin),
        ...(isTrustedHostCapabilityPlugin(plugin, 'computer-use')
            ? {
                hostTools: [
                    {
                        source: 'computer-use',
                        tools: computerUseInventoryToolNames(input.finalTools, searchableToolsAvailable && input.plan.deferred
                            ? input.plan.deferredRegistry
                            : undefined),
                    },
                ],
            }
            : {}),
        appTools: [],
        appCliProviders: plugin.appProviders,
        mcpTools: groupTools(input.capabilities.runtimeToolBindings.filter((binding) => binding.kind === 'mcp' && binding.pluginName === plugin.name), access),
        skills: input.effectivePluginSkills.flatMap((skill) => skill.pluginName === plugin.name ? [skill.name] : []),
    }));
}
function computerUseInventoryToolNames(finalTools, deferredRegistry) {
    const names = new Set();
    for (const tool of finalTools) {
        if (tool.def.name.startsWith('computer_'))
            names.add(tool.def.name);
    }
    for (const tool of deferredRegistry?.values() ?? []) {
        if (tool.def.name.startsWith('computer_'))
            names.add(tool.def.name);
    }
    return [...names];
}
function groupTools(bindings, access) {
    const groups = new Map();
    for (const binding of bindings) {
        const mode = access(binding.tool);
        if (!mode)
            continue;
        const key = `${binding.source}\0${mode}`;
        const group = groups.get(key) ?? { source: binding.source, tools: [], access: mode };
        group.tools.push(binding.tool.def.name);
        groups.set(key, group);
    }
    return [...groups.values()];
}
/** MCP names are case-sensitive; retain existing precedence for other tools. */
function toolNameKey(name) {
    return name.startsWith('mcp__') ? name : normalizedName(name);
}
function normalizedName(name) {
    return name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}
//# sourceMappingURL=local-turn-plugin-capabilities.js.map