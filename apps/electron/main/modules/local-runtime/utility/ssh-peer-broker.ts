import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute, basename } from "node:path";
import { isRuntimeTransportServerFrame } from "@mavis/shared/runtime-transport";
import { RUNTIME_TRANSPORT_PORT_CHANNEL, RUNTIME_READY_CHANNEL, RUNTIME_FAILED_CHANNEL, RUNTIME_TRANSPORT_LOST_CHANNEL, isSafeBrokerRequestId } from "./control";
const PEER_CHANGED_DEBOUNCE_MS = 200;
let peerSource;
const sourceChangedCallbacks = new Set();
/** Registered by ssh-projects IPC once the registry exists; cleared on shutdown. */
export function registerSshPeerSource(source) {
    peerSource = source;
    for (const callback of [...sourceChangedCallbacks]) {
        try {
            callback();
        }
        catch {
            // Never block IPC bootstrap or shutdown.
        }
    }
}
/**
 * Adapts a utility child process to `SshRendererPortTarget` so `SshRuntimeManager.connectRenderer`
 * can forward DesktopService frames, stream credit, and aborts over a transferred MessagePort
 * without modifying `SshRuntimeManager`.
 */
export class UtilityPeerPortTarget {
    constructor(options) {
        this.options = options;
        this.id = options.id;
    }
    postMessage(channel, message, transfer) {
        if (channel !== RUNTIME_TRANSPORT_PORT_CHANNEL)
            return;
        const connectionId = isRecord(message) && typeof message.connectionId === 'string'
            ? message.connectionId
            : undefined;
        const port = transfer?.[0];
        if (!connectionId || !port)
            return;
        this.activeConnectionId = connectionId;
        const connectMessage = {
            type: 'runtime-ssh-peer-connect',
            requestId: this.options.requestId,
            runtimeId: this.options.runtimeId,
            connectionId,
        };
        this.options.child.postMessage(connectMessage, [port]);
        this.options.onConnected(connectionId);
    }
    send(channel, message) {
        if (channel === RUNTIME_READY_CHANNEL)
            return;
        if (channel !== RUNTIME_FAILED_CHANNEL && channel !== RUNTIME_TRANSPORT_LOST_CHANNEL)
            return;
        const connectionId = (isRecord(message) && typeof message.connectionId === 'string'
            ? message.connectionId
            : undefined) ?? this.activeConnectionId;
        if (!connectionId)
            return;
        const reason = (isRecord(message) && typeof message.reasonCode === 'string' && message.reasonCode) ||
            (isRecord(message) && typeof message.message === 'string' && message.message) ||
            channel;
        this.options.onLost(connectionId, reason);
    }
}

/**
 * Main-side SSH peer transport broker. Routes generic DesktopService MessagePorts and local-file
 * uploads for the utility process without inspecting request payloads or method names.
 */
export class MainSshPeerBroker {
    constructor(options = {}) {
        this.nextNegativeTargetId = -1;
        this.connectionsByTarget = new Map();
        this.uploadsByTarget = new Map();
        this.attachedTargets = new Set();
        this.pendingChangedIds = new Set();
        this.debounceTimer = null;
        this.getSource = options.getSource ?? (() => peerSource);
        this.logger = options.logger;
        this.debounceMs = options.debounceMs ?? PEER_CHANGED_DEBOUNCE_MS;
        this.onGlobalSourceChange = () => {
            this.syncSourceSubscription();
        };
        if (!options.getSource) {
            sourceChangedCallbacks.add(this.onGlobalSourceChange);
        }
        this.syncSourceSubscription();
    }
    /** Attaches a ready utility child and pushes the current full SSH runtime list once. */
    attachTarget(target) {
        this.attachedTargets.add(target);
        this.syncSourceSubscription();
        const source = this.getSource();
        if (!source)
            return;
        const runtimeIds = source.listPeerRuntimes().map((item) => item.runtimeId);
        if (runtimeIds.length > 0) {
            const msg = { type: 'runtime-ssh-peer-changed', runtimeIds };
            safePost(target, msg);
        }
    }
    handleMessage(target, value) {
        if (!isRecord(value) || typeof value.type !== 'string')
            return false;
        switch (value.type) {
            case 'runtime-ssh-peer-list':
                if (isListRequest(value))
                    this.handleList(target, value);
                return true;
            case 'runtime-ssh-peer-open':
                if (isOpenRequest(value))
                    void this.handleOpen(target, value);
                return true;
            case 'runtime-ssh-peer-close':
                if (isCloseRequest(value))
                    this.handleClose(target, value);
                return true;
            case 'runtime-ssh-peer-upload':
                if (isUploadRequest(value))
                    void this.handleUpload(target, value);
                return true;
            case 'runtime-ssh-peer-upload-cancel':
                if (isUploadCancel(value))
                    this.handleUploadCancel(target, value);
                return true;
            default:
                return false;
        }
    }
    /** Tears down all peer ports and in-flight uploads owned by a departing utility child. */
    releaseTarget(target) {
        this.attachedTargets.delete(target);
        const uploads = this.uploadsByTarget.get(target);
        this.uploadsByTarget.delete(target);
        for (const controller of uploads?.values() ?? []) {
            controller.abort();
        }
        const connections = this.connectionsByTarget.get(target);
        this.connectionsByTarget.delete(target);
        for (const connection of connections?.values() ?? []) {
            try {
                connection.release();
            }
            catch {
                // Best-effort cleanup.
            }
        }
    }
    dispose() {
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = null;
        }
        this.pendingChangedIds.clear();
        this.sourceSubscription?.();
        this.sourceSubscription = undefined;
        this.subscribedSource = undefined;
        sourceChangedCallbacks.delete(this.onGlobalSourceChange);
        for (const target of [...this.attachedTargets]) {
            this.releaseTarget(target);
        }
    }
    syncSourceSubscription() {
        const source = this.getSource();
        if (source === this.subscribedSource)
            return;
        this.sourceSubscription?.();
        this.sourceSubscription = undefined;
        this.subscribedSource = source;
        if (!source)
            return;
        this.sourceSubscription = source.onPeerChanged((runtimeIds) => {
            this.schedulePeerChanged(runtimeIds);
        });
    }
    schedulePeerChanged(runtimeIds) {
        if (this.attachedTargets.size === 0 || runtimeIds.length === 0)
            return;
        for (const id of runtimeIds)
            this.pendingChangedIds.add(id);
        if (this.debounceTimer)
            return;
        const flush = () => {
            this.debounceTimer = null;
            const batch = [...this.pendingChangedIds];
            this.pendingChangedIds.clear();
            if (batch.length === 0)
                return;
            const msg = { type: 'runtime-ssh-peer-changed', runtimeIds: batch };
            for (const target of [...this.attachedTargets]) {
                safePost(target, msg);
            }
        };
        if (this.debounceMs <= 0) {
            flush();
            return;
        }
        this.debounceTimer = setTimeout(flush, this.debounceMs);
        this.debounceTimer.unref?.();
    }
    allocateTargetId() {
        const assigned = this.nextNegativeTargetId;
        this.nextNegativeTargetId -= 1;
        return assigned;
    }
    handleList(target, req) {
        this.syncSourceSubscription();
        const source = this.getSource();
        const msg = {
            type: 'runtime-ssh-peer-list-result',
            requestId: req.requestId,
            runtimes: source
                ? source.listPeerRuntimes().map((item) => ({ ...item, features: [...item.features] }))
                : [],
        };
        safePost(target, msg);
    }
    async handleOpen(target, req) {
        this.syncSourceSubscription();
        const source = this.getSource();
        if (!source) {
            this.sendOpenFailed(target, req.requestId, 'ssh_unavailable');
            return;
        }
        const runtime = source.listPeerRuntimes().find((item) => item.runtimeId === req.runtimeId);
        if (!runtime) {
            this.sendOpenFailed(target, req.requestId, 'project_not_found');
            return;
        }
        if (!runtime.connected && req.connectIfEnabled !== true) {
            this.sendOpenFailed(target, req.requestId, 'ssh_not_connected');
            return;
        }
        const host = runtime.host;
        let deliveredConnectionId;
        let releaseRef;
        let lostBeforeConnectReturn = false;
        const portTarget = new UtilityPeerPortTarget({
            id: this.allocateTargetId(),
            runtimeId: req.runtimeId,
            requestId: req.requestId,
            child: target,
            onConnected: (connectionId) => {
                deliveredConnectionId = connectionId;
            },
            onLost: (connectionId, reason) => {
                lostBeforeConnectReturn = true;
                this.dropConnection(target, connectionId);
                const lostMsg = {
                    type: 'runtime-ssh-peer-lost',
                    connectionId,
                    reason,
                };
                safePost(target, lostMsg);
            },
        });
        try {
            const result = await source.connectPeer(req.runtimeId, portTarget, req.connectIfEnabled === true ? { connectIfEnabled: true } : undefined);
            if (!result.ok) {
                this.sendOpenFailed(target, req.requestId, result.code);
                return;
            }
            releaseRef = result.release;
            if (!deliveredConnectionId || lostBeforeConnectReturn) {
                releaseRef();
                return;
            }
            // Each consumer owns its lease until it closes the port.
            const byTarget = this.ensureTargetConnections(target);
            byTarget.set(deliveredConnectionId, {
                lifetime: new AbortController(),
                connectionId: deliveredConnectionId,
                host,
                runtimeId: req.runtimeId,
                release: releaseRef,
            });
        }
        catch (error) {
            releaseRef?.();
            this.warn(`peer open failed for ${req.runtimeId}: ${String(error)}`);
            this.sendOpenFailed(target, req.requestId, 'ssh_not_connected');
        }
    }
    handleClose(target, req) {
        this.dropConnection(target, req.connectionId);
    }
    async handleUpload(target, req) {
        this.syncSourceSubscription();
        const source = this.getSource();
        if (!source) {
            this.sendUploadResult(target, req.requestId, { error: 'ssh_not_connected' });
            return;
        }
        const runtime = source.listPeerRuntimes().find((item) => item.runtimeId === req.runtimeId);
        if (!runtime || runtime.state === 'disabled') {
            this.sendUploadResult(target, req.requestId, { error: 'ssh_not_connected' });
            return;
        }
        if (!isAbsolute(req.localPath)) {
            this.sendUploadResult(target, req.requestId, { error: 'failed' });
            return;
        }
        const connection = req.connectionId === undefined
            ? undefined
            : this.connectionsByTarget.get(target)?.get(req.connectionId);
        if (req.connectionId !== undefined &&
            (!connection || connection.runtimeId !== req.runtimeId || connection.host !== runtime.host)) {
            this.sendUploadResult(target, req.requestId, { error: 'ssh_not_connected' });
            return;
        }
        const controller = new AbortController();
        const signal = connection
            ? AbortSignal.any([controller.signal, connection.lifetime.signal])
            : controller.signal;
        let byTarget = this.uploadsByTarget.get(target);
        if (!byTarget) {
            byTarget = new Map();
            this.uploadsByTarget.set(target, byTarget);
        }
        if (byTarget.has(req.requestId)) {
            this.sendUploadResult(target, req.requestId, { error: 'failed' });
            return;
        }
        byTarget.set(req.requestId, controller);
        try {
            const stats = await stat(req.localPath);
            signal.throwIfAborted();
            const isDirectory = stats.isDirectory();
            if (!isDirectory && !stats.isFile()) {
                this.sendUploadResult(target, req.requestId, { error: 'failed' });
                return;
            }
            const uploaded = await source.upload({
                runtimeId: req.runtimeId,
                localPath: req.localPath,
                fileName: basename(req.localPath),
                ...(isDirectory ? { isDirectory: true } : {}),
            }, signal);
            if (signal.aborted) {
                this.sendUploadResult(target, req.requestId, { error: 'cancelled' });
                return;
            }
            if (uploaded.success) {
                this.sendUploadResult(target, req.requestId, {
                    remotePath: uploaded.remotePath,
                    sha256: uploaded.sha256,
                });
            }
            else {
                const mappedError = uploaded.error === 'cancelled'
                    ? 'cancelled'
                    : uploaded.error === 'project_not_found'
                        ? 'ssh_not_connected'
                        : 'failed';
                this.sendUploadResult(target, req.requestId, { error: mappedError });
            }
        }
        catch (error) {
            if (!signal.aborted)
                this.warn(`peer upload failed for ${req.runtimeId}: ${String(error)}`);
            this.sendUploadResult(target, req.requestId, {
                error: signal.aborted ? 'cancelled' : 'failed',
            });
        }
        finally {
            const map = this.uploadsByTarget.get(target);
            if (map?.get(req.requestId) === controller) {
                map.delete(req.requestId);
                if (map.size === 0)
                    this.uploadsByTarget.delete(target);
            }
        }
    }
    handleUploadCancel(target, req) {
        this.uploadsByTarget.get(target)?.get(req.requestId)?.abort();
    }
    ensureTargetConnections(target) {
        let byTarget = this.connectionsByTarget.get(target);
        if (!byTarget) {
            byTarget = new Map();
            this.connectionsByTarget.set(target, byTarget);
        }
        return byTarget;
    }
    dropConnection(target, connectionId) {
        const byTarget = this.connectionsByTarget.get(target);
        const conn = byTarget?.get(connectionId);
        if (!conn)
            return;
        conn.lifetime.abort();
        byTarget.delete(connectionId);
        if (byTarget.size === 0)
            this.connectionsByTarget.delete(target);
        try {
            conn.release();
        }
        catch {
            // Best-effort cleanup.
        }
    }
    sendOpenFailed(target, requestId, code) {
        const msg = {
            type: 'runtime-ssh-peer-open-failed',
            requestId,
            code,
        };
        safePost(target, msg);
    }
    sendUploadResult(target, requestId, payload) {
        const msg = {
            type: 'runtime-ssh-peer-upload-result',
            requestId,
            ...payload,
        };
        safePost(target, msg);
    }
    warn(message) {
        try {
            this.logger?.warn(`[SshPeerBroker] ${message}`);
        }
        catch {
            // Never propagate logging errors.
        }
    }
}

/**
 * Utility-side SSH peer broker client. Exposes `host: PeerRuntimeHost` to local-runtime-v2.
 */
export class UtilitySshPeerBrokerClient {
    constructor(options) {
        this.options = options;
        this.pendingLists = new Map();
        this.pendingOpens = new Map();
        this.pendingUploads = new Map();
        this.activeLinks = new Map();
        this.changeListeners = new Set();
        this.closed = false;
        this.host = {
            list: (signal) => this.list(signal),
            open: (runtimeId, signal, openOptions) => this.open(runtimeId, signal, openOptions),
            upload: (runtimeId, localPath, signal, connectionId) => this.upload(runtimeId, localPath, signal, connectionId),
            onChanged: (listener) => {
                this.changeListeners.add(listener);
                return () => {
                    this.changeListeners.delete(listener);
                };
            },
        };
    }
    handleMessage(value) {
        if (!isRecord(value) || typeof value.type !== 'string')
            return false;
        switch (value.type) {
            case 'runtime-ssh-peer-list-result': {
                const requestId = typeof value.requestId === 'string' ? value.requestId : '';
                const pending = this.pendingLists.get(requestId);
                if (pending) {
                    this.pendingLists.delete(requestId);
                    pending.cleanup();
                    const runtimes = Array.isArray(value.runtimes)
                        ? value.runtimes
                        : [];
                    pending.resolve(runtimes);
                }
                return true;
            }
            case 'runtime-ssh-peer-open-failed': {
                const requestId = typeof value.requestId === 'string' ? value.requestId : '';
                const pending = this.pendingOpens.get(requestId);
                if (pending) {
                    this.pendingOpens.delete(requestId);
                    pending.cleanup();
                    const code = typeof value.code === 'string' ? value.code : 'ssh_not_connected';
                    pending.reject(codedPeerError('PEER_RUNTIME_UNAVAILABLE', `SSH peer open failed: ${code}`));
                }
                return true;
            }
            case 'runtime-ssh-peer-lost': {
                const connectionId = typeof value.connectionId === 'string' ? value.connectionId : '';
                const reason = typeof value.reason === 'string' ? value.reason : 'peer_lost';
                const controller = this.activeLinks.get(connectionId);
                if (controller) {
                    this.activeLinks.delete(connectionId);
                    controller.notifyLost(reason);
                    controller.close();
                }
                return true;
            }
            case 'runtime-ssh-peer-changed': {
                const runtimeIds = Array.isArray(value.runtimeIds)
                    ? value.runtimeIds.filter((item) => typeof item === 'string')
                    : [];
                for (const listener of [...this.changeListeners]) {
                    try {
                        listener(runtimeIds);
                    }
                    catch {
                        // Isolate listener errors.
                    }
                }
                return true;
            }
            case 'runtime-ssh-peer-upload-result': {
                const requestId = typeof value.requestId === 'string' ? value.requestId : '';
                const pending = this.pendingUploads.get(requestId);
                if (pending) {
                    this.pendingUploads.delete(requestId);
                    pending.cleanup();
                    if (typeof value.remotePath === 'string' && typeof value.sha256 === 'string') {
                        pending.resolve({ remotePath: value.remotePath, sha256: value.sha256 });
                    }
                    else if (value.error === 'folder_unsupported') {
                        pending.reject(codedPeerError('ATTACHMENT_FOLDER_UNSUPPORTED', 'Folder attachments are not supported for SSH assignments.'));
                    }
                    else if (value.error === 'ssh_not_connected') {
                        pending.reject(codedPeerError('PEER_RUNTIME_UNAVAILABLE', 'SSH host is not connected for attachment upload.'));
                    }
                    else {
                        pending.reject(codedPeerError('ATTACHMENT_UPLOAD_FAILED', `SSH attachment upload failed: ${String(value.error ?? 'failed')}`));
                    }
                }
                return true;
            }
            default:
                return false;
        }
    }
    /** Receives a transferred MessagePortMain from utility-server for `runtime-ssh-peer-connect`. */
    handleConnectPort(message, port) {
        const pending = this.pendingOpens.get(message.requestId);
        if (!pending || this.closed) {
            try {
                port.close();
            }
            catch {
                // Best-effort cleanup of orphaned port.
            }
            this.postClose(message.connectionId);
            return;
        }
        this.pendingOpens.delete(message.requestId);
        pending.cleanup();
        const controller = createPeerPortLink(port);
        this.activeLinks.set(message.connectionId, controller);
        controller.link.subscribeLost(() => {
            if (this.activeLinks.get(message.connectionId) === controller) {
                this.activeLinks.delete(message.connectionId);
            }
        });
        let leaseClosed = false;
        const lease = {
            connectionId: message.connectionId,
            link: controller.link,
            close: () => {
                if (leaseClosed)
                    return;
                leaseClosed = true;
                if (this.activeLinks.get(message.connectionId) === controller) {
                    this.activeLinks.delete(message.connectionId);
                }
                controller.close();
                this.postClose(message.connectionId);
            },
        };
        pending.resolve(lease);
    }
    close() {
        if (this.closed)
            return;
        this.closed = true;
        const closedErr = codedPeerError('PEER_RUNTIME_UNAVAILABLE', 'Utility SSH peer broker closed.');
        for (const pending of this.pendingLists.values()) {
            pending.cleanup();
            pending.reject(closedErr);
        }
        this.pendingLists.clear();
        for (const pending of this.pendingOpens.values()) {
            pending.cleanup();
            pending.reject(closedErr);
        }
        this.pendingOpens.clear();
        for (const pending of this.pendingUploads.values()) {
            pending.cleanup();
            pending.reject(closedErr);
        }
        this.pendingUploads.clear();
        for (const [connectionId, controller] of [...this.activeLinks.entries()]) {
            this.activeLinks.delete(connectionId);
            controller.close();
        }
        this.changeListeners.clear();
    }
    list(signal) {
        if (this.closed) {
            return Promise.reject(codedPeerError('PEER_RUNTIME_UNAVAILABLE', 'SSH peer broker closed.'));
        }
        if (signal?.aborted)
            return Promise.reject(createAbortError());
        const requestId = randomUUID();
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                if (this.pendingLists.delete(requestId))
                    reject(createAbortError());
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            this.pendingLists.set(requestId, {
                resolve,
                reject,
                cleanup: () => signal?.removeEventListener('abort', onAbort),
            });
            const req = { type: 'runtime-ssh-peer-list', requestId };
            this.options.postMessage(req);
        });
    }
    open(runtimeId, signal, openOptions) {
        if (this.closed) {
            return Promise.reject(codedPeerError('PEER_RUNTIME_UNAVAILABLE', 'SSH peer broker closed.'));
        }
        if (signal?.aborted)
            return Promise.reject(createAbortError());
        const requestId = randomUUID();
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                if (this.pendingOpens.delete(requestId))
                    reject(createAbortError());
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            this.pendingOpens.set(requestId, {
                resolve,
                reject,
                cleanup: () => signal?.removeEventListener('abort', onAbort),
            });
            const req = {
                type: 'runtime-ssh-peer-open',
                requestId,
                runtimeId,
                ...(openOptions?.connectIfEnabled === true ? { connectIfEnabled: true } : {}),
            };
            this.options.postMessage(req);
        });
    }
    upload(runtimeId, localPath, signal, connectionId) {
        if (this.closed) {
            return Promise.reject(codedPeerError('PEER_RUNTIME_UNAVAILABLE', 'SSH peer broker closed.'));
        }
        if (signal?.aborted)
            return Promise.reject(createAbortError());
        const requestId = randomUUID();
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                if (this.pendingUploads.delete(requestId)) {
                    const cancel = {
                        type: 'runtime-ssh-peer-upload-cancel',
                        requestId,
                    };
                    try {
                        this.options.postMessage(cancel);
                    }
                    catch {
                        // Best-effort cancellation.
                    }
                    reject(createAbortError());
                }
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            this.pendingUploads.set(requestId, {
                resolve,
                reject,
                cleanup: () => signal?.removeEventListener('abort', onAbort),
            });
            const req = {
                type: 'runtime-ssh-peer-upload',
                ...(connectionId !== undefined ? { connectionId } : {}),
                requestId,
                runtimeId,
                localPath,
            };
            this.options.postMessage(req);
        });
    }
    postClose(connectionId) {
        const req = { type: 'runtime-ssh-peer-close', connectionId };
        try {
            this.options.postMessage(req);
        }
        catch {
            // Ignore post errors during teardown.
        }
    }
}

function codedPeerError(code, message) {
    return Object.assign(new Error(message), { code });
}
function createPeerPortLink(port) {
    const frameListeners = new Set();
    const lostListeners = new Set();
    let lost = false;
    let closed = false;
    const emitLost = (message) => {
        if (lost)
            return;
        lost = true;
        const info = message ? { message } : {};
        for (const listener of [...lostListeners]) {
            try {
                listener(info);
            }
            catch {
                // Isolate subscriber failures.
            }
        }
        lostListeners.clear();
    };
    const onMessage = (event) => {
        if (lost || closed)
            return;
        if (!isRuntimeTransportServerFrame(event.data))
            return;
        for (const listener of [...frameListeners]) {
            try {
                listener(event.data);
            }
            catch {
                // Isolate subscriber failures.
            }
        }
    };
    const onClose = () => {
        emitLost('SSH peer transport port closed');
    };
    port.on('message', onMessage);
    port.on('close', onClose);
    port.start();
    const link = {
        post: (frame) => {
            if (lost || closed)
                throw new Error('SSH peer transport link is closed');
            port.postMessage(frame);
        },
        subscribe: (listener) => {
            frameListeners.add(listener);
            return () => {
                frameListeners.delete(listener);
            };
        },
        subscribeLost: (listener) => {
            if (lost) {
                listener({ message: 'SSH peer transport already lost' });
                return () => undefined;
            }
            lostListeners.add(listener);
            return () => {
                lostListeners.delete(listener);
            };
        },
    };
    return {
        link,
        notifyLost: (message) => emitLost(message ?? 'SSH peer transport lost'),
        close: () => {
            if (closed)
                return;
            closed = true;
            emitLost('SSH peer transport closed');
            frameListeners.clear();
            try {
                port.off?.('message', onMessage);
                port.off?.('close', onClose);
            }
            catch {
                // Best-effort cleanup.
            }
            try {
                port.close();
            }
            catch {
                // Already closed.
            }
        },
    };
}
function createAbortError() {
    const err = new Error('The operation was aborted.');
    err.name = 'AbortError';
    return err;
}
function safePost(target, message) {
    try {
        target.postMessage(message);
    }
    catch {
        // Ignore delivery errors to a closing child process.
    }
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isListRequest(value) {
    return isRecord(value) && isSafeBrokerRequestId(value.requestId);
}
function isOpenRequest(value) {
    return (isRecord(value) &&
        isSafeBrokerRequestId(value.requestId) &&
        typeof value.runtimeId === 'string' &&
        value.runtimeId.length > 0 &&
        value.runtimeId.length <= 256);
}
function isCloseRequest(value) {
    return isRecord(value) && isSafeBrokerRequestId(value.connectionId);
}
function isUploadRequest(value) {
    return (isRecord(value) &&
        isSafeBrokerRequestId(value.requestId) &&
        typeof value.runtimeId === 'string' &&
        value.runtimeId.length > 0 &&
        value.runtimeId.length <= 256 &&
        (value.connectionId === undefined || typeof value.connectionId === 'string') &&
        typeof value.localPath === 'string' &&
        value.localPath.length > 0 &&
        value.localPath.length <= 4096);
}
function isUploadCancel(value) {
    return isRecord(value) && isSafeBrokerRequestId(value.requestId);
}
