import { BrowserWindow, app, net, powerMonitor, ipcMain, dialog } from "electron";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import logger_ from "../../utils/logger";
import { IPC_CHANNELS, DOMAIN_URL } from "../../config/constants";
import { isDev, isTest, isStaging, isComputeConnectorBuild, isInternalBuild, isInsideBuild } from "../../config/env";
import { getUserInfo, getDesktopConfig, onUserInfoChanged, onSwimLaneNameChanged } from "../../ipc/storage.ipc";
import { resolveRipgrepBinaryPath } from "../file/grep";
import { resolveLocalRuntimeDataDir } from "../local-runtime/data-dir";
import { resolveDesktopMcodeToolsHostBinDir } from "../mcode-tools";
import { setComputeConnectorEnabled, setComputeConnectorWorkActive } from "../power";
import { getHostDeviceName } from "../remote-control-bridge/device-name";
function resolveCurrentUserId(user) {
    const id = user?.realUserID?.trim() || user?.userID?.trim();
    return id ? id : undefined;
}
function parseExtraBizHeaders(raw) {
    return (raw ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .reduce((acc, pair) => {
        const i = pair.indexOf(':');
        if (i > 0)
            acc[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
        return acc;
    }, {});
}
function getComputeConnectorLaneHeaders(swimLaneName) {
    const lane = typeof swimLaneName === 'string' ? swimLaneName.trim() : '';
    if (!(isDev || isTest || isStaging) || !lane)
        return {};
    return { lane, bedrock_lane: lane, 'bedrock-lane': lane };
}
let modulePromise = null;
let activeMainConnectorClient = null;
/** Active in-flight command + background ShellJob count for quit confirmation. */
export function getActiveComputeConnectorWorkCount() {
    return activeMainConnectorClient?.getStatus().activeWorkCount ?? 0;
}
function importEsm(specifier) {
    if (process.env.VITEST === 'true') {
        return import(specifier);
    }
    // eslint-disable-next-line no-new-func -- Preserve native dynamic import in Electron's CJS main process.
    const dynamicImport = new Function('specifier', 'return import(specifier)');
    return dynamicImport(specifier);
}
function loadComputeConnectorModule() {
    if (!modulePromise) {
        modulePromise = importEsm('@mavis/compute-connector');
    }
    return modulePromise;
}
export function canUseComputeConnectorMainBuild(flags) {
    return !flags.isInsideBuild && Boolean(flags.isDev || flags.isTest || flags.isInternalBuild);
}
const CHANNELS = [
    IPC_CHANNELS.COMPUTE_CONNECTOR_GET_STATUS,
    IPC_CHANNELS.COMPUTE_CONNECTOR_UPDATE_SETTINGS,
    IPC_CHANNELS.COMPUTE_CONNECTOR_SELECT_WORKSPACE_DIR,
];
function broadcastStatus(status) {
    for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
            win.webContents.send(IPC_CHANNELS.COMPUTE_CONNECTOR_STATUS_CHANGED, status);
        }
    }
}
export async function setupComputeConnectorIPC(options) {
    const enabledInBuild = options.buildEnabled ??
        (isComputeConnectorBuild ||
            canUseComputeConnectorMainBuild({
                isDev: isDev,
                isTest: isTest,
                isInternalBuild: isInternalBuild,
                isInsideBuild: isInsideBuild,
            }));
    if (!enabledInBuild) {
        return {
            shutdown: async () => undefined,
        };
    }
    const mod = await (options.loadModule ?? loadComputeConnectorModule)();
    const resolvedDataDir = (() => {
        if (options.dataDir)
            return options.dataDir;
        try {
            return resolveLocalRuntimeDataDir();
        }
        catch {
            return app.getPath('userData');
        }
    })();
    const controlPaths = mod.resolveConnectorControlPaths(resolvedDataDir);
    const settingsFile = options.settingsFilePath ?? controlPaths.settingsPath;
    const ownerFile = options.settingsFilePath
        ? path.join(path.dirname(options.settingsFilePath), 'owner.json')
        : controlPaths.ownerPath;
    if (!options.settingsFilePath) {
        const legacyUserDataSettings = path.join(app.getPath('userData'), 'compute-connector', 'settings.json');
        await mod.migrateLegacyConnectorSettingsIfNeeded(settingsFile, legacyUserDataSettings);
    }
    // If a detached TUI connector daemon was holding this machine's connection before
    // Desktop launched, ask it to step down cleanly so Desktop takes over without WSS ping-pong.
    const existingLease = await mod.readConnectorOwnerLease(ownerFile);
    if (existingLease &&
        existingLease.ownerKind === 'tui-daemon' &&
        existingLease.pid !== process.pid &&
        mod.isConnectorOwnerLeaseAlive(existingLease)) {
        try {
            process.kill(existingLease.pid, 'SIGTERM');
            await new Promise((r) => setTimeout(r, 150));
        }
        catch {
            // Daemon already exited
        }
    }
    let settingsWriteChain = Promise.resolve();
    let lastWrittenMtimeMs = 0;
    const persistSettings = (nextSettings) => {
        const task = settingsWriteChain.then(async () => {
            await mod.writePersistedConnectorSettings(settingsFile, nextSettings);
            const st = await stat(settingsFile).catch(() => null);
            if (st)
                lastWrittenMtimeMs = st.mtimeMs;
        });
        settingsWriteChain = task.catch(() => undefined);
        return task;
    };
    const persisted = await mod.readPersistedConnectorSettings(settingsFile);
    const deviceId = persisted.deviceId?.trim() || randomUUID();
    const resolveHost = options.resolveDefaultDeviceName ?? getHostDeviceName;
    const defaultName = (await resolveHost())?.trim() || os.hostname() || 'My Computer';
    const initialUserId = resolveCurrentUserId(getUserInfo());
    const accountChangedAcrossRestart = Boolean(persisted.userId && initialUserId && persisted.userId !== initialUserId);
    const { workspaceRoot, migratedLegacy: migratedLegacyWorkspace } = mod.normalizeConnectorWorkspaceRoot(persisted.workspaceRoot);
    const enabled = accountChangedAcrossRestart ? false : persisted.enabled === true;
    const initialEnvId = accountChangedAcrossRestart
        ? undefined
        : persisted.envId?.trim() || undefined;
    if (!persisted.deviceId || accountChangedAcrossRestart || migratedLegacyWorkspace) {
        await persistSettings({
            deviceId,
            ...(initialEnvId ? { envId: initialEnvId } : {}),
            ...(initialUserId ? { userId: initialUserId } : {}),
            enabled,
            ...(persisted.customName ? { customName: persisted.customName } : {}),
            workspaceRoot,
        }).catch(() => undefined);
    }
    else {
        const st = await stat(settingsFile).catch(() => null);
        if (st)
            lastWrittenMtimeMs = st.mtimeMs;
    }
    const logger = {
        info: (msg) => logger_.info(msg),
        warn: (msg) => logger_.warn(msg),
        error: (msg) => logger_.error(msg),
    };
    let client = options.client;
    if (!client) {
        const baseUrl = process.env.COMPUTE_CONNECTOR_BASE_URL ?? DOMAIN_URL;
        const extraEnvHeaders = parseExtraBizHeaders(process.env.COMPUTE_CONNECTOR_BIZ_HEADERS);
        const initialSettings = {
            ...(initialEnvId ? { envId: initialEnvId } : {}),
            enabled,
            deviceId,
            defaultName,
            ...(persisted.customName ? { customName: persisted.customName } : {}),
            workspaceRoot,
            clientVersion: options.appVersion ?? app.getVersion(),
        };
        const extraPathDirs = [
            resolveDesktopMcodeToolsHostBinDir(resolvedDataDir),
            path.join(resolvedDataDir, 'bin'),
        ].filter(Boolean);
        try {
            const rgBin = resolveRipgrepBinaryPath();
            if (rgBin)
                extraPathDirs.push(path.dirname(rgBin));
        }
        catch {
            // ripgrep optional in test environments
        }
        client = new mod.ComputeConnectorClient({
            initialSettings,
            logger,
            computeDataDir: path.join(resolvedDataDir, 'compute'),
            ...(extraPathDirs.length > 0 ? { extraPathDirs } : {}),
            collectRecentWorkspaces: async () => {
                const cfg = getDesktopConfig();
                const rawList = Array.isArray(cfg?.recentWorkspaces) ? cfg.recentWorkspaces : [];
                const out = [];
                for (const entry of rawList) {
                    const rawPath = typeof entry === 'string'
                        ? entry.trim()
                        : entry &&
                            typeof entry === 'object' &&
                            typeof entry.path === 'string'
                            ? entry.path.trim()
                            : '';
                    if (!rawPath)
                        continue;
                    const st = await stat(rawPath).catch(() => null);
                    if (!st || !st.isDirectory())
                        continue;
                    const rawName = entry &&
                        typeof entry === 'object' &&
                        typeof entry.name === 'string'
                        ? entry.name.trim()
                        : '';
                    const lastOpened = entry &&
                        typeof entry === 'object' &&
                        typeof entry.lastOpenedAt === 'number'
                        ? entry.lastOpenedAt
                        : undefined;
                    out.push({
                        path: rawPath,
                        name: rawName || path.basename(rawPath) || rawPath,
                        ...(lastOpened !== undefined ? { last_opened_at_ms: lastOpened } : {}),
                    });
                    if (out.length >= 20)
                        break;
                }
                return out;
            },
            fetchImpl: ((input, init) => net.fetch(input instanceof URL ? input.toString() : input, init)),
            getAuthContext: async () => {
                let accessToken;
                try {
                    const lease = await options.sharedAuthSession.getAccessToken(30000);
                    accessToken = lease?.accessToken?.trim() || undefined;
                }
                catch {
                    accessToken = undefined;
                }
                const laneHeaders = getComputeConnectorLaneHeaders(getDesktopConfig().swimLaneName);
                return {
                    baseUrl,
                    userId: resolveCurrentUserId(getUserInfo()),
                    accessToken,
                    extraHeaders: { ...laneHeaders, ...extraEnvHeaders },
                };
            },
        });
    }
    activeMainConnectorClient = client;
    const instanceId = randomUUID();
    const startedAtMs = Date.now();
    const refreshOwnerLease = (snap = client.getStatus()) => {
        void mod
            .writeConnectorOwnerLease(ownerFile, {
            schemaVersion: 1,
            ownerKind: 'electron',
            pid: process.pid,
            instanceId,
            startedAtMs,
            updatedAtMs: Date.now(),
            status: mod.toOwnerStatusSummary(snap),
        })
            .catch(() => undefined);
    };
    const syncPowerAssertions = (snap) => {
        setComputeConnectorEnabled(snap.enabled);
        setComputeConnectorWorkActive((snap.activeWorkCount ?? 0) > 0);
    };
    let ownerUserId = initialUserId ?? persisted.userId;
    let currentUserId = initialUserId;
    const persistKeyFor = (s) => JSON.stringify({
        enabled: s.enabled,
        envId: s.envId ?? null,
        customName: s.customName ?? null,
        workspaceRoot: s.workspaceRoot,
    });
    let lastPersistedKey = persistKeyFor({
        enabled,
        envId: initialEnvId,
        customName: persisted.customName,
        workspaceRoot,
    });
    syncPowerAssertions(client.getStatus());
    refreshOwnerLease();
    const ownerHeartbeatTimer = setInterval(() => refreshOwnerLease(), mod.CONNECTOR_OWNER_HEARTBEAT_MS);
    ownerHeartbeatTimer.unref?.();
    // Watch shared settings.json so CLI/TUI commands ('mcode connector enable/disable/rename/disconnect')
    // take effect immediately while Desktop owns the connection in the background.
    const externalSettingsWatchTimer = setInterval(() => {
        void (async () => {
            const st = await stat(settingsFile).catch(() => null);
            if (!st || st.mtimeMs <= lastWrittenMtimeMs)
                return;
            lastWrittenMtimeMs = st.mtimeMs;
            const disk = await mod.readPersistedConnectorSettings(settingsFile);
            const cur = client.getStatus();
            if (disk.pendingUnregister) {
                const cleared = await client.updateSettings({ unregister: true }).catch(() => cur);
                lastPersistedKey = persistKeyFor(cleared);
                const uid = resolveCurrentUserId(getUserInfo()) ?? ownerUserId;
                await persistSettings({
                    deviceId: cleared.deviceId,
                    ...(cleared.envId ? { envId: cleared.envId } : {}),
                    ...(uid ? { userId: uid } : {}),
                    enabled: cleared.enabled,
                    ...(cleared.customName ? { customName: cleared.customName } : {}),
                    workspaceRoot: cleared.workspaceRoot,
                });
                return;
            }
            const nextKey = persistKeyFor({
                enabled: disk.enabled === true,
                envId: disk.envId ?? cur.envId,
                customName: disk.customName,
                workspaceRoot: disk.workspaceRoot || cur.workspaceRoot,
            });
            if (nextKey === persistKeyFor(cur))
                return;
            lastPersistedKey = nextKey;
            await client.updateSettings({
                ...(disk.envId ? { envId: disk.envId } : {}),
                enabled: disk.enabled === true,
                customName: disk.customName ?? null,
                ...(disk.customName === undefined && cur.customName ? { resetToDefaultName: true } : {}),
                ...(disk.workspaceRoot ? { workspaceRoot: disk.workspaceRoot } : {}),
            });
        })().catch(() => undefined);
    }, 2000);
    externalSettingsWatchTimer.unref?.();
    const unsubscribeStatus = client.subscribe((snap) => {
        syncPowerAssertions(snap);
        refreshOwnerLease(snap);
        broadcastStatus(snap);
        const nextKey = persistKeyFor(snap);
        if (nextKey !== lastPersistedKey) {
            lastPersistedKey = nextKey;
            const persistedUid = resolveCurrentUserId(getUserInfo()) ?? ownerUserId;
            void persistSettings({
                deviceId: snap.deviceId,
                ...(snap.envId ? { envId: snap.envId } : {}),
                ...(persistedUid ? { userId: persistedUid } : {}),
                enabled: snap.enabled,
                ...(snap.customName ? { customName: snap.customName } : {}),
                workspaceRoot: snap.workspaceRoot,
            }).catch(() => undefined);
        }
    });
    const onSystemResume = () => {
        client.notifySystemResumed();
    };
    powerMonitor?.on?.('resume', onSystemResume);
    const unsubscribeUser = onUserInfoChanged(() => {
        const nextUserId = resolveCurrentUserId(getUserInfo());
        if (nextUserId === currentUserId) {
            return;
        }
        currentUserId = nextUserId;
        if (!nextUserId) {
            client.notifyAuthOrLaneChanged();
            return;
        }
        if (ownerUserId && nextUserId !== ownerUserId) {
            ownerUserId = nextUserId;
            client.notifyAuthOrLaneChanged();
            if (client.getStatus().enabled) {
                void (async () => {
                    try {
                        const status = await client.updateSettings({ enabled: false });
                        lastPersistedKey = persistKeyFor(status);
                        await persistSettings({
                            deviceId: status.deviceId,
                            userId: nextUserId,
                            enabled: false,
                            ...(status.customName ? { customName: status.customName } : {}),
                            workspaceRoot: status.workspaceRoot,
                        });
                    }
                    catch {
                        // ignore
                    }
                })();
            }
            return;
        }
        ownerUserId = nextUserId;
        client.notifyAuthOrLaneChanged();
    });
    const unsubscribeLane = onSwimLaneNameChanged(() => client.notifyAuthOrLaneChanged());
    for (const ch of CHANNELS) {
        ipcMain.removeHandler(ch);
    }
    ipcMain.handle(IPC_CHANNELS.COMPUTE_CONNECTOR_GET_STATUS, () => client.getStatus());
    ipcMain.handle(IPC_CHANNELS.COMPUTE_CONNECTOR_UPDATE_SETTINGS, async (_event, patch) => {
        const status = await client.updateSettings(patch ?? {});
        lastPersistedKey = persistKeyFor(status);
        const resolvedUid = resolveCurrentUserId(getUserInfo());
        currentUserId = resolvedUid;
        const persistedUid = resolvedUid ?? ownerUserId;
        if (persistedUid)
            ownerUserId = persistedUid;
        await persistSettings({
            deviceId: status.deviceId,
            ...(status.envId ? { envId: status.envId } : {}),
            ...(persistedUid ? { userId: persistedUid } : {}),
            enabled: status.enabled,
            ...(status.customName ? { customName: status.customName } : {}),
            workspaceRoot: status.workspaceRoot,
        }).catch((err) => logger.warn(`[compute-connector] persist settings failed: ${String(err)}`));
        return status;
    });
    ipcMain.handle(IPC_CHANNELS.COMPUTE_CONNECTOR_SELECT_WORKSPACE_DIR, async (event) => {
        const owner = BrowserWindow.fromWebContents(event.sender) ?? undefined;
        const currentRoot = client.getStatus().workspaceRoot;
        const result = owner
            ? await dialog.showOpenDialog(owner, {
                defaultPath: currentRoot,
                properties: ['openDirectory', 'createDirectory'],
            })
            : await dialog.showOpenDialog({
                defaultPath: currentRoot,
                properties: ['openDirectory', 'createDirectory'],
            });
        if (result.canceled || !result.filePaths?.[0])
            return null;
        return result.filePaths[0];
    });
    await client.start();
    return {
        shutdown: async () => {
            clearInterval(ownerHeartbeatTimer);
            clearInterval(externalSettingsWatchTimer);
            powerMonitor?.removeListener?.('resume', onSystemResume);
            unsubscribeStatus();
            unsubscribeUser();
            unsubscribeLane();
            setComputeConnectorEnabled(false);
            setComputeConnectorWorkActive(false);
            if (activeMainConnectorClient === client) {
                activeMainConnectorClient = null;
            }
            for (const ch of CHANNELS) {
                ipcMain.removeHandler(ch);
            }
            await client.stop();
            await mod.releaseConnectorOwnerLease(ownerFile, instanceId).catch(() => undefined);
        },
    };
}
