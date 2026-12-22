import { shell, powerMonitor, ipcMain, webContents, dialog } from "electron";
import { sshProjectIdFromRuntimeId } from "@mavis/shared/desktop-runtime";
import { isSensitivePath } from "@mavis/shared/sensitive-paths";
import { sshExternalOpenPolicy } from "@mavis/shared/ssh-external-open";
import * as node_path_1 from "node:path";
import { IPC_CHANNELS } from "../config/constants";
import { isDev } from "../config";
import { bindUtilityRuntimeRendererWebContentsLifecycle } from "../modules/local-runtime/utility/renderer-lifecycle";
import { registerSshPeerSource } from "../modules/local-runtime/utility/ssh-peer-broker";
import { createPersistentSshProjectRepository } from "../modules/ssh-runtime/project-repository";
import { SshAttachmentUploader, hashLocalAttachment } from "../modules/ssh-runtime/attachment-upload";
import { SshFileDownloader } from "../modules/ssh-runtime/file-download";
import { SshDataPlaneRegistry } from "../modules/ssh-runtime/ssh-data-plane-registry";
import { SshPortForwardRegistry } from "../modules/ssh-runtime/ssh-port-forward";
import { SshPreviewRelayRegistry } from "../modules/ssh-runtime/ssh-preview-relay";
import { SshTransferRegistry } from "../modules/ssh-runtime/transfer-registry";
import { ProjectRuntimeRegistry } from "../modules/ssh-runtime/project-runtime-registry";
import { SshRemotePreviewStaging } from "../modules/ssh-runtime/remote-preview-staging";
import { SshMaterializationCache, createSshRealPathResolver } from "../modules/ssh-runtime/ssh-materialization-cache";
import { resolveLocalRuntimeDataDir } from "../modules/local-runtime/data-dir";
import { setSshPerfSink, shouldEnableSshPerf } from "../modules/ssh-runtime/perf";
import { SshProjectService } from "../modules/ssh-runtime/project-service";
import { SshCanonicalWorkspaceResolver } from "../modules/ssh-runtime/canonical-workspace";
import { getCategoryLogger } from "../utils/logger";
import { getTerminalManager } from "../modules/terminal";
import { getLocalServerRegistry } from "../modules/local-servers/registry";
import { registerProjectRuntimeMediaRequestHandler } from "../modules/protocol/project-runtime-media";
import { writeFileListToClipboard, setOnClipboardFilesReplaced } from "../modules/file/copy-files-to-clipboard";
import { checkSshWorkspaceAvailability } from "../modules/ssh-runtime/workspace-availability";
import { sshExecution } from "../modules/ssh-runtime/ssh-execution";
const logger = getCategoryLogger('archon', 'ssh-projects');
const perfLogger = getCategoryLogger('main', 'ssh-perf');
/**
 * A directory listing reports more failure kinds than a workspace probe does. Everything a
 * probe could not report before stays `probe_failed`, so project creation behaves as it did.
 */
function toWorkspaceProbeStatus(status) {
    switch (status) {
        case 'ready':
            return 'ready';
        case 'workspace_not_found':
            return 'workspace_not_found';
        case 'ssh_not_found':
            return 'ssh_not_found';
        case 'auth_failed':
            return 'auth_failed';
        case 'host_key_untrusted':
            return 'host_key_untrusted';
        case 'unreachable':
            return 'unreachable';
        case 'credential_unavailable':
            return 'credential_unavailable';
        case 'credential_storage_unavailable':
            return 'credential_storage_unavailable';
        case 'command_timeout':
            return 'command_timeout';
        case 'channel_invalid':
            return 'channel_invalid';
        case 'cancelled':
            return 'cancelled';
        default:
            return 'probe_failed';
    }
}
/** Registers project CRUD and project-scoped Runtime transport boundaries. */
export function setupSshProjectsIPC(options) {
    // Perf records are opt-out in dev and opt-in elsewhere; installing the sink
    // here is what turns the instrumentation on across both SSH lanes.
    setSshPerfSink(shouldEnableSshPerf(isDev) ? { info: (message) => perfLogger.info(message) } : null);
    const repository = options.repository ?? createPersistentSshProjectRepository();
    /** Set once the resolver exists; a host snapshot never arrives before setup returns. */
    let resolveCanonicalWorkspaces = () => undefined;
    const registry = options.registry ??
        new ProjectRuntimeRegistry({
            repository,
            connections: options.connections,
            appVersion: options.appVersion,
            onHostSnapshot: (host, snapshot, probe) => {
                options.onHostSnapshot?.(host, snapshot, probe);
                if (snapshot.state === 'ready')
                    resolveCanonicalWorkspaces(host);
            },
            openAuthorizationUrl: options.openAuthorizationUrl,
            repairDedicatedServer: options.repairDedicatedServer,
            logger: {
                info: (message) => logger.info(message),
                warn: (message) => logger.warn(message),
                error: (message) => logger.error(message),
            },
        });
    const service = options.service ??
        new SshProjectService(repository, {
            probeHost: (connection) => registry.ensureHost(connection.alias),
            probeWorkspace: async (connection, path) => {
                const result = await registry.listDirectories(connection.alias, path);
                if (result.status === 'ready')
                    return { status: 'ready', workspaceDir: result.path };
                return { status: toWorkspaceProbeStatus(result.status) };
            },
        }, options.connections);
    const attachmentUploader = options.attachmentUploader ?? new SshAttachmentUploader(repository, options.connections);
    const fileDownloader = options.fileDownloader ?? new SshFileDownloader(repository, options.connections);
    const transfers = new SshTransferRegistry(IPC_CHANNELS.SSH_PROJECTS_TRANSFER_PROGRESS);
    const dataPlanes = new SshDataPlaneRegistry(options.connections, repository);
    const portForwards = new SshPortForwardRegistry(options.connections, repository);
    const portForwardSweep = setInterval(() => portForwards.sweep(), 60000);
    portForwardSweep.unref?.();
    const previewRelays = new SshPreviewRelayRegistry(repository, (runtimeId, request) => registry.fetchRuntime(runtimeId, request));
    // Dev servers printed in SSH terminals are probed and opened through these forwards.
    getLocalServerRegistry().setForwarder((runtimeId, remotePort) => portForwards.open({ runtimeId, remotePort }));
    const chooseDownloadPath = options.chooseDownloadPath ?? showDownloadSaveDialog;
    /** The rest of a file over the data channel, written in order; false keeps the Runtime. */
    const restOverDataChannel = (runtimeId, workspaceDir, filePath) => async ({ offset, size, signal, write }) => {
        const projectId = sshProjectIdFromRuntimeId(runtimeId);
        if (!projectId)
            return false;
        // A failed local write (for example a full disk) stops the read; the caller's cancel too.
        const reading = new AbortController();
        const stopReading = () => reading.abort();
        if (signal.aborted)
            stopReading();
        else
            signal.addEventListener('abort', stopReading, { once: true });
        // Chunks arrive synchronously and in order; writes are chained so none overlap. There is
        // no backpressure: `read` delivers through a synchronous callback, so chunks already on
        // the wire queue here until written. Every link handles its own failure, so a failed
        // write never becomes an unhandled rejection and later chunks are dropped.
        let written = Promise.resolve();
        let writeFailed = false;
        let writeError;
        let result;
        try {
            result = await dataPlanes.read({
                projectId,
                workspace: workspaceDir,
                path: node_path_1.posix.join(workspaceDir, filePath),
                offset,
                expectedSize: size,
                priority: 'foreground',
            }, (bytes) => {
                if (writeFailed)
                    return;
                written = written
                    .then(() => (writeFailed ? undefined : write(bytes)))
                    .catch((error) => {
                    if (writeFailed)
                        return;
                    writeFailed = true;
                    writeError = error;
                    stopReading();
                });
                return written;
            }, reading.signal);
        }
        finally {
            signal.removeEventListener('abort', stopReading);
            await written;
        }
        // The caller reports the write failure; the read only ended because of it.
        if (writeFailed)
            throw writeError;
        if (!result.success) {
            logger.info(`[SshMaterialization] data channel unavailable (${result.error}); using Runtime`);
            return false;
        }
        return true;
    };
    let clipboardLeases = [];
    const releaseClipboardLeases = async () => {
        const previous = clipboardLeases;
        clipboardLeases = [];
        await Promise.all(previous.map((lease) => lease.release()));
    };
    const materialization = new SshMaterializationCache({
        root: options.materializationRoot ?? node_path_1.default.join(resolveLocalRuntimeDataDir(), 'cache', 'ssh-files'),
        hostOf: (runtimeId, workspaceDir) => {
            const projectId = registry.projectIdForWorkspace(runtimeId, workspaceDir);
            return projectId ? (repository.getRuntimeTarget(projectId)?.host ?? null) : null;
        },
        stream: ({ runtimeId, workspaceDir, filePath, ...streamOptions }) => registry.streamWorkspaceFile(runtimeId, workspaceDir, filePath, {
            ...streamOptions,
            readRest: restOverDataChannel(runtimeId, workspaceDir, filePath),
        }),
        isSensitive: isSensitivePath,
        resolveRealPath: options.resolveMaterializationRealPath ??
            createSshRealPathResolver({ projects: repository, planes: dataPlanes }),
        onReclaimablePressure: releaseClipboardLeases,
    });
    const openSystemPath = options.openSystemPath ?? ((target) => shell.openPath(target));
    /** A file outside every workspace: the Runtime cannot read it, so the copy comes over SSH. */
    const acquireHostFileCopy = (input, resolved, transfer) => {
        // The copy must come from the machine the file was resolved on.
        const expectedIdentityRevision = options.connections.getIdentityRevision(resolved.target.host);
        return materialization.acquireHostFile({
            remotePath: resolved.remotePath,
            probe: (signal) => fileDownloader.probe(input, signal ? { signal } : {}),
            download: (localPath, downloadOptions) => fileDownloader.download(input, localPath, {
                ...downloadOptions,
                expectedIdentityRevision,
            }),
        }, { signal: transfer.signal, onProgress: transfer.onProgress });
    };
    const previewStaging = new SshRemotePreviewStaging({
        registry,
        materialize: async (input) => {
            const result = await materialization.acquire(input);
            return result.ok ? result.file : null;
        },
        logger: {
            info: (message) => logger.info(message),
            warn: (message) => logger.warn(message),
        },
    });
    const lifecycleBoundRenderers = new WeakSet();
    const bindRenderer = (sender) => {
        if (lifecycleBoundRenderers.has(sender))
            return;
        bindUtilityRuntimeRendererWebContentsLifecycle(sender, (rendererId, reason) => {
            registry.disconnectRenderer(rendererId, reason);
        });
        lifecycleBoundRenderers.add(sender);
    };
    const onResume = () => registry.recoveryHint('resume');
    const onOnline = () => registry.recoveryHint('online');
    const onActiveProject = (event, runtimeId) => {
        bindRenderer(event.sender);
        registry.setActiveRuntime(event.sender.id, runtimeId);
    };
    powerMonitor.on('resume', onResume);
    ipcMain.on(IPC_CHANNELS.PROJECT_RUNTIME_NETWORK_ONLINE, onOnline);
    ipcMain.on(IPC_CHANNELS.PROJECT_RUNTIME_ACTIVE_PROJECT, onActiveProject);
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_LIST, () => service.list());
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_CREATE, async (_event, input) => {
        const result = await service.create(input);
        // The host is connected by now; a folder reached through a link learns its physical path.
        if (result.success)
            void canonicalWorkspaces.resolveHost(result.project.host);
        return result;
    });
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_UPDATE, (_event, input) => service.update(input));
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_REMOVE, async (_event, projectId) => {
        if (typeof projectId !== 'string')
            return service.remove(projectId);
        const project = service.list().find((candidate) => candidate.id === projectId);
        if (!project)
            return service.remove(projectId);
        const resumeTerminals = getTerminalManager().suspendRuntime(project.runtimeId);
        try {
            await registry.releaseProject(projectId);
            return service.remove(projectId);
        }
        finally {
            resumeTerminals();
        }
    });
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_HASH_LOCAL_ATTACHMENT, (_event, path) => hashLocalAttachment(path));
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_UPLOAD_ATTACHMENT, (event, input) => transfers.run(event.sender, transferIdOf(input), (transfer) => attachmentUploader.upload(input, transfer)));
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_DOWNLOAD_FILE, async (event, input) => {
        const resolved = fileDownloader.resolve(input);
        if (!resolved)
            return { success: false, error: 'invalid_input' };
        // The dialog can stay open while the connection is edited; the download must still go to
        // the machine the user picked the file from.
        const expectedIdentityRevision = options.connections.getIdentityRevision(resolved.target.host);
        // Main chooses the destination; a renderer never names a path on this Desktop. Any readable
        // regular file of the user's own account may be downloaded, `.env` and keys included: the
        // user picked the file and the destination.
        const localPath = await chooseDownloadPath(event, node_path_1.posix.basename(resolved.remotePath));
        if (!localPath)
            return { success: false, error: 'cancelled' };
        return transfers.run(event.sender, transferIdOf(input), (transfer) => fileDownloader.download(input, localPath, { ...transfer, expectedIdentityRevision }));
    });
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_OPEN_FILE, async (event, input) => {
        const resolved = fileDownloader.resolve(input);
        if (!resolved)
            return { success: false, error: 'invalid_input' };
        // Main decides again: a renderer that skipped its own check still cannot run code here.
        // Sensitive names are not refused: opening is a download the user asked for.
        if (sshExternalOpenPolicy(resolved.remotePath) !== 'allowed')
            return { success: false, error: 'blocked_type' };
        const { runtimeId } = input;
        return transfers.run(event.sender, transferIdOf(input), async (transfer) => {
            let result = resolved.scope === 'host'
                ? await acquireHostFileCopy(input, resolved, transfer)
                : await materialization.acquire({
                    runtimeId,
                    workspaceDir: resolved.workspaceDir,
                    filePath: node_path_1.posix.relative(resolved.workspaceDir, resolved.remotePath),
                    signal: transfer.signal,
                    onProgress: transfer.onProgress,
                    purpose: 'external',
                });
            // A workspace link to a file outside the workspace opens that real file, as a download
            // would: the Runtime only serves workspace files, so the copy comes over SSH instead.
            if (!result.ok && result.error === 'outside_workspace' && !transfer.signal.aborted) {
                result = await acquireHostFileCopy(input, resolved, transfer);
            }
            if (!result.ok)
                return { success: false, error: result.error };
            try {
                // The renderer may have moved on while the copy was transferring; do not open it then.
                if (transfer.signal.aborted)
                    return { success: false, error: 'cancelled' };
                const error = await openSystemPath(result.file.path);
                return error === '' ? { success: true } : { success: false, error: 'open_failed' };
            }
            catch {
                return { success: false, error: 'open_failed' };
            }
            finally {
                // The copy stays cached until evicted; the app that opened it keeps its handle.
                await result.file.release();
            }
        });
    });
    const writeClipboardFiles = options.writeClipboardFiles ?? writeFileListToClipboard;
    setOnClipboardFilesReplaced(() => {
        void releaseClipboardLeases();
    });
    /**
     * Copy SSH files to this Desktop's clipboard. Each file is resolved and copied exactly as for
     * opening it (same project, host and identity checks), except that program types are allowed:
     * a pasted copy is never run. Copies are private and read-only (0400 in 0700 directories).
     */
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_COPY_FILES_TO_CLIPBOARD, async (event, input) => {
        const record = input && typeof input === 'object' && !Array.isArray(input)
            ? input
            : null;
        const paths = record?.paths;
        if (!record || !Array.isArray(paths) || paths.length === 0 || paths.length > 64) {
            return { success: false, error: 'invalid_input' };
        }
        const requests = paths.map((path) => ({
            runtimeId: record.runtimeId,
            workspaceDir: record.workspaceDir,
            path,
        }));
        const resolvedFiles = requests.map((request) => fileDownloader.resolve(request));
        if (resolvedFiles.some((resolved) => !resolved))
            return { success: false, error: 'invalid_input' };
        const resolved = resolvedFiles;
        const host = resolved[0].target.host;
        if (resolved.some((file) => file.target.host !== host))
            return { success: false, error: 'invalid_input' };
        const expectedIdentityRevision = options.connections.getIdentityRevision(host);
        const { runtimeId } = record;
        return transfers.run(event.sender, transferIdOf(input), async (transfer) => {
            const copies = [];
            try {
                for (const [index, file] of resolved.entries()) {
                    const request = requests[index];
                    const hostCopy = () => materialization.acquireHostFile({
                        remotePath: file.remotePath,
                        probe: (signal) => fileDownloader.probe(request, signal ? { signal } : {}),
                        download: (localPath, downloadOptions) => fileDownloader.download(request, localPath, {
                            ...downloadOptions,
                            expectedIdentityRevision,
                        }),
                    }, { signal: transfer.signal, onProgress: transfer.onProgress, purpose: 'clipboard' });
                    let result = file.scope === 'host'
                        ? await hostCopy()
                        : await materialization.acquire({
                            runtimeId,
                            workspaceDir: file.workspaceDir,
                            filePath: node_path_1.posix.relative(file.workspaceDir, file.remotePath),
                            signal: transfer.signal,
                            onProgress: transfer.onProgress,
                            purpose: 'clipboard',
                        });
                    if (!result.ok && result.error === 'outside_workspace' && !transfer.signal.aborted) {
                        result = await hostCopy();
                    }
                    if (!result.ok)
                        return { success: false, error: result.error };
                    copies.push(result.file);
                }
                if (transfer.signal.aborted)
                    return { success: false, error: 'cancelled' };
                // The copies must still come from the machine the files were resolved on.
                if (options.connections.getIdentityRevision(host) !== expectedIdentityRevision)
                    return { success: false, error: 'unavailable' };
                const localPaths = copies.map((copy) => copy.path);
                try {
                    await writeClipboardFiles(localPaths);
                }
                catch {
                    return { success: false, error: 'clipboard_failed' };
                }
                // Keep the leases while the system clipboard still references these paths; release the
                // previous clipboard batch now that its paths have been replaced.
                await releaseClipboardLeases();
                clipboardLeases = copies.splice(0, copies.length);
                return { success: true, localPaths };
            }
            finally {
                await Promise.all(copies.map((copy) => copy.release()));
            }
        });
    });
    const runWorkspaceCheck = options.runWorkspaceCheck ??
        ((connection, script) => {
            const plane = dataPlanes.forHost(connection.alias);
            if (plane)
                return plane.requestInteractive(script);
            return sshExecution.run(connection.endpoint, script, {
                timeoutMs: 10000,
                maxOutputBytes: 64 * 1024,
            });
        });
    const canonicalWorkspaces = new SshCanonicalWorkspaceResolver({
        projects: repository,
        connectionOf: (host) => {
            const connection = options.connections.get(host);
            return connection?.enabled ? connection : null;
        },
        identityRevision: (host) => options.connections.getIdentityRevision(host),
        run: runWorkspaceCheck,
        onChanged: () => {
            for (const contents of webContents.getAllWebContents()) {
                if (!contents.isDestroyed())
                    contents.send(IPC_CHANNELS.SSH_PROJECTS_CHANGED);
            }
        },
    });
    resolveCanonicalWorkspaces = (host) => void canonicalWorkspaces.resolveHost(host);
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_CHECK_WORKSPACES, (_event, input) => checkSshWorkspaceAvailability({
        hostOf: (projectId) => repository.getRuntimeTarget(projectId)?.host ?? null,
        connectionOf: (host) => {
            const connection = options.connections.get(host);
            return connection?.enabled ? connection : null;
        },
        // Never dial a host only to answer this: a disconnected host stays `unknown`.
        isHostConnected: (host) => repository
            .list()
            .some((project) => project.host === host &&
            registry.getStatus(project.runtimeId)?.state === 'connected'),
        identityRevision: (host) => options.connections.getIdentityRevision(host),
        run: runWorkspaceCheck,
    }, input));
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_PORT_FORWARD, (_event, input) => portForwards.open(input));
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_PREVIEW_RELAY, (_event, input) => previewRelays.open(input));
    // Settings edit files the host Runtime keeps in its data directory (the memory summary).
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_RUNTIME_DATA_DIR, async (_event, input) => {
        const runtimeId = input && typeof input === 'object' ? input.runtimeId : null;
        const projectId = typeof runtimeId === 'string' ? sshProjectIdFromRuntimeId(runtimeId) : null;
        if (!projectId || typeof runtimeId !== 'string')
            return { success: false, error: 'invalid_input' };
        if (!repository.getRuntimeTarget(projectId))
            return { success: false, error: 'project_not_found' };
        const dataDir = await registry.getRuntimeDataDir(runtimeId).catch(() => undefined);
        return dataDir ? { success: true, dataDir } : { success: false, error: 'unavailable' };
    });
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_CANCEL_TRANSFER, (event, transferId) => transfers.cancel(event.sender, transferId));
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_DATA_CHANNEL_SELF_TEST, (_event, projectId) => dataPlanes.selfTest(projectId));
    // Reads are owned by the requesting renderer: chunks go only to it, and its reads end with it.
    const dataReads = new Map();
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_DATA_READ, async (event, readId, input) => {
        if (typeof readId !== 'string' || readId.length === 0 || readId.length > 128)
            return { success: false, error: 'invalid_input' };
        const key = `${event.sender.id}:${readId}`;
        if (dataReads.has(key))
            return { success: false, error: 'invalid_input' };
        const controller = new AbortController();
        dataReads.set(key, controller);
        const abort = () => controller.abort();
        event.sender.once('destroyed', abort);
        try {
            return await dataPlanes.read(input, (bytes, offset) => {
                if (event.sender.isDestroyed())
                    return controller.abort();
                event.sender.send(IPC_CHANNELS.SSH_PROJECTS_DATA_READ_CHUNK, readId, offset, bytes);
            }, controller.signal);
        }
        finally {
            dataReads.delete(key);
            if (!event.sender.isDestroyed())
                event.sender.off('destroyed', abort);
        }
    });
    ipcMain.handle(IPC_CHANNELS.SSH_PROJECTS_DATA_READ_CANCEL, (event, readId) => {
        if (typeof readId !== 'string')
            return false;
        const controller = dataReads.get(`${event.sender.id}:${readId}`);
        controller?.abort();
        return controller !== undefined;
    });
    ipcMain.handle(IPC_CHANNELS.PROJECT_RUNTIME_TRANSPORT_REQUEST_PORT, async (event, runtimeId, request) => {
        try {
            bindRenderer(event.sender);
            const result = await registry.connectRenderer(runtimeId, event.sender, request);
            return result.connected
                ? { mode: 'direct', enabled: true, connected: true }
                : { mode: 'direct', enabled: true, connected: false };
        }
        catch (error) {
            logger.warn(`[ProjectRuntime] renderer port request failed: ${String(error)}`);
            return { mode: 'direct', enabled: true, connected: false };
        }
    });
    ipcMain.handle(IPC_CHANNELS.PROJECT_RUNTIME_TRANSPORT_DISCONNECT, (event, runtimeId, request) => {
        registry.disconnectRenderer(event.sender.id, 'renderer-request', runtimeId, request);
    });
    ipcMain.handle(IPC_CHANNELS.PROJECT_RUNTIME_GET_STATUS, (_event, runtimeId) => registry.getStatus(runtimeId));
    const unregisterMediaRequestHandler = registerProjectRuntimeMediaRequestHandler((runtimeId, request) => registry.fetchMedia(runtimeId, request));
    registerSshPeerSource({
        listPeerRuntimes: () => registry.listPeerRuntimes(),
        connectPeer: (runtimeId, target, options) => registry.connectPeer(runtimeId, target, options),
        onPeerChanged: (listener) => registry.onPeerChanged(listener),
        upload: async ({ runtimeId, localPath, fileName, isDirectory }, signal) => {
            const result = await attachmentUploader.upload({
                runtimeId,
                fileName,
                source: isDirectory
                    ? { kind: 'local_directory', path: localPath }
                    : { kind: 'local_path', path: localPath },
            }, signal ? { signal } : {});
            if (result.success) {
                return { success: true, remotePath: result.remotePath, sha256: result.sha256 };
            }
            return { success: false, error: result.error };
        },
    });
    return {
        restoreEnabledHosts: () => registry.restoreEnabledHosts(),
        ensureHost: (alias, options) => registry.ensureHost(alias, options),
        listDirectories: (alias, path) => registry.listDirectories(alias, path),
        authorizeHost: (alias) => registry.authorizeHost(alias),
        reconfigureHost: (alias) => {
            // Channels and forwards opened with the previous connection settings must not be reused.
            dataPlanes.close(alias);
            portForwards.closeHost(alias);
            previewRelays.closeHost(alias);
            return registry.reconfigureHost(alias);
        },
        suspendHost: (alias) => registry.suspendHost(alias),
        resumeHost: (alias) => registry.resumeHost(alias),
        cancelSuspendHost: (alias) => registry.cancelSuspendHost(alias),
        retryHost: (alias) => registry.retryHost(alias),
        getReadyProbe: (alias) => registry.getReadyProbe(alias),
        cliSetupVerified: (alias, mcodePath) => registry.cliSetupVerified(alias, mcodePath),
        prepareHostRestart: (alias) => registry.prepareHostRestart(alias),
        releaseHost: (alias, removedProjectIds) => {
            dataPlanes.close(alias);
            portForwards.closeHost(alias);
            previewRelays.closeHost(alias);
            return removedProjectIds === undefined
                ? registry.releaseHost(alias)
                : registry.releaseHost(alias, removedProjectIds);
        },
        remoteAccount: (alias, input) => registry.remoteAccount(alias, input),
        stageRemotePreviewSource: (input) => previewStaging.stage(input),
        releasePreviewSender: (senderId) => previewStaging.releaseSender(senderId),
        shutdown: async () => {
            powerMonitor.removeListener('resume', onResume);
            ipcMain.removeListener(IPC_CHANNELS.PROJECT_RUNTIME_NETWORK_ONLINE, onOnline);
            ipcMain.removeListener(IPC_CHANNELS.PROJECT_RUNTIME_ACTIVE_PROJECT, onActiveProject);
            unregisterMediaRequestHandler();
            transfers.cancelAll();
            dataPlanes.closeAll();
            clearInterval(portForwardSweep);
            getLocalServerRegistry().setForwarder(undefined);
            portForwards.closeAll();
            previewRelays.closeAll();
            registerSshPeerSource(undefined);
            await previewStaging.dispose();
            await materialization.dispose();
            await registry.stop();
        },
    };
}
function transferIdOf(input) {
    return input && typeof input === 'object' && 'transferId' in input
        ? input.transferId
        : undefined;
}
async function showDownloadSaveDialog(event, fileName) {
    // Loaded on use: the window module pulls in app storage, which IPC setup must not require.
    const [{ resolveParentWindow, showDialogWithoutOverlay }, { getMainWindow }] = await Promise.all([
        import('../utils/dialog'),
        import('../windows/mainWindow'),
    ]);
    const parentWindow = resolveParentWindow(event, getMainWindow);
    const options = { defaultPath: fileName };
    const result = await showDialogWithoutOverlay(parentWindow, (win) => win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options));
    return result.canceled || !result.filePath ? null : result.filePath;
}
