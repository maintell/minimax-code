import path from 'node:path';
import { getRuntimeBuildEnv, getRuntimeRegion } from '@mavis/config';
import { initializeHostConnectorSystem } from '../host-connector-system/index.js';
import { ConnectorCloudClient } from './app/cloud-client.js';
import { PluginSystemCloudTransport } from './cloud-transport.js';
import { createMiniAppPluginMcpTools } from './mcp/miniapp-plugin-mcp-tools.js';
import { createPluginMcpAuthPort, PluginMcpCredentials } from './mcp/oauth.js';
import { createPluginMcpCallSource } from './mcp/plugin-mcp-call-source.js';
import { PluginMcpRuntime } from './mcp/runtime.js';
import { PluginSessionOverlays } from './mcp/session-overlays.js';
import { GithubPluginImporter } from './plugin/import/github-plugin-importer.js';
import { createPluginMarketplaceService } from './plugin/marketplace/marketplace-service.js';
import { PluginDesktopFacade } from './plugin/runtime/desktop-facade.js';
import { OfficialPluginAuthBarrier, resolveOfficialPluginAuthState, } from './plugin/runtime/official-operations.js';
import { OfficialPluginReconciler } from './plugin/runtime/official-reconciler.js';
import { PluginRegistryClient } from './plugin/runtime/registry-client.js';
import { SqlitePluginRepository } from './plugin/runtime/repository.js';
import { PluginSnapshotBuilder } from './plugin/runtime/snapshot-builder.js';
import { createPluginAppearanceSource } from './plugin/appearance/list.js';
import { PluginSystem } from './plugin-system.js';
import { normalizedPluginName } from './plugin-system-helpers.js';
/** Assembles Plugin/App state over public host ports and existing v2 MCP/Skill owners. */
export function initializePluginService(dependencies, turnCapabilities, onPluginDeactivated) {
    const metricTags = {
        incr: (name, tags) => dependencies.metrics.counter(name, 1, tags ?? {}),
        latency: (name, durationMs, tags) => dependencies.metrics.histogram(name, durationMs, tags ?? {}),
    };
    const deploymentGetter = () => `${getRuntimeRegion()}-${getRuntimeBuildEnv()}`;
    const officialAuthState = () => resolveOfficialPluginAuthState(dependencies.authContextGetter());
    const officialAuthBarrier = new OfficialPluginAuthBarrier({
        isReady: () => officialAuthState() === 'ready' && Boolean(deploymentGetter().trim()),
        isLoggedOut: () => officialAuthState() === 'logged_out',
        metrics: metricTags,
    });
    const mcpCredentials = dependencies.mcpOAuth
        ? new PluginMcpCredentials({
            service: dependencies.mcpOAuth,
            ...(dependencies.publishAuthRequired
                ? { publishAuthRequired: dependencies.publishAuthRequired }
                : {}),
            logger: dependencies.logger,
        })
        : undefined;
    // Bound by the runtime composition: it holds the plugin for the calling turn and tells a Mini
    // App's own sessions apart (it needs the session repository for that).
    let managedMiniAppToolCall;
    const createPluginMcpRuntime = () => new PluginMcpRuntime({
        names: dependencies.mcp.getRuntimeNameRegistry(),
        ...(mcpCredentials ? { auth: mcpCredentials } : {}),
        logger: {
            info: (message, fields) => dependencies.logger.info(fields ?? {}, message),
            warn: (message, fields) => dependencies.logger.warn(fields ?? {}, message),
            error: (message, fields) => dependencies.logger.error(fields ?? {}, message),
        },
        metrics: metricTags,
        onManagedMiniAppToolCall: (call) => managedMiniAppToolCall?.(call),
    });
    const pluginMcpRuntime = createPluginMcpRuntime();
    const repository = new SqlitePluginRepository(dependencies.database);
    const cloudTransport = new PluginSystemCloudTransport({
        baseUrl: resolvePluginCloudBaseUrl(),
        fetchImpl: dependencies.fetchImpl,
        authContextGetter: dependencies.authContextGetter,
        ...(dependencies.authContextInvalidator
            ? { authContextInvalidator: dependencies.authContextInvalidator }
            : {}),
        appVersion: dependencies.appVersion,
        previewSecret: process.env.PREVIEW_SECRET,
        lane: process.env.MAVIS_PLUGIN_CLOUD_LANE,
    });
    const registryClient = new PluginRegistryClient(cloudTransport);
    const githubImporter = new GithubPluginImporter({
        dataDir: dependencies.dataDir,
        fetchImpl: dependencies.fetchImpl,
    });
    const connectorClient = new ConnectorCloudClient(cloudTransport);
    const hostConnectorSystem = initializeHostConnectorSystem({
        client: connectorClient.asHostProcessClient(),
        credentialGetter: dependencies.authContextGetter,
        audit: {
            record: (event) => dependencies.logger.info({ ...event }, 'Host-process Connector audit'),
        },
        onAuditFailure: (error) => dependencies.logger.warn({ errorType: error instanceof Error ? error.name : typeof error }, 'Host-process Connector audit failed'),
    });
    const officialCacheRoot = path.join(dependencies.dataDir, 'v2', 'plugin-cache', 'official');
    const sessionOverlays = new PluginSessionOverlays({
        builder: new PluginSnapshotBuilder(dependencies.mcp.getRuntimeNameRegistry()),
        createRuntime: createPluginMcpRuntime,
        currentBase: () => system.currentSnapshot,
    });
    const system = new PluginSystem({
        onPluginDeactivated,
        onLocalPluginRemoved: dependencies.onLocalPluginRemoved,
        onOfficialPluginRevoked: dependencies.onOfficialPluginRevoked,
        onCapabilitiesChanged: dependencies.onCapabilitiesChanged,
        mcpNames: dependencies.mcp.getRuntimeNameRegistry(),
        forbiddenPluginNames: dependencies.configGetter().plugins?.forbidden,
        ...(dependencies.configGetter().plugins?.onlyOfficial ? { onlyOfficialPlugins: true } : {}),
        ...(dependencies.miniAppHostVersion
            ? { miniAppHostVersion: dependencies.miniAppHostVersion }
            : {}),
        dataDir: dependencies.dataDir,
        officialCacheRoot,
        repository,
        authContextGetter: dependencies.authContextGetter,
        ...(mcpCredentials ? { mcpCredentials } : {}),
        deploymentGetter,
        listReservations: dependencies.listReservations,
        mcpRuntime: pluginMcpRuntime,
        mcpRuntimeFactory: createPluginMcpRuntime,
        sessionOverlays,
        officialReconciler: new OfficialPluginReconciler({
            cacheRoot: officialCacheRoot,
            repository,
            client: registryClient,
        }),
        githubImporter,
        metrics: metricTags,
    });
    const unsubscribeMcpChanges = dependencies.mcp.onDidChangeServers(() => system.markReservationsDirty());
    const unsubscribeSkillChanges = dependencies.skill.onDidChangeRuntimeSkills?.(() => system.markReservationsDirty()) ??
        (() => undefined);
    system.attachPublicationPort(turnCapabilities.attach(system));
    const pluginMcpCalls = createPluginMcpCallSource(system);
    const marketplaces = createPluginMarketplaceService({
        dataDir: dependencies.dataDir,
        installer: system.localInstaller,
        isEnabled: () => dependencies.configGetter().beta?.pluginMarketplaces === true,
        logger: {
            info: (message, fields) => dependencies.logger.info(fields ?? {}, message),
            warn: (message, fields) => dependencies.logger.warn(fields ?? {}, message),
        },
        metrics: { incr: metricTags.incr, latency: metricTags.latency },
    });
    const plugin = new PluginDesktopFacade({
        system,
        registryClient,
        listStandaloneSkills: (input) => dependencies.listStandaloneSkills(input),
        standaloneSkillIdentities: dependencies.standaloneSkillIdentities,
        waitForOfficialAuth: () => officialAuthBarrier.waitUntilReady(),
        githubImporter,
        marketplaces,
        connectorCatalog: connectorClient,
        metrics: metricTags,
    });
    let readyPromise;
    let closePromise;
    return {
        plugin,
        appearance: createPluginAppearanceSource(system),
        mcp: dependencies.mcp,
        mcpAuthPort: createPluginMcpAuthPort({
            get currentSnapshot() {
                return system.currentSnapshot;
            },
            waitUntilReady: () => system.waitUntilReady(),
            probeMcpServer: (serverName) => system.probeMcpServer(serverName),
            rediscoverMcpServers: (serverNames) => system.rediscoverMcpServers(serverNames),
        }),
        skill: dependencies.skill,
        hostConnectorGateway: hostConnectorSystem.gateway,
        miniAppPluginMcp: createMiniAppPluginMcpTools(system, pluginMcpCalls),
        observeManagedMiniAppToolCalls: (listener) => {
            managedMiniAppToolCall = listener;
        },
        ...miniAppPublicationMembers(system),
        authContextChanged: () => {
            officialAuthBarrier.authContextChanged();
            hostConnectorSystem.authContextChanged();
            system.authContextChanged();
        },
        enabledHookPluginNames: () => new Set((system.currentSnapshot.turnCapabilities.hooks ?? []).map((handler) => handler.pluginName)),
        workShare: createPluginWorkSharePort(dependencies.dataDir, cloudTransport, system),
        pluginMcpCalls,
        sessionPreviews: sessionOverlays,
        installedExtensions: system.installedExtensions,
        assertPreviewNameAvailable: (pluginName) => system.miniAppPublication.assertPreviewNameAvailable(pluginName),
        ...effectivePluginLookups(system),
        ready: () => {
            readyPromise ??= (async () => {
                await system.initialize();
                // Background marketplace sync installs through the initialized PluginSystem.
                marketplaces.start();
            })();
            return readyPromise;
        },
        close: () => {
            closePromise ??= (async () => {
                officialAuthBarrier.dispose();
                unsubscribeMcpChanges();
                unsubscribeSkillChanges();
                try {
                    try {
                        await marketplaces.dispose();
                    }
                    finally {
                        await sessionOverlays.close();
                        await system.dispose();
                    }
                }
                finally {
                    await hostConnectorSystem.close();
                }
            })();
            return closePromise;
        },
    };
}
/** Work Share packs and installs local plugins through the same cloud transport and installer. */
function createPluginWorkSharePort(dataDir, cloudTransport, system) {
    return {
        cloudTransport,
        importRoot: path.join(dataDir, 'v2', 'plugin-import'),
        pluginsRoot: path.join(dataDir, 'plugins'),
        installSharedPlugin: (input) => system.installSharedPlugin(input),
        listInstalledLocalPlugins: () => system.localInstaller.listInstalled(),
    };
}
/** Desktop's archon_biz origin for the current region/build; NEXT_PUBLIC_DOMAIN_URL overrides. */
export function resolvePluginCloudBaseUrl() {
    const configured = process.env.NEXT_PUBLIC_DOMAIN_URL?.trim();
    if (configured)
        return configured;
    const region = getRuntimeRegion();
    const build = getRuntimeBuildEnv();
    if (region === 'cn') {
        if (build === 'test' || build === 'dev')
            return 'https://matrix-test.xaminim.com';
        if (build === 'staging')
            return 'https://matrix-pre.xaminim.com';
        return 'https://agent.minimax.cn';
    }
    if (build === 'test' || build === 'dev')
        return 'https://matrix-overseas-test.xaminim.com';
    if (build === 'staging')
        return 'https://matrix-overseas-pre.xaminim.com';
    return 'https://agent.minimax.io';
}
/** Standalone Skill and ordinary MCP names reserve the namespace before Plugin snapshots are built. */
export function createPluginNameReservations(skill, mcp) {
    return async () => {
        const [skills, servers] = await Promise.all([skill.listRuntimeSkills(), mcp.listServers()]);
        return {
            skillNames: skills.skills.map((entry) => entry.name),
            mcpServerNames: servers.flatMap((server) => server['enabled'] !== false && typeof server['name'] === 'string' ? [server['name']] : []),
            toolNames: [],
        };
    };
}
/** Mini App publication members delegated straight to the Plugin system's publication owner. */
function miniAppPublicationMembers(system) {
    return {
        miniAppPermissionSwitches: system.miniAppPublication.permissionSwitches,
        attachMiniAppPublication: (input) => system.miniAppPublication.attach(input),
        bindMiniAppMemory: (coordinator) => system.miniAppPublication.bindMemory(coordinator),
        listAcceptedMiniApps: () => system.miniAppPublication.listAcceptedMiniApps(),
        isAcceptedMiniAppRunning: (pluginId) => system.miniAppPublication.isAcceptedMiniAppRunning(pluginId),
        listAvailableMiniApps: () => system.miniAppPublication.listAvailableMiniApps(),
        listAvailableMiniAppDefinitions: () => system.miniAppPublication.listAvailableDefinitions(),
        withheldMiniAppReason: (pluginId) => system.miniAppPublication.withheldMiniAppReason(pluginId),
        activateMiniApp: (input) => system.miniAppPublication.activate(input),
        ensureMiniAppStarted: (input) => system.miniAppPublication.ensureStarted(input),
        prepareMiniAppTurn: (input) => system.prepareMiniAppTurn(input),
        initializeWorkspaceMiniApp: (input) => system.miniAppPublication.initializeWorkspace(input),
        publishWorkspaceMiniApp: (input) => system.miniAppPublication.publishWorkspace(input),
        restartMiniApp: (input) => system.miniAppPublication.restart(input),
        applyUpdate: (input) => system.miniAppPublication.applyUpdate(input),
        stopMiniApp: (input) => system.miniAppPublication.stop(input),
        listMiniAppPermissions: (pluginId) => system.miniAppPublication.listPermissions(pluginId),
        setMiniAppPermission: (input) => system.miniAppPublication.setPermission(input),
        verifyMiniAppCandidate: (candidate) => system.miniAppPublication.verifyCandidate(candidate),
        materializeMiniAppRuntimePackage: (input) => system.miniAppPublication.materializeRuntimePackage(input),
    };
}
function effectivePluginLookups(system) {
    const effective = (pluginName) => {
        const key = normalizedPluginName(pluginName);
        return system.currentSnapshot.enabledPlugins.find((candidate) => normalizedPluginName(candidate.name) === key);
    };
    return {
        effectivePluginTier: (pluginName) => {
            const plugin = effective(pluginName);
            if (!plugin)
                return undefined;
            return plugin.source === 'OFFICIAL' ? 'official' : 'installed';
        },
        effectivePluginDisplayName: (pluginName) => effective(pluginName)?.displayName,
        sessionSkillNames: (sessionId) => system.sessionSnapshot(sessionId).turnCapabilities.skills.map((skill) => skill.name),
        sessionPluginAgents: (sessionId) => system.sessionSnapshot(sessionId).turnCapabilities.agents ?? [],
    };
}
//# sourceMappingURL=initialize.js.map