import { createCoordinatorConfigRepair } from './coordinator-config-repair.js';
import { createV2AgentExecutionSource } from './execution-source.js';
import { createV2AgentProfileSource } from './profile-source.js';
import { ownsDesktopConversationCapabilities } from './runtime-browser-use-composition.js';
import { createComputerUseTurnToolSafetyGuard, } from '../../service/computer-use/index.js';
import { isGitRepo } from '../../service/workspace/index.js';
import { createModelAccessAuthoring, withCapabilityOwnedSkills, } from './capability-owned-skills.js';
import { isPtcTurnEnabled } from '@mavis/config';
import { parseBunnyAssignmentPurpose } from '@mavis/shared/bunny-assignment-purpose';
import { readPromptOverrideTurnFacts, resolveAgentPromptSurface, createLocalStaticPromptReader, } from '../../service/turn-system/index.js';
const QQ_FILE_DELIVERY_REMINDER = [
    'QQ replies can carry native file attachments. When the user asks for a new local file in this conversation, create it in the conversation workspace.',
    'Verify the file exists and is inside the conversation workspace or an eligible task workspace available through the task reporting flow. Attach its absolute path as <deliver-assets><media type="file" src="absolute local file path" /></deliver-assets>. If the file is outside those workspaces, explain the limit and ask the user to place a copy in the conversation workspace.',
    'Keep Bunny task deliverables in their task workspaces and follow the existing task reporting rules.',
    'Use send_to_user when available. For a local file, use a cloud download link only if the user requests a link.',
].join(' ');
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
        turnRuntimeFacts: {
            ...baseProduct.turnRuntimeFacts,
            snapshot: () => ({
                ...baseProduct.turnRuntimeFacts.snapshot(),
                interactiveDesktop: runtimeOwnerKind === 'electron',
            }),
        },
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
                    ...(parseBunnyAssignmentPurpose(turnInput.session.purpose)
                        ? { bunnyAssignment: true }
                        : {}),
                    baseTools: base.nativeTools,
                    // The same decision and Session mode as the PTC prompt section and catalog.
                    ptc: isPtcTurnEnabled({ requested: turnInput.session.toolCallMode === 'ptc' }),
                    ...(turnInput.desktopCapabilities
                        ? { desktopCapabilities: turnInput.desktopCapabilities }
                        : {}),
                    // Trusted coordinator capabilities: a profile that blocks operator tools gets no
                    // Browser tools and no wrapped `skill` tool from this service.
                    ...(turnInput.coordination?.blockOperatorTools === true
                        ? { operatorToolsBlocked: true }
                        : {}),
                });
                return {
                    ...base,
                    nativeTools: authoring.tools(capability.tools, turnInput.session),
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
                    const diagnostic = mergeReminderDiagnostic(base.diagnostic, browser.diagnostic);
                    const qqFileReminder = runtimeOwnerKind === 'electron' && input.channelPlatform === 'qq'
                        ? QQ_FILE_DELIVERY_REMINDER
                        : '';
                    return {
                        content: combineSystemReminderContent(base.content, [browser.content, qqFileReminder]),
                        ...(base.staticContent ? { staticContent: base.staticContent } : {}),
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
//# sourceMappingURL=runtime-agent-product.js.map