import { createCoordinatorConfigRepair } from './coordinator-config-repair.js';
import { createV2AgentExecutionSource } from './execution-source.js';
import { createV2AgentProfileSource } from './profile-source.js';
import { ownsDesktopConversationCapabilities } from './runtime-browser-use-composition.js';
import { createComputerUseTurnToolSafetyGuard, } from '../../service/computer-use/index.js';
import { isGitRepo } from '../../service/workspace/index.js';
import { createModelAccessAuthoring, withCapabilityOwnedSkills, } from './capability-owned-skills.js';
import { isPtcTurnEnabled } from '@mavis/config';
import { readPromptOverrideTurnFacts, resolveAgentPromptSurface, createLocalStaticPromptReader, } from '../../service/turn-system/index.js';
/** Decorates product-owned AgentHost capabilities with process-local runtime adapters. */
export function createRuntimeAgentProduct(options) {
    const { baseProduct, agentService, modelConfig, logger, nowMs, runtimeOwnerKind, capabilityProfile, miniappAvailable, pptPreviewAvailable, implicitCustomProviderThinking, systemPromptOverrides, agentReferenceProjection, inspector, promptSnapshots, internalTurnPromptReads, browserUse, globalInstructions, } = options;
    const baseSkills = baseProduct.preparation.configBuilder.skills;
    const authoring = createModelAccessAuthoring(options.modelAccessExtensionTool, runtimeOwnerKind);
    // Same condition as the search_plugins / request_plugin extension (Desktop conversations,
    // local or served by the SSH app-server).
    const pluginRecommendationHost = ownsDesktopConversationCapabilities(runtimeOwnerKind);
    return {
        ...baseProduct,
        coordinatorConfigRepair: createCoordinatorConfigRepair(agentService),
        toolSources: {
            resolve: async (turnInput) => {
                const base = await baseProduct.toolSources.resolve({
                    ...turnInput,
                    miniappAvailable,
                    pptPreviewAvailable,
                    ...(pluginRecommendationHost &&
                        turnInput.session.sessionKind === 'conversation' &&
                        !turnInput.session.miniAppOrigin
                        ? { pluginRecommendationAvailable: true }
                        : {}),
                });
                if (turnInput.toolsDisabled)
                    return base;
                const capability = browserUse.resolveTurnCapability({
                    sessionId: turnInput.session.sessionId,
                    turnId: turnInput.turnId,
                    surface: resolveAgentPromptSurface(turnInput.session, runtimeOwnerKind),
                    workspaceRoot: turnInput.session.workspaceDir,
                    baseTools: base.nativeTools,
                    // The same decision and Session mode as the PTC prompt section and catalog.
                    ptc: isPtcTurnEnabled({ requested: turnInput.session.toolCallMode === 'ptc' }),
                    ...(turnInput.desktopCapabilities
                        ? { desktopCapabilities: turnInput.desktopCapabilities }
                        : {}),
                });
                const suggestionTools = await readTaskSuggestions(options.taskSuggestions, (service) => service.tools(turnInput.session, turnInput.turnId), {
                    empty: [],
                    sessionId: turnInput.session.sessionId,
                    message: 'task suggestion tools failed',
                    logger,
                });
                return {
                    ...base,
                    nativeTools: [
                        ...authoring.tools(capability.tools, turnInput.session),
                        ...suggestionTools,
                    ],
                };
            },
        },
        inputPreparation: {
            ...baseProduct.inputPreparation,
            agentReferenceProjection,
            reminders: {
                ...baseProduct.inputPreparation.reminders,
                buildSystem: async (input) => {
                    const base = await baseProduct.inputPreparation.reminders.buildSystem(input);
                    const off = readPromptOverrideTurnFacts(input.agentConfig).remindersOff;
                    const browser = off.has('browserTurnReminder')
                        ? { content: '', diagnostic: undefined }
                        : browserUse.reminders.buildTurnReminder({
                            sessionId: input.session.sessionId,
                            turnId: input.turnId,
                            surface: resolveAgentPromptSurface(input.session, runtimeOwnerKind),
                            userPrompt: input.promptText,
                            ...(input.desktopCapabilities
                                ? { desktopCapabilities: input.desktopCapabilities }
                                : {}),
                        });
                    // Left out without reading: an unread change stays pending for a later Turn.
                    const cards = off.has('taskSuggestionChanges')
                        ? ''
                        : await readTaskSuggestions(options.taskSuggestions, (service) => service.changes(input.session.sessionId), {
                            empty: '',
                            sessionId: input.session.sessionId,
                            message: 'task suggestion changes failed',
                            logger,
                        });
                    const diagnostic = mergeReminderDiagnostic(base.diagnostic, browser.diagnostic);
                    return {
                        // Card changes the user made are said here once and then stay in history and its
                        // cache. The task suggestion rules ride at the tail of every main request instead
                        // (`requestTailReminders` below), so history keeps no copy of them per turn.
                        content: combineSystemReminderContent(base.content, [browser.content, cards]),
                        ...diagnostic,
                        ...(base.finalizeTelemetry ? { finalizeTelemetry: base.finalizeTelemetry } : {}),
                    };
                },
            },
        },
        agents: createV2AgentExecutionSource(agentService, logger, {
            ensureSessionAgentDefinition: options.ensureSessionAgentDefinition,
        }),
        ...(promptSnapshots ? { promptSnapshots } : {}),
        internalTurnPromptReads,
        preparation: {
            ...baseProduct.preparation,
            configBuilder: {
                ...baseProduct.preparation.configBuilder,
                config: modelConfig.read,
                isGitRepository: baseProduct.preparation.configBuilder.isGitRepository ??
                    ((workspaceDir) => isGitRepo(workspaceDir, AbortSignal.timeout(2_000))),
                skills: withCapabilityOwnedSkills(baseSkills, (surface) => [browserUse.builtinSkillDescriptor(), authoring.skillFor(surface)].filter((skill) => skill !== undefined)),
                nowMs,
                miniappAvailable,
                pptPreviewAvailable,
                pluginRecommendationAvailable: pluginRecommendationHost,
                modelRepairLogger: logger,
                staticPrompts: createLocalStaticPromptReader({ logger, globalInstructions }),
                tuiProductPolicy: runtimeOwnerKind === 'tui',
                ...(promptSnapshots ? { promptSnapshots } : {}),
                ...(implicitCustomProviderThinking ? { implicitCustomProviderThinking: true } : {}),
                systemPromptOverrides,
                profile: createV2AgentProfileSource(agentService, modelConfig.read, runtimeOwnerKind, capabilityProfile),
            },
            modelResolver: {
                ...baseProduct.preparation.modelResolver,
                ...(implicitCustomProviderThinking ? { implicitCustomProviderThinking: true } : {}),
                // Capture decorates the host transport rather than replacing it, so the
                // Electron proxy/net fetch still performs every request. Read the
                // resolver defensively: composition roots may omit it entirely. A host
                // without a resolved transport (TUI) still has to observe requests, so
                // capture falls back to the same global fetch the provider SDK would
                // have used on its own instead of skipping the request payload.
                ...(inspector
                    ? {
                        fetchImpl: inspector.wrapResolvedFetch(baseProduct.preparation.modelResolver?.fetchImpl ??
                            globalThis.fetch.bind(globalThis)),
                    }
                    : {}),
            },
        },
        runner: {
            ...baseProduct.runner,
            ...(inspector
                ? {
                    llmCaptureFactory: (turn) => inspector.createRecorder(turn),
                }
                : {}),
        },
        executor: {
            ...baseProduct.executor,
            // Browser and Computer Use each keep their own per-turn state; neither
            // replaces the other. The first guard that blocks a call decides.
            createTurnToolSafetyGuard: () => combineTurnToolSafetyGuards([
                browserUse.createTurnToolSafetyGuard(),
                createComputerUseTurnToolSafetyGuard(),
            ]),
            // PTC state logs name the product surface. The TUI exec entry point is
            // known only to the host process, so exec reads `tui` here.
            ptcSurface: ptcSurfaceOf(runtimeOwnerKind),
            ...taskSuggestionRequestState(options.taskSuggestions, baseProduct.executor),
        },
        normalExtensions: [browserUse.extension, ...(baseProduct.normalExtensions ?? [])],
    };
}
function ptcSurfaceOf(runtimeOwnerKind) {
    if (runtimeOwnerKind === 'electron')
        return 'desktop';
    return runtimeOwnerKind === 'tui' ? 'tui' : 'other';
}
/** The first guard that blocks decides; every guard observes every result. */
function combineTurnToolSafetyGuards(guards) {
    return {
        async beforeToolCall(input, signal) {
            for (const guard of guards) {
                const decision = await guard.beforeToolCall(input, signal);
                if (decision)
                    return decision;
            }
            return undefined;
        },
        async afterToolCall(input, signal) {
            for (const guard of guards)
                await guard.afterToolCall(input, signal);
        },
    };
}
function combineSystemReminderContent(baseContent, extraContent) {
    const extra = extraContent
        .map((content) => content.trim())
        .filter(Boolean)
        .join('\n');
    if (!extra)
        return baseContent;
    const base = baseContent.trim();
    if (!base)
        return `<system-reminder>\n${extra}\n</system-reminder>`;
    const opening = '<system-reminder>';
    const closing = '</system-reminder>';
    if (!base.startsWith(opening) || !base.endsWith(closing))
        return baseContent;
    const body = base.slice(opening.length, -closing.length).trim();
    return [opening, body, extra, closing].filter(Boolean).join('\n');
}
/**
 * What a turn reads of task suggestions: its tool, or the card changes it reports. A failed read is
 * logged and adds nothing: the turn never fails because of it.
 */
async function readTaskSuggestions(suggestions, read, failure) {
    if (!suggestions)
        return failure.empty;
    try {
        return await read(suggestions);
    }
    catch (error) {
        failure.logger.warn({
            session_id: failure.sessionId,
            error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        }, failure.message);
        return failure.empty;
    }
}
function mergeReminderDiagnostic(base, browser) {
    if (!browser)
        return base === undefined ? {} : { diagnostic: base };
    const eventAttributes = browserReminderEventAttributes(browser);
    if (base && typeof base === 'object' && !Array.isArray(base)) {
        const record = base;
        return {
            diagnostic: {
                ...record,
                browserUse: browser,
                ...(eventAttributes
                    ? {
                        eventAttributes: {
                            ...(isRecord(record.eventAttributes) ? record.eventAttributes : {}),
                            ...eventAttributes,
                        },
                    }
                    : {}),
            },
        };
    }
    return {
        diagnostic: {
            ...(base === undefined ? {} : { base }),
            browserUse: browser,
            ...(eventAttributes ? { eventAttributes } : {}),
        },
    };
}
function browserReminderEventAttributes(diagnostic) {
    if (diagnostic.browserControlDisabled !== true)
        return undefined;
    return {
        browserControlDisabled: true,
        browserOperationIntentDetected: diagnostic.browserOperationIntentDetected === true,
        browserDisabledGuidanceInjected: diagnostic.browserDisabledGuidanceInjected === true,
    };
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** The task suggestion rules ride at the tail of every main request that offers suggest_task. */
function taskSuggestionRequestState(suggestions, base) {
    if (!suggestions)
        return {};
    return {
        requestTailReminders: [
            ...(base.requestTailReminders ?? []),
            ({ sessionId, toolNames, }) => suggestions.reminder(sessionId, toolNames),
        ],
    };
}
//# sourceMappingURL=runtime-agent-product.js.map