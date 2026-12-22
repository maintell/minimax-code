import { buildCanvasPluginTools, buildLocalToolRegistry, DesktopSpaceDriveBackend, LocalTodoWriteToolDef, } from '@mavis/agent-tools/desktop';
import { CANVAS_PLUGIN_NAME, isCanvasHostCapability } from '@mavis/shared/plugin-mention';
import { MatrixWebSearchToolDef } from '@mavis/agent-tools';
import { SkillSourceType } from '@mavis/thrift-gen/generated/desktop-service/types';
import { getConfig, isBunnyVerdictGateEnabledInConfig, isGenUiEnabledInConfig, resolveAgentCapabilities, } from '@mavis/config';
import { logger } from '../../../infra/logging/logger.js';
import { executeLocalMemoryTool } from '../../memory-system/index.js';
import { buildLocalHostTrashRuntime, findProtectedDestinationDenial, } from '../../permission/index.js';
import { resolveAgentBashEnvPolicy } from '../../../infra/process/ensure-rm-shim.js';
import { isBrowserUseHostCapability, isCoordinatorAgent, } from '@mavis/shared/agent-coordination';
import { emitLocalTodoUpdatedEvent } from '../file-changes/todo-event.js';
import { initializeWebFetch } from '../../web-fetch/index.js';
import { createManagedLocalWebSearchClient } from '../../web-search/index.js';
import { LocalWebsiteDeployClient, LocalWebsiteManagementClient } from '../../website/index.js';
import { genUiWidgetStoreFor } from '../../gen-ui/index.js';
import { createLocalUserQuestionHost } from '../../questionnaire/index.js';
import { DESKTOP_TOOL_CATALOG_RULES } from './desktop-catalog-rules.js';
import { LocalMatrixClient } from '../../matrix/index.js';
import { withLocalMemoryPolicyGuidance } from './local-memory-policy-guidance.js';
import { filterDisabledBuiltinSkillTools, filterLocalBuiltinCapabilityTools, } from './local-native-tool-filter.js';
/**
 * config.yaml `bunny.verdictGate` for the assignment tool annotations. Those annotations are fixed
 * when the tools are built, so the switch is read here; but only when the assignment tools exist at
 * all, so a Turn without them never reads config at build time and keeps every other setting live.
 *
 * Off by default: {@link isBunnyVerdictGateEnabledInConfig} stays off unless config.yaml sets
 * `bunny.verdictGate: true`, so Bunny verifies via sub-agents without opening review assignments.
 */
function readBunnyVerdictGate(input) {
    if (!input.mavisSessionAdapter)
        return false;
    return isBunnyVerdictGateEnabledInConfig((input.configGetter ?? getConfig)());
}
/** @internal Exported only for focused tests. */
export function buildLocalNativeRuntimeTools(input) {
    const capabilities = input.builtinCapabilities ?? resolveAgentCapabilities();
    const webFetchAdapter = input.webFetchAdapter ?? initializeWebFetch({ fetchImpl: input.fetchImpl });
    const webSearchAdapter = input.webSearchEnabled === true
        ? (input.webSearchAdapter ?? createManagedLocalWebSearchClient(input))
        : undefined;
    const nativeTools = [
        ...buildLocalToolRegistry({
            workspaceRoot: input.workspaceRoot,
            // grep / glob prune the profile's private directory from any search root
            // that contains it, so a home-directory workspace stays searchable
            // without exposing runtime state.
            dataDir: input.dataDir,
            ...writeGuardCheckDeps(input.metricsClient),
            skillReader: createLocalNativeSkillReader(input),
            todoEventSink: {
                emitTodoUpdated: (ctx, todos, signal) => emitLocalTodoUpdatedEvent({
                    ctx,
                    todos,
                    signal,
                    emitBusEvent: input.emitBusEvent,
                }),
            },
            bashAdapter: input.bashAdapter,
            sandboxOperationsFactory: input.sandboxOperationsFactory,
            hostTrashRuntime: buildLocalHostTrashRuntime(input),
            bashEnvPolicy: (plan) => resolveAgentBashEnvPolicy(input.dataDir, process.platform, plan?.nativeDelete ??
                (input.configGetter ?? getConfig)().permission?.nativeDelete === true, input.accountHoldBashShimDir),
            webFetchAdapter,
            webSearchAdapter,
            taskAdapter: input.taskAdapter,
            taskAppendAdapter: input.taskAppendAdapter,
            taskControlAdapter: input.taskControlAdapter,
            memoryAdapter: buildMemoryAdapter(input),
            mavisAgentAdapter: input.mavisAgentAdapter,
            mavisCronAdapter: input.mavisCronAdapter,
            mavisMcpAdapter: input.mavisMcpAdapter,
            mavisSessionAdapter: input.mavisSessionAdapter,
            sidebarToolsAdapter: input.sidebarToolsAdapter,
            sidebarManageAdapter: input.sidebarManageAdapter,
            sessionManageAdapter: input.sessionManageAdapter,
            appManageAdapter: input.appManageAdapter,
            uiRequestAdapter: input.uiRequestAdapter,
            bunnyVerdictGate: readBunnyVerdictGate(input),
            ...(input.taskFileAdapter ? { taskFileAdapter: input.taskFileAdapter } : {}),
            ...(input.bunnySshAssignmentEnabled ? { bunnySshAssignmentEnabled: true } : {}),
            workspaceSemanticSearchAdapter: input.workspaceSemanticSearchAdapter,
            ...(input.imNotifyAdapter ? { imNotifyAdapter: input.imNotifyAdapter } : {}),
            websiteDeployAdapter: createLocalWebsiteDeployAdapter(input),
            websiteManagementAdapter: createLocalWebsiteManagementAdapter(input),
            ...(isGenUiAvailable(input) ? { genUiAvailable: true } : {}),
            space: createLocalSpaceSources(input),
            codeReviewAdapter: input.codeReviewAdapter,
        }).values(),
    ];
    const capabilityFiltered = filterLocalBuiltinCapabilityTools(nativeTools.map((tool) => withLocalMemoryPolicyGuidance(tool, {
        readEnabled: input.memoryReadEnabled !== false,
        writeEnabled: input.memoryWriteEnabled !== false,
    })), capabilities);
    return filterDisabledBuiltinSkillTools(capabilityFiltered, {
        disabledBuiltinSkillNames: input.disabledBuiltinSkillNames,
        coordinator: isCoordinatorAgent(input.coordination),
    });
}
/**
 * 新版 GenUI 只给桌面应用自己的非协调者 Runtime：有桌面窗口（uiRequestAdapter 只在 Electron owner 存在）、
 * 非协调者主对话（Bunny 走 send_to_user 通道且只做任务派发），且功能开关打开。
 * SSH 远端、TUI / CLI 没有窗口，模型看不到这个工具。
 */
function isGenUiAvailable(input) {
    if (input.uiRequestAdapter === undefined)
        return false;
    if (isCoordinatorAgent(input.coordination))
        return false;
    return isGenUiEnabledInConfig((input.configGetter ?? getConfig)());
}
/**
 * The website management gateway behind website_read / domain / traffic /
 * lifecycle. One client per Turn, like the deploy adapter.
 */
function createLocalWebsiteManagementAdapter(input) {
    const client = new LocalWebsiteManagementClient({
        ...(input.authContext ? { authContext: input.authContext } : {}),
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        ...(input.accountHoldReporter ? { accountHoldReporter: input.accountHoldReporter } : {}),
        routingContextGetter: input.routingContextGetter,
    });
    return {
        listWebsites: (offset, limit, signal) => client.listWebsites(offset, limit, { sortBy: 'updated_at', sortOrder: 'desc' }, signal),
        getState: (nodeId, signal) => client.getState(nodeId, signal),
        getTraffic: (nodeId, days, query, signal) => client.getTraffic(nodeId, days, query, signal),
        checkAlias: (nodeId, alias, signal) => client.checkAlias(nodeId, alias, signal),
        setAlias: (nodeId, alias, signal) => client.setAlias(nodeId, alias, signal),
        unbindAlias: (nodeId, alias, signal) => client.unbindAlias(nodeId, alias, signal),
        unpublish: (nodeId, signal) => client.unpublish(nodeId, signal),
        republish: (nodeId, signal) => client.republish(nodeId, signal),
        cancel: (nodeId, signal) => client.cancel(nodeId, signal),
    };
}
/**
 * The deploy client lives for the whole Turn; a deploy late in a long Turn must
 * use the host's current token, not the one captured when tools were built.
 */
function createLocalWebsiteDeployAdapter(input) {
    const client = createLocalWebsiteDeployClient(input);
    if (!input.dataDir || !isGenUiAvailable(input))
        return client;
    // 卡片菜单“发布为网站”发起的一轮：部署成功后把站点写进那个 widget 的发布记录（方案第 14 节）。
    const store = genUiWidgetStoreFor(input.dataDir);
    return {
        deploy: async (args, signal) => {
            const result = await client.deploy(args, signal);
            if (result.cdn_url && result.node_id) {
                const turnId = args.turnId || input.turnId;
                try {
                    await store.recordDeployment(args.sessionId, {
                        nodeId: result.node_id,
                        url: result.cdn_url,
                        ...(turnId ? { turnId } : {}),
                    });
                }
                catch {
                    // 发布记录只影响下次的“更新原站点”提示，写失败不影响这次部署结果。
                }
            }
            return result;
        },
    };
}
function createLocalWebsiteDeployClient(input) {
    return new LocalWebsiteDeployClient({
        ...(input.authContext ? { authContext: input.authContext } : {}),
        ...(input.authContextGetter ? { authContextGetter: input.authContextGetter } : {}),
        ...(input.authContextInvalidator
            ? { authContextInvalidator: input.authContextInvalidator }
            : {}),
        ...(input.dataDir ? { dataDir: input.dataDir } : {}),
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        ...(input.accountHoldReporter ? { accountHoldReporter: input.accountHoldReporter } : {}),
        routingContextGetter: input.routingContextGetter,
    });
}
/** Drive-backed `space_*` tool sources for this Turn. */
function createLocalSpaceSources(input) {
    const dataDir = input.dataDir?.trim();
    return {
        backend: new DesktopSpaceDriveBackend(new LocalMatrixClient({
            ...(input.authContext ? { authContext: input.authContext } : {}),
            ...(input.authContextGetter ? { authContextGetter: input.authContextGetter } : {}),
            ...(input.authContextInvalidator
                ? { authContextInvalidator: input.authContextInvalidator }
                : {}),
            ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
            ...(input.accountHoldReporter ? { accountHoldReporter: input.accountHoldReporter } : {}),
            routingContextGetter: input.routingContextGetter,
        })),
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        ...(dataDir
            ? {
                assertLocalWriteAllowed: (destination) => {
                    const denial = findProtectedDestinationDenial(dataDir, destination);
                    if (denial)
                        throw new Error(denial);
                },
            }
            : {}),
    };
}
/**
 * `write_guard_check_total{result}`: how often the desktop write tool's
 * overwrite check ran and what it decided, so a rising `not_read` /
 * `stale_read` share is visible without reading logs. Counts and one enum
 * only — never a path, a file name or a session id. The tool itself already
 * swallows a throwing observer, so this only maps the outcome to the metric.
 */
function writeGuardCheckDeps(metricsClient) {
    if (!metricsClient)
        return {};
    return {
        writeGuardCheckObserver: (result) => {
            try {
                metricsClient.counter('write_guard_check_total', 1, { result });
            }
            catch {
                // Observation must not change what the write does.
            }
        },
    };
}
/**
 * The Plugin Skills the `skill` tool may read. A trusted coordinator that blocks operator tools
 * owns no Browser tool of its own, so the Browser Use Skill that only describes them is withheld
 * here as well as from the catalog; its tasks read it as before.
 */
function operatorReadableDesktopSkills(input) {
    const skills = input.desktopCapabilities?.skills;
    if (!skills || input.coordination?.blockOperatorTools !== true)
        return skills;
    const blocked = new Set((input.desktopCapabilities?.hostBindings ?? [])
        .filter((binding) => isBrowserUseHostCapability(binding.hostCapability))
        .map((binding) => normalizedPluginName(binding.pluginName)));
    if (blocked.size === 0)
        return skills;
    return skills.filter((skill) => !blocked.has(normalizedPluginName(skill.pluginName)));
}
function normalizedPluginName(name) {
    return name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}
/**
 * The `skill` tool's reader. The Agent's `skills` preload uses the same
 * reader, so a preloaded Skill is exactly one the tool can read: standalone,
 * Plugin (`<plugin>:<skill>`) and capability-owned Skills behind their gates.
 * Agent selectors do not limit it; only the Builtin Skill policy and gates do.
 */
function createLocalNativeSkillReader(input) {
    const capabilities = input.builtinCapabilities ?? resolveAgentCapabilities();
    return {
        readSkill: (name, agentName) => requireSkillRuntime(input.skillRuntime).readNativeSkill({
            name,
            policy: capabilities,
            gates: {
                computerUseActive: input.computerUseActive === true,
                miniappAvailable: input.miniappAvailable === true,
                pluginRecommendationAvailable: input.pluginRecommendationAvailable === true,
                ...namespacedToolGates(namespacedToolAvailability(input)),
                // A coordinator owns no tool of most namespaces (the registry's
                // coordinator allowlist), so their Skills are not offered and
                // `skill({ name: 'agent-manage' })` finds nothing.
                ...(isCoordinatorAgent(input.coordination) ? { coordinator: true } : {}),
                disabledSkillNames: input.disabledBuiltinSkillNames,
                resumeCodexAvailable: input.resumeCodexAvailable === true,
            },
            scope: {
                agentName: agentName ?? input.agentName,
                ...(input.excludeAgentResources ? { excludeAgentResources: true } : {}),
                ...(input.expectedAgentInstanceId
                    ? { expectedAgentInstanceId: input.expectedAgentInstanceId }
                    : {}),
                ...(input.skipAgentResolution ? { skipAgentResolution: true } : {}),
                workspaceDir: input.workspaceRoot,
            },
            desktopSkills: operatorReadableDesktopSkills(input),
        }),
    };
}
/**
 * Returns still-unmigrated product-domain tool sources before the v2
 * AgentRuntime applies model gates, MCP disclosure and final catalog ordering.
 */
export async function buildLocalTurnToolSources(input) {
    if (input.toolsDisabled) {
        return {
            nativeTools: [],
            mcpEntries: [],
            cuRuntimeAvailable: false,
            catalog: DESKTOP_TOOL_CATALOG_RULES,
        };
    }
    const cuRuntimeAvailable = false;
    const builtinCapabilities = input.builtinCapabilities ?? resolveAgentCapabilities();
    const disabledBuiltinSkillNames = await resolveTurnDisabledBuiltinSkillNames(input);
    const effectiveInput = disabledBuiltinSkillNames
        ? { ...input, disabledBuiltinSkillNames }
        : input;
    const nativeInput = nativeToolsInput(effectiveInput, builtinCapabilities);
    const nativeTools = buildTurnNativeTools(effectiveInput, nativeInput);
    const mcpEntries = await buildTurnMcpEntries(effectiveInput, builtinCapabilities);
    const questions = createLocalUserQuestionHost(effectiveInput.questionnaireContext);
    const skillReader = createLocalNativeSkillReader(nativeInput);
    return {
        nativeTools: nativeTools,
        mcpEntries,
        cuRuntimeAvailable,
        catalog: DESKTOP_TOOL_CATALOG_RULES,
        ...(questions ? { questions } : {}),
        readSkill: (name) => skillReader.readSkill(name, undefined),
        ...(disabledBuiltinSkillNames ? { disabledBuiltinSkillNames } : {}),
    };
}
/**
 * Bounds one Turn's registry walk. `listSkills` pages by cursor, so a registry
 * that always reports `hasMore` would otherwise keep tool assembly reading
 * forever; the disabled set is a settings list, far below this many pages.
 */
const MAX_DISABLED_SKILL_PAGES = 20;
/**
 * Merges caller-supplied `disabledBuiltinSkillNames` with builtin Skills the
 * user disabled in Desktop settings (`SkillEnabledState`), so the tool filters,
 * the deferred-tool catalog and `tool_search` see the same disabled set as
 * `<available_skills>` and the `skill` tool.
 */
async function resolveTurnDisabledBuiltinSkillNames(input) {
    const explicit = input.disabledBuiltinSkillNames ?? [];
    const disabledFromRegistry = await readDisabledBuiltinSkillsFromRegistry(input);
    const merged = [...new Set([...explicit, ...disabledFromRegistry])];
    return merged.length > 0 ? merged : undefined;
}
async function readDisabledBuiltinSkillsFromRegistry(input) {
    const listSkills = input.skillRuntime?.registry?.listSkills;
    if (typeof listSkills !== 'function')
        return [];
    try {
        return await collectDisabledSkillPages(listSkills, builtinSkillListScope(input));
    }
    catch (error) {
        // Partial test doubles without a full registry fall back to explicit input.
        logger.warn({
            event: 'read_disabled_builtin_skills_failed',
            error: error instanceof Error ? error.message : String(error),
        }, 'Reading disabled builtin skills from the registry failed; using explicit input only');
        return [];
    }
}
function builtinSkillListScope(input) {
    return {
        // `SkillSourceType.MINIMAX_OFFICIAL`: entries whose winning rootKind is `builtin`.
        sourceType: SkillSourceType.MINIMAX_OFFICIAL,
        limit: 200,
        agentName: input.agentName,
        ...(input.excludeAgentResources ? { excludeAgentResources: true } : {}),
        ...(input.expectedAgentInstanceId
            ? { expectedAgentInstanceId: input.expectedAgentInstanceId }
            : {}),
        workspaceDir: input.workspaceRoot,
    };
}
async function collectDisabledSkillPages(listSkills, scope) {
    const disabled = [];
    let cursor;
    let pages = 0;
    do {
        const page = await listSkills(cursor ? { ...scope, cursor } : scope);
        if (!Array.isArray(page?.skills))
            break;
        disabled.push(...disabledNamesFromPage(page.skills));
        cursor = page.hasMore ? page.nextCursor : undefined;
        pages += 1;
        if (cursor && pages >= MAX_DISABLED_SKILL_PAGES) {
            logger.warn({ event: 'read_disabled_builtin_skills_page_limit', max_pages: MAX_DISABLED_SKILL_PAGES }, 'Stopped reading disabled builtin skills at the page limit');
            break;
        }
    } while (cursor);
    return disabled;
}
function disabledNamesFromPage(skills) {
    return skills.flatMap((skill) => skill.enabled === false && typeof skill.name === 'string' && skill.name.trim()
        ? [skill.name.trim()]
        : []);
}
function buildTurnNativeTools(input, nativeInput) {
    const nativeTools = buildLocalNativeRuntimeTools(nativeInput);
    const gatedNativeTools = input.enableTodoWriteTool === false
        ? nativeTools.filter((tool) => tool.def.name !== LocalTodoWriteToolDef.name)
        : nativeTools;
    const canvas = new Set(input.desktopCapabilities?.hostBindings
        ?.filter(({ pluginName, hostCapability }) => pluginName === CANVAS_PLUGIN_NAME &&
        hostCapability.version === 1 &&
        isCanvasHostCapability(hostCapability.id))
        .map(({ hostCapability }) => hostCapability.id));
    return canvas.size && input.uiRequestAdapter
        ? [
            ...gatedNativeTools,
            ...buildCanvasPluginTools(input.uiRequestAdapter, canvas, input.workspaceRoot, input.desktopCapabilities?.canvasDocumentOnly),
        ]
        : gatedNativeTools;
}
/** Optional native ports forwarded only when the owner supplied them. */
function optionalNativePorts(input) {
    return {
        ...(input.taskFileAdapter ? { taskFileAdapter: input.taskFileAdapter } : {}),
        ...(input.bunnySshAssignmentEnabled ? { bunnySshAssignmentEnabled: true } : {}),
        ...(input.imNotifyAdapter ? { imNotifyAdapter: input.imNotifyAdapter } : {}),
        ...(input.accountHoldBashShimDir
            ? { accountHoldBashShimDir: input.accountHoldBashShimDir }
            : {}),
        ...(input.accountHoldReporter ? { accountHoldReporter: input.accountHoldReporter } : {}),
    };
}
function nativeToolsInput(input, builtinCapabilities) {
    const enableTaskControlTools = input.enableTaskControlTools ?? !!input.taskControlAdapter;
    // `task` and `task_append` are the same delegation entry point: a surface
    // that may not start a task may not continue one either.
    const delegationEntryPointsEnabled = input.enableTaskTool !== false && builtinCapabilities.features.delegation;
    return {
        skillRuntime: input.skillRuntime,
        ...optionalNativePorts(input),
        dataDir: input.dataDir,
        configGetter: input.configGetter,
        workspaceRoot: input.workspaceRoot,
        agentName: input.agentName,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        ...nativeAgentScope(input),
        eventWriter: input.eventWriter,
        bashAdapter: input.bashAdapter,
        sandboxOperationsFactory: input.sandboxOperationsFactory,
        authContext: input.authContext,
        authContextGetter: input.authContextGetter,
        authContextInvalidator: input.authContextInvalidator,
        routingContextGetter: input.routingContextGetter,
        fetchImpl: input.fetchImpl,
        matrixLogger: input.matrixLogger,
        webFetchAdapter: input.webFetchAdapter,
        webSearchEnabled: input.nativeWebSearchEnabled === true,
        taskAdapter: delegationEntryPointsEnabled ? input.taskAdapter : undefined,
        taskAppendAdapter: delegationEntryPointsEnabled ? input.taskAppendAdapter : undefined,
        taskControlAdapter: enableTaskControlTools ? input.taskControlAdapter : undefined,
        memoryFacade: input.memoryFacade,
        mavisAgentAdapter: input.mavisAgentAdapter,
        mavisCronAdapter: input.mavisCronAdapter,
        mavisMcpAdapter: input.mcpService.createMavisAdapter(input.emitBusEvent),
        mavisSessionAdapter: input.mavisSessionAdapter,
        sidebarToolsAdapter: input.sidebarToolsAdapter,
        sidebarManageAdapter: input.sidebarManageAdapter,
        sessionManageAdapter: input.sessionManageAdapter,
        appManageAdapter: input.appManageAdapter,
        uiRequestAdapter: input.uiRequestAdapter,
        codeReviewAdapter: input.codeReviewAdapter,
        workspaceSemanticSearchAdapter: input.workspaceSemanticSearchAdapter,
        emitBusEvent: input.emitBusEvent,
        metrics: input.metrics,
        ...(input.metricsClient ? { metricsClient: input.metricsClient } : {}),
        computerUseActive: input.computerUseActive === true,
        ...nativeProductCapabilities(input),
        builtinCapabilities,
        memoryEnabled: input.memoryEnabled,
        memoryReadEnabled: input.memoryReadEnabled,
        memoryWriteEnabled: input.memoryWriteEnabled,
        memoryAgentScopeEnabled: input.memoryAgentScopeEnabled,
        memoryReadAgentNames: input.memoryReadAgentNames,
        disabledBuiltinSkillNames: input.disabledBuiltinSkillNames,
        resumeCodexAvailable: input.resumeCodexAvailable,
        ...(input.coordination ? { coordination: input.coordination } : {}),
    };
}
async function buildTurnMcpEntries(input, builtinCapabilities) {
    const allEntries = await input.mcpService.listToolEntriesForTurn({
        sessionId: input.sessionId,
        workspaceRoot: input.workspaceRoot,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        ...(input.authContext ? { authContext: input.authContext } : {}),
        routingContextGetter: input.routingContextGetter,
        emitBusEvent: input.emitBusEvent,
    });
    const selectedBuiltinMcpEntries = builtinCapabilities.builtinTools === undefined
        ? allEntries
        : allEntries.filter((entry) => entry.source !== 'builtin-matrix' ||
            entry.tool.def.name === MatrixWebSearchToolDef.name ||
            builtinCapabilities.builtinTools.includes(entry.tool.def.name));
    const selectedMcpEntries = builtinCapabilities.features.webSearch
        ? selectedBuiltinMcpEntries
        : selectedBuiltinMcpEntries.filter((entry) => !(entry.source === 'builtin-matrix' && entry.tool.def.name === MatrixWebSearchToolDef.name));
    return selectedMcpEntries;
}
/**
 * Whether this Turn registers the Cron tools. `buildLocalToolRegistry` builds
 * them only with both the mavis Agent adapter and the Cron adapter, and a
 * CLI-restricted Runtime gets no Cron adapter, so `cron-manage` follows this
 * rather than the mavis switch alone.
 */
function cronToolsAvailable(input) {
    return input.mavisAgentAdapter !== undefined && input.mavisCronAdapter !== undefined;
}
/** The `RuntimeSkillGates` fields `resolveFeatureAwareBuiltinSkillNames` reads. */
export function namespacedToolGates(availability) {
    return {
        desktopManageAvailable: availability.desktopToolsAvailable,
        cronToolsAvailable: availability.cronToolsAvailable,
        memoryToolsAvailable: availability.memoryToolsAvailable,
        websiteToolsAvailable: availability.websiteToolsAvailable,
        genUiToolsAvailable: availability.genUiToolsAvailable,
    };
}
/** This Turn's own adapters, read the same way `buildLocalToolRegistry` reads them. */
function namespacedToolAvailability(input) {
    return {
        desktopToolsAvailable: hasDesktopManageTools(input),
        cronToolsAvailable: cronToolsAvailable(input),
        memoryToolsAvailable: memoryToolsRegistered(input),
        // Both website adapters are built unconditionally below, so a Turn that
        // gets native tools at all has the website tools.
        websiteToolsAvailable: true,
        genUiToolsAvailable: isGenUiAvailable(input),
    };
}
/**
 * Whether the memory tools are registered for this Turn. `buildMemoryAdapter`
 * and the Skill gates read this one predicate so `memory-manage` is offered
 * exactly while its tools exist.
 */
export function memoryToolsRegistered(input) {
    return (input.memoryFacade !== undefined &&
        input.memoryEnabled !== false &&
        input.excludeAgentResources !== true &&
        input.memoryAgentScopeEnabled === true &&
        !(input.memoryReadEnabled === false && input.memoryWriteEnabled === false));
}
/**
 * Whether this surface has the desktop app behind it. The `sidebar.*`, `app`
 * and `panel` Agent tools plus their Skills need the desktop window or the
 * Electron main process, so one flag gates those groups and CLI / TUI never
 * see them. The mavis-backed groups do not read it.
 */
function hasDesktopManageTools(input) {
    return (input.sidebarToolsAdapter !== undefined ||
        input.sidebarManageAdapter !== undefined ||
        input.sessionManageAdapter !== undefined ||
        input.appManageAdapter !== undefined ||
        input.uiRequestAdapter !== undefined);
}
function nativeProductCapabilities(input) {
    return {
        ...(input.miniappAvailable === true ? { miniappAvailable: true } : {}),
        ...(input.pptPreviewAvailable === true ? { pptPreviewAvailable: true } : {}),
        ...(input.pluginRecommendationAvailable === true
            ? { pluginRecommendationAvailable: true }
            : {}),
        desktopCapabilities: input.desktopCapabilities,
    };
}
function nativeAgentScope(input) {
    return {
        ...(input.excludeAgentResources ? { excludeAgentResources: true } : {}),
        ...(input.expectedAgentInstanceId
            ? { expectedAgentInstanceId: input.expectedAgentInstanceId }
            : {}),
        ...(input.skipAgentResolution ? { skipAgentResolution: true } : {}),
    };
}
function buildMemoryAdapter(input) {
    const facade = input.memoryFacade;
    if (!facade || !memoryToolsRegistered(input))
        return undefined;
    return {
        execute: (ctx, toolInput) => executeLocalMemoryTool({
            facade,
            ctx,
            input: toolInput,
            emitBusEvent: input.emitBusEvent,
            metrics: input.metrics,
            readAgentNames: input.memoryReadAgentNames,
            access: {
                readEnabled: input.memoryReadEnabled !== false,
                writeEnabled: input.memoryWriteEnabled !== false,
                agentScopeEnabled: input.memoryAgentScopeEnabled,
            },
        }),
    };
}
function requireSkillRuntime(runtime) {
    if (!runtime)
        throw new Error('Skill runtime is not configured');
    return runtime;
}
//# sourceMappingURL=local-native-tools.js.map