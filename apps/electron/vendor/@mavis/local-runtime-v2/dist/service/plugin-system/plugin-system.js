import { LOCAL_PLUGIN_MARKETPLACE } from '@mavis/shared';
import { logger } from '../../infra/logging/logger.js';
import { PluginSystemError } from './errors.js';
import { PluginSystemMetrics } from './metrics.js';
import { PluginCapabilityGenerationRegistry } from './mcp/generation-registry.js';
import { PluginMcpRuntime } from './mcp/runtime.js';
import { PluginMiniAppPublicationController } from './plugin/runtime/miniapp/controller.js';
import { prepareMiniAppTurn } from './plugin/runtime/miniapp/turn-preparation.js';
import { deferred, assertOfficialMutationScope, revokeOfficialPluginSelection, assertPluginSystemPublicationAttached, capturePluginSystemTurnCapabilities, createPluginAccountHoldGate, createInstalledExtensionSource, ignoreFailure, runAfter, scopeKey, resolvePluginRepositoryScope, settleInBackground, toSelector, waitForScopedOperation, } from './plugin-system-helpers.js';
import { restoreMacAppLinks } from './plugin/local/mac-app-roots.js';
import { LocalPluginLifecycle } from './plugin/local/local-plugin-lifecycle.js';
import { createLocalPluginDirectoryWatcher, } from './plugin/runtime/local-directory-watcher.js';
import { MarketplacePreviewCache, PluginMarketplacePreview, } from './plugin/runtime/marketplace-preview.js';
import { OfficialPluginRecovery, prepareOfficialMutation, runOfficialSynchronizationAttempt, } from './plugin/runtime/official-operations.js';
import { buildCustomOnlySnapshot, deactivatedPluginNames, localSnapshotInventory, readOfficialPluginInstallations, readPluginSnapshotInputs, } from './plugin/runtime/snapshot-inputs.js';
import { PluginPackageStorage } from './plugin/runtime/package-storage.js';
import { materializeOfficialPluginArchive, } from './plugin/package/archive-cache.js';
import { PluginSnapshotBuilder, normalizedPluginNames, snapshotBuilderPolicy, EMPTY_PLUGIN_SNAPSHOT, withPluginMcpRuntime, withPluginSnapshotRevision, } from './plugin/runtime/snapshot-builder.js';
import { assertPluginPublicationFence, completePluginPublication, commitPreparedPluginPublication, officialPublicationOptions, preparePluginPublication, recoverDestructivePluginPublication, throwRecoveredDestructivePublicationFailure, preparedPluginPublicationFinalizer, PluginMcpDiscoveryScheduler, rollbackPreparedPluginPublication, LocalPluginPublicationScope, } from './publication.js';
export class PluginSystem {
    options;
    builder;
    initialization = deferred();
    initializeStarted = false;
    initializationTask;
    operationTail = Promise.resolve();
    publicationPort;
    pendingPublication;
    publishing;
    publicationCompletion;
    fullSyncTask;
    fullSyncScopeKey = '';
    fullSyncForcesPublication = false;
    officialRecovery;
    mcpDiscovery;
    marketplacePreview;
    snapshotReservations = new WeakMap();
    miniAppPublication;
    lastCachedRestoreScopeKey = '';
    publishedScopeKey = '';
    cachedRestore;
    desiredScopeKey = '';
    pendingMiniAppScopeRetirement;
    reservations = {
        skillNames: [],
        mcpServerNames: [],
        toolNames: [],
    };
    revision = 0;
    snapshotPreparationRevision = 0;
    officialStateRevision = 0;
    localStateRevision = 0;
    disposed = false;
    disposalController = new AbortController();
    snapshot = EMPTY_PLUGIN_SNAPSHOT;
    desiredSnapshot = this.snapshot;
    localPluginScope = new LocalPluginPublicationScope();
    mcpRuntime;
    capabilityGenerations;
    metrics;
    packageStorage;
    localDirectoryWatcher;
    local;
    snapshotListeners = new Set();
    /** Extension modules of the published snapshot's effective Plugins, whatever their source. */
    installedExtensions = createInstalledExtensionSource(() => this.snapshot, this.snapshotListeners);
    forbiddenPluginNames;
    accountHoldGate;
    constructor(options) {
        this.options = options;
        this.accountHoldGate = createPluginAccountHoldGate(options, {
            isDisposed: () => this.disposed,
            readScope: () => this.readScope(),
            synchronizeAfterRelease: () => this.synchronizeAfterAccountHoldRelease(),
        });
        this.forbiddenPluginNames = normalizedPluginNames(options.forbiddenPluginNames);
        this.builder = new PluginSnapshotBuilder(options.mcpNames, snapshotBuilderPolicy(this.forbiddenPluginNames, options));
        this.metrics = new PluginSystemMetrics(options.metrics);
        this.packageStorage = new PluginPackageStorage({
            dataDir: options.dataDir,
            officialCacheRoot: options.officialCacheRoot,
            repository: options.repository,
            metrics: this.metrics,
        });
        this.marketplacePreview = new PluginMarketplacePreview({
            cache: new MarketplacePreviewCache(),
            initialize: () => this.initialization.promise,
            assertUsable: () => this.assertUsable(),
            readScope: () => this.readScope(),
            desiredScopeKey: () => this.desiredScopeKey,
            activateScopeBoundary: (scope) => this.activateScopeBoundary(scope),
            scheduleCachedRestore: () => this.scheduleCachedRestore(true),
            currentSnapshot: () => this.currentSnapshot,
            desiredSnapshot: () => this.desiredSnapshot,
            readSnapshotBuildInputs: (scope, desiredSnapshot) => this.readSnapshotBuildInputs(scope, false, {}, desiredSnapshot),
            builder: this.builder,
            isLocalEnabled: (root) => this.options.repository.isLocalPluginEnabled(root),
            recordBuildContext: (snapshot, context) => this.miniAppPublication.recordBuildContext(snapshot, context),
        });
        this.miniAppPublication = new PluginMiniAppPublicationController({
            host: this,
            packageStorage: this.packageStorage,
            builder: this.builder,
            isLocalEnabled: (root) => this.options.repository.isLocalPluginEnabled(root),
            accountId: () => this.options.authContextGetter()?.realUserID ?? '',
            miniAppGrants: this.options.repository,
            recordReservations: (snapshot, reservations) => this.snapshotReservations.set(snapshot, reservations),
            initializeStarted: () => this.initializeStarted,
            isDisposed: () => this.disposed,
            getDesiredSnapshot: () => this.desiredSnapshot,
            setDesiredSnapshot: (snapshot) => {
                this.desiredSnapshot = snapshot;
            },
            preparePublication: (snapshot, publicationOptions) => this.preparePublication(snapshot, publicationOptions),
            queuePublication: (publication) => this.queuePublication(publication),
            readAvailableSnapshot: () => this.marketplacePreview.read({ reuseCached: true }),
            readOfficialInstallations: () => this.listOfficialPluginInstallations(),
            readSnapshotBuildInputs: () => this.readSnapshotBuildInputs(this.readScope(), false, {}),
            recordLocalMutation: () => {
                this.localStateRevision += 1;
                this.marketplacePreview.invalidate();
            },
            requestCachedRebuild: () => this.scheduleCachedRebuild(),
            officialReconciler: options.officialReconciler,
        });
        this.localDirectoryWatcher = createLocalPluginDirectoryWatcher(options, () => this.publishExternalLocalPluginChanges(), () => this.packageStorage.listLinkedRoots());
        this.local = new LocalPluginLifecycle({
            dataDir: options.dataDir,
            repository: options.repository,
            packageStorage: this.packageStorage,
            admit: async () => {
                await this.initialization.promise;
                this.assertUsable();
            },
            runExclusive: (operation) => this.runExclusive(operation),
            readInputs: () => this.readSnapshotBuildInputs(this.readScope(), false, {}),
            project: (inputs) => this.marketplacePreview.buildFromInputs(inputs),
            buildPublication: (inputs, buildOptions) => this.miniAppPublication.buildPublicationSnapshot(inputs, buildOptions),
            publish: (next, publicationOptions) => this.miniAppPublication.prepareSnapshotPublication(next, publicationOptions),
            readProjection: () => this.refreshLocalPluginsForMarketplace({ reuseCached: true }),
            recordMutation: () => {
                this.localStateRevision += 1;
                this.marketplacePreview.invalidate();
            },
            recordLocalRemoval: (name) => this.options.onLocalPluginRemoved?.(name),
            linksChanged: () => settleInBackground(this.localDirectoryWatcher.refreshRoots?.() ?? Promise.resolve()),
            pluginRemoved: (id) => options.mcpCredentials?.deleteLocalPlugin(id),
        });
        this.mcpRuntime = options.mcpRuntime ?? new PluginMcpRuntime();
        this.capabilityGenerations = new PluginCapabilityGenerationRegistry(this.snapshot.revision, this.mcpRuntime);
        this.officialRecovery = new OfficialPluginRecovery({
            delaysMs: options.officialRecoveryDelaysMs,
            isCurrentScope: (requested) => !this.disposed && requested === this.desiredScopeKey,
            synchronize: async (requested) => {
                if (requested !== this.desiredScopeKey)
                    return;
                await this.synchronizeOfficialState(true, 'recovery');
            },
        });
        this.mcpDiscovery = new PluginMcpDiscoveryScheduler({
            delaysMs: options.mcpDiscoveryDelaysMs,
            drainTimeoutMs: options.mcpDiscoveryDrainTimeoutMs,
            prepare: (snapshot) => this.preparePublication(snapshot, {}, 'discover'),
            isCurrent: (expectedRevision, requestedScopeKey) => !this.disposed &&
                requestedScopeKey === this.desiredScopeKey &&
                expectedRevision === this.snapshot.revision,
            queue: (publication) => this.queuePublication(publication),
        });
    }
    get currentSnapshot() {
        return this.snapshot;
    }
    /** Notified after every published snapshot replacement; returns the unsubscribe. */
    subscribeSnapshotChanges(listener) {
        this.snapshotListeners.add(listener);
        return () => this.snapshotListeners.delete(listener);
    }
    /** Install surface for packages that do not come from the official Registry. */
    get localInstaller() {
        return this.local;
    }
    attachPublicationPort(port) {
        if (this.publicationPort)
            throw new PluginSystemError('ALREADY_ATTACHED', 'publication port is already attached');
        this.publicationPort = port;
    }
    initialize() {
        if (this.initializeStarted)
            return this.initialization.promise;
        this.initializeStarted = true;
        this.initializationTask = this.initializeOnce();
        return this.initialization.promise;
    }
    async waitUntilReady(_options) {
        await this.initialization.promise;
        this.assertUsable();
        this.captureOfficialScope();
        await Promise.all([
            waitForScopedOperation(this.cachedRestore, this.desiredScopeKey, this.options.cacheRestoreAdmissionTimeoutMs),
            this.localDirectoryWatcher.whenIdle(),
        ]);
        this.assertUsable();
    }
    /**
     * Returns the published snapshot once the current scope's cached restore has
     * completed, or the read-only disk/SQLite projection while startup or scope
     * restore is still warming MCP servers.
     */
    async readReadyRosterSnapshot() {
        await this.initialization.promise;
        this.assertUsable();
        const scope = this.captureOfficialScope();
        const currentKey = scopeKey(scope);
        if (this.publishedScopeKey === currentKey && this.desiredScopeKey === currentKey) {
            return this.snapshot;
        }
        return this.marketplacePreview.read({ reuseCached: true });
    }
    async prepareMiniAppTurn(input) {
        this.assertUsable();
        return prepareMiniAppTurn(this.miniAppPublication, input, () => ({
            snapshot: this.snapshot,
            inventory: this.mcpRuntime.exportInventory?.(),
        }));
    }
    /** A session sees the published snapshot with its own preview overlay applied. */
    sessionSnapshot(sessionId) {
        return this.options.sessionOverlays?.snapshotFor(sessionId, this.snapshot) ?? this.snapshot;
    }
    captureTurnCapabilities(input) {
        this.assertUsable();
        const snapshot = input ? this.sessionSnapshot(input.sessionId) : this.snapshot;
        return capturePluginSystemTurnCapabilities(snapshot.turnCapabilities);
    }
    retainTurnCapabilities(capabilities) {
        const overlays = this.options.sessionOverlays;
        if (overlays)
            overlays.retain(capabilities.revision, this.capabilityGenerations);
        else
            this.capabilityGenerations.retain(capabilities.revision);
    }
    releaseTurnCapabilities(capabilities) {
        const overlays = this.options.sessionOverlays;
        if (overlays)
            overlays.release(capabilities.revision, this.capabilityGenerations);
        else
            this.capabilityGenerations.release(capabilities.revision);
    }
    onHostIdle() {
        this.attemptPublication();
    }
    authContextChanged() {
        this.miniAppPublication.grants.authContextChanged();
        if (this.disposed || !this.initializeStarted)
            return;
        this.captureOfficialScope();
    }
    markReservationsDirty() {
        this.marketplacePreview.invalidate();
        if (this.initializeStarted)
            this.scheduleCachedRebuild();
    }
    /** One tools/list on the published generation with credentials attached; never authorizes. */
    async probeMcpServer(serverName) {
        this.assertUsable();
        return ((await this.mcpRuntime.probe?.(serverName)) ?? new Error('Plugin MCP probe is unavailable'));
    }
    /**
     * Lists these servers again after their credentials changed. The rebuilt generation keeps every
     * other inventory, so only the forgotten servers are warming and discovered immediately.
     */
    async rediscoverMcpServers(serverNames) {
        await this.initialization.promise;
        this.assertUsable();
        await this.runExclusive(async () => {
            this.mcpRuntime.forgetInventories?.(serverNames);
            await this.rebuildForCurrentScope(false);
        });
    }
    async refresh() {
        await this.initialization.promise;
        this.assertUsable();
        this.marketplacePreview.invalidate();
        const scope = this.readScope();
        if (scopeKey(scope) !== this.desiredScopeKey) {
            this.activateScopeBoundary(scope);
            this.scheduleCachedRestore(false);
        }
        const requestedScopeKey = scopeKey(this.readScope());
        this.officialRecovery.cancelDelay();
        try {
            await this.synchronizeOfficialState(true, 'manual');
        }
        catch (error) {
            this.officialRecovery.schedule(requestedScopeKey);
            throw error;
        }
    }
    async refreshLocalPluginsForMarketplace(options = {}) {
        const next = await this.marketplacePreview.read(options);
        if (!this.localPluginScope.matches(next)) {
            settleInBackground(this.reconcileLocalPluginChanges());
        }
        return next;
    }
    captureOfficialScope() {
        const scope = this.readScope();
        if (scopeKey(scope) !== this.desiredScopeKey) {
            this.activateScopeBoundary(scope);
            this.scheduleCachedRestore(true);
        }
        return scope ? { ...scope } : undefined;
    }
    async revokeOfficialSelection(pluginName, scope, reason) {
        this.assertUsable();
        assertOfficialMutationScope(scope, this.desiredScopeKey, this.readScope());
        await this.options.onOfficialPluginRevoked?.({
            pluginName,
            scope,
            ...(reason ? { reason } : {}),
        });
    }
    /**
     * 解封后的官方插件补对账。失败不能静默丢掉：记一条 warn 并把当前登录 scope 交给有界恢复器，
     * 免得解封瞬间的网络抖动让封控期的官方插件状态永久不同步。
     */
    async synchronizeAfterAccountHoldRelease() {
        try {
            await this.synchronizeOfficialState(true, 'recovery');
        }
        catch (error) {
            logger.warn({ error_name: error instanceof Error ? error.name : 'unknown' }, 'official plugin catch-up after account hold release failed; scheduling recovery');
            const scope = this.readScope();
            if (scope)
                this.requestOfficialRecovery(scope);
        }
    }
    requestOfficialRecovery(expectedScope) {
        if (this.disposed ||
            scopeKey(expectedScope) !== this.desiredScopeKey ||
            scopeKey(expectedScope) !== scopeKey(this.readScope())) {
            return;
        }
        this.officialRecovery.request(scopeKey(expectedScope));
    }
    async applyOfficialMutation(mutation, expectedScope) {
        await this.initialization.promise;
        this.assertUsable();
        if (!this.options.officialReconciler?.reconcileMutation) {
            throw new PluginSystemError('AUTH_REQUIRED', 'official Plugin mutation requires identity');
        }
        assertOfficialMutationScope(expectedScope, this.desiredScopeKey, this.readScope());
        await this.runExclusive(async () => {
            const isCurrentScope = () => scopeKey(expectedScope) === this.desiredScopeKey &&
                scopeKey(expectedScope) === scopeKey(this.readScope());
            assertOfficialMutationScope(expectedScope, this.desiredScopeKey, this.readScope());
            const completion = deferred();
            const prepared = await prepareOfficialMutation({
                reconciler: this.options.officialReconciler,
                scope: expectedScope,
                mutation,
                shouldCommit: isCurrentScope,
                signal: this.disposalController.signal,
            });
            try {
                assertOfficialMutationScope(expectedScope, this.desiredScopeKey, this.readScope());
                const next = await this.buildSnapshot(expectedScope, true, {
                    ...(prepared ? { officialState: prepared.state } : {}),
                });
                assertOfficialMutationScope(expectedScope, this.desiredScopeKey, this.readScope());
                await revokeOfficialPluginSelection(this.options.onOfficialPluginRevoked, mutation, expectedScope);
                assertOfficialMutationScope(expectedScope, this.desiredScopeKey, this.readScope());
                await this.miniAppPublication.prepareSnapshotPublication(next, officialPublicationOptions(prepared, completion, () => new PluginSystemError('SCOPE_CHANGED', 'official Plugin identity changed')));
                this.officialStateRevision += 1;
                this.marketplacePreview.invalidate();
            }
            catch (error) {
                await prepared?.abort();
                throw error;
            }
        });
    }
    async listOfficialPluginInstallations() {
        await this.initialization.promise;
        const scope = this.captureOfficialScope();
        return readOfficialPluginInstallations(this.options.repository, scope);
    }
    async listOfficialPluginStates() {
        return this.packageStorage.readInstalledOfficialPluginStates(await this.listOfficialPluginInstallations());
    }
    materializeOfficialArchive(input) {
        this.assertUsable();
        return materializeOfficialPluginArchive({
            ...input,
            cacheRoot: this.options.officialCacheRoot,
        });
    }
    /** A bare string is a Plugin name without a marketplace. */
    setLocalPluginEnabled(selector, enabled) {
        return this.local.setEnabled(toSelector(selector), enabled);
    }
    uninstallLocalPlugin(selector) {
        return this.local.uninstallLocal(toSelector(selector));
    }
    async importGithubPlugin(source) {
        await this.initialization.promise;
        this.assertUsable();
        if (!this.options.githubImporter) {
            throw new PluginSystemError('PLUGIN_IMPORT_UNAVAILABLE', 'GitHub Plugin import is unavailable');
        }
        const prepared = await this.options.githubImporter.prepare(source);
        if (!prepared.canImport) {
            await prepared.discard();
            throw new PluginSystemError('PLUGIN_NO_SUPPORTED_CAPABILITY', 'Plugin contains no valid App, Skill, MCP, Hook, Agent, or Mini App capability');
        }
        const accepted = await this.local.acceptPreparedPackage(prepared, {
            id: { name: prepared.plugin.name, marketplace: LOCAL_PLUGIN_MARKETPLACE },
        });
        return accepted.plugin;
    }
    installSharedPlugin = (input) => this.local.acceptSharedPackage(input);
    async dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        this.accountHoldGate.detach();
        this.miniAppPublication.cancelPendingStarts();
        for (const plugin of this.snapshot.enabledPlugins)
            this.options.onPluginDeactivated?.(plugin.name);
        this.localDirectoryWatcher.close();
        this.disposalController.abort();
        this.snapshotPreparationRevision += 1;
        const error = new PluginSystemError('DISPOSED', 'PluginSystem is disposed');
        this.pendingPublication?.completion?.reject(error);
        if (this.pendingPublication)
            this.metrics.publication(this.pendingPublication, 'superseded');
        await ignoreFailure(this.pendingPublication?.cancel?.());
        this.pendingPublication = undefined;
        await ignoreFailure(this.publishing);
        await ignoreFailure(this.publicationCompletion);
        await ignoreFailure(this.initializationTask);
        await this.operationTail;
        await this.localDirectoryWatcher.whenIdle();
        await ignoreFailure(this.fullSyncTask);
        await this.officialRecovery.dispose();
        await this.mcpDiscovery.dispose();
        await this.capabilityGenerations.dispose();
        await this.miniAppPublication.close();
    }
    async initializeOnce() {
        try {
            assertPluginSystemPublicationAttached(Boolean(this.publicationPort));
            this.desiredScopeKey = scopeKey(this.readScope());
            await ignoreFailure(restoreMacAppLinks(this.packageStorage.links, this.options.repository));
            await this.localDirectoryWatcher.start();
            this.accountHoldGate.attach();
            this.scheduleCachedRestore(true);
            settleInBackground(this.options.officialReconciler?.pruneUnreferencedCaches?.());
            this.initialization.resolve();
        }
        catch (error) {
            this.initialization.reject(error);
        }
    }
    async rebuildForCurrentScope(pruneMissingLocalPlugins = false, scope = this.readScope(), buildOptions = {}, publicationOptions = {}) {
        const next = await this.buildSnapshot(scope, pruneMissingLocalPlugins, buildOptions);
        if (scopeKey(scope) !== this.desiredScopeKey)
            return false;
        await this.miniAppPublication.prepareSnapshotPublication(next, publicationOptions);
        return true;
    }
    async preparePublication(next, options, inventoryMode = 'cached-only', currentSnapshot = this.snapshot) {
        const intendedScopeKey = this.desiredScopeKey;
        const localScope = this.localPluginScope;
        const publishesLocalPluginInputs = next !== this.snapshot && inventoryMode !== 'discover' && !options.miniAppRosterSource;
        const preparationRevision = this.options.mcpRuntimeFactory
            ? ++this.snapshotPreparationRevision
            : this.snapshotPreparationRevision;
        const prepared = await preparePluginPublication({
            snapshot: this.miniAppPublication.projectOrdinaryPublication(next),
            currentSnapshot,
            publicationScopeKey: intendedScopeKey,
            options,
            ...(this.miniAppPublication.participant
                ? { participant: this.miniAppPublication.participant }
                : {}),
            ...(this.options.mcpRuntimeFactory ? { factory: this.options.mcpRuntimeFactory } : {}),
            currentRuntime: this.mcpRuntime,
            inventoryMode,
            signal: this.disposalController.signal,
            buildSnapshot: (inputs, buildOptions) => this.miniAppPublication.buildPublicationSnapshot(inputs, buildOptions),
            isDisposed: () => this.disposed,
            isSuperseded: () => preparationRevision !== this.snapshotPreparationRevision,
        });
        this.miniAppPublication.materializeBuildContext(prepared.snapshot);
        const reservations = this.snapshotReservations.get(prepared.snapshot) ?? this.snapshotReservations.get(next);
        if (reservations)
            this.snapshotReservations.set(prepared.snapshot, reservations);
        // A targeted open adopts only its target package. MCP discovery and restart
        // can reuse a snapshot that already had its cold Mini Apps projected out.
        if (publishesLocalPluginInputs)
            localScope.recordInputs(prepared.publication, next);
        return prepared.publication;
    }
    scheduleCachedRestore(startFullSync = false) {
        const scope = this.readScope();
        const cachedRestore = this.restoreCachedScope(scope);
        const requestedScopeKey = scopeKey(scope);
        this.cachedRestore = { scopeKey: requestedScopeKey, operation: cachedRestore };
        settleInBackground(cachedRestore);
        if (startFullSync && scope && this.options.officialReconciler) {
            settleInBackground((async () => {
                await cachedRestore;
                if (requestedScopeKey === this.desiredScopeKey) {
                    await ignoreFailure(this.synchronizeOfficialState());
                }
            })());
        }
    }
    scheduleCachedRebuild() {
        settleInBackground(this.rebuildCachedScope(this.readScope()));
    }
    async publishExternalLocalPluginChanges() {
        if (this.disposed || !this.initializeStarted)
            return;
        this.marketplacePreview.invalidate();
        await this.reconcileLocalPluginChanges();
    }
    reconcileLocalPluginChanges() {
        if (this.disposed)
            return Promise.resolve();
        const scope = this.readScope();
        const localScope = this.localPluginScope;
        if (localScope.queuedCheck)
            return localScope.queuedCheck;
        const isCurrent = () => !this.disposed &&
            localScope === this.localPluginScope &&
            scopeKey(scope) === this.desiredScopeKey;
        const clearQueuedCheck = () => {
            if (localScope.queuedCheck === operation)
                localScope.queuedCheck = undefined;
        };
        const operation = (async () => {
            try {
                await this.runExclusive(async () => {
                    // Reads coalesce until this check can scan. A subsequent change
                    // can queue one follow-up check against the new published baseline.
                    clearQueuedCheck();
                    if (!isCurrent())
                        return;
                    const next = await this.buildSnapshot(scope, true);
                    if (!isCurrent() || localScope.matches(next))
                        return;
                    this.localStateRevision += 1;
                    const completion = deferred();
                    await this.miniAppPublication.prepareSnapshotPublication(next, { completion });
                });
            }
            catch {
                clearQueuedCheck();
                if (isCurrent())
                    this.marketplacePreview.invalidate();
            }
        })();
        localScope.queuedCheck = operation;
        return operation;
    }
    synchronizeOfficialState(forcePublication = false, trigger = forcePublication ? 'manual' : 'startup') {
        if (this.accountHoldGate.active)
            return this.accountHoldGate.skipSync(trigger);
        const scope = this.readScope();
        const requestedScopeKey = scopeKey(scope);
        if (this.fullSyncTask) {
            if (trigger !== 'recovery' &&
                this.fullSyncScopeKey === requestedScopeKey &&
                (!forcePublication || this.fullSyncForcesPublication)) {
                return this.fullSyncTask;
            }
            return this.retryFullSyncAfter(this.fullSyncTask, forcePublication, trigger);
        }
        const operation = this.performOfficialSynchronization(scope, requestedScopeKey, forcePublication, trigger);
        const completion = this.completeFullSync(operation);
        this.fullSyncScopeKey = requestedScopeKey;
        this.fullSyncForcesPublication = forcePublication;
        this.fullSyncTask = completion;
        return completion;
    }
    async restoreCachedScope(scope) {
        const startedAt = Date.now();
        let status = 'success';
        try {
            await this.runExclusive(async () => {
                if (scopeKey(scope) !== this.desiredScopeKey)
                    return;
                const completion = deferred();
                const queued = await this.rebuildForCurrentScope(true, scope, {}, { completion });
                if (!queued)
                    return;
                if (scopeKey(scope) === this.desiredScopeKey) {
                    this.lastCachedRestoreScopeKey = scopeKey(scope);
                }
            });
        }
        catch {
            status = 'error';
        }
        finally {
            this.metrics.operation('cache_restore', status, startedAt);
        }
    }
    async rebuildCachedScope(scope) {
        try {
            await this.runExclusive(async () => {
                if (scopeKey(scope) !== this.desiredScopeKey)
                    return;
                await this.rebuildForCurrentScope(false, scope);
            });
        }
        catch {
            this.marketplacePreview.invalidate();
        }
    }
    async retryFullSyncAfter(current, forcePublication, trigger) {
        await ignoreFailure(current);
        await this.synchronizeOfficialState(forcePublication, trigger);
    }
    async completeFullSync(operation) {
        try {
            await operation;
        }
        finally {
            this.fullSyncTask = undefined;
            this.fullSyncScopeKey = '';
            this.fullSyncForcesPublication = false;
        }
    }
    async performOfficialSynchronization(scope, requestedScopeKey, forcePublication, trigger) {
        while (!this.disposed && requestedScopeKey === this.desiredScopeKey) {
            const outcome = await runOfficialSynchronizationAttempt({
                reconciler: this.options.officialReconciler,
                scope,
                requestedScopeKey,
                forcePublication,
                trigger,
                signal: this.disposalController.signal,
                isDisposed: () => this.disposed,
                desiredScopeKey: () => this.desiredScopeKey,
                isCurrentScope: () => requestedScopeKey === this.desiredScopeKey &&
                    requestedScopeKey === scopeKey(this.readScope()),
                officialStateRevision: () => this.officialStateRevision,
                localStateRevision: () => this.localStateRevision,
                cachedRestoreCurrent: () => this.lastCachedRestoreScopeKey === requestedScopeKey,
                recordMetric: (status, startedAt) => this.metrics.officialSync(trigger, status, startedAt),
                scheduleRecovery: () => this.officialRecovery.schedule(requestedScopeKey),
                markRecoverySucceeded: () => this.officialRecovery.succeeded(requestedScopeKey),
                invalidatePreview: () => this.marketplacePreview.invalidate(),
                buildSnapshot: (prepared) => this.buildSnapshot(scope, true, prepared ? { officialState: prepared.state } : {}),
                preparePublication: (next, options) => this.preparePublication(next, options),
                enqueuePublication: (queued) => this.enqueuePreparedOfficialPublication({ requestedScopeKey, ...queued }),
            });
            if (outcome === 'complete')
                return;
        }
    }
    enqueuePreparedOfficialPublication(input) {
        return this.runExclusive(async () => {
            if (this.disposed ||
                input.requestedScopeKey !== this.desiredScopeKey ||
                input.expectedOfficialRevision !== this.officialStateRevision ||
                input.expectedLocalRevision !== this.localStateRevision) {
                return false;
            }
            this.desiredSnapshot = input.next;
            this.queuePublication(input.publication);
            return true;
        });
    }
    activateScopeBoundary(scope) {
        this.miniAppPublication.cancelPendingStarts();
        if (this.snapshot.officialPackages.some(({ plugin }) => plugin?.miniapp)) {
            this.pendingMiniAppScopeRetirement ??= this.snapshot;
        }
        this.officialRecovery.scopeChanged();
        this.mcpDiscovery.scopeChanged();
        this.localPluginScope = new LocalPluginPublicationScope();
        this.desiredScopeKey = scopeKey(scope);
        this.lastCachedRestoreScopeKey = '';
        this.publishedScopeKey = '';
        this.snapshotPreparationRevision += 1;
        this.marketplacePreview.invalidate();
        const pending = this.pendingPublication;
        if (pending) {
            pending.completion?.reject(new PluginSystemError('SCOPE_CHANGED', 'Plugin publication identity changed'));
            this.metrics.publication(pending, 'superseded');
            settleInBackground(ignoreFailure(pending.cancel?.()));
            this.pendingPublication = undefined;
        }
        this.revision += 1;
        const customOnly = buildCustomOnlySnapshot({
            builder: this.builder,
            revision: `plugin-snapshot-${this.revision}`,
            source: this.snapshot,
            isLocalEnabled: (root) => this.options.repository.isLocalPluginEnabled(root),
            reservations: this.reservations,
        });
        this.miniAppPublication.recordBuildContext(customOnly.snapshot, {
            input: customOnly.inputs,
            options: {},
        });
        const next = this.miniAppPublication.projectAcceptedSnapshot(customOnly.snapshot, this.snapshot);
        const inventory = localSnapshotInventory(next, this.mcpRuntime.exportInventory?.());
        const nextRuntime = this.options.mcpRuntimeFactory?.() ?? new PluginMcpRuntime();
        if (inventory)
            nextRuntime.importInventory?.(inventory);
        this.mcpRuntime = nextRuntime;
        this.replaceSnapshot(next);
        this.capabilityGenerations.replace(next.revision, nextRuntime);
        this.metrics.snapshot(next);
    }
    async buildSnapshot(scope, pruneMissingLocalPlugins = true, options = {}) {
        const input = await this.readSnapshotBuildInputs(scope, pruneMissingLocalPlugins, options);
        return this.miniAppPublication.buildPublicationSnapshot(input, options);
    }
    async readSnapshotBuildInputs(scope, pruneMissingLocalPlugins, options, desiredSnapshot = this.desiredSnapshot) {
        return readPluginSnapshotInputs({
            packageStorage: this.packageStorage,
            repository: this.options.repository,
            listReservations: this.options.listReservations,
            desiredSnapshot: desiredSnapshot === this.snapshot
                ? this.localPluginScope.withPublishedInputs(desiredSnapshot)
                : desiredSnapshot,
            scope,
            pruneMissingLocalPlugins,
            buildOptions: options,
        });
    }
    queuePublication(publication) {
        if (this.disposed) {
            publication.completion?.reject(new PluginSystemError('DISPOSED', 'PluginSystem is disposed'));
            settleInBackground(ignoreFailure(publication.cancel?.()));
            return;
        }
        this.pendingPublication?.completion?.reject(new PluginSystemError('PUBLICATION_SUPERSEDED', 'Plugin publication was superseded'));
        if (this.pendingPublication)
            this.metrics.publication(this.pendingPublication, 'superseded');
        settleInBackground(ignoreFailure(this.pendingPublication?.cancel?.()));
        this.pendingPublication = publication;
        this.metrics.publicationQueued(publication);
        this.miniAppPublication.bindRestartCancellation(publication, () => {
            if (this.pendingPublication === publication)
                this.pendingPublication = undefined;
        });
        this.attemptPublication();
    }
    attemptPublication() {
        if (this.disposed || this.publishing || !this.pendingPublication || !this.publicationPort)
            return;
        const pending = this.pendingPublication;
        const started = this.publicationPort.tryPublish(() => this.publishPending(pending));
        if (!started)
            return;
        this.publishing = started;
        this.publicationCompletion = completePluginPublication(started, pending, () => {
            if (this.publishing === started)
                this.publishing = undefined;
            if (this.pendingPublication) {
                this.attemptPublication();
                if (!this.publishing)
                    setImmediate(() => this.attemptPublication());
            }
        });
    }
    async publishPending(pending) {
        if (this.pendingPublication === pending)
            this.pendingPublication = undefined;
        let prepared;
        let adoptedPreparedRuntime = false;
        try {
            prepared = await pending.prepare();
            assertPluginPublicationFence(pending.scopeKey, this.desiredScopeKey);
            if (prepared.preparedRuntime) {
                await this.publishPreparedRuntime(pending, prepared, prepared.preparedRuntime);
                adoptedPreparedRuntime = true;
            }
            else {
                await this.publishWithCurrentRuntime(pending, prepared);
            }
            this.recordScopePublished(pending.scopeKey);
            this.metrics.publication(pending, 'success');
            if (pending.mcpDiscovery) {
                this.mcpDiscovery.published(pending.mcpDiscovery, this.snapshot, this.desiredScopeKey);
            }
        }
        catch (error) {
            if (prepared?.preparedRuntime && !adoptedPreparedRuntime) {
                await ignoreFailure(prepared.preparedRuntime.close());
            }
            if (prepared)
                await ignoreFailure(rollbackPreparedPluginPublication(prepared));
            const recovered = await recoverDestructivePluginPublication({
                pending,
                currentSnapshot: this.snapshot,
                currentRuntime: this.mcpRuntime,
                factory: this.options.mcpRuntimeFactory,
                adoptPrepared: (recovery) => this.publishPreparedRuntime({
                    scopeKey: this.desiredScopeKey,
                    prepare: async () => recovery,
                }, recovery, recovery.preparedRuntime),
                adoptOwnerFailure: (snapshot) => {
                    const adopted = this.adoptPublishedSnapshot(snapshot, this.snapshot);
                    this.replaceSnapshot(adopted);
                    this.capabilityGenerations.replaceRevision(adopted.revision);
                    settleInBackground(this.capabilityGenerations.adoptManagedServers(adopted.mcpServers));
                },
            });
            if (!recovered && !prepared?.preparedRuntime) {
                await ignoreFailure(this.mcpRuntime.reconcile(this.snapshot.mcpServers));
            }
            this.metrics.publication(pending, 'error');
            throwRecoveredDestructivePublicationFailure(error, recovered);
            throw this.miniAppPublication.normalizePreparationError(error, prepared);
        }
    }
    async publishPreparedRuntime(pending, prepared, preparedRuntime) {
        this.miniAppPublication.materializeBuildContext(prepared.snapshot, prepared.snapshotSource);
        await commitPreparedPluginPublication(prepared);
        assertPluginPublicationFence(pending.scopeKey, this.desiredScopeKey);
        this.mcpRuntime = preparedRuntime;
        const published = this.adoptPublishedSnapshot(prepared.snapshot);
        this.replaceSnapshot(published, pending);
        this.capabilityGenerations.replace(published.revision, preparedRuntime, preparedPluginPublicationFinalizer(prepared));
        await this.capabilityGenerations.adoptManagedServers(published.mcpServers);
        pending.completion?.resolve();
    }
    async publishWithCurrentRuntime(pending, prepared) {
        this.miniAppPublication.materializeBuildContext(prepared.snapshot, prepared.snapshotSource);
        if (this.capabilityGenerations.currentLeaseCount > 0) {
            throw new PluginSystemError('MCP_RUNTIME_FACTORY_MISSING', 'cannot publish a Plugin snapshot during execution without an MCP runtime factory');
        }
        const mcp = await this.mcpRuntime.reconcile(prepared.snapshot.mcpServers);
        assertPluginPublicationFence(pending.scopeKey, this.desiredScopeKey);
        await commitPreparedPluginPublication(prepared);
        assertPluginPublicationFence(pending.scopeKey, this.desiredScopeKey);
        const published = withPluginMcpRuntime(prepared.snapshot, mcp.runtimeTools, mcp.runtimeToolBindings ?? [], mcp.diagnostics);
        const reservations = this.snapshotReservations.get(prepared.snapshot);
        if (reservations)
            this.snapshotReservations.set(published, reservations);
        const adopted = this.adoptPublishedSnapshot(published, prepared.snapshot);
        this.replaceSnapshot(adopted, pending);
        this.capabilityGenerations.replaceRevision(adopted.revision);
        await this.capabilityGenerations.adoptManagedServers(adopted.mcpServers);
        pending.completion?.resolve();
        const finalize = preparedPluginPublicationFinalizer(prepared);
        if (finalize)
            settleInBackground(ignoreFailure(finalize()));
    }
    /**
     * Makes `next` the published snapshot. Effective Plugins that lose their
     * manifest name are deactivated before capabilities are announced, so a
     * same-name copy that never loaded cannot stop the effective one.
     */
    replaceSnapshot(next, publication) {
        if (publication)
            this.localPluginScope.commit(publication);
        const previous = this.snapshot;
        this.snapshot = next;
        this.desiredSnapshot = next;
        for (const pluginName of deactivatedPluginNames(previous, next)) {
            this.options.onPluginDeactivated?.(pluginName);
        }
        if (this.disposed)
            return;
        this.options.onCapabilitiesChanged?.(next.turnCapabilities);
        for (const listener of [...this.snapshotListeners]) {
            try {
                listener(next);
            }
            catch {
                // A failing subscriber must not block the publication or the others.
            }
        }
    }
    adoptPublishedSnapshot(snapshot, buildContextSource = snapshot) {
        const reservations = this.snapshotReservations.get(snapshot);
        if (reservations)
            this.reservations = reservations;
        this.revision += 1;
        const published = withPluginSnapshotRevision(snapshot, `plugin-snapshot-${this.revision}`);
        this.miniAppPublication.inheritBuildContext(buildContextSource, published);
        this.metrics.snapshot(published);
        return published;
    }
    recordScopePublished(publishedKey) {
        if (!this.pendingMiniAppScopeRetirement)
            this.publishedScopeKey = publishedKey;
    }
    readScope = () => resolvePluginRepositoryScope(this.options);
    runExclusive(operation) {
        const result = runAfter(this.operationTail, async () => {
            this.captureOfficialScope();
            const previousScope = this.pendingMiniAppScopeRetirement;
            if (previousScope) {
                // Retire account-owned generations before the same cached package can be reused.
                // The synchronous scope boundary has already removed them from the visible snapshot.
                const completion = deferred();
                this.queuePublication(await this.preparePublication(this.snapshot, { completion }, 'cached-only', previousScope));
                await completion.promise;
                this.pendingMiniAppScopeRetirement = undefined;
            }
            return operation();
        });
        this.operationTail = ignoreFailure(result);
        return result;
    }
    assertUsable() {
        if (this.disposed)
            throw new PluginSystemError('DISPOSED', 'PluginSystem is disposed');
    }
}
//# sourceMappingURL=plugin-system.js.map