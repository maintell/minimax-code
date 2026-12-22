import { composeSystemPrompt, composeSystemPromptSections, isTrustedHostCapabilityPlugin, planPromptSkillCatalog, DEFAULT_RETRY_CONTINUATION_PROMPT, readOutputRevisionInstruction, RETRY_CONTINUATION_PROMPT_KEY, } from '@mavis/harness';
import { isLegacyMemoryRecallEnabled, isMemoryV2Enabled } from '@mavis/config';
import { isBrowserUseHostCapability, isCoordinatorAgent } from '@mavis/shared/agent-coordination';
import { isPromptSnapshotInvalidError, PromptSnapshotInvalidError, } from '@mavis/agent-runtime';
import { resolveAgentCapabilities } from '@mavis/config';
import { isLegacyMinimaxProvider, modelConfigForRef, resolveOfficialTitleModelRef, withMinimumModelThinking, savedSessionModel, } from '../../../model-system/index.js';
import { createLocalStaticPromptReader, projectInstructionsRoot, } from './static-prompt-reader.js';
import { namespacedSkillScope, } from './contracts.js';
import { modelRefForSelection, pinAutomaticTurnModel, resolveTurnModelSelection, sessionWithFrozenModel, usesLegacyFrozenSelection, usesSavedModelLimits, withFrozenParameters, withFrozenSessionModelLimits, } from './session-model-selection.js';
import { AdditionalWorkspaceRootsBinding, collectPromptEnvironment, } from './environment-prompt-facts.js';
import { readMemoryPromptFacts, toMemoryPromptSources, } from './memory-prompt-reader.js';
import { FALLBACK_IDENTITY, FILE_OPERATION_RULES, INSTRUCTIONS_CONTEXT_PREAMBLE, LANGUAGE_RULES, SYSTEM_REMINDER_DESCRIPTION, TOOL_CALL_PREAMBLE_REMINDER, WINDOWS_HOST_RULES, } from './desktop-prompt-rules.js';
import { createAgentConfig, } from './agent-config/agent-config.js';
import { isCoordinatorProfile, trustedProfileCoordination, usesCoordinatorMemoryPipeline, } from './agent-config/profile-coordination.js';
import { mergePromptOverrides, } from './agent-config/prompt-override.js';
import { normalizedSkillName } from './agent-config/skill-refs.js';
export { modelRefFromConfig } from './session-model-selection.js';
/** Builds one AgentConfig solely from validated Agent/Session facts and narrow capabilities. */
export class LocalAgentConfigBuilder {
    options;
    resolveAgentShell;
    bindAgentShellResolver(resolve) {
        this.resolveAgentShell = resolve;
    }
    coordinatorMemoryProvider;
    /** Late-bound coordinator memory tail; the memory pipeline is composed after preparation. */
    bindCoordinatorMemoryProvider(provider) {
        this.coordinatorMemoryProvider = provider;
    }
    staticPrompts;
    nowMs;
    sessionModelRepair;
    taskSessionBindings;
    workspaceRoots = new AdditionalWorkspaceRootsBinding();
    constructor(options) {
        this.options = options;
        this.staticPrompts =
            options.staticPrompts ?? createLocalStaticPromptReader({ logger: options.logger });
        this.nowMs = options.nowMs ?? (() => Date.now());
        this.sessionModelRepair = options.sessionModelRepair;
        this.taskSessionBindings = options.taskSessionBindings;
    }
    /**
     * Composition binds Session model repair once the SessionSystem exists — the
     * builder is constructed earlier and must not reach for a repository itself.
     */
    bindSessionModelRepair(repair) {
        this.sessionModelRepair = repair;
    }
    bindTaskSessionBindings(bindings) {
        this.taskSessionBindings = bindings;
    }
    promptOverride;
    /**
     * Late-bound development System Prompt override, read again for every build.
     * Unbound (TUI, CLI, SSH app-server), no build reads a file; launch flags win
     * over its text.
     */
    bindPromptOverride(reader) {
        this.promptOverride = reader;
    }
    coordinatorScope;
    /** Late-bound coordinator Session judge; unbound, every Session reads as ordinary. */
    bindCoordinatorScope(scope) {
        this.coordinatorScope = scope;
    }
    bindAdditionalWorkspaceRoots = this.workspaceRoots.bind;
    /** Current runtime config read by the same getter every built AgentConfig uses. */
    readRuntimeConfig() {
        return this.options.config();
    }
    /** The runtime's one `beta.ptcStore` decision; see LocalAgentConfigBuilderOptions. */
    ptcStoreRequested() {
        return this.options.ptcStoreRequested?.() === true;
    }
    async build(input) {
        return (await this.buildPrepared(input)).agentConfig;
    }
    async buildPrepared(input) {
        const agentShell = await this.resolveAgentShell?.(input.session.sessionId);
        const scoped = await this.workspaceRoots.scope(input);
        const source = this.options.promptSnapshots;
        const promptRead = input.promptRead ?? (source ? { source, snapshot: await source.capture() } : undefined);
        return this.withBuiltinSnapshotFallback(promptRead, (scope) => this.buildPreparedForPromptScope(scoped, scope, agentShell));
    }
    /** An invalid prompt snapshot falls back to the builtin one, for a Turn and a preview alike. */
    async withBuiltinSnapshotFallback(promptRead, build) {
        const source = this.options.promptSnapshots;
        try {
            return await build(promptRead);
        }
        catch (error) {
            if (!source || !promptRead || !isPromptSnapshotInvalidError(error))
                throw error;
            return build({ source, snapshot: await source.captureBuiltin() });
        }
    }
    async buildPreparedForPromptScope(input, promptRead, agentShell) {
        const outputRevisionInstruction = await readOutputRevisionInstruction(promptRead);
        const retryContinuationPrompt = await readRetryContinuationPrompt(promptRead, input);
        await validateWorkflowPromptScope(promptRead);
        const built = await this.buildForPromptScope(input, promptRead, agentShell);
        return {
            agentConfig: built.agentConfig,
            ...(built.skillAvailabilityNotice
                ? { skillAvailabilityNotice: built.skillAvailabilityNotice }
                : {}),
            ...(agentShell ? { agentShell } : {}),
            outputRevisionInstruction,
            ...(retryContinuationPrompt ? { retryContinuationPrompt } : {}),
            ...(promptRead ? { promptRead } : {}),
            ...(input.additionalWorkspaceRoots
                ? { additionalWorkspaceRoots: input.additionalWorkspaceRoots }
                : {}),
        };
    }
    async buildForPromptScope(input, promptRead, shell) {
        const config = this.options.config();
        const promptOverride = await this.readPromptOverride(input);
        const runtimeFacts = {
            ...resolveAgentRuntimeFacts(input.agent, config, input.session),
            hostCapabilityNeedsTools: this.coordinatorScope?.({
                sessionId: input.session.sessionId,
                agentName: input.agent.agentName,
            }) === true,
        };
        const profileAndBinding = await this.renderProfileForTurn({
            ...input,
            ...(promptRead ? { promptRead } : {}),
            ...ptcRequestedField(runtimeFacts),
            ...ptcStoreRequestedField(this.options.ptcStoreRequested?.() === true),
        });
        const profile = profileAndBinding.profile;
        const turnInput = await pinAutomaticTurnModel({
            input,
            config,
            agentSelection: profile?.configSelection,
            repair: this.sessionModelRepairFor(input),
            logger: this.options.modelRepairLogger,
        });
        const frozenModel = await this.readSavedModel(turnInput, profileAndBinding.binding);
        const frozenSession = sessionWithFrozenModel(turnInput.session, frozenModel);
        // Resolved once per Turn, gated against the current call route, and then
        // reused: no later stage may re-select a model or reach the upstream with
        // one this route rejects.
        // Only a managed legacy alias may repair a frozen binding. Other frozen
        // selections retain their fail-closed behavior when the catalog changes.
        const selectedModel = await this.resolveTurnModel(config, turnInput, frozenModel, frozenSession);
        const officialTitleModel = input.useOfficialTitleModel
            ? resolveOfficialTitleModelRef(config, selectedModel)
            : undefined;
        const fallbackModel = input.minimumThinking
            ? withMinimumModelThinking(selectedModel, modelConfigForRef(config, selectedModel.provider, selectedModel.model_id))
            : selectedModel;
        const model = officialTitleModel ?? fallbackModel;
        const layers = await loadPromptLayers({
            input: turnInput,
            config,
            runtimeFacts,
            options: this.options,
            staticPrompts: this.staticPrompts,
            nowMs: this.nowMs,
            memoryProvider: this.memoryProviderFor(input),
            profile,
        });
        const displayName = turnInput.agent.displayName?.trim() || turnInput.agent.agentName;
        const environment = await collectPromptEnvironment({
            config,
            workspaceDir: turnInput.session.workspaceDir,
            ...(input.additionalWorkspaceRoots
                ? { additionalWorkspaceRoots: input.additionalWorkspaceRoots }
                : {}),
            modelId: model.model_id,
            probes: this.options,
            ...(shell ? { agentShell: shell } : {}),
            agentShellDiscovery: this.resolveAgentShell !== undefined,
        });
        const promptFacts = systemPromptFacts({
            agent: turnInput.agent,
            sessionType: turnInput.session.sessionType,
            layers,
            profile,
            environment,
            overrides: mergePromptOverrides(this.options.systemPromptOverrides, promptOverride),
        });
        const skillCatalog = await this.planSkillCatalog({
            input,
            config,
            catalogEntries: layers.catalogEntries,
            contextWindowTokens: model.context_window,
            promptFacts,
            skillsOff: promptOverride?.layers.skills === false,
        });
        const composeFacts = { ...promptFacts, skillsCatalog: skillCatalog.catalog };
        const systemPrompt = composeSystemPrompt(composeFacts);
        return {
            agentConfig: createAgentConfig({
                input: turnInput,
                model,
                layers,
                displayName,
                systemPrompt: systemPrompt.text,
                contextUsagePromptRanges: systemPrompt.ranges,
                runtimeFacts,
                profile,
                promptOverride,
            }),
            composeFacts,
            skillCatalogScope: {
                catalogEntries: layers.catalogEntries,
                contextWindowTokens: model.context_window,
            },
            ...(skillCatalog.notice ? { skillAvailabilityNotice: skillCatalog.notice } : {}),
        };
    }
    /** A preview never writes the Session: no stale-model repair. */
    sessionModelRepairFor(input) {
        return input.preview ? undefined : this.sessionModelRepair;
    }
    /** A coordinator's memory read records what it has seen; a preview reads nothing. */
    memoryProviderFor(input) {
        if (input.preview)
            return undefined;
        return this.coordinatorMemoryProvider ?? this.options.memoryProvider;
    }
    /**
     * Skills off leaves the catalog window alone: it is neither planned nor
     * advanced, so turning Skills back on continues the same window. A preview
     * shows the catalog the next Turn would plan, without committing it.
     */
    async planSkillCatalog(scope) {
        if (scope.skillsOff)
            return { catalog: '' };
        const { input } = scope;
        return planPromptSkillCatalog({
            sessionId: input.session.sessionId,
            turnId: input.turnId,
            entries: scope.catalogEntries,
            contextWindowTokens: scope.contextWindowTokens,
            promptFacts: scope.promptFacts,
            commit: input.commitSkillCatalog === true,
            ...(input.preview ? { predictNextTurn: true } : {}),
            freeze: scope.config.skills?.freezeCatalog !== false,
            nowMs: this.nowMs(),
            firstTurn: input.isSessionFirstTurn,
            historyHasNotice: input.skillCatalogHistoryHasNotice,
            usage: this.options.skillUsage,
            metrics: this.options.metricsClient,
            logger: this.options.logger,
        });
    }
    /**
     * The override this build applies: a preview passes its own decision, a Turn
     * reads the file. A failed read never fails the Turn; it applies nothing.
     */
    async readPromptOverride(input) {
        if (input.preview)
            return input.preview.override ?? undefined;
        try {
            return await this.promptOverride?.decisionFor(input.session);
        }
        catch (error) {
            this.options.logger?.warn({ session_id: input.session.sessionId, error: String(error) }, 'system prompt override read failed');
            return undefined;
        }
    }
    /**
     * The system prompt the Session's next Turn would get, built without running a
     * Turn: no Session model repair or pin, no skill catalog commit. `override`
     * replaces the file (`null` applies none). The default prompt is built once
     * and `override` composed onto it, so both come from the same reads; only the
     * Skills catalog is planned again, since the draft's prompt before it decides
     * whether the next Turn keeps the catalog window.
     */
    async previewSystemPrompt(input) {
        const buildInput = {
            session: input.session,
            agent: input.agent,
            isSessionFirstTurn: input.isSessionFirstTurn === true,
            ...(input.desktopCapabilities ? { desktopCapabilities: input.desktopCapabilities } : {}),
            preview: { override: null },
        };
        const scoped = input.unsavedSession ? buildInput : await this.workspaceRoots.scope(buildInput);
        const source = this.options.promptSnapshots;
        const promptRead = source ? { source, snapshot: await source.capture() } : undefined;
        const shell = input.unsavedSession
            ? undefined
            : await this.resolveAgentShell?.(input.session.sessionId);
        const built = await this.withBuiltinSnapshotFallback(promptRead, (scope) => this.buildForPromptScope(scoped, scope, shell));
        const defaultPrompt = composeSystemPromptSections(built.composeFacts);
        if (!input.override) {
            return { systemPrompt: defaultPrompt.text, sections: defaultPrompt.sections, defaultPrompt };
        }
        const draftFacts = {
            ...built.composeFacts,
            overrides: mergePromptOverrides(this.options.systemPromptOverrides, input.override),
        };
        const skills = await this.planSkillCatalog({
            input: scoped,
            config: this.options.config(),
            ...built.skillCatalogScope,
            promptFacts: draftFacts,
            skillsOff: input.override.layers.skills === false,
        });
        const prompt = composeSystemPromptSections({ ...draftFacts, skillsCatalog: skills.catalog });
        return { systemPrompt: prompt.text, sections: prompt.sections, defaultPrompt };
    }
    async resolveTurnModel(config, turnInput, frozenModel, frozenSession) {
        const canRepair = turnInput.session.sessionKind !== 'task' ||
            !frozenModel ||
            isLegacyMinimaxProvider(config, frozenModel.providerId);
        const repair = canRepair ? this.sessionModelRepairFor(turnInput) : undefined;
        let selection = await resolveTurnModelSelection({
            config,
            tuiProductPolicy: this.options.tuiProductPolicy,
            session: frozenSession,
            ...(turnInput.model ? { requested: turnInput.model } : {}),
            ...(repair ? { repair } : {}),
            ...(this.options.modelRepairLogger ? { logger: this.options.modelRepairLogger } : {}),
            pin: turnInput.sessionModelPin,
        });
        const acceptedModel = frozenModel?.providerId === selection.providerId && frozenModel.modelId === selection.modelId
            ? frozenModel
            : undefined;
        selection = withFrozenParameters(selection, turnInput.model, acceptedModel);
        return withFrozenSessionModelLimits(modelRefForSelection(config, selection, this.options.implicitCustomProviderThinking === true, usesLegacyFrozenSelection(turnInput.model, acceptedModel)), frozenSession, selection, frozenModel !== undefined && usesSavedModelLimits(turnInput, config, selection.providerId));
    }
    async readSavedModel(input, binding) {
        if (binding?.definition.definitionVersion === 2)
            return binding.definition.model;
        if (input.session.sessionKind === 'task' || input.model || !input.session.effectiveModel)
            return undefined;
        const historical = await this.taskSessionBindings?.readSessionAgentRouting?.(input.session.sessionId);
        const definition = historical?.definition?.definition;
        return savedSessionModel(input.session, definition?.definitionVersion === 2 ? definition.model : undefined);
    }
    async renderProfileForTurn(input) {
        const source = this.options.profile;
        if (!source)
            return {};
        const binding = await this.readOrBackfillTaskBinding(input.session);
        const profile = await source.render({
            ...input,
            ...(binding ? { agentBinding: binding } : {}),
        });
        return {
            profile,
            ...(binding ? { binding } : {}),
        };
    }
    async readOrBackfillTaskBinding(session) {
        if (session.sessionKind !== 'task')
            return undefined;
        return this.taskSessionBindings?.ensureSessionAgentDefinition(session.sessionId);
    }
}
const PLAN_MODE_WORKFLOW_PROMPT_KEYS = ['workflow/plan-mode/agent-entry.md'];
async function validateWorkflowPromptScope(scope) {
    if (!scope)
        return;
    for (const key of PLAN_MODE_WORKFLOW_PROMPT_KEYS) {
        const result = await scope.source.read(scope.snapshot, key);
        if (result.kind === 'invalid') {
            throw new PromptSnapshotInvalidError(`Workflow prompt cannot be read: ${key}`);
        }
    }
}
async function readRetryContinuationPrompt(scope, input) {
    if (input.clientIntent !== 'retry-continuation')
        return undefined;
    if (!scope)
        return DEFAULT_RETRY_CONTINUATION_PROMPT;
    const result = await scope.source.read(scope.snapshot, RETRY_CONTINUATION_PROMPT_KEY);
    if (result.kind === 'found')
        return result.content;
    if (result.kind === 'missing')
        return DEFAULT_RETRY_CONTINUATION_PROMPT;
    throw new PromptSnapshotInvalidError(`Desktop task prompt cannot be read: ${RETRY_CONTINUATION_PROMPT_KEY}`);
}
/**
 * The same Session mode that becomes agentConfig.ptc_enabled, which the tool
 * catalog reads, so the prompt's PTC section and the PTC catalog are decided
 * from one fact on every build of this Session (Turns, compaction, title,
 * Context Debug) and the prompt prefix does not depend on what started the Turn.
 */
function ptcRequestedField(runtimeFacts) {
    return runtimeFacts.ptcEnabled ? { ptcRequested: true } : {};
}
/**
 * The store line of the PTC section, from the runtime's one `beta.ptcStore` decision —
 * the same getter the Agent Host reads its store from, so the prompt never names
 * `store` on a Host that has none.
 */
function ptcStoreRequestedField(requested) {
    return requested ? { ptcStoreRequested: true } : {};
}
async function loadPromptLayers(parameters) {
    const { input, config, runtimeFacts, options, staticPrompts, nowMs, profile, memoryProvider } = parameters;
    const skillFacts = withOperatorToolsBlocked(runtimeFacts, profile);
    const executionScope = createExecutionScope(input.session, skillFacts, profile, {
        miniappAvailable: options.miniappAvailable === true,
        pptPreviewAvailable: options.pptPreviewAvailable === true,
        pluginRecommendationAvailable: options.pluginRecommendationAvailable === true,
        ...(options.namespacedSkillGates ? { namespacedSkillGates: options.namespacedSkillGates } : {}),
    });
    const capabilityOptions = createPromptCapabilityOptions(input.agent, runtimeFacts, profile);
    const memoryFacts = loadMemoryFacts({
        session: input.session,
        config,
        options,
        runtimeFacts,
        nowMs,
        profile,
    });
    // The Agent owner already rendered core/surface prompts for this turn, so the
    // static asset layers only run for hosts without an injected profile source.
    const staticIdentity = profile
        ? Promise.resolve({ basePrompt: '', sessionPrompt: '' })
        : readStaticIdentity({ input, config, runtimeFacts, staticPrompts, capabilityOptions });
    const loaded = await Promise.all([
        staticIdentity,
        isCoordinatorProfile(profile)
            ? Promise.resolve('')
            : staticPrompts.readProjectInstructions(input.session.workspaceDir, projectInstructionsRoot(input.session)),
        staticPrompts.readGlobalInstructions?.(config.dataDir) ?? Promise.resolve(''),
        memoryFacts,
        options.skills.listRuntimeSkills(executionScope),
        options.skills.listCatalogEntries(executionScope),
        usesCoordinatorMemoryPipeline(profile)
            ? (memoryProvider?.({ sessionId: input.session.sessionId }) ?? Promise.resolve(''))
            : Promise.resolve(''),
    ]);
    const [{ basePrompt, sessionPrompt }, projectInstructions, globalInstructions, memory, skills, registryCatalogEntries, coordinatorMemory,] = loaded;
    // The Agent's `skills` preloads Skills and does not limit them: the catalog
    // lists every ready Skill (README "Desktop Local Agent 定义").
    const standaloneNames = new Set(skills.skills.map((skill) => normalizedSkillName(skill.name)));
    const hideCodeReviewSkill = suppressesCodeReviewSkill(input.session);
    const inactiveHostCapabilityPlugins = inactiveComputerUsePlugins(input.desktopCapabilities, skillFacts);
    const operatorBlockedPlugins = browserUsePluginsUnderOperatorBlock(profile, input.desktopCapabilities);
    const desktopSkills = (input.desktopCapabilities?.skills ?? []).filter((skill) => {
        const name = normalizedSkillName(skill.name);
        return (!(hideCodeReviewSkill && name === CODE_REVIEW_SKILL_NAME) &&
            !standaloneNames.has(name) &&
            !inactiveHostCapabilityPlugins.has(skill.pluginName) &&
            !operatorBlockedPlugins.has(normalizedSkillName(skill.pluginName)));
    });
    return {
        basePrompt,
        sessionPrompt,
        projectInstructions,
        globalInstructions,
        memory,
        coordinatorMemory,
        skills,
        catalogEntries: [
            ...registryCatalogEntries,
            ...desktopSkills.map((skill) => ({
                name: skill.name,
                description: skill.description,
                builtin: false,
            })),
        ],
        desktopPluginSkills: desktopSkills.map((skill) => ({
            pluginName: skill.pluginName,
            name: skill.name,
        })),
    };
}
function createExecutionScope(session, runtimeFacts, profile, hostFeatures) {
    return {
        agentName: profile?.resourceReadRef ?? runtimeFacts.resourceAgentName,
        ...profileResourceScope(profile),
        workspaceDir: session.workspaceDir,
        ...builtinSkillScope(session, runtimeFacts),
        ...profileSelectionScope(profile),
        ...runtimeFeatureScope(session, runtimeFacts, profile, hostFeatures),
        ...namespacedSkillScope(session, runtimeFacts, profile, hostFeatures),
    };
}
function profileResourceScope(profile) {
    return {
        ...(profile?.excludeAgentResources ? { excludeAgentResources: true } : {}),
        ...(profile?.skipAgentResolution ? { skipAgentResolution: true } : {}),
        ...(profile?.expectedAgentInstanceId
            ? { expectedAgentInstanceId: profile.expectedAgentInstanceId }
            : {}),
    };
}
function builtinSkillScope(session, runtimeFacts) {
    const builtinSkillNames = builtinSkillNamesFor(session, runtimeFacts);
    return builtinSkillNames ? { builtinSkillNames } : {};
}
function builtinSkillNamesFor(session, runtimeFacts) {
    if (!suppressesCodeReviewSkill(session))
        return runtimeFacts.builtinSkillNames;
    return runtimeFacts.builtinSkillNames?.filter((name) => normalizedSkillName(name) !== CODE_REVIEW_SKILL_NAME);
}
function profileSelectionScope(profile) {
    return {
        ...(profile
            ? {
                agentPolicy: {
                    canonicalRole: profile.canonicalViewName,
                    builtinAgent: profile.provenance.source !== 'custom',
                    // The same trusted declaration the tool catalog reads, so the
                    // Skill catalog and the `skill` tool agree on who coordinates.
                    ...(isCoordinatorAgent(trustedProfileCoordination(profile))
                        ? { coordinator: true }
                        : {}),
                    capabilities: toResolvedAgentCapabilities(profile.capabilityCeiling),
                },
            }
            : {}),
    };
}
function runtimeFeatureScope(session, runtimeFacts, profile, hostFeatures) {
    const interactive = profile?.surface === 'interactive';
    return {
        ...(runtimeFacts.exposeComputerUseActive
            ? { computerUseActive: runtimeFacts.computerUseActive }
            : {}),
        ...(hostFeatures.pptPreviewAvailable && interactive ? { pptPreviewAvailable: true } : {}),
        ...(hostFeatures.miniappAvailable && interactive ? { miniappAvailable: true } : {}),
        ...(hostFeatures.pluginRecommendationAvailable && interactive && exposesPluginDiscovery(session)
            ? { pluginRecommendationAvailable: true }
            : {}),
        ...(profile?.surface ? { surface: profile.surface } : {}),
    };
}
/** Plugin discovery runs in user conversations only, never in a Mini App's own Agent session. */
function exposesPluginDiscovery(session) {
    return session.sessionKind === 'conversation' && !session.miniAppOrigin;
}
function createPromptCapabilityOptions(agent, runtimeFacts, profile) {
    if (profile) {
        return { builtinCapabilities: toResolvedAgentCapabilities(profile.capabilityCeiling) };
    }
    return agent.builtinCapabilities ? { builtinCapabilities: runtimeFacts.builtinCapabilities } : {};
}
/**
 * A structured Review turn already runs the review workflow, so re-listing the
 * general-purpose `code-review` Skill only invites it to recurse into itself.
 * v1 derived this from `session.purpose` in `buildTurnAgentConfig`; the Agent
 * owner cutover moved turn config here, so the same rule lives here now.
 */
const CODE_REVIEW_SKILL_NAME = 'code-review';
/**
 * Trusted Plugins whose capability is Computer Use, while Computer Use is not active in this Turn
 * of a coordinator's Session or task (`hostCapabilityNeedsTools`). Their Skills only describe the
 * computer_* tools, so there they follow the Turn's Computer Use state like the built-in Computer
 * Use Skill does, instead of being loadable without the tools. Other Sessions list them as before.
 */
function inactiveComputerUsePlugins(capabilities, facts) {
    if (!facts.hostCapabilityNeedsTools || facts.computerUseActive || !capabilities)
        return new Set();
    return new Set(capabilities.plugins
        .filter((plugin) => isTrustedHostCapabilityPlugin(plugin, 'computer-use'))
        .map((plugin) => plugin.name));
}
/**
 * Plugins whose Host Binding is Browser Use, for a trusted profile with `blockOperatorTools`
 * (Bunny): the tool catalog removes `browser` / `mcp_browser` from its own Turns whatever the
 * Browser state is, so the Skill that only describes them is not listed either. Its tasks keep
 * both. Mirrors the operator-tool filter in harness `local-turn-tool-authority.ts`.
 */
function browserUsePluginsUnderOperatorBlock(profile, capabilities) {
    if (trustedProfileCoordination(profile)?.blockOperatorTools !== true)
        return new Set();
    return new Set((capabilities?.hostBindings ?? [])
        .filter((binding) => isBrowserUseHostCapability(binding.hostCapability))
        .map((binding) => normalizedSkillName(binding.pluginName)));
}
/**
 * A trusted profile with `blockOperatorTools` (Bunny) never owns computer_* tools: the tool
 * catalog removes them whatever the Turn's Computer Use state is. Its Skill catalog reads the same
 * declaration, so it treats Computer Use as inactive and as a host capability that needs the tools.
 * Every other profile keeps its facts unchanged. Keep this in step with the operator-tool filter in
 * `shapeCoordinatorTools` (harness `local-turn-tool-authority.ts`), which this mirrors.
 */
function withOperatorToolsBlocked(facts, profile) {
    if (trustedProfileCoordination(profile)?.blockOperatorTools !== true)
        return facts;
    return { ...facts, computerUseActive: false, hostCapabilityNeedsTools: true };
}
function suppressesCodeReviewSkill(session) {
    return session.purpose?.startsWith('code-review:') === true;
}
function toResolvedAgentCapabilities(ceiling) {
    return {
        persona: { enabled: ceiling.personaEnabled },
        tools: ceiling.tools ? [...ceiling.tools] : undefined,
        builtinTools: ceiling.builtinTools ? [...ceiling.builtinTools] : undefined,
        skills: ceiling.skills ? [...ceiling.skills] : undefined,
        features: { ...ceiling.features },
    };
}
function isStaticPromptMemoryEnabled(session, config, resourceAgentName) {
    if (resourceAgentName !== 'mavis' && resourceAgentName !== 'main')
        return false;
    if (session.sessionKind === 'task' || (session.sessionType ?? 'root') !== 'root')
        return false;
    if (session.memoryPolicy?.recallEnabled === false &&
        session.memoryPolicy?.writeEnabled === false) {
        return false;
    }
    return isLegacyMemoryRecallEnabled(config.memory, resourceAgentName);
}
async function readStaticIdentity(parameters) {
    const { input, config, runtimeFacts, staticPrompts, capabilityOptions } = parameters;
    const memoryEnabled = isStaticPromptMemoryEnabled(input.session, config, runtimeFacts.resourceAgentName);
    const [basePrompt, sessionPrompt] = await Promise.all([
        staticPrompts.readBasePrompt(input.agent.agentRole, {
            includeAllLayer: input.agent.systemPromptIncludesBase !== true,
            ...(memoryEnabled ? { memoryEnabled: true } : {}),
            ...capabilityOptions,
        }),
        staticPrompts.readSessionPrompt({
            sessionType: input.session.sessionType ?? 'root',
            agentName: runtimeFacts.resourceAgentName,
            ...(input.agent.agentConfigDir ? { agentConfigDir: input.agent.agentConfigDir } : {}),
            ...capabilityOptions,
        }),
    ]);
    return { basePrompt, sessionPrompt };
}
function loadMemoryFacts(input) {
    const { session, config, options, runtimeFacts, nowMs, profile } = input;
    const recallEnabled = session.memoryPolicy?.recallEnabled !== false;
    const writeEnabled = session.memoryPolicy?.writeEnabled !== false;
    if (usesCoordinatorMemoryPipeline(profile) || !options.memory) {
        return Promise.resolve(undefined);
    }
    // A migrated owner also reads its retired alias directories; the canonical
    // source stays first so USER.md and the tail budget keep one provenance.
    const sources = toMemoryPromptSources(profile ? profile.memoryReadAgentNames : [runtimeFacts.resourceAgentName]);
    return readMemoryPromptFacts(options.memory, sources, nowMs, {
        includeAgentMemory: isLegacyMemoryRecallEnabled(config.memory, runtimeFacts.resourceAgentName) &&
            recallEnabled &&
            sources.length > 0,
        includeWriteGuidance: !isMemoryV2Enabled(config.memory) &&
            config.memory?.enabled !== false &&
            writeEnabled &&
            profile?.surface !== 'task-child',
    });
}
/** Desktop facts for the harness system prompt; the harness owns order and format. */
function systemPromptFacts(scope) {
    const { agent, layers, profile } = scope;
    const identity = {
        persona: profile?.persona ?? agent.persona,
        basePrompt: layers.basePrompt,
        surfacePrompt: profile?.surfacePrompt,
        sessionPrompt: layers.sessionPrompt,
        globalInstructions: layers.globalInstructions,
        projectInstructions: layers.projectInstructions,
    };
    return {
        ...identity,
        corePrompt: identityCorePrompt(profile?.corePrompt ?? agent.systemPrompt, identity),
        instructionsPreamble: INSTRUCTIONS_CONTEXT_PREAMBLE,
        overrides: scope.overrides,
        interactiveSurface: profile?.surface === undefined
            ? (scope.sessionType ?? 'root') === 'root'
            : profile.surface !== 'task-child',
        runtimeRules: desktopRuntimeRules(process.platform),
        environment: scope.environment,
        memory: layers.memory,
        // The skill catalog window fills it in; see `planPromptSkillCatalog`.
        skillsCatalog: '',
        coordinatorIdentity: isCoordinatorProfile(profile),
        coordinatorMemory: layers.coordinatorMemory,
    };
}
/** Without any identity layer the Agent still gets a minimal role statement. */
function identityCorePrompt(corePrompt, layers) {
    const hasIdentity = [corePrompt, ...Object.values(layers)].some((layer) => layer?.trim());
    return hasIdentity ? corePrompt : FALLBACK_IDENTITY;
}
/** A Windows Host also gets the install and line-ending rules. */
function desktopRuntimeRules(hostPlatform) {
    return {
        harness: [
            `- ${SYSTEM_REMINDER_DESCRIPTION}`,
            FILE_OPERATION_RULES,
            ...(hostPlatform === 'win32' ? [WINDOWS_HOST_RULES] : []),
        ].join('\n'),
        responseStyle: LANGUAGE_RULES,
        preamble: TOOL_CALL_PREAMBLE_REMINDER,
    };
}
function resolveAgentRuntimeFacts(agent, config, session) {
    return {
        resourceAgentName: agent.resourceAgentName?.trim() || agent.agentName,
        builtinCapabilities: agent.builtinCapabilities ?? resolveAgentCapabilities(config.agents?.default),
        ...(agent.builtinSkillNames ? { builtinSkillNames: agent.builtinSkillNames } : {}),
        computerUseActive: agent.computerUseActive === true,
        exposeComputerUseActive: agent.computerUseActive !== undefined,
        // Fixed at Session creation and refreshed only after a summary compaction (beta.ptc resolved
        // for the build then), so toggling beta.ptc never changes an ongoing conversation's prompt
        // prefix.
        ptcEnabled: session.toolCallMode === 'ptc',
    };
}
//# sourceMappingURL=local-agent-config-builder.js.map