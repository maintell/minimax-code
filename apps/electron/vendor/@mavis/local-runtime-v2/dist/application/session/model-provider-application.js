import { publishBestEffort } from '../events.js';
import { ThinkingLevel } from '@mavis/protocol';
import { getRuntimePresetKey, resolveModelAvailability, resolveModelReplacement, } from '@mavis/config';
import { LocalModelProviderError, MANAGED_MINIMAX_PROVIDER_ID, formatModelKey, freezeManagedQueueModel, savedSessionModel, isLegacyMinimaxProvider, isThinkingEffortDisabled, listLocalRuntimeModels, modelConfigForRef, modelRefForModel, parseSourceQualifiedModelKey, resolveLegacyMinimaxModel, sanitizeStoredModelParameters, validateAdvisorModel, isAdvisorReleased, } from '../../service/model-system/index.js';
import { AgentServiceError } from '../../service/agent/index.js';
import { advisorWriteNeedsValidation, nextAdvisorSelection, readStoredAdvisor, toAdvisorSelectionError, toAdvisorSelectionView, toDefaultAdvisorConfig, toDefaultAdvisorSelectionView, } from './model-provider-advisor.js';
/** Cross-capability model catalog and selection workflow owned by Runtime V2. */
export class ModelProviderApplication {
    deps;
    constructor(deps) {
        this.deps = deps;
    }
    async list(input = {}) {
        return (await this.readCatalog(input)).models;
    }
    /** The catalog plus its advisor: the Session's with `sessionId`, else the new-conversation default. */
    async listWithAdvisor(input = {}) {
        const { models, session, config } = await this.readCatalog(input);
        const advisor = input.sessionId
            ? toAdvisorSelectionView(this.catalogConfig(), session?.advisor)
            : toDefaultAdvisorSelectionView(this.catalogConfig(), config.defaultAdvisor);
        return { models, advisor };
    }
    /**
     * One scope's advisor without the catalog: the Session's with `sessionId`, else the
     * new-conversation default. The view needs only the config, so nothing is refreshed and no
     * catalog is built; a client creating a Session reads this before its first message.
     */
    async readAdvisor(input = {}) {
        const config = this.catalogConfig();
        if (!input.sessionId)
            return toDefaultAdvisorSelectionView(config, config.defaultAdvisor);
        const session = await this.deps.sessions.get(input.sessionId);
        return toAdvisorSelectionView(config, session?.advisor);
    }
    async readCatalog(input) {
        await this.refresh();
        const session = input.sessionId ? await this.deps.sessions.get(input.sessionId) : undefined;
        const config = this.deps.config();
        const state = await this.resolveListState(input.sessionId, session, config);
        const models = listLocalRuntimeModels(this.deps.providers.modelCatalogConfig?.() ?? config, state.catalogSelection, {
            cache: this.deps.providers.loadCacheData(),
            ...(this.deps.implicitCustomProviderThinking
                ? { implicitCustomProviderThinking: true }
                : {}),
        });
        // Stale extension catalogs (account changed/signed out) must not offer the old subject's models.
        const unavailable = this.deps.providers.unavailableModelAccessProviderIds?.() ?? new Set();
        const catalog = models.filter((model) => !isLegacyMinimaxProvider(config, model.providerId) && !unavailable.has(model.providerId));
        const catalogConfig = this.deps.providers.modelCatalogConfig?.() ?? config;
        const sanitizeStored = !input.sessionId;
        return {
            models: state.bypassStoredProjection
                ? catalog
                : projectStoredParameters(catalogConfig, catalog, state.stored, sanitizeStored),
            session,
            config,
        };
    }
    /**
     * Writes the advisor of one Session, or the new-conversation default without `sessionId`.
     * The runtime never copies the default into Sessions it creates; clients do that for new
     * conversations. IM channel Sessions have no advisor entry and are rejected.
     */
    async selectAdvisor(input) {
        const session = input.sessionId ? await this.requireModelSession(input.sessionId) : undefined;
        if (session?.sessionKind === 'channel') {
            throw new LocalModelProviderError(409, 'The advisor is not available for IM channel Sessions.', 'ADVISOR_SESSION_UNSUPPORTED');
        }
        const config = this.deps.config();
        const selection = this.resolveAdvisorWrite(session ? session.advisor : config.defaultAdvisor, input);
        if (input.sessionId) {
            await this.deps.sessions.updateAdvisor(input.sessionId, selection);
            return toAdvisorSelectionView(this.catalogConfig(), selection);
        }
        await this.selectDefaultAdvisor(selection);
        return toDefaultAdvisorSelectionView(this.catalogConfig(), selection);
    }
    /**
     * The selection a write of `input` over `stored` stores, checked the way SelectAdvisorModel
     * checks it; nothing is written. A new side chat's draft is a whole selection: no `stored`.
     * With `beta.advisor: false` every write is refused, including one that turns it off. The global
     * switch does not: a write while it is off is stored and used once it is on again.
     */
    resolveAdvisorWrite(stored, input) {
        const config = this.catalogConfig();
        if (!isAdvisorReleased(config)) {
            throw new LocalModelProviderError(403, 'The advisor is turned off (beta.advisor: false in config.yaml).', 'ADVISOR_DISABLED');
        }
        const selection = nextAdvisorSelection(readStoredAdvisor(config, stored), input);
        if (advisorWriteNeedsValidation(selection)) {
            this.assertAdvisorUsable(selection, input.contextLimit);
        }
        return selection;
    }
    assertAdvisorUsable(selection, contextLimit) {
        const parsed = parseSourceQualifiedModelKey(selection.model);
        if (!parsed) {
            throw new LocalModelProviderError(400, `Unknown advisor model ${selection.model}`, 'MODEL_NOT_AVAILABLE_FOR_ROUTE');
        }
        const { providerId, modelId } = parsed;
        this.assertModelAvailable(providerId, modelId);
        this.deps.providers.assertModelSelectable(providerId, modelId);
        const config = this.catalogConfig();
        if (contextLimit !== undefined) {
            const catalogEntry = listLocalRuntimeModels(config, undefined, {
                cache: this.deps.providers.loadCacheData(),
            }).find((entry) => entry.providerId === providerId && entry.modelId === modelId);
            validateContextLimit({ contextLimit }, catalogEntry, modelConfigForRef(config, providerId, modelId));
        }
        try {
            validateAdvisorModel(config, selection);
        }
        catch (error) {
            throw toAdvisorSelectionError(error);
        }
    }
    async selectDefaultAdvisor(selection) {
        try {
            await this.deps.setDefaultAdvisor(toDefaultAdvisorConfig(selection));
        }
        catch (error) {
            throw new LocalModelProviderError(400, error instanceof Error ? error.message : String(error), 'CONFIG_WRITE_FAILED');
        }
        // Same signal as a default model write: clients refetch ListModels, which carries the advisor.
        this.publishDefaultModelChanged();
    }
    /**
     * The source-qualified model the Session's next Turn would run. Frozen Task models retain
     * their pin except for managed legacy aliases; ordinary stale selections use their replacement.
     * Nothing is written or refreshed.
     * Undefined for a missing Session, or when neither the Session nor the runtime names a model.
     */
    async sessionModel(sessionId) {
        const session = await this.deps.sessions.get(sessionId);
        if (!session)
            return undefined;
        const config = this.deps.config();
        const frozen = this.frozenTaskModel(session, config);
        if (frozen)
            return frozen;
        const { selected } = await this.resolveListState(sessionId, session, config);
        const model = selected ??
            (session.sessionKind === 'channel'
                ? undefined
                : parseSourceQualifiedModelKey(config.defaultModel));
        if (!model?.providerId || !model.modelId)
            return undefined;
        return formatModelKey(model.providerId, model.modelId);
    }
    frozenTaskModel(session, config) {
        if (session.sessionKind !== 'task' || !session.frozenModel)
            return undefined;
        const frozen = session.frozenModel;
        const selected = isLegacyMinimaxProvider(config, frozen.providerId)
            ? this.resolveStaleSelection(config, frozen)
            : frozen;
        return selected?.providerId && selected.modelId
            ? formatModelKey(selected.providerId, selected.modelId)
            : undefined;
    }
    async resolveListState(sessionId, session, config) {
        const channelSelection = await this.resolveChannelSelection(sessionId, session);
        if (session?.sessionKind === 'channel')
            return channelModelListState(channelSelection);
        const selected = this.resolveStaleSelection(config, modelSelectionFromSession(session));
        return {
            selected,
            catalogSelection: selected,
            stored: sessionId ? session : defaultModelStoredParameters(config),
            bypassStoredProjection: bypassStoredParameters(sessionId, session, config, selected),
        };
    }
    /**
     * Projects a stale stored selection onto the model a Turn would actually run,
     * without writing it: a legacy alias resolves to its official model and a
     * retired official model to its replacement (the Turn preparation rule). The
     * Session is rewritten by its next Turn.
     */
    resolveStaleSelection(config, selected) {
        const current = selected ?? parseSourceQualifiedModelKey(config.defaultModel);
        if (!current?.providerId || !current.modelId)
            return selected;
        const legacy = resolveLegacyMinimaxModel(config, {
            providerId: current.providerId,
            modelId: current.modelId,
        });
        const resolved = legacy ?? { providerId: current.providerId, modelId: current.modelId };
        const outcome = resolveModelReplacement({
            config,
            ...resolved,
            preset: getRuntimePresetKey(),
            fallbacks: [parseSourceQualifiedModelKey(config.defaultModel)],
        });
        if (outcome.kind === 'replaced')
            return { ...outcome.model, variant: null };
        return legacy ? { ...legacy, variant: null } : selected;
    }
    async refresh() {
        const before = this.deps.config().defaultModel;
        try {
            await this.deps.refreshOfficialModels?.();
        }
        catch {
            // Official refresh is fail-open; the catalog keeps its last-known-good config.
            return;
        }
        // The snapshot sync rewrites a retired saved default in the same locked
        // write; tell the UI once. Stateless: derived from the before/after config.
        const replacedFrom = this.retiredDefaultReplacedFrom(before);
        if (replacedFrom)
            this.publishDefaultModelChanged(replacedFrom);
    }
    retiredDefaultReplacedFrom(before) {
        const config = this.deps.config();
        const previous = parseSourceQualifiedModelKey(before);
        if (!previous || before === config.defaultModel)
            return undefined;
        const outcome = resolveModelReplacement({
            config,
            providerId: previous.providerId,
            modelId: previous.modelId,
            preset: getRuntimePresetKey(),
        });
        return outcome.kind === 'replaced'
            ? { providerId: previous.providerId, modelId: previous.modelId }
            : undefined;
    }
    async select(input) {
        const session = input.sessionId ? await this.requireModelSession(input.sessionId) : undefined;
        const { replacement, replacedFrom, selection: replaced } = this.replaceStaleSelection(input);
        let selection = replaced;
        const providerId = selection.providerId.trim();
        const modelId = selection.modelId.trim();
        if (!providerId || !modelId) {
            throw new LocalModelProviderError(400, 'provider_id and model_id are required', 'VALIDATION_ERROR');
        }
        this.assertModelAvailable(providerId, modelId);
        this.deps.providers.assertModelSelectable(providerId, modelId);
        const catalogEntry = listLocalRuntimeModels(this.catalogConfig(), undefined, {
            cache: this.deps.providers.loadCacheData(),
        }).find((entry) => entry.providerId === providerId && entry.modelId === modelId);
        selection = normalizeRequestedParameters(this.catalogConfig(), { ...selection, providerId, modelId }, catalogEntry);
        const modelKey = formatModelKey(providerId, modelId);
        if (selection.sessionId) {
            if (session?.sessionKind === 'channel') {
                await this.selectInChannel({
                    sessionId: selection.sessionId,
                    session,
                    selection,
                    modelKey,
                    catalogEntry,
                    replacedFrom,
                });
                return true;
            }
            await this.selectForSession({
                sessionId: selection.sessionId,
                modelKey,
                input: selection,
                catalogEntry,
                ...(replacement ? { staleModel: formatModelKey(input.providerId, input.modelId) } : {}),
                ...(replacedFrom ? { replacedFrom } : {}),
                ...(session ? { session } : {}),
            });
            return true;
        }
        await this.selectDefaultModel(modelKey, selection);
        this.publishDefaultModelChanged(replacedFrom);
        return true;
    }
    /**
     * A legacy alias or a retired official model (a stale picker can still offer
     * one) is replaced instead of failing the switch; only a retirement carries
     * `replacedFrom` so the UI can explain it.
     */
    replaceStaleSelection(input) {
        const replacement = resolveLegacyMinimaxModel(this.deps.config(), input);
        const retired = replacement ? undefined : this.retiredModelReplacement(input);
        const model = replacement ?? retired?.model;
        if (!model)
            return { selection: input };
        return {
            ...(replacement ? { replacement } : {}),
            ...(retired
                ? {
                    replacedFrom: {
                        providerId: input.providerId.trim(),
                        modelId: input.modelId.trim(),
                        ...(retired.cause === 'unavailable' ? { reason: 'unavailable' } : {}),
                    },
                }
                : {}),
            selection: { ...model, sessionId: input.sessionId, thinking: null },
        };
    }
    retiredModelReplacement(input) {
        const config = this.deps.config();
        const providerId = input.providerId.trim();
        const modelId = input.modelId.trim();
        if (!providerId || !modelId)
            return undefined;
        const outcome = resolveModelReplacement({
            config,
            providerId,
            modelId,
            preset: getRuntimePresetKey(),
            fallbacks: [parseSourceQualifiedModelKey(config.defaultModel)],
        });
        return outcome.kind === 'replaced' ? { model: outcome.model, cause: outcome.cause } : undefined;
    }
    /**
     * Rewrites a saved default model whose agent model access provider is withdrawn (this
     * build does not ship model access, or the server turned it off), like a retired official
     * default: written back once and announced with `reason: 'unavailable'`. Best effort; the
     * Turn gate replaces it on use either way.
     */
    async replaceUnavailableDefaultModel() {
        const config = this.deps.config();
        const saved = parseSourceQualifiedModelKey(config.defaultModel);
        if (!saved)
            return;
        const outcome = resolveModelReplacement({
            config,
            providerId: saved.providerId,
            modelId: saved.modelId,
            preset: getRuntimePresetKey(),
        });
        if (outcome.kind !== 'replaced' || outcome.cause !== 'unavailable')
            return;
        try {
            // No variant/effort/context: they belonged to the withdrawn model.
            await this.deps.setDefaultModel(formatModelKey(outcome.model.providerId, outcome.model.modelId));
        }
        catch {
            return;
        }
        this.publishDefaultModelChanged({ ...saved, reason: 'unavailable' });
    }
    catalogConfig() {
        return this.deps.providers.modelCatalogConfig?.() ?? this.deps.config();
    }
    publishDefaultModelChanged(replacedFrom) {
        const saved = this.deps.config();
        const savedModel = parseSourceQualifiedModelKey(saved.defaultModel);
        if (this.deps.publish && savedModel) {
            publishBestEffort(this.deps.publish, {
                type: 'session.model_updated',
                payload: {
                    providerId: savedModel.providerId,
                    modelId: savedModel.modelId,
                    variant: saved.defaultModelVariant ?? null,
                    thinking: saved.defaultModelThinking ?? null,
                    contextLimit: saved.defaultModelContextWindow ?? null,
                    ...(replacedFrom ? { replacedFrom } : {}),
                },
            });
        }
    }
    async selectDefaultModel(modelKey, selection) {
        try {
            await this.deps.setDefaultModel(modelKey, selection.variant, ...(selection.replaceSelection ||
                selection.contextLimit !== undefined ||
                selection.thinking !== undefined
                ? [
                    {
                        ...(selection.contextLimit !== undefined
                            ? { contextLimit: selection.contextLimit }
                            : {}),
                        ...(selection.thinking ? { thinking: selection.thinking } : {}),
                    },
                ]
                : []));
        }
        catch (error) {
            throw new LocalModelProviderError(400, error instanceof Error ? error.message : String(error), 'CONFIG_WRITE_FAILED');
        }
    }
    async selectForSession(scope) {
        const { sessionId, modelKey, input, catalogEntry, staleModel, replacedFrom } = scope;
        const session = scope.session ?? (await this.deps.sessions.get(sessionId));
        if (!session) {
            throw new LocalModelProviderError(404, 'Session not found', 'SESSION_NOT_FOUND');
        }
        if (staleModel && session.effectiveModel && session.effectiveModel !== staleModel)
            return;
        await this.deps.sessions.update(sessionId, {
            effectiveModel: modelKey,
            effectiveModelVariant: input.variant ?? null,
            ...thinkingSelectionUpdate(session, modelKey, input),
            ...sessionLimitUpdate(this.deps.config(), session, {
                modelKey,
                input,
                catalog: catalogEntry,
            }),
            ...managedReplacementParameters(this.deps.config(), input, session),
        }, ...(replacedFrom ? [{ replacedFrom }] : []));
    }
    /**
     * The bound Agent stays authoritative for an IM channel Session: its document, or the
     * runtime default for an AUTO Agent, takes the choice first. The Session model is then
     * written the way a Session selection writes it, so the automatic Turns run on the new
     * model before the next IM message arrives.
     */
    async selectInChannel(scope) {
        const { sessionId, session, selection, modelKey, catalogEntry } = scope;
        const source = await this.selectForChannel({ sessionId, session, selection });
        if (source === 'runtime-default') {
            await this.selectDefaultModel(modelKey, selection);
            this.publishDefaultModelChanged(scope.replacedFrom);
        }
        try {
            await this.selectForSession({ sessionId, modelKey, input: selection, catalogEntry, session });
        }
        catch (error) {
            // The Agent already holds the choice, and its next IM message writes the Session back.
            this.deps.logger?.warn({
                session_id: sessionId,
                model: modelKey,
                error: error instanceof Error ? error.message : String(error),
            }, 'channel_session_model_write_failed');
        }
    }
    async requireModelSession(sessionId) {
        const session = await this.deps.sessions.get(sessionId);
        if (!session) {
            throw new LocalModelProviderError(404, 'Session not found', 'SESSION_NOT_FOUND');
        }
        return session;
    }
    async selectForChannel(input) {
        const agentName = input.session.agentName?.trim();
        if (!agentName) {
            throw new LocalModelProviderError(409, 'Channel Session is missing its bound Agent.', 'CHANNEL_AGENT_UNAVAILABLE');
        }
        const selectChannelModel = this.deps.selectChannelModel;
        if (!selectChannelModel) {
            throw new LocalModelProviderError(503, 'Channel model selection is unavailable while the runtime is starting.', 'CHANNEL_MODEL_SELECTION_UNAVAILABLE');
        }
        try {
            return await selectChannelModel({
                sessionId: input.sessionId,
                agentName,
                selection: input.selection,
            });
        }
        catch (error) {
            if (error instanceof LocalModelProviderError)
                throw error;
            if (error instanceof AgentServiceError) {
                throw new LocalModelProviderError(error.status, error.message, error.code);
            }
            throw new LocalModelProviderError(400, error instanceof Error ? error.message : String(error), 'CONFIG_WRITE_FAILED');
        }
    }
    async resolveChannelSelection(sessionId, session) {
        if (session?.sessionKind !== 'channel' || !sessionId || !session.agentName)
            return undefined;
        return await this.deps.resolveChannelSelection?.({ sessionId, agentName: session.agentName });
    }
    assertModelAvailable(providerId, modelId) {
        const availability = resolveModelAvailability({
            config: this.catalogConfig(),
            providerId,
            modelId,
            preset: getRuntimePresetKey(),
            source: 'explicit_request',
        });
        if (availability.available)
            return;
        throw new LocalModelProviderError(400, availability.message, availability.code);
    }
}
function isManagedSelection(config, providerId) {
    return (providerId === MANAGED_MINIMAX_PROVIDER_ID && config.minimaxModelSource !== 'minimax_api_key');
}
function normalizeRequestedParameters(config, selection, catalogEntry) {
    const modelConfig = modelConfigForRef(config, selection.providerId, selection.modelId);
    let normalized = selection;
    if (isManagedSelection(config, selection.providerId))
        normalized = normalizeManagedSelection(selection, modelConfig);
    else
        validateContextLimit(selection, catalogEntry, modelConfig);
    if (normalized.reasoning === undefined)
        return normalized;
    if (typeof normalized.reasoning !== 'boolean')
        throw new LocalModelProviderError(400, 'Invalid model reasoning', 'VALIDATION_ERROR');
    return { ...normalized, variant: normalized.reasoning ? 'thinking' : '' };
}
function normalizeManagedSelection(selection, config) {
    const resolved = modelRefForModel(selection.providerId, selection.modelId, config, {
        managed: true,
        variant: selection.variant,
        reasoning: selection.reasoning,
        contextLimit: selection.contextLimit,
        thinking: selection.thinking ?? undefined,
    });
    if (selection.reasoning === false ||
        selection.variant === '' ||
        selection.variant === 'none-thinking')
        return { ...selection, thinking: null };
    if (selection.thinking == null)
        return selection;
    const thinking = selection.thinking.effort != null && resolved.thinking_effort
        ? { effort: resolved.thinking_effort }
        : null;
    return { ...selection, thinking };
}
function managedReplacementParameters(config, input, session) {
    const saved = savedSessionModel(session, session.frozenModel);
    if (!isManagedSelection(config, input.providerId) ||
        (!input.replaceSelection &&
            session.effectiveModel === formatModelKey(input.providerId, input.modelId) &&
            saved !== undefined &&
            !saved.parameterSnapshot &&
            input.contextLimit === undefined &&
            input.thinking == null))
        return {};
    const inherited = inheritedManagedParameters(config, input, session);
    const { overrides, modelParameterSnapshot } = managedSessionOverrides(input, inherited);
    const resolved = modelRefForModel(input.providerId, input.modelId, modelConfigForRef(config, input.providerId, input.modelId), overrides);
    return managedSessionParameterUpdate(resolved, input, modelParameterSnapshot, !!inherited && !!saved?.parameterSnapshot);
}
function managedSessionParameterUpdate(resolved, input, modelParameterSnapshot, preserveUnchanged) {
    const variant = resolved.thinking_level === ThinkingLevel.OFF ? '' : 'thinking';
    const thinking = resolved.thinking_effort ? { effort: resolved.thinking_effort } : null;
    const context = resolved.context_window ?? null;
    if (preserveUnchanged)
        return {
            effectiveModelVariant: variant,
            ...(input.thinking === undefined ? {} : { effectiveModelThinking: thinking }),
            ...(input.contextLimit === undefined ? {} : { effectiveModelContextWindow: context }),
        };
    return {
        effectiveModelVariant: variant,
        effectiveModelThinking: thinking,
        effectiveModelContextWindow: context,
        modelParameterSnapshot,
    };
}
function managedSessionOverrides(input, inherited) {
    const modelParameterSnapshot = managedSessionParameterOrigins(input, inherited?.parameterSnapshot);
    return {
        modelParameterSnapshot,
        overrides: {
            managed: true,
            ...(inherited ? { parameterSnapshot: modelParameterSnapshot } : {}),
            variant: input.variant ?? inherited?.variant,
            reasoning: input.reasoning,
            contextLimit: input.contextLimit ?? inherited?.context_limit,
            thinking: input.thinking === undefined ? inherited?.thinking : (input.thinking ?? undefined),
        },
    };
}
function managedSessionParameterOrigins(input, inherited) {
    const effort = input.thinking?.effort === undefined ? 'default' : 'selection';
    return {
        context: input.contextLimit === undefined ? (inherited?.context ?? 'default') : 'selection',
        effort: input.thinking === undefined ? (inherited?.effort ?? 'default') : effort,
    };
}
function inheritedManagedParameters(config, input, session) {
    if (input.replaceSelection ||
        session.effectiveModel !== formatModelKey(input.providerId, input.modelId))
        return undefined;
    return freezeManagedQueueModel(config, session, undefined, session.frozenModel);
}
function sessionLimitUpdate(config, session, scope) {
    const { modelKey, input, catalog } = scope;
    const reset = session.effectiveModel !== modelKey || input.replaceSelection;
    const defaults = reset
        ? {
            effectiveModelContextWindow: input.replaceSelection && isManagedSelection(config, input.providerId)
                ? null
                : (catalog?.contextLimit ?? null),
            effectiveModelMaxOutputTokens: catalog?.maxOutputTokens ?? null,
        }
        : {};
    return {
        ...defaults,
        ...(input.contextLimit === undefined
            ? {}
            : { effectiveModelContextWindow: input.contextLimit }),
    };
}
function projectStoredParameters(config, catalog, stored, sanitizeStored) {
    if (!sanitizeStored) {
        const contextLimit = stored?.effectiveModelContextWindow;
        const thinking = stored?.effectiveModelThinking;
        const context = contextLimit && Number.isSafeInteger(contextLimit) && contextLimit > 0
            ? { contextLimit }
            : {};
        return catalog.map((entry) => entry.selected ? { ...entry, ...context, ...(thinking ? { thinking } : {}) } : entry);
    }
    return catalog.map((entry) => entry.selected ? projectSelectedEntryParameters(config, entry, stored) : entry);
}
function projectSelectedEntryParameters(config, entry, stored) {
    const rawContextLimit = stored?.effectiveModelContextWindow;
    const rawThinking = stored?.effectiveModelThinking;
    const sanitized = sanitizeStoredModelParameters(config, entry.providerId, entry.modelId, {
        ...(rawContextLimit && Number.isSafeInteger(rawContextLimit) && rawContextLimit > 0
            ? { contextLimit: rawContextLimit }
            : {}),
        ...(rawThinking ? { thinking: rawThinking } : {}),
    });
    const contextLimit = projectedEntryContextLimit(entry, sanitized.contextLimit);
    const thinking = projectedEntryThinking(entry, sanitized.thinking);
    return {
        ...entry,
        ...(contextLimit === undefined ? {} : { contextLimit }),
        ...(thinking === undefined ? {} : { thinking }),
    };
}
function projectedEntryContextLimit(entry, contextLimit) {
    if (contextLimit === undefined)
        return undefined;
    if (entry.contextWindowOptions?.includes(contextLimit))
        return contextLimit;
    if (entry.providerKind !== 'minimax-managed') {
        const maxLimit = entry.defaultContextLimit ?? entry.contextLimit;
        if (maxLimit !== undefined && contextLimit <= maxLimit)
            return contextLimit;
    }
    return entry.contextWindowOptions?.length ? undefined : contextLimit;
}
function projectedEntryThinking(entry, thinking) {
    if (!thinking)
        return undefined;
    const effort = thinking.effort;
    if (!effort)
        return thinking;
    if (entry.providerKind !== 'minimax-managed' && isThinkingEffortDisabled(effort)) {
        return thinking;
    }
    if (!entry.effortOptions?.length)
        return thinking;
    const matched = entry.effortOptions.some((option) => option.toLowerCase() === effort.toLowerCase());
    return matched ? thinking : undefined;
}
function thinkingSelectionUpdate(session, modelKey, input) {
    if (input.thinking !== undefined)
        return { effectiveModelThinking: input.thinking };
    if (session.effectiveModel === modelKey && !input.replaceSelection)
        return {};
    return { effectiveModelThinking: null };
}
function modelSelectionFromSession(session) {
    const parsed = parseSourceQualifiedModelKey(session?.effectiveModel);
    if (!parsed)
        return undefined;
    return {
        providerId: parsed.providerId,
        modelId: parsed.modelId,
        ...(session?.effectiveModelVariant !== undefined
            ? { variant: session.effectiveModelVariant }
            : {}),
    };
}
function modelSelectionFromChannel(selection) {
    return { providerId: selection.providerId, modelId: selection.modelId };
}
const EMPTY_CHANNEL_MODEL_SELECTION = Object.freeze({ providerId: '', modelId: '' });
function channelModelListState(channelSelection) {
    if (!channelSelection) {
        // `listLocalRuntimeModels(config, undefined)` selects the runtime default.
        // A stale/missing channel Agent selection must render no selected row.
        return {
            selected: undefined,
            catalogSelection: EMPTY_CHANNEL_MODEL_SELECTION,
            stored: undefined,
            bypassStoredProjection: false,
        };
    }
    const selected = modelSelectionFromChannel(channelSelection);
    return {
        selected,
        catalogSelection: selected,
        stored: storedChannelSelection(channelSelection),
        bypassStoredProjection: false,
    };
}
function defaultModelStoredParameters(config) {
    return {
        effectiveModelContextWindow: config.defaultModelContextWindow,
        effectiveModelThinking: config.defaultModelThinking,
    };
}
function bypassStoredParameters(sessionId, session, config, selected) {
    if (!selected || session?.sessionKind === 'channel')
        return false;
    const selectedKey = `${selected.providerId}/${selected.modelId}`;
    if (!sessionId) {
        const configured = parseSourceQualifiedModelKey(config.defaultModel);
        return !configured || `${configured.providerId}/${configured.modelId}` !== selectedKey;
    }
    return session?.effectiveModel !== selectedKey;
}
function storedChannelSelection(selection) {
    return {
        ...(selection.contextLimit === undefined
            ? {}
            : { effectiveModelContextWindow: selection.contextLimit }),
        ...(selection.effort === undefined
            ? {}
            : { effectiveModelThinking: { effort: selection.effort } }),
    };
}
function validateContextLimit(input, catalogEntry, modelConfig) {
    if (input.contextLimit === undefined)
        return;
    const limit = input.contextLimit;
    if (Number.isSafeInteger(limit) &&
        limit > 0 &&
        limit <= 2_147_483_647 &&
        (catalogEntry?.contextWindowOptions?.includes(limit) ||
            modelConfig?.contextWindowOptions?.includes(limit) ||
            (catalogEntry?.contextLimit !== undefined && limit <= catalogEntry.contextLimit)))
        return;
    throw new LocalModelProviderError(400, 'context_limit must be supported by the selected model', 'VALIDATION_ERROR');
}
//# sourceMappingURL=model-provider-application.js.map