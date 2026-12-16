import { parseBunnyAssignmentPurpose } from '@mavis/shared/bunny-assignment-purpose';
import { hasBrowserHandoffConfirmation } from '@mavis/shared/questionnaire';
import { buildLocalBrowserRuntimeTools, CONTROL_IN_APP_BROWSER_SKILL_NAME, } from '@mavis/agent-tools/desktop';
import { logger } from '../../infra/logging/logger.js';
import { isOfficialBrowserUseHostBinding, } from './contracts.js';
import { readBrowserUseBuiltinSkillAsset, readBrowserUseProgramSkillAsset, readBrowserUseShortSkillAsset, withBrowserToolName, } from './assets/browser-skill-asset.js';
import { createBrowserUseExtension, createBrowserUseTurnToolSafetyGuard, isBrowserUseToolingAvailable, } from './policy.js';
import { BROWSER_CONTROL_CONFIG_DISABLED_GUIDANCE, buildInAppBrowserContext, hasExplicitInAppBrowserOperationIntent, } from './reminders.js';
import { createBrowserScreenshotPreprocessor } from './assets/screenshot-preprocessor.js';
import { BrowserSkillSessionStore, BrowserTurnContextStore } from './session-state.js';
import { createWorkspaceBrowserAssetAdapter } from './assets/workspace-assets.adapter.js';
import { createBrowserUseMetrics } from './browser-use-metrics.js';
import { createBrowserProgramExecutor } from './program/program-executor.js';
import { BrowserProgramStateStore } from './program/state-store.js';
const BROWSER_UNAVAILABLE_GUIDANCE = 'Browser control is unavailable in this turn. Report the unavailable Browser capability; do not call request_feature_enable.';
export class LocalBrowserUseService {
    options;
    turnContext = new BrowserTurnContextStore();
    skillSessionStore = new BrowserSkillSessionStore();
    requiredSkillByTurn = new Map();
    /** Sub-Agent sessions whose Browser is private and closed when the Agent ends. */
    ephemeralBrowserSessions = new Set();
    screenshotPreprocessor;
    builtinSkillFailed = false;
    /**
     * Skill variants (program, short, Plugin program section) whose assets did
     * not fit: their turns use the plain Skill instead, logged once per Runtime.
     */
    failedSkillVariants = new Set();
    metrics;
    programState = new BrowserProgramStateStore();
    programExecutor = createBrowserProgramExecutor({
        stateStore: this.programState,
    });
    extension = createBrowserUseExtension({
        requiredSkillName: (sessionId, turnId) => this.requiredSkillByTurn.get(turnKey(sessionId, turnId)),
        clearTurn: (sessionId, turnId) => {
            this.requiredSkillByTurn.delete(turnKey(sessionId, turnId));
            this.metrics?.finishTurn(sessionId, turnId);
        },
        notifyLifecycle: (type, sessionId, turnId) => {
            const ephemeral = this.ephemeralBrowserSessions.has(sessionId);
            if (type === 'turn_end')
                this.ephemeralBrowserSessions.delete(sessionId);
            this.options.adapter?.notifyLifecycle?.({
                type,
                sessionId,
                turnId,
                ...(ephemeral ? { ephemeral: true } : {}),
            });
        },
    });
    reminders = {
        buildTurnReminder: (input) => this.buildTurnReminder(input),
    };
    constructor(options) {
        this.options = options;
        this.screenshotPreprocessor = createBrowserScreenshotPreprocessor({
            getImageEncoding: options.getImageEncoding,
            registerGeneratedAsset: options.registerGeneratedAsset,
        });
        this.metrics = options.metrics ? createBrowserUseMetrics(options.metrics) : undefined;
    }
    isAvailable(desktopCapabilities) {
        return this.isAvailableForCapabilities(desktopCapabilities);
    }
    createTurnToolSafetyGuard() {
        return createBrowserUseTurnToolSafetyGuard({
            rejectLegacyFeatureEnable: this.options.activationMode === 'desktop-plugin',
        });
    }
    resolveTurnCapability(input) {
        if (input.operatorToolsBlocked === true) {
            // Operator tools are blocked for this Session: hand back the base tools untouched. The
            // wrapped `skill` tool would otherwise serve the bound Browser Skill that the Skill
            // catalog already hides, and Browser tools must not reach the catalog either.
            this.requiredSkillByTurn.delete(turnKey(input.sessionId, input.turnId));
            return { tools: input.baseTools, controlAuthorized: false };
        }
        // PTC on = Browser programs (the provider must declare programOps).
        // ARCHON_BROWSER_PROGRAM=0 is an internal evaluation control only.
        const wantPrograms = input.ptc === true && process.env.ARCHON_BROWSER_PROGRAM !== '0';
        const short = this.usesShortTexts();
        const { skill: requiredSkill, programs } = this.turnSkill(this.resolveRequiredSkill(input.desktopCapabilities, input.allowedExtensionSkillNames, input.surface), wantPrograms, short);
        const key = turnKey(input.sessionId, input.turnId);
        if (requiredSkill)
            this.requiredSkillByTurn.set(key, requiredSkill.name);
        else
            this.requiredSkillByTurn.delete(key);
        const baseTools = input.baseTools.map((tool) => {
            if (tool.def.name === 'skill') {
                return wrapBrowserSkillTool(tool, {
                    mode: this.options.activationMode,
                    requiredSkill,
                    receipts: this.skillSessionStore,
                });
            }
            return tool;
        });
        const providerAdapter = this.options.adapter;
        if (!providerAdapter || !requiredSkill) {
            return { tools: baseTools, controlAuthorized: false };
        }
        const browserAdapter = this.createTurnBrowserAdapter(providerAdapter, input);
        const receipt = bindTurnSkillReceipt(this.skillSessionStore, requiredSkill);
        const exposure = this.toolExposure();
        const browserTools = buildLocalBrowserRuntimeTools(browserAdapter, {
            ...(exposure ? { exposure } : {}),
            browserSkillSessionStore: receipt,
            preprocessScreenshot: this.screenshotPreprocessor,
            ...(this.metrics ? { observer: this.metrics } : {}),
            postActionVisualInPtc: () => this.options.readConfig().ptcPostActionScreenshot !== false,
            compactInspect: () => this.options.readConfig().compactInspect === true,
            shortDescription: short,
            ...(programs ? { programRunner: this.programExecutor } : {}),
        }).map((tool) => bindRequiredSkillDescription(tool, requiredSkill.name));
        return {
            tools: insertBrowserTools(baseTools, browserTools),
            requiredSkill,
            controlAuthorized: true,
        };
    }
    createTurnBrowserAdapter(providerAdapter, input) {
        // A sub-Agent gets its own private Browser, closed when its turn ends.
        const ephemeral = input.surface === 'task-child';
        if (ephemeral)
            this.ephemeralBrowserSessions.add(input.sessionId);
        const delegate = ephemeral ? createEphemeralBrowserAdapter(providerAdapter) : providerAdapter;
        const assertLiveAvailability = () => this.options.activationMode === 'explicit-config'
            ? this.isExplicitlyEnabled()
            : this.isProviderAvailable();
        const guardedDelegate = createLiveBrowserUseAdapter(delegate, assertLiveAvailability, !ephemeral && input.bunnyAssignment === true && this.options.activationMode === 'desktop-plugin');
        const workspaceAdapter = createWorkspaceBrowserAssetAdapter(guardedDelegate, {
            workspaceRoot: input.workspaceRoot,
        });
        // Keep the live kill switch outside every action-specific adapter so a
        // revoked Turn performs no workspace I/O before failing closed.
        return createLiveBrowserUseAdapter(workspaceAdapter, assertLiveAvailability);
    }
    builtinSkillDescriptor() {
        return this.readBuiltinSkill();
    }
    admitQuestionnaireRequest(input) {
        if (input.browserHandoff) {
            if (!parseBunnyAssignmentPurpose(input.session?.purpose)) {
                return {
                    status: 403,
                    code: 'BROWSER_HANDOFF_UNAVAILABLE',
                    message: 'This browser handoff is available only to a task dispatched by Bunny.',
                };
            }
            return this.bindQuestionnaireHandoff(input.request, input.browserHandoff);
        }
        if (this.options.activationMode !== 'desktop-plugin' ||
            input.request.mode !== 'feature-enable' ||
            input.request.modePayload?.featureKey !== 'browser-use') {
            return undefined;
        }
        return {
            status: 403,
            code: 'BROWSER_PLUGIN_MANAGED',
            message: 'Desktop Browser control is managed by the Browser Use Plugin; the legacy feature-enable card is not accepted.',
        };
    }
    async bindQuestionnaireHandoff(request, handoff) {
        const adapter = this.options.adapter;
        const target = browserHandoffTarget(request);
        const unavailable = {
            status: 403,
            code: 'BROWSER_HANDOFF_UNAVAILABLE',
            message: 'Release the current Desktop Browser tab before asking the user to operate it. Use one step with single-choice done and cancel options.',
        };
        if (this.options.activationMode !== 'desktop-plugin' ||
            adapter?.getCapabilities?.().provider !== 'electron-file-panel' ||
            !target) {
            return unavailable;
        }
        const { context, requestId } = target;
        const args = { handoffId: handoff.id, requestId };
        const execute = async (action) => {
            try {
                return (await adapter.execute(context, action, args)) === true;
            }
            catch {
                return false;
            }
        };
        if (!(await execute('bind_handoff')))
            return unavailable;
        handoff.onBound(async () => {
            await execute('finish_handoff');
        });
        return undefined;
    }
    notifyContextReset(sessionId) {
        this.skillSessionStore.clearSession(sessionId);
    }
    clearSession(sessionId) {
        this.skillSessionStore.clearSession(sessionId);
        this.screenshotPreprocessor.clearSession(sessionId);
        this.turnContext.clearSession(sessionId);
        this.metrics?.clearSession(sessionId);
        this.programState.clearSession(sessionId);
        for (const key of this.requiredSkillByTurn.keys()) {
            if (key.startsWith(`${sessionId}\0`))
                this.requiredSkillByTurn.delete(key);
        }
    }
    close() {
        this.skillSessionStore.clear();
        this.screenshotPreprocessor.clear();
        this.turnContext.clear();
        this.metrics?.clear();
        this.requiredSkillByTurn.clear();
        this.programState.clear();
    }
    buildTurnReminder(input) {
        const inAppBrowser = this.turnContext.read(input.sessionId, input.turnId);
        const browserOperationIntentDetected = hasExplicitInAppBrowserOperationIntent(input.userPrompt);
        if (this.options.activationMode === 'desktop-plugin' &&
            (input.surface ?? 'interactive') !== 'interactive') {
            return {
                content: '',
                diagnostic: {
                    browserControlDisabled: true,
                    browserOperationIntentDetected,
                    browserDisabledGuidanceInjected: false,
                    browserSurfaceVisible: inAppBrowser?.visible === true,
                    browserSurfaceSelected: inAppBrowser?.selectedTab === true,
                    browserControlAuthorized: false,
                },
            };
        }
        const controlAuthorized = this.isAvailableForCapabilities(input.desktopCapabilities, input.allowedExtensionSkillNames, input.surface);
        const browserControlDisabled = !controlAuthorized;
        const browserDisabledGuidanceInjected = browserControlDisabled && browserOperationIntentDetected;
        const surfaceVisible = inAppBrowser?.visible === true;
        // Tabs are worth reporting even while the panel is closed: the Agent may reuse one.
        const hasTabs = (inAppBrowser?.tabs?.length ?? 0) > 0;
        const disabledGuidance = resolveDisabledGuidance(this.options.activationMode, browserDisabledGuidanceInjected, this.options.readConfig().browserUseToolingEnabled);
        const content = [
            inAppBrowser && (surfaceVisible || hasTabs)
                ? buildInAppBrowserContext({ ...inAppBrowser, controlAuthorized })
                : '',
            disabledGuidance,
        ]
            .filter(Boolean)
            .join('\n\n');
        return {
            content,
            diagnostic: {
                browserControlDisabled,
                browserOperationIntentDetected,
                browserDisabledGuidanceInjected,
                browserSurfaceVisible: surfaceVisible,
                browserSurfaceSelected: inAppBrowser?.selectedTab === true,
                browserControlAuthorized: controlAuthorized,
            },
        };
    }
    resolveRequiredSkill(capabilities, allowedExtensionSkillNames, surface = 'interactive') {
        if (!this.isProviderAvailable())
            return undefined;
        if (this.options.activationMode === 'explicit-config') {
            return this.readBuiltinSkill();
        }
        return resolveDesktopRequiredSkill(capabilities, allowedExtensionSkillNames, surface);
    }
    /** Select the skill variant that matches this turn's Browser tools. */
    turnSkill(skill, wantPrograms, short) {
        if (!skill)
            return { skill, programs: wantPrograms };
        const programVariant = wantPrograms &&
            this.toolExposure() !== 'full' &&
            this.options.adapter?.getCapabilities?.().programOps === true;
        if (this.options.activationMode === 'explicit-config') {
            const programSkill = programVariant ? this.readBuiltinSkill(true, short) : undefined;
            if (programSkill)
                return { skill: programSkill, programs: true };
            return {
                skill: this.readBuiltinSkill(false, short),
                programs: wantPrograms && !programVariant,
            };
        }
        if (skill.official) {
            return this.officialPluginTurnSkill(skill, wantPrograms, programVariant, short);
        }
        return { skill, programs: false };
    }
    /**
     * The OFFICIAL Browser Use Plugin resolves its Skill from the built-in asset
     * variants (ordinary, short, program) with `mcp_browser` mapped in place of
     * `browser`. Missing built-in assets fail closed without falling back to the
     * plugin package's Skill file.
     */
    officialPluginTurnSkill(skill, wantPrograms, programVariant, short) {
        const programAsset = programVariant ? this.readBuiltinAsset(true, short) : undefined;
        const selected = programAsset ?? this.readBuiltinAsset(false, short);
        if (!selected)
            return { skill: undefined, programs: false };
        return {
            skill: {
                ...skill,
                content: withBrowserToolName(selected.content, 'mcp_browser'),
                location: selected.location,
            },
            programs: programAsset ? true : wantPrograms && !programVariant,
        };
    }
    /**
     * The builtin Skill for explicit CLI/TUI mode.
     */
    readBuiltinSkill(programs = false, short = false) {
        if (this.options.activationMode !== 'explicit-config' ||
            !this.isProviderAvailable() ||
            !this.isExplicitlyEnabled()) {
            return undefined;
        }
        return this.readBuiltinAsset(programs, short);
    }
    /**
     * Reads the built-in Browser Skill asset or one of its variants. A variant
     * (program, short) whose assets do not fit falls back to the next plainer
     * one; only a missing or invalid SKILL.md withdraws Browser.
     */
    readBuiltinAsset(programs = false, short = false) {
        if (this.builtinSkillFailed)
            return undefined;
        if (programs) {
            return this.skillVariant(`program${short ? '-short' : ''}`, () => readBrowserUseProgramSkillAsset(short));
        }
        if (short) {
            return this.skillVariant('short', readBrowserUseShortSkillAsset) ?? this.readBuiltinAsset();
        }
        try {
            return readBrowserUseBuiltinSkillAsset();
        }
        catch (error) {
            // Assets belong to the installation. Keep this capability unavailable until
            // Runtime restarts, without repeating a broken read on every ordinary turn.
            this.builtinSkillFailed = true;
            this.requiredSkillByTurn.clear();
            logger.warn({ err: error, programs, short }, 'browser.skill_asset_unavailable');
            return undefined;
        }
    }
    /**
     * One Skill variant, or undefined when its assets do not fit (a reference
     * reworded so a section is no longer found). Logged once and not retried
     * until Runtime restarts; Browser itself stays available.
     */
    skillVariant(variant, build) {
        if (this.failedSkillVariants.has(variant))
            return undefined;
        try {
            return build();
        }
        catch (error) {
            this.failedSkillVariants.add(variant);
            logger.warn({ err: error, variant }, 'browser.skill_variant_unavailable');
            return undefined;
        }
    }
    toolExposure() {
        return this.options.activationMode === 'desktop-plugin' ? 'compact' : this.options.toolExposure;
    }
    /** `browser.compactInspect` this Turn: the short texts go with the compact tool only. */
    usesShortTexts() {
        return this.options.readConfig().compactInspect === true && this.toolExposure() !== 'full';
    }
    isAvailableForCapabilities(capabilities, allowedExtensionSkillNames, surface) {
        return (this.resolveRequiredSkill(capabilities, allowedExtensionSkillNames, surface) !== undefined);
    }
    isProviderAvailable() {
        if (this.builtinSkillFailed)
            return false;
        const adapter = this.options.adapter;
        if (!adapter)
            return false;
        const provider = adapter.getCapabilities?.().provider?.trim();
        return provider && provider !== 'electron-file-panel'
            ? true
            : this.options.readConfig().filePanelBrowserEnabled === true;
    }
    isExplicitlyEnabled() {
        if (this.builtinSkillFailed)
            return false;
        const config = this.options.readConfig();
        return isBrowserUseToolingAvailable(config.filePanelBrowserEnabled, config.browserUseToolingEnabled, this.options.adapter?.getCapabilities?.().provider);
    }
}
function resolveDisabledGuidance(mode, shouldInject, browserUseToolingEnabled) {
    if (!shouldInject)
        return '';
    // Only the config switch is fixable by the user; a missing provider is not.
    if (mode === 'explicit-config' && browserUseToolingEnabled === false) {
        return BROWSER_CONTROL_CONFIG_DISABLED_GUIDANCE;
    }
    return BROWSER_UNAVAILABLE_GUIDANCE;
}
function resolveDesktopRequiredSkill(capabilities, allowedExtensionSkillNames, surface) {
    if (!capabilities || surface !== 'interactive')
        return undefined;
    const binding = findBrowserUseBinding(capabilities.hostBindings ?? [], surface);
    if (!binding)
        return undefined;
    const name = binding.requiredSkillRuntimeNames[0];
    if (!name)
        return undefined;
    if (!isExtensionSkillSelected(allowedExtensionSkillNames, binding.pluginName, name)) {
        return undefined;
    }
    const skill = capabilities.skills.find((candidate) => candidate.name === name);
    if (!skill)
        return undefined;
    const official = isOfficialBrowserUseHostBinding(binding.pluginName, binding.hostCapability) &&
        capabilities.plugins?.some((plugin) => normalizedName(plugin.name) === normalizedName(binding.pluginName) &&
            plugin.source === 'official') === true;
    return {
        name: skill.name,
        content: skill.content,
        location: skill.location,
        sourceKind: skill.sourceKind,
        official,
    };
}
function findBrowserUseBinding(bindings, surface) {
    const matches = bindings.filter((binding) => isBrowserUseBinding(binding, surface));
    return matches.length === 1 ? matches[0] : undefined;
}
function isBrowserUseBinding(binding, surface) {
    return (binding.hostCapability.id === 'browser.use' &&
        binding.hostCapability.version === 1 &&
        binding.requiredSkillRuntimeNames.length === 1 &&
        binding.allowedSurfaces.some((allowedSurface) => allowedSurface === surface));
}
function bindTurnSkillReceipt(store, skill) {
    return {
        requiredSkillName: skill.name,
        hasLoaded: (sessionId) => store.hasLoaded(sessionId, skill.content),
        markLoaded: (sessionId, content) => store.markLoaded(sessionId, content),
        clearSession: (sessionId) => store.clearSession(sessionId),
    };
}
function wrapBrowserSkillTool(tool, input) {
    return {
        ...tool,
        impl: {
            async execute(ctx, rawInput, signal, onUpdate) {
                const requested = readSkillName(rawInput);
                const requiredSkill = input.requiredSkill;
                const otherCopy = otherBrowserSkillCopy(requested, requiredSkill?.name);
                if (otherCopy)
                    return otherCopy;
                if (input.mode === 'desktop-plugin' && requested === CONTROL_IN_APP_BROWSER_SKILL_NAME) {
                    return missingSkillResult(requested);
                }
                if (requiredSkill &&
                    requested === requiredSkill.name &&
                    isReadableBoundSkill(requiredSkill)) {
                    if (signal?.aborted)
                        throw new Error('Operation aborted');
                    const loadedSkills = ctx.loadedSkills;
                    loadedSkills?.add(requested);
                    input.receipts.markLoaded(ctx.sessionId, requiredSkill.content);
                    return boundSkillResult(requiredSkill);
                }
                if (input.mode === 'explicit-config' && requested === CONTROL_IN_APP_BROWSER_SKILL_NAME) {
                    return missingSkillResult(requested);
                }
                return tool.impl.execute(ctx, rawInput, signal, onUpdate);
            },
        },
    };
}
/**
 * Another copy of the Browser Skill: the native asset where the Plugin binds
 * Browser, or a Plugin copy (`<plugin>:control-in-app-browser`) where the
 * native Browser runs (one evaluation run: 4 tasks per arm loaded the Plugin copy
 * and then hit SKILL_REQUIRED). The bodies differ (the Plugin copy drives
 * `mcp_browser`), so the result names the copy this turn's Browser needs
 * instead of loading the other one.
 */
function otherBrowserSkillCopy(requested, requiredSkillName) {
    if (!requested || !requiredSkillName || requested === requiredSkillName)
        return undefined;
    const isCopy = requested === CONTROL_IN_APP_BROWSER_SKILL_NAME ||
        requested.endsWith(`:${CONTROL_IN_APP_BROWSER_SKILL_NAME}`);
    return isCopy ? otherBrowserSkillCopyResult(requested, requiredSkillName) : undefined;
}
function otherBrowserSkillCopyResult(requested, requiredSkillName) {
    const text = `Not loaded: \`${requested}\` is another copy of the Browser Skill, written for a different Browser tool, and does not unlock the Browser of this session. Load \`${requiredSkillName}\` with the skill tool instead, as the only tool call of that step.`;
    return {
        tool_name: 'skill',
        text,
        content: [{ type: 'text', text }],
        details: {
            kind: 'skill',
            skill: requested,
            found: false,
            readable: false,
            owner: 'browser-use-v2',
            requiredSkill: requiredSkillName,
        },
    };
}
function isReadableBoundSkill(skill) {
    return (typeof skill.content === 'string' &&
        typeof skill.location === 'string' &&
        typeof skill.sourceKind === 'string');
}
function boundSkillResult(skill) {
    const header = [`# Skill: ${skill.name}`, `Location: ${skill.location}`];
    const text = `${header.join('\n')}\n\n${skill.content}`;
    return {
        tool_name: 'skill',
        text,
        content: [{ type: 'text', text }],
        details: {
            kind: 'skill',
            skill: skill.name,
            found: true,
            readable: true,
            owner: 'browser-use-v2',
            source: skill.sourceKind,
            location: skill.location,
        },
    };
}
function missingSkillResult(name) {
    const text = `Local skill not found: ${name}`;
    return {
        tool_name: 'skill',
        text,
        content: [{ type: 'text', text }],
        details: { kind: 'skill', skill: name, found: false, readable: false, owner: 'desktop' },
    };
}
function insertBrowserTools(baseTools, browserTools) {
    const names = new Set(baseTools.map((tool) => tool.def.name));
    for (const tool of browserTools) {
        if (names.has(tool.def.name)) {
            throw new Error(`Browser Use tool conflicts with an existing tool: ${tool.def.name}`);
        }
        names.add(tool.def.name);
    }
    const insertion = baseTools.reduce((index, tool, current) => tool.def.name === 'web_fetch' || tool.def.name === 'web_search' ? current + 1 : index, 0);
    return [...baseTools.slice(0, insertion), ...browserTools, ...baseTools.slice(insertion)];
}
function bindRequiredSkillDescription(tool, requiredSkillName) {
    if (requiredSkillName === CONTROL_IN_APP_BROWSER_SKILL_NAME)
        return tool;
    return {
        ...tool,
        def: {
            ...tool.def,
            description: tool.def.description.replaceAll(`\`${CONTROL_IN_APP_BROWSER_SKILL_NAME}\``, `\`${requiredSkillName}\``),
        },
    };
}
function readSkillName(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return undefined;
    const name = Reflect.get(value, 'name');
    return typeof name === 'string' ? name.trim() : undefined;
}
function turnKey(sessionId, turnId) {
    return `${sessionId}\0${turnId}`;
}
function isExtensionSkillSelected(selected, pluginName, skillName) {
    if (selected === undefined)
        return true;
    const name = normalizedName(skillName);
    const qualified = `${normalizedName(pluginName)}:${name}`;
    return selected.some((candidate) => {
        const normalized = normalizedName(candidate);
        return normalized === name || normalized === qualified;
    });
}
function normalizedName(value) {
    return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}
function createEphemeralBrowserAdapter(delegate) {
    const getCapabilities = delegate.getCapabilities?.bind(delegate);
    return {
        ...(getCapabilities ? { getCapabilities } : {}),
        // run_script's program_start/program_end reach the provider here, marked like its ops.
        notifyLifecycle: (event) => delegate.notifyLifecycle?.({ ...event, ephemeral: true }),
        execute: (ctx, action, input, signal) => delegate.execute({ ...ctx, browserEphemeral: true }, action, input, signal),
    };
}
function browserHandoffTarget(request) {
    const { sessionId, runId: turnId, toolCallId } = request.requester ?? {};
    if (!sessionId || !turnId || !toolCallId || !request.id || !isBrowserHandoffQuestion(request))
        return undefined;
    return { context: { sessionId, turnId, toolCallId }, requestId: request.id };
}
function isBrowserHandoffQuestion(request) {
    return ((request.mode ?? 'questionnaire') === 'questionnaire' &&
        hasBrowserHandoffConfirmation(request.steps));
}
function createLiveBrowserUseAdapter(delegate, isAvailable, bunnyHandoff = false) {
    const getCapabilities = delegate.getCapabilities?.bind(delegate);
    return {
        ...(getCapabilities ? { getCapabilities } : {}),
        // Lifecycle is not gated: a program_end must reach the provider even after revocation.
        notifyLifecycle: (event) => delegate.notifyLifecycle?.(event),
        async execute(ctx, action, input, signal) {
            if (!isAvailable()) {
                throw new Error('BROWSER_CONTROL_DISABLED: Browser control permission was disabled during this turn.');
            }
            return delegate.execute(bunnyHandoff && action === 'release_tab' ? { ...ctx, bunnyBrowserHandoff: true } : ctx, action, input, signal);
        },
    };
}
//# sourceMappingURL=browser-use.service.js.map