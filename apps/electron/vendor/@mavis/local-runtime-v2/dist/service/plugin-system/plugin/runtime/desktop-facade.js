import { MAC_APPS_MARKETPLACE, isUserManagedPluginMarketplace } from '@mavis/shared/plugin-id';
import { formatPluginId, LOCAL_PLUGIN_MARKETPLACE, OFFICIAL_PLUGIN_MARKETPLACE, pluginIdKey, } from '@mavis/shared';
import { InstalledPluginSource, MarketplaceCategory, PluginInstallationPolicy, } from '@mavis/thrift-gen/generated/desktop-service/types';
import { withConnectorCatalog } from '../../app/plugin-apps.js';
import { findInstalledLocalPlugin, findLocalPlugin } from '../../plugin-system-helpers.js';
import { installedLocalPlugin } from '../local/local-plugin-lifecycle.js';
import { pluginMatchesKeyword } from '../marketplace/keyword-match.js';
import { declaredMiniAppPermissions } from '../package/miniapp/permissions.js';
import { PluginRegistryClient } from './registry-client.js';
import { effectiveInstallationPolicy } from './repository.js';
import { builtInMarketplaces, catalogEntryDetail, catalogEntrySummary, installedIdentityFields, localMarketplaceSummary, marketplaceInfo, nameHolder, nameOwnerField, } from './wire/marketplace-views.js';
import { categoryId, categoryName, declaredTransport, optionalPluginIcon, pluginPackageSummary, } from './wire/package-views.js';
import { decodeInstalledCursor, decodeLocalCursor, encodeCursor, pageLimit, } from './wire/page-cursor.js';
import { overlayOfficialMarketplaceSkills } from './wire/builtin-host-skills.js';
import { installedOfficialPostInstall, withInstallPostInstall } from './wire/post-install.js';
import { PluginDesktopFacadeError, readUserMarketplaceName, resolveCatalogTarget, resolvePluginTarget, userMarketplaceOf, } from './wire/plugin-selector.js';
import { MacAppCatalog } from './wire/mac-app-catalog.js';
import { localStandaloneSkillSummary } from './wire/standalone-skills.js';
export { PluginDesktopFacadeError } from './wire/plugin-selector.js';
/** MCP discovery retries start at 10 s; one retry fits before the card reports loading. */
const PLUGIN_CAPABILITY_READINESS_WAIT_MS = 20_000;
const NO_MARKETPLACE_STATES = new Map();
/**
 * Desktop projection over the Cloud registry, user-added marketplaces, and the
 * accepted local snapshot. Requests address Plugins as `<name>@<marketplace>`;
 * a request without a marketplace keeps the legacy `source` semantics.
 */
export class PluginDesktopFacade {
    options;
    macApps = new MacAppCatalog();
    constructor(options) {
        this.options = options;
    }
    refresh() {
        return this.options.system.refresh();
    }
    setLocalPluginEnabled(name, enabled) {
        return this.options.system.setLocalPluginEnabled({ name }, enabled);
    }
    uninstallLocalPlugin(name) {
        return this.options.system.uninstallLocalPlugin({ name });
    }
    async listMarketplacePlugins(req) {
        const target = resolveCatalogTarget(req);
        if (target.kind === 'official') {
            return this.projectStandaloneSkillAdded(await this.overlayOfficialMarketplaceState(await this.options.registryClient.listMarketplace(req)));
        }
        if (target.kind === 'user' && target.marketplace === MAC_APPS_MARKETPLACE) {
            const snapshot = await this.options.system.refreshLocalPluginsForMarketplace({
                reuseCached: true,
            });
            const summaries = await this.macApps.list(snapshot, req.keyword);
            return { ...marketplaceSummaryPage(summaries, req), tagDefinitions: [] };
        }
        if (target.kind === 'user')
            return this.listUserMarketplace(target.marketplace, req);
        const skillLimit = pageLimit(req.skillLimit ?? req.limit);
        const [standaloneSkills, localSnapshot] = await Promise.all([
            this.options.listStandaloneSkills({
                keyword: req.keyword,
                limit: skillLimit,
                cursor: req.skillCursor,
            }),
            this.options.system.refreshLocalPluginsForMarketplace({
                // The watcher invalidates this projection for real filesystem changes.
                // Search/filter/pagination must not repeatedly hash every local package.
                reuseCached: true,
            }),
        ]);
        const local = localMarketplacePage(localSnapshot, req, await this.describeInstalled(localSnapshot));
        return {
            plugins: local.plugins,
            nextCursor: local.nextCursor,
            hasMore: local.hasMore,
            pluginTotal: local.pluginTotal,
            marketplaceSkills: standaloneSkills.skills.map(localStandaloneSkillSummary),
            skillNextCursor: standaloneSkills.nextCursor,
            skillHasMore: standaloneSkills.hasMore,
        };
    }
    async getMarketplacePlugin(req) {
        const target = resolvePluginTarget(req);
        if (target.lifecycle === 'official') {
            const response = await this.options.registryClient.getMarketplace(req);
            if (!response.plugin)
                return response;
            const [installations, postInstall] = await Promise.all([
                this.options.system.listOfficialPluginInstallations(),
                installedOfficialPostInstall(this.options.system, response.plugin.summary.name),
            ]);
            return {
                ...response,
                plugin: {
                    ...response.plugin,
                    ...(response.plugin.skills && {
                        skills: overlayOfficialMarketplaceSkills(response.plugin.summary.name, response.plugin.skills, { computerUseSupported: this.options.computerUseSupported }),
                    }),
                    ...(postInstall ? { postInstall } : {}),
                    summary: overlayOfficialSummary(response.plugin.summary, installations, this.options.system.currentSnapshot, this.options.system.forbiddenPluginNames),
                },
            };
        }
        const localSnapshot = await this.options.system.refreshLocalPluginsForMarketplace({
            reuseCached: true,
        });
        const marketplace = userMarketplaceOf(target.selector);
        if (marketplace === MAC_APPS_MARKETPLACE) {
            return { plugin: await this.macApps.detail(target.selector.name, localSnapshot) };
        }
        if (marketplace) {
            return this.getUserMarketplacePlugin(localSnapshot, {
                name: target.selector.name,
                marketplace,
            });
        }
        const local = findLocalPlugin(localSnapshot, target.selector);
        if (!local)
            throw new PluginDesktopFacadeError('PLUGIN_NOT_FOUND');
        const states = await this.describeInstalled(localSnapshot);
        const plugin = catalogEntryDetail(undefined, {
            id: local.id,
            installed: local,
            ...stateOf(states, local.id),
        });
        if (!plugin)
            throw new PluginDesktopFacadeError('PLUGIN_NOT_FOUND');
        return { plugin: await this.withConnectorApps(plugin) };
    }
    async listInstalledPlugins(req) {
        const filter = normalizedKeyword(req.keyword);
        const limit = pageLimit(req.limit);
        const cursor = decodeInstalledCursor(req.cursor, filter);
        const [officialStates, localSnapshot] = await Promise.all([
            this.options.system.listOfficialPluginStates(),
            this.options.system.refreshLocalPluginsForMarketplace({
                // Management polling reads the watcher-maintained projection. A full
                // hash scan is reserved for a cache miss or explicit refresh.
                reuseCached: true,
            }),
        ]);
        const official = officialInstalledItems(officialStates, filter, localSnapshot, this.options.system.forbiddenPluginNames);
        const local = localInstalledItems(localSnapshot, filter, await this.describeInstalled(localSnapshot));
        return installedSnapshotPage([...official, ...local], filter, limit, cursor?.stage === 'snapshot' ? cursor.offset : 0);
    }
    async listEnabledPlugins(_req) {
        const snapshot = await this.readRosterSnapshot();
        const names = new Set();
        const plugins = snapshot.enabledPlugins.flatMap((plugin) => {
            const key = normalizedName(plugin.name);
            if (names.has(key))
                return [];
            names.add(key);
            return [
                {
                    name: plugin.name,
                    ...(plugin.displayName ? { displayName: plugin.displayName } : {}),
                    ...optionalPluginIcon(plugin),
                },
            ];
        });
        return { plugins };
    }
    async getPluginCapabilityReadiness(pluginName, options = {}) {
        const system = this.options.system;
        const read = () => evaluatePluginCapabilityReadiness(system.currentSnapshot, pluginName);
        const initial = read();
        if (initial.status !== 'loading')
            return initial;
        options.signal?.throwIfAborted();
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (result) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                unsubscribe();
                options.signal?.removeEventListener('abort', onAbort);
                result();
            };
            const onAbort = () => finish(() => reject(options.signal?.reason));
            const unsubscribe = system.subscribeSnapshotChanges(() => {
                const next = read();
                if (next.status !== 'loading')
                    finish(() => resolve(next));
            });
            const timer = setTimeout(() => finish(() => resolve(read())), options.timeoutMs ?? PLUGIN_CAPABILITY_READINESS_WAIT_MS);
            options.signal?.addEventListener('abort', onAbort, { once: true });
        });
    }
    async listEnabledPluginSkillSummaries() {
        const snapshot = await this.readRosterSnapshot();
        const enabledPlugins = new Map(snapshot.enabledPlugins.map((plugin) => [normalizedName(plugin.name), plugin]));
        const skills = snapshot.turnCapabilities.skills.flatMap((skill) => {
            const plugin = enabledPlugins.get(normalizedName(skill.pluginName));
            if (!plugin)
                return [];
            const runtimeName = skill.name.trim();
            const pluginName = skill.pluginName.trim();
            const skillName = runtimeName.startsWith(`${pluginName}:`)
                ? runtimeName.slice(pluginName.length + 1)
                : runtimeName;
            if (!runtimeName || !pluginName || !skillName)
                return [];
            return [
                {
                    runtimeName,
                    pluginName,
                    skillName,
                    ...(plugin.displayName ? { pluginDisplayName: plugin.displayName } : {}),
                    ...optionalPluginSkillIcon(plugin),
                    description: skill.description,
                },
            ];
        });
        return skills;
    }
    /**
     * Waits out an in-flight Renderer -> Main -> Utility auth handoff (`pending`),
     * then reads the published snapshot or the cold-start disk projection without
     * blocking on stdio MCP child startup.
     */
    async readRosterSnapshot() {
        await this.options.waitForOfficialAuth();
        return this.options.system.readReadyRosterSnapshot();
    }
    installPlugin(req) {
        return this.mutate(req, 'install');
    }
    uninstallPlugin(req) {
        return this.mutate(req, 'uninstall');
    }
    enablePlugin(req) {
        return this.mutate(req, 'enable');
    }
    disablePlugin(req) {
        return this.mutate(req, 'disable');
    }
    /** Updates a Plugin installed from a user-added Git marketplace, overwriting local edits. */
    updatePlugin(req) {
        return this.mutate(req, 'update');
    }
    async listPluginMarketplaces(_req) {
        const views = this.options.marketplaces ? await this.options.marketplaces.list() : [];
        return { marketplaces: [...builtInMarketplaces(), ...views.map(marketplaceInfo)] };
    }
    async addPluginMarketplace(req) {
        const result = await this.requireMarketplaces().add({
            source: req.source,
            ...(req.ref?.trim() ? { ref: req.ref.trim() } : {}),
            ...(req.sparsePaths?.length ? { sparsePaths: [...req.sparsePaths] } : {}),
        });
        return { marketplace: marketplaceInfo(result.marketplace), alreadyAdded: result.alreadyAdded };
    }
    async refreshPluginMarketplaces(req) {
        const name = req.marketplaceName?.trim()
            ? readUserMarketplaceName(req.marketplaceName)
            : undefined;
        const views = await this.requireMarketplaces().refresh(name);
        return { marketplaces: views.map(marketplaceInfo) };
    }
    async setPluginMarketplaceAutoUpdate(req) {
        const view = await this.requireMarketplaces().setAutoUpdate(readUserMarketplaceName(req.marketplaceName), req.autoUpdate);
        return { marketplace: marketplaceInfo(view) };
    }
    async removePluginMarketplace(req) {
        const result = await this.requireMarketplaces().remove(readUserMarketplaceName(req.marketplaceName));
        // Even a removal that stops at a failed plugin has committed the earlier uninstalls.
        for (const id of result.uninstalled) {
            await this.releaseMiniAppAfterUninstall('uninstall', false, id.name, 'local');
        }
        return {
            removed: result.removed,
            uninstalledPlugins: result.uninstalled.map(formatPluginId),
            failedPlugins: result.failed.map((failure) => ({
                pluginId: formatPluginId(failure.id),
                errorCode: failure.code,
            })),
        };
    }
    async previewGithubPlugin(req, signal) {
        if (!this.options.githubImporter) {
            throw new PluginDesktopFacadeError('PLUGIN_IMPORT_UNAVAILABLE');
        }
        const startedAt = Date.now();
        let status = 'success';
        try {
            const preview = await this.options.githubImporter.preview(req.url, signal, req.readmeLocale);
            return {
                source: preview.source,
                plugin: {
                    summary: {
                        ...pluginPackageSummary(preview.plugin, false, false),
                        marketplace: LOCAL_PLUGIN_MARKETPLACE,
                    },
                    skillCount: preview.plugin.skills.length,
                    mcpServerCount: preview.plugin.mcpServers.length,
                    hasStdioMcp: preview.plugin.mcpServers.some((server) => declaredTransport(server.configJson) === 'stdio'),
                    ...(preview.plugin.miniapp
                        ? {
                            miniApp: {
                                declaredPermissions: [...declaredMiniAppPermissions(preview.plugin.miniapp)],
                                ...(preview.plugin.miniapp.engines
                                    ? { mcodeVersionRequirement: preview.plugin.miniapp.engines.mcode }
                                    : {}),
                                ...(preview.readme
                                    ? {
                                        readme: {
                                            markdown: preview.readme.markdown,
                                            relativePath: preview.readme.relativePath,
                                        },
                                    }
                                    : {}),
                            },
                        }
                        : {}),
                },
                diagnostics: [...preview.plugin.diagnostics],
                packageSizeBytes: preview.packageSizeBytes,
                canImport: preview.canImport,
            };
        }
        catch (error) {
            status = signal?.aborted ? 'cancelled' : 'error';
            throw error;
        }
        finally {
            const tags = { status };
            this.options.metrics?.incr('plugin_github_preview_total', tags);
            this.options.metrics?.latency('plugin_github_preview_duration_ms', Date.now() - startedAt, tags);
        }
    }
    async importGithubPlugin(req) {
        const startedAt = Date.now();
        let status = 'success';
        try {
            const plugin = await this.options.system.importGithubPlugin(req.source);
            return {
                plugin: {
                    ...pluginPackageSummary(plugin, true, true),
                    marketplace: LOCAL_PLUGIN_MARKETPLACE,
                },
            };
        }
        catch (error) {
            status = 'error';
            throw error;
        }
        finally {
            const tags = { status };
            this.options.metrics?.incr('plugin_github_import_total', tags);
            this.options.metrics?.latency('plugin_github_import_duration_ms', Date.now() - startedAt, tags);
        }
    }
    async mutate(req, action) {
        const target = resolvePluginTarget(req);
        const sourceLabel = target.lifecycle;
        const startedAt = Date.now();
        let status = 'success';
        try {
            if (target.lifecycle === 'official') {
                // Official packages update through the Registry, never on request.
                if (action === 'update')
                    throw new PluginDesktopFacadeError('PLUGIN_UPDATE_UNSUPPORTED');
                return await this.mutateOfficial(req, action);
            }
            return await this.mutateLocal(target.selector, action);
        }
        catch (error) {
            status = 'error';
            throw error;
        }
        finally {
            const tags = { source: sourceLabel, action, status };
            this.options.metrics?.incr('plugin_mutation_total', tags);
            this.options.metrics?.latency('plugin_mutation_duration_ms', Date.now() - startedAt, tags);
        }
    }
    async mutateOfficial(req, action) {
        const authOutcome = await this.options.waitForOfficialAuth();
        if (authOutcome === 'logged_out') {
            throw new PluginDesktopFacadeError('PLUGIN_AUTH_REQUIRED');
        }
        if (authOutcome !== 'ready') {
            throw new PluginDesktopFacadeError('PLUGIN_AUTH_SYNC_TIMEOUT');
        }
        const scope = this.options.system.captureOfficialScope();
        if (!scope)
            throw new PluginDesktopFacadeError('PLUGIN_AUTH_REQUIRED');
        const requestedName = req.pluginName.trim();
        try {
            // Persist explicit withdrawal before dispatch: a committed response can be lost.
            if (action === 'disable' || action === 'uninstall') {
                await this.options.system.revokeOfficialSelection(requestedName, scope, action === 'uninstall' ? 'uninstalled' : 'disabled');
            }
            const response = await this.options.registryClient.mutate(requestedName, action);
            assertOfficialMutationResponse(response, requestedName);
            await this.options.system.applyOfficialMutation({
                pluginName: requestedName,
                installExists: response.installExists,
                enabled: response.enabled,
                installationPolicy: response.installationPolicy ?? PluginInstallationPolicy.USER_MANAGED,
                ...(response.package ? { package: response.package } : {}),
            }, scope);
            await this.releaseMiniAppAfterUninstall(action, response.installExists, requestedName, 'official');
            return await withInstallPostInstall(this.options.system, action, requestedName, response);
        }
        catch (error) {
            // Once the request is in flight, the registry may already have committed
            // even when validation, transport, download, or local publication fails.
            // Recover from the authoritative full state without delaying this error.
            this.options.system.requestOfficialRecovery(scope);
            throw error;
        }
    }
    /**
     * A confirmed uninstall drops the Mini App grants of every account (a reinstall starts afresh)
     * and releases what other owners keep for the Mini App.
     */
    async releaseMiniAppAfterUninstall(action, installExists, pluginName, source) {
        if (action !== 'uninstall' || installExists)
            return;
        // The uninstall is already committed, so release is best effort and never fails it.
        // A same-name copy, even disabled or withheld by the Host version gate, keeps the Mini App:
        // its source keeps the permission switches, and either source keeps the plugin-wide state.
        const remaining = await this.installedMiniAppSources(pluginName, source);
        if (!(source === 'local' ? remaining.local : remaining.official)) {
            try {
                this.options.system.miniAppPublication.forgetPermissions(pluginName, source);
            }
            catch (error) {
                this.options.logger?.warn({ pluginName, error: error instanceof Error ? error.message : String(error) }, 'Mini App uninstall could not forget its permission switches');
            }
        }
        if (remaining.local || remaining.official)
            return;
        try {
            await this.options.onMiniAppUninstalled?.(pluginName);
        }
        catch {
            // The composition root logs the hook's own failures.
        }
    }
    /** Which sources still install a Mini App named `pluginName`; unread sources count as none. */
    async installedMiniAppSources(pluginName, source) {
        // A local copy read before the official states failed still keeps the Mini App.
        let local = false;
        try {
            const system = this.options.system;
            await system.waitUntilReady();
            local = system.currentSnapshot.localPlugins.some((entry) => entry.name === pluginName &&
                entry.unavailableReason !== 'SOURCE_MISSING' &&
                Boolean((entry.authoredPlugin ?? entry.plugin).miniapp));
            // A remaining local copy already keeps the plugin-wide state; official is read only when
            // its permission switches or that state depend on it.
            const official = (source === 'official' || !local) &&
                (await system.listOfficialPluginStates()).some((entry) => entry.installation.installed &&
                    entry.installation.name === pluginName &&
                    Boolean(entry.plugin?.miniapp));
            return { local, official };
        }
        catch (error) {
            this.options.logger?.warn({ pluginName, error: error instanceof Error ? error.message : String(error) }, 'Mini App uninstall could not read the remaining Mini Apps; releasing it');
            return { local, official: false };
        }
    }
    async mutateLocal(selector, action) {
        const marketplace = userMarketplaceOf(selector);
        if (action === 'install') {
            // LOCAL packages arrive through files, Git import, or a user-added marketplace.
            if (!marketplace)
                throw new PluginDesktopFacadeError('LOCAL_PLUGIN_INSTALL_UNSUPPORTED');
            if (marketplace === MAC_APPS_MARKETPLACE) {
                const pkg = await this.macApps.read(selector.name);
                const installed = await this.options.system.localInstaller.link({
                    id: { name: pkg.name, marketplace },
                    rootPath: pkg.rootPath,
                });
                return {
                    source: InstalledPluginSource.LOCAL,
                    installExists: true,
                    enabled: installed.enabled,
                };
            }
            const installed = await this.requireMarketplaces().install({
                name: selector.name,
                marketplace,
            });
            return {
                source: InstalledPluginSource.LOCAL,
                installExists: true,
                enabled: installed.enabled,
            };
        }
        if (action === 'update')
            return this.updateLocal(selector);
        const result = action === 'uninstall'
            ? await this.options.system.uninstallLocalPlugin(selector)
            : await this.options.system.setLocalPluginEnabled(selector, action === 'enable');
        await this.releaseMiniAppAfterUninstall(action, result.installExists, selector.name, 'local');
        return {
            source: InstalledPluginSource.LOCAL,
            installExists: result.installExists,
            enabled: result.enabled,
        };
    }
    /** Only Plugins installed from a user-added marketplace can update on request. */
    async updateLocal(selector) {
        let id;
        const marketplace = userMarketplaceOf(selector);
        if (marketplace) {
            id = { name: selector.name, marketplace };
        }
        else {
            const snapshot = await this.options.system.refreshLocalPluginsForMarketplace({
                reuseCached: true,
            });
            const installed = findLocalPlugin(snapshot, selector);
            if (!installed)
                throw new PluginDesktopFacadeError('PLUGIN_NOT_FOUND');
            id = installed.id;
        }
        if (!isUserManagedPluginMarketplace(id.marketplace)) {
            throw new PluginDesktopFacadeError('PLUGIN_UPDATE_UNSUPPORTED');
        }
        const result = await this.requireMarketplaces().update(id);
        return {
            source: InstalledPluginSource.LOCAL,
            installExists: true,
            enabled: result.plugin.enabled,
            discardedLocalChanges: [...result.discardedLocalChanges],
        };
    }
    async listUserMarketplace(marketplace, req) {
        const service = this.requireMarketplaces();
        const category = categoryName(req.category);
        const limit = pageLimit(req.limit);
        if (req.category !== undefined && !category) {
            return { plugins: [], hasMore: false, pluginTotal: 0, marketplaceSkills: [] };
        }
        const keyword = req.keyword?.trim();
        const [page, localSnapshot] = await Promise.all([
            service.listEntries(marketplace, {
                ...(keyword ? { keyword } : {}),
                ...(category ? { category } : {}),
                ...(req.cursor ? { cursor: req.cursor } : {}),
                limit,
            }),
            this.options.system.refreshLocalPluginsForMarketplace({ reuseCached: true }),
        ]);
        const states = await this.describeInstalled(localSnapshot);
        return {
            plugins: page.entries.map((entry) => {
                const installed = findInstalledLocalPlugin(localSnapshot, entry.id);
                return catalogEntrySummary(entry, {
                    ...(installed ? { installed } : {}),
                    ...stateOf(states, entry.id),
                    ...holderOf(localSnapshot, entry.preview?.name ?? entry.id.name),
                });
            }),
            hasMore: page.hasMore,
            pluginTotal: page.total,
            ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
            marketplaceSkills: [],
            skillHasMore: false,
        };
    }
    async getUserMarketplacePlugin(localSnapshot, id) {
        const installed = findInstalledLocalPlugin(localSnapshot, id);
        const states = installed ? await this.describeInstalled(localSnapshot) : NO_MARKETPLACE_STATES;
        const entry = installed ? undefined : await this.requireMarketplaces().getEntry(id);
        const plugin = catalogEntryDetail(entry, {
            id,
            ...(installed ? { installed } : {}),
            ...stateOf(states, id),
            ...holderOf(localSnapshot, entry?.preview?.name ?? id.name),
        });
        if (!plugin)
            throw new PluginDesktopFacadeError('PLUGIN_NOT_FOUND');
        return { plugin: await this.withConnectorApps(plugin) };
    }
    /**
     * Local detail must work offline and signed out: the Connector catalog only decorates declared
     * providers, and any Cloud failure keeps the bare declaration.
     */
    async withConnectorApps(detail) {
        const catalog = this.options.connectorCatalog;
        if (!catalog || detail.apps.length === 0)
            return detail;
        try {
            return { ...detail, apps: withConnectorCatalog(detail.apps, await catalog.listConnectors()) };
        }
        catch {
            return detail;
        }
    }
    /** Marketplace facts are hints: listing never fails because they are unavailable. */
    async describeInstalled(snapshot) {
        const service = this.options.marketplaces;
        const plugins = snapshot.localPlugins.filter((plugin) => isUserManagedPluginMarketplace(plugin.id.marketplace));
        if (!service || plugins.length === 0)
            return NO_MARKETPLACE_STATES;
        try {
            return await service.describeInstalled(plugins.map(installedLocalPlugin));
        }
        catch {
            return NO_MARKETPLACE_STATES;
        }
    }
    requireMarketplaces() {
        if (!this.options.marketplaces) {
            throw new PluginDesktopFacadeError('PLUGIN_MARKETPLACE_UNAVAILABLE');
        }
        return this.options.marketplaces;
    }
    async overlayOfficialMarketplaceState(response) {
        const installations = await this.options.system.listOfficialPluginInstallations();
        const snapshot = this.options.system.currentSnapshot;
        return {
            ...response,
            plugins: response.plugins.map((plugin) => overlayOfficialSummary(plugin, installations, snapshot, this.options.system.forbiddenPluginNames)),
        };
    }
    async projectStandaloneSkillAdded(response) {
        if (!response.marketplaceSkills)
            return response;
        const installed = await this.options.standaloneSkillIdentities();
        return {
            ...response,
            marketplaceSkills: response.marketplaceSkills.map((item) => ({
                ...item,
                added: isStandaloneSkillAdded(item, installed),
            })),
        };
    }
}
function assertOfficialMutationResponse(response, requestedName) {
    if (response.source !== InstalledPluginSource.OFFICIAL) {
        throw new PluginDesktopFacadeError('PLUGIN_MUTATION_SOURCE_INVALID');
    }
    if (response.package && normalizedName(response.package.name) !== normalizedName(requestedName)) {
        throw new PluginDesktopFacadeError('PLUGIN_MUTATION_PACKAGE_INVALID');
    }
}
function localMarketplacePage(snapshot, req, states) {
    const filter = normalizedKeyword(req.keyword);
    const items = snapshot.localPlugins
        .filter((plugin) => pluginMatchesKeyword([plugin.id.name, plugin.name, plugin.displayName, plugin.description], filter))
        .map((plugin) => localMarketplaceSummary(plugin, states.get(pluginIdKey(plugin.id))));
    return marketplaceSummaryPage(items, req);
}
function marketplaceSummaryPage(summaries, req) {
    const filter = normalizedKeyword(req.keyword);
    const categoryKey = req.category ?? -1;
    const cursor = decodeLocalCursor(req.cursor, filter, categoryKey);
    const limit = pageLimit(req.limit);
    const items = req.category === undefined
        ? summaries
        : summaries.filter((item) => item.category === req.category);
    const offset = cursor?.offset ?? 0;
    const plugins = items.slice(offset, offset + limit);
    const nextOffset = offset + plugins.length;
    const hasMore = nextOffset < items.length;
    return {
        plugins,
        hasMore,
        pluginTotal: items.length,
        ...(hasMore
            ? {
                nextCursor: encodeCursor({
                    version: 1,
                    kind: 'marketplace-local',
                    filter,
                    category: categoryKey,
                    offset: nextOffset,
                }),
            }
            : {}),
    };
}
function installedSnapshotPage(items, filter, limit, offset) {
    const plugins = items.slice(offset, offset + limit);
    const nextOffset = offset + plugins.length;
    const hasMore = nextOffset < items.length;
    return {
        plugins,
        hasMore,
        ...(hasMore
            ? {
                nextCursor: encodeCursor({
                    version: 1,
                    kind: 'installed',
                    filter,
                    stage: 'snapshot',
                    offset: nextOffset,
                }),
            }
            : {}),
    };
}
function officialInstalledItems(states, filter, snapshot, forbiddenPluginNames) {
    return states.flatMap((state) => officialInstalledItem(state, filter, snapshot, forbiddenPluginNames));
}
function officialInstalledItem({ installation, plugin }, filter, snapshot, forbiddenPluginNames) {
    if (!pluginMatchesKeyword([installation.name, plugin?.displayName, plugin?.description], filter)) {
        return [];
    }
    return [toOfficialInstalledSummary(installation, plugin, snapshot, forbiddenPluginNames)];
}
function toOfficialInstalledSummary(installation, plugin, snapshot, forbiddenPluginNames) {
    return {
        name: installation.name,
        ...officialInstalledMetadata(installation, plugin),
        capabilities: officialInstalledCapabilities(plugin),
        source: InstalledPluginSource.OFFICIAL,
        enabled: installation.enabled,
        installationPolicy: effectiveInstallationPolicy(installation),
        category: plugin ? categoryId(plugin.category) : MarketplaceCategory.OTHER,
        ...officialIdentityFields(installation.name, snapshot, forbiddenPluginNames),
    };
}
function officialInstalledMetadata(installation, plugin) {
    const current = installation.package;
    return {
        ...(current?.version ? { version: current.version } : {}),
        ...(plugin?.displayName ? { displayName: plugin.displayName } : {}),
        ...(plugin?.description ? { description: plugin.description } : {}),
        ...(plugin?.author ? { author: plugin.author } : {}),
        ...(plugin ? optionalPluginIcon(plugin) : {}),
    };
}
function officialInstalledCapabilities(plugin) {
    return {
        appCount: plugin?.apps.length ?? 0,
        mcpServerCount: plugin?.mcpServers.length ?? 0,
        skillCount: plugin?.skills.length ?? 0,
        hookCount: plugin?.hooks?.length ?? 0,
        agentCount: plugin?.agents?.length ?? 0,
    };
}
function overlayOfficialSummary(summary, installations, snapshot, forbiddenPluginNames) {
    const installation = installations.find((item) => normalizedName(item.name) === normalizedName(summary.name));
    return {
        ...summary,
        installExists: installation?.installed ?? false,
        enabled: installation?.enabled ?? false,
        installationPolicy: installation
            ? effectiveInstallationPolicy(installation)
            : (summary.installationPolicy ?? PluginInstallationPolicy.USER_MANAGED),
        ...officialIdentityFields(summary.name, snapshot, forbiddenPluginNames),
    };
}
/** An official Plugin always wins its name when enabled; otherwise it names the holder. */
function officialIdentityFields(name, snapshot, forbiddenPluginNames) {
    return {
        marketplace: OFFICIAL_PLUGIN_MARKETPLACE,
        ...(forbiddenPluginNames.has(normalizedName(name))
            ? { unavailableReason: 'FORBIDDEN_BY_CONFIG' }
            : {}),
        ...nameOwnerField({ name, marketplace: OFFICIAL_PLUGIN_MARKETPLACE }, nameHolder(snapshot, name)),
    };
}
function localInstalledItems(snapshot, filter, states) {
    return snapshot.localPlugins.flatMap((plugin) => {
        if (!pluginMatchesKeyword([plugin.id.name, plugin.name, plugin.displayName, plugin.description], filter)) {
            return [];
        }
        const state = states.get(pluginIdKey(plugin.id));
        const summary = localMarketplaceSummary(plugin, state);
        return [
            {
                name: summary.name,
                ...(summary.version ? { version: summary.version } : {}),
                ...(summary.displayName ? { displayName: summary.displayName } : {}),
                ...(summary.description ? { description: summary.description } : {}),
                ...(summary.author ? { author: summary.author } : {}),
                ...(summary.iconUrl ? { iconUrl: summary.iconUrl } : {}),
                ...(summary.darkIconUrl ? { darkIconUrl: summary.darkIconUrl } : {}),
                capabilities: summary.capabilities,
                source: InstalledPluginSource.LOCAL,
                enabled: summary.enabled,
                installationPolicy: PluginInstallationPolicy.USER_MANAGED,
                category: summary.category,
                ...installedIdentityFields(plugin, state),
            },
        ];
    });
}
function stateOf(states, id) {
    const state = states.get(pluginIdKey(id));
    return state ? { state } : {};
}
function holderOf(snapshot, manifestName) {
    const holder = nameHolder(snapshot, manifestName);
    return holder ? { holder } : {};
}
function optionalPluginSkillIcon(plugin) {
    const icon = optionalPluginIcon(plugin);
    return {
        ...(icon.iconUrl ? { pluginIconUrl: icon.iconUrl } : {}),
        ...(icon.darkIconUrl ? { pluginDarkIconUrl: icon.darkIconUrl } : {}),
    };
}
function isStandaloneSkillAdded(item, installed) {
    const sourceUrl = item.sourceUrl?.trim();
    if (sourceUrl && installed.sourceUrls.has(sourceUrl))
        return true;
    return installed.names.has(normalizedName(item.name));
}
function normalizedKeyword(value) {
    return normalizedName(value ?? '');
}
function normalizedName(value) {
    return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}
/**
 * Usable means: enabled in the published snapshot and none of its MCP servers
 * still warming or failed to list. Tool bindings are not required (an MCP
 * server may legitimately list zero tools). App tools come from host
 * connectors and pure Skill Plugins only need enabling.
 */
function evaluatePluginCapabilityReadiness(snapshot, pluginName) {
    const key = normalizedName(pluginName);
    const owns = (name) => name !== undefined && normalizedName(name) === key;
    if (!snapshot.enabledPlugins.some((plugin) => owns(plugin.name)))
        return { status: 'loading' };
    const diagnostics = snapshot.diagnostics.filter((diagnostic) => owns(diagnostic.pluginName));
    const failedServers = diagnostics.flatMap((diagnostic) => diagnostic.code === 'MCP_SERVER_LIST_FAILED' ? [diagnostic.capabilityName ?? pluginName] : []);
    if (failedServers.length > 0)
        return { status: 'failed', failedServers };
    if (diagnostics.some((diagnostic) => diagnostic.code === 'MCP_SERVER_WARMING')) {
        return { status: 'loading' };
    }
    return { status: 'ready' };
}
//# sourceMappingURL=desktop-facade.js.map