import { BuiltinAgentCatalog, resolveCanonicalCapabilities, } from '../../builtin/catalog.js';
import { LEGACY_PRIMARY_AGENT_NAME } from '../../domain/names.js';
import { DEFAULT_AGENT_SURFACE_FLAGS, } from '../../contracts.js';
import { AGENT_MODEL_MODE_FOLLOW } from '../../storage/agent-model-mode.js';
import { AgentConfigError } from '../../storage/canonical-agent-config.js';
import { BuiltinAgentConfigRepairError } from '../../storage/builtin-agent-files.js';
import { resolveLocale } from '../../domain/validation.js';
export async function rebuildBuiltinCanonicalFiles(input) {
    await removeRetiredLegacyPrimaryBuiltinFile(input.repository);
    if (!input.repository.writeBuiltinCanonicalConfig)
        return;
    for (const definition of input.definitions) {
        // This runs inside the synchronous startup barrier. One Builtin file that
        // cannot be read, reloaded, archived or rewritten must not fail the whole
        // local runtime. A failed reload leaves the valid old file in use; an
        // unusable file reports a copyable repair instruction when the Agent is
        // used (see renderBuiltinProfile).
        const progress = { stage: 'read' };
        try {
            await rebuildBuiltinCanonicalFile(input, definition, progress);
        }
        catch (error) {
            emitBuiltinAgentConfigRepair(input.report, {
                kind: 'repair_failed',
                agentName: definition.name,
                errorCode: repairFailureCode(error),
                stage: progress.stage,
            });
        }
    }
}
/** `main` is only a compatibility owner; its old launch file cannot execute. */
async function removeRetiredLegacyPrimaryBuiltinFile(repository) {
    await repository.removeBuiltinCanonicalConfig?.(LEGACY_PRIMARY_AGENT_NAME);
}
async function rebuildBuiltinCanonicalFile(input, definition, progress) {
    const capabilities = resolveCanonicalCapabilities(undefined, definition.capabilityOverride);
    const existing = await inspectExistingBuiltinConfig(input.repository, definition.name);
    if (existing.kind === 'valid') {
        progress.stage = 'reload';
        await reloadBuiltinCanonicalFile(input, definition, capabilities);
        return;
    }
    // Build the bundled baseline before touching a corrupted file, so a missing
    // template never leaves an archive behind without a replacement.
    progress.stage = 'template';
    const { config } = await buildBuiltinFactoryConfig(input, definition, capabilities);
    if (existing.kind === 'missing') {
        progress.stage = 'seed';
        await input.repository.writeBuiltinCanonicalConfig?.(definition.name, config);
        return;
    }
    await repairCorruptedBuiltinCanonicalFile(input, { agentName: definition.name, corruption: existing.error, config }, progress);
}
/**
 * Use-time counterpart of the startup "seed when missing" step. Another
 * process sharing the data directory (old `@minimax-ai/code` ACP clients)
 * deletes `.builtin/<name>/agent.md` while this runtime is running, and
 * startup is the only other place that recreates it. This writes the same
 * bundled template with the same freshly resolved model group, and only when
 * the file is still absent: the `.builtin:<name>` lock plus publish-if-absent
 * keep an existing file untouched and let concurrent Turns write it once.
 */
export async function reseedMissingBuiltinCanonicalFile(input) {
    const { definition, repository } = input;
    if (!repository.writeBuiltinCanonicalConfig)
        return;
    const capabilities = resolveCanonicalCapabilities(undefined, definition.capabilityOverride);
    const { config } = await buildBuiltinFactoryConfig(input, definition, capabilities);
    const outcome = await repository.writeBuiltinCanonicalConfig(definition.name, config);
    if (outcome === 'already-exists')
        return;
    emitBuiltinAgentConfigRepair(input.report, {
        kind: 'reseeded',
        agentName: definition.name,
        trigger: 'use_time',
    });
}
/**
 * Use-time counterpart of the startup repair, for Bunny only (Bunny emergency
 * rebuild spec 8): archives a corrupted source byte-for-byte as startup does
 * and rewrites it from the bundled template, so the Turn whose preparation
 * failed on it can prepare again. Unlike startup, the model group the file
 * still holds survives when its YAML parses (8.2): each of the four values
 * that passes the full read's check and then the live catalog's check (see
 * resolvingEachKeptValue). YAML that does not parse gets the group a fresh
 * seed gets. A source that is valid or missing when inspected or once the
 * lock is held is `skipped`; a failed step leaves the original in place, as at
 * startup. A source that cannot be read at all (not a config error) throws.
 */
export async function repairCorruptedBuiltinCanonicalFileAtUseTime(input) {
    const { definition } = input;
    const existing = await inspectExistingBuiltinConfig(input.repository, definition.name);
    if (existing.kind !== 'corrupted') {
        return { status: 'skipped', reason: existing.kind === 'valid' ? 'now_valid' : 'missing' };
    }
    const capabilities = resolveCanonicalCapabilities(undefined, definition.capabilityOverride);
    const factory = {
        ...input,
        ...(input.modelGroupResolver
            ? { modelGroupResolver: resolvingEachKeptValue(input.modelGroupResolver) }
            : {}),
    };
    const progress = { stage: 'archive' };
    try {
        const result = await repairCorruptedBuiltinCanonicalFile(input, {
            agentName: definition.name,
            corruption: existing.error,
            config: async (kept) => (await buildBuiltinFactoryConfig(factory, definition, capabilities, presentGroup(kept)))
                .config,
            trigger: 'use_time',
        }, progress);
        if ('skipped' in result)
            return { status: 'skipped', reason: result.skipped };
        return { status: 'repaired', backupFile: result.archiveFile, errorCode: existing.error.code };
    }
    catch (error) {
        emitBuiltinAgentConfigRepair(input.report, {
            kind: 'repair_failed',
            agentName: definition.name,
            errorCode: repairFailureCode(error),
            stage: progress.stage,
            trigger: 'use_time',
        });
        return {
            status: 'failed',
            stage: progress.stage,
            ...(progress.archiveFile ? { backupFile: progress.archiveFile } : {}),
        };
    }
}
function presentGroup(group) {
    return group && Object.keys(group).length > 0 ? group : undefined;
}
const KEPT_MODEL_VALUES = ['effort', 'contextWindow', 'maxOutputTokens'];
/**
 * Bunny emergency rebuild spec 8.2 keeps each kept value the live catalog
 * accepts, while the resolver accepts or rejects a group as a whole. When it
 * rejects the kept group, the model is checked alone and each other value is
 * added back while the catalog still accepts the group; a rejected value is
 * left out, so the model's default applies. Effort and limits were set for
 * that model: a rejected model takes them with it and the bundled group
 * applies.
 */
function resolvingEachKeptValue(resolver) {
    return async ({ previous, bundled }) => (previous?.model ? await acceptedKeptValues(resolver, previous, previous.model) : undefined) ??
        resolver({ bundled });
}
async function acceptedKeptValues(resolver, previous, model) {
    const whole = await resolver({ previous });
    if (whole)
        return whole;
    let kept = { model };
    let resolved = await resolver({ previous: kept });
    if (!resolved)
        return undefined;
    for (const key of KEPT_MODEL_VALUES) {
        if (previous[key] === undefined)
            continue;
        const candidate = { ...kept, [key]: previous[key] };
        const next = await resolver({ previous: candidate });
        if (!next)
            continue;
        kept = candidate;
        resolved = next;
    }
    return resolved;
}
/**
 * The current bundled content of one Builtin file: the raw V2 template plus
 * the resolved model group. A missing file passes no previous group; a reload
 * passes the existing file's group so the resolver keeps it when still usable.
 */
async function buildBuiltinFactoryConfig(input, definition, capabilities, previous) {
    const content = await input.catalog.readCanonicalTemplate({
        agentName: definition.name,
        surface: 'interactive',
        promptProfile: 'desktop',
        appMode: 'coding',
        locale: resolveLocale(),
        promptChannel: 'online',
        capabilities,
    });
    const modelGroup = await resolveBuiltinModelGroup({
        previous,
        resolver: input.modelGroupResolver,
        bundled: input.bundledModelGroup,
    });
    return {
        config: toBuiltinCanonicalConfig(definition, modelGroup, capabilities, content),
        modelGroup,
    };
}
/**
 * Rule for Builtin files: at runtime the local `agent.md` is the source of
 * truth (an edit applies from the next Turn), and every startup reloads it to
 * the current version's bundled content, keeping only the model group
 * (`model`, `effort`, `x-mavis.contextWindow`, `x-mavis.maxOutputTokens`).
 * The model group is the one part of a Builtin Agent the product lets users
 * change (UI `canEditConfigField` in AgentManagementPage.tsx, runtime
 * `assertBuiltinConfigModelOnlyUpdate`); everything else is bundled content
 * that must follow the installed version. The file is overwritten in place
 * without an archive, only when its bytes would change, and only if it still
 * has the revision read here.
 */
async function reloadBuiltinCanonicalFile(input, definition, capabilities) {
    const { repository } = input;
    if (!repository.readCanonicalDocument || !repository.rewriteBuiltinCanonicalConfig)
        return;
    const document = await repository.readCanonicalDocument(definition.name, true);
    const previous = modelGroupFromCanonical(document.config);
    const { config, modelGroup } = await buildBuiltinFactoryConfig(input, definition, capabilities, previous);
    const outcome = await repository.rewriteBuiltinCanonicalConfig(definition.name, config, document.revision);
    if (outcome !== 'rewritten')
        return;
    emitBuiltinAgentConfigRepair(input.report, {
        kind: 'reloaded',
        agentName: definition.name,
        modelKept: previous?.model === modelGroup?.model,
    });
}
/**
 * A corrupted Builtin source is archived byte-for-byte and then rewritten from
 * the bundled template. The archive keeps the user's edits recoverable, which
 * is what used to justify failing startup on an invalid file. The repository
 * re-checks the file under its lock and skips one that was fixed or deleted
 * while the template and model group were loading.
 */
async function repairCorruptedBuiltinCanonicalFile(input, repair, progress) {
    const { agentName, corruption, config } = repair;
    const trigger = repair.trigger ? { trigger: repair.trigger } : {};
    progress.stage = 'archive';
    if (!input.repository.replaceCorruptedBuiltinCanonicalConfig)
        throw corruption;
    let result;
    try {
        result = await input.repository.replaceCorruptedBuiltinCanonicalConfig(agentName, config);
    }
    catch (error) {
        if (!(error instanceof BuiltinAgentConfigRepairError))
            throw error;
        progress.stage = error.stage;
        if (error.archiveFile) {
            progress.archiveFile = error.archiveFile;
            emitBuiltinAgentConfigRepair(input.report, {
                kind: 'archived',
                agentName,
                errorCode: corruption.code,
                archiveFile: error.archiveFile,
                ...trigger,
            });
        }
        throw error.failure;
    }
    if ('skipped' in result) {
        emitBuiltinAgentConfigRepair(input.report, {
            kind: 'repair_skipped',
            agentName,
            errorCode: corruption.code,
            reason: result.skipped,
            ...trigger,
        });
        return result;
    }
    emitBuiltinAgentConfigRepair(input.report, {
        kind: 'archived',
        agentName,
        errorCode: corruption.code,
        archiveFile: result.archiveFile,
        ...trigger,
    });
    return result;
}
/**
 * Generates the dynamic bundled baseline returned by Config GET. The caller
 * may pass a currently selected model group so Reset restores platform-owned
 * prompt/capabilities without discarding a user's persistent model choice.
 */
export async function buildBuiltinCanonicalBaseline(input) {
    const capabilities = resolveCanonicalCapabilities(undefined, input.definition.capabilityOverride);
    const content = await input.catalog.readCanonicalTemplate({
        agentName: input.definition.name,
        surface: 'interactive',
        promptProfile: 'desktop',
        appMode: 'coding',
        locale: resolveLocale(),
        promptChannel: 'online',
        capabilities,
    });
    return toBuiltinCanonicalConfig(input.definition, input.modelGroup, capabilities, content);
}
export function builtinModelGroupFromCanonical(config) {
    return modelGroupFromCanonical(config);
}
async function inspectExistingBuiltinConfig(repository, name) {
    if (!repository.getBuiltinCanonicalConfig)
        return { kind: 'missing' };
    try {
        await repository.getBuiltinCanonicalConfig(name);
        return { kind: 'valid' };
    }
    catch (error) {
        if (!(error instanceof AgentConfigError))
            throw error;
        if (error.code === 'AGENT_CONFIG_NOT_FOUND')
            return { kind: 'missing' };
        return {
            kind: 'corrupted',
            error: error,
        };
    }
}
function emitBuiltinAgentConfigRepair(report, event) {
    try {
        report?.(event);
    }
    catch {
        // Observability must never change startup recovery.
    }
}
/** A stable code only: error messages may embed the user's dataDir path. */
function repairFailureCode(error) {
    const code = error?.code;
    if (typeof code === 'string' && code)
        return code;
    if (error instanceof Error && error.name !== 'Error')
        return error.name;
    return 'unknown';
}
function toBuiltinCanonicalConfig(definition, modelGroup, capabilities, content) {
    const xMavis = builtinMavisConfig(definition, modelGroup);
    return {
        name: definition.name,
        description: definition.identity.description?.trim() || definition.name,
        xMavis,
        ...(modelGroup?.model ? { model: modelGroup.model } : {}),
        ...(modelGroup?.effort ? { effort: modelGroup.effort } : {}),
        ...(modelGroup?.modelMode ? { modelMode: modelGroup.modelMode } : {}),
        ...(capabilities.tools === undefined ? {} : { tools: capabilities.tools }),
        // `builtinTools` are tool IDs, not MCP server names. Absence here inherits
        // the ready server inventory, which is the bundled default.
        // `skills` is the bundled preload list, never a Skill limit.
        ...(definition.preloadSkills === undefined ? {} : { skills: [...definition.preloadSkills] }),
        features: { ...capabilities.features },
        systemPrompt: mergeBuiltinAgentSystemPrompt(content),
    };
}
/**
 * The three surface / dispatch switches are always written, so every launch
 * restores the bundled Builtin preset in the canonical file. The runtime reads
 * that file (see surface-flags.ts), which is what lets a user edit take effect
 * without a restart and still be reset by the next startup.
 */
function builtinMavisConfig(definition, modelGroup) {
    const displayName = definition.identity.displayName?.trim() || undefined;
    const contextWindow = modelGroup?.contextWindow;
    const maxOutputTokens = modelGroup?.maxOutputTokens;
    const { showInImBinding, showInAgentList, dispatchable } = definition.surfaceFlags ?? DEFAULT_AGENT_SURFACE_FLAGS;
    return {
        ...(displayName ? { displayName } : {}),
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
        showInImBinding,
        showInAgentList,
        dispatchable,
    };
}
async function resolveBuiltinModelGroup(input) {
    // Follow names no model, so the catalog resolver below would drop the group
    // as "no model" and silently fall back to the bundled one.
    if (input.previous?.modelMode === AGENT_MODEL_MODE_FOLLOW) {
        return { modelMode: AGENT_MODEL_MODE_FOLLOW };
    }
    if (input.resolver) {
        return input.resolver({
            ...(input.previous ? { previous: input.previous } : {}),
            bundled: input.bundled,
        });
    }
    // The first startup pass runs before the Model System binds a resolver. Keep
    // the previous group verbatim so a crash before the second pass loses no
    // user model choice; the second pass resolves it against the live catalog.
    return input.previous;
}
function modelGroupFromCanonical(config) {
    if (!config)
        return undefined;
    const group = {
        ...(config.model ? { model: config.model } : {}),
        ...(config.effort ? { effort: config.effort } : {}),
        ...(config.modelMode ? { modelMode: config.modelMode } : {}),
        ...(config.xMavis?.contextWindow === undefined
            ? {}
            : { contextWindow: config.xMavis.contextWindow }),
        ...(config.xMavis?.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: config.xMavis.maxOutputTokens }),
    };
    return Object.keys(group).length > 0 ? group : undefined;
}
function mergeBuiltinAgentSystemPrompt(content) {
    const parts = [content.persona?.trim() ?? '', content.systemPrompt?.trim() ?? ''].filter(Boolean);
    return parts.join('\n\n');
}
//# sourceMappingURL=builtin-canonical-files.js.map