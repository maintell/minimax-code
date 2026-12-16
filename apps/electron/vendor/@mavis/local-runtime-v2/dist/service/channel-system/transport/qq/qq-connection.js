import { randomBytes, randomUUID } from 'node:crypto';
import { KeyedOperationLane } from '@mavis/shared/keyed-operation-lane';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
import { settleInBackground } from '../../../../infra/async/settle.js';
import { LocalImConnectionError } from '../../binding/im-connection-types.js';
import { isChannelEnglishLocale } from '../../delivery/receipt-locale.js';
import { isCoordinatorAgentName } from '../../ingress/coordinator-inbound.js';
import { QQAdapter } from './qq-adapter.js';
import { createQQPeer } from './qq-peer.js';
import { QQQuestionnaire } from './qq-questionnaire.js';
import { requestQQScan } from './qq-scan.js';
import { QQBindingStore } from './qq-store.js';
const PAIRING_TIMEOUT_MS = 5 * 60_000;
const QQ_BOT_ALREADY_IN_USE = 'QQ_BOT_ALREADY_IN_USE';
/** The live pairing code never enters the model or the saved credential file. */
export class QQConnection {
    options;
    pending = new Map();
    scans = new Map();
    active = new Map();
    lane = new KeyedOperationLane();
    // Restore takes the registration lane first. The connection store can call
    // disconnect from its mutation lane, so disconnect only takes lifecycle.
    lifecycle = new KeyedOperationLane();
    store;
    createPeer;
    closed = false;
    constructor(options) {
        this.options = options;
        this.store = new QQBindingStore(options.dataDir);
        this.createPeer = options.createPeer ?? createQQPeer;
    }
    async authorize(input) {
        if (input.appId === undefined && input.appSecret === undefined) {
            return this.beginScan(input.connectionId);
        }
        return this.beginPairing(input);
    }
    async beginPairing(input) {
        const { connectionId } = input;
        const { appId, appSecret } = readQQCredentials(input);
        return this.lane.run('registration', async () => {
            if (this.closed)
                throw new LocalImConnectionError(503, 'QQ_UNAVAILABLE', 'QQ pairing is unavailable.');
            await this.assertAppAvailable(appId, connectionId);
            const proofId = randomUUID();
            const expiresAt = this.options.nowMs() + PAIRING_TIMEOUT_MS;
            await this.options.connections.beginAuthorization({
                connectionId,
                channel: 'qq',
                platformSessionId: proofId,
                expiresAt,
            });
            this.cancelPairing(connectionId);
            const peer = this.createPeer({ appId, appSecret });
            const pairingCode = `MCode-${randomBytes(8).toString('hex')}`;
            const timer = setTimeout(() => {
                settleInBackground(this.expirePairing(connectionId, proofId));
            }, PAIRING_TIMEOUT_MS);
            timer.unref();
            const pairing = {
                proofId,
                code: pairingCode,
                expiresAt,
                peer,
                timer,
                credentials: { appId, appSecret },
            };
            this.pending.set(connectionId, pairing);
            peer.onMessage((message) => this.receivePairingMessage(connectionId, pairing, message));
            settleInBackground(this.startPeer(connectionId, peer));
            return { connectionId, pairingCode, expiresAt };
        });
    }
    async beginScan(connectionId) {
        const scan = await this.lane.run('registration', async () => {
            if (this.closed)
                throw new LocalImConnectionError(503, 'QQ_UNAVAILABLE', 'QQ pairing is unavailable.');
            const proofId = randomUUID();
            const expiresAt = this.options.nowMs() + PAIRING_TIMEOUT_MS;
            await this.options.connections.beginAuthorization({
                connectionId,
                channel: 'qq',
                platformSessionId: proofId,
                expiresAt,
            });
            this.cancelPairing(connectionId);
            const abort = new AbortController();
            const timer = setTimeout(() => {
                abort.abort();
                settleInBackground(this.failScan(connectionId, proofId, 'QQ_QR_EXPIRED'));
            }, PAIRING_TIMEOUT_MS);
            timer.unref();
            const pendingScan = { proofId, expiresAt, abort, timer };
            this.scans.set(connectionId, pendingScan);
            return pendingScan;
        });
        try {
            const qrUrl = await (this.options.requestScan ?? requestQQScan)(scan.abort.signal, (credentials) => settleInBackground(this.completeScan(connectionId, scan, credentials)), (code) => settleInBackground(this.failScan(connectionId, scan.proofId, code)));
            return { connectionId, qrUrl, expiresAt: scan.expiresAt };
        }
        catch (err) {
            await this.failScan(connectionId, scan.proofId, 'QQ_SCAN_FAILED');
            throw err;
        }
    }
    async failScan(connectionId, proofId, code) {
        try {
            await this.lane.run('registration', async () => {
                if (this.scans.get(connectionId)?.proofId !== proofId)
                    return;
                this.cancelPairing(connectionId);
                await this.options.connections.markAuthorizationError(connectionId, 'qq', code);
            });
        }
        catch {
            logger.warn({ connectionId }, 'Could not update QQ scan status');
        }
    }
    async completeScan(connectionId, scan, result) {
        const ownerOpenId = result?.userOpenid?.trim();
        if (!result || !ownerOpenId) {
            await this.failScan(connectionId, scan.proofId, 'QQ_SCAN_OWNER_MISSING');
            return;
        }
        try {
            await this.lane.run('registration', async () => {
                if (this.scans.get(connectionId) !== scan || scan.abort.signal.aborted)
                    return;
                const credentials = readQQCredentials(result);
                const binding = {
                    ...credentials,
                    connectionId,
                    ownerOpenId,
                    proofId: scan.proofId,
                    verifiedByScan: true,
                    clientName: `qq:${connectionId}:${scan.proofId}`,
                };
                const peer = this.createPeer(credentials);
                try {
                    await this.saveBinding(binding);
                }
                catch (err) {
                    peer.stop();
                    throw err;
                }
                if (this.scans.get(connectionId) !== scan || this.closed) {
                    peer.stop();
                    return;
                }
                this.cancelPairing(connectionId);
                this.register(binding, peer, true);
                settleInBackground(this.startPeer(connectionId, peer));
            });
        }
        catch (err) {
            const code = err instanceof LocalImConnectionError ? err.code : 'QQ_SCAN_FAILED';
            await this.failScan(connectionId, scan.proofId, code);
        }
    }
    cancelPairing(connectionId) {
        const scan = this.scans.get(connectionId);
        if (scan) {
            this.scans.delete(connectionId);
            clearTimeout(scan.timer);
            scan.abort.abort();
        }
        const pending = this.pending.get(connectionId);
        if (!pending)
            return;
        this.pending.delete(connectionId);
        clearTimeout(pending.timer);
        pending.peer.stop();
    }
    async disconnect(connectionId) {
        this.cancelPairing(connectionId);
        await this.lifecycle.run('bindings', async () => {
            const active = this.active.get(connectionId);
            if (active) {
                this.active.delete(connectionId);
                this.options.runner.clients.unregister(active.binding.clientName);
                this.options.adapters.unregister('qq', active.binding.clientName);
                active.adapter.shutdown();
            }
            await this.store.remove(connectionId);
        });
    }
    restore() {
        return this.lane.run('registration', () => this.lifecycle.run('bindings', () => this.restoreBindings()));
    }
    async restoreBindings() {
        if (this.closed)
            return;
        const { bindings, live } = await this.readBindingSnapshot();
        for (const binding of bindings) {
            const { connectionId, proofId } = binding;
            if (this.closed)
                return;
            if (live.get(connectionId) !== binding.clientName) {
                if (this.options.connections.getAuthorization(connectionId)?.platformSessionId !== proofId) {
                    await this.store.remove(connectionId, proofId);
                }
                continue;
            }
            if (this.active.has(connectionId) ||
                [...this.active.values()].some(({ binding: existing }) => existing.appId === binding.appId))
                continue;
            const peer = this.createPeer(binding);
            this.register(binding, peer, true);
            settleInBackground(this.startPeer(binding.connectionId, peer));
        }
    }
    checkPeer(ctx, direction) {
        const adapter = this.options.adapters.get('qq', ctx.clientName);
        return adapter instanceof QQAdapter && adapter.matches(ctx, direction);
    }
    canAttachTaskFiles(ctx) {
        const adapter = this.options.adapters.get('qq', ctx.clientName);
        return adapter instanceof QQAdapter && adapter.canAttachTaskFiles(ctx);
    }
    transportClients() {
        return Object.fromEntries([...this.active.values()].map(({ binding, peer }) => [binding.clientName, peer.status()]));
    }
    shutdown() {
        this.closed = true;
        for (const id of [...this.scans.keys(), ...this.pending.keys()])
            this.cancelPairing(id);
        for (const { adapter } of this.active.values())
            adapter.shutdown();
    }
    async startPeer(connectionId, peer) {
        try {
            await peer.start();
        }
        catch {
            logger.warn({ connectionId }, 'QQ Bot gateway failed');
            try {
                await this.lane.run('registration', async () => {
                    if (this.pending.get(connectionId)?.peer !== peer)
                        return;
                    this.cancelPairing(connectionId);
                    await this.options.connections.markAuthorizationError(connectionId, 'qq', 'QQ_CONNECTION_FAILED');
                });
            }
            catch {
                logger.warn({ connectionId }, 'Could not update QQ Bot gateway status');
            }
        }
    }
    async expirePairing(connectionId, proofId) {
        try {
            await this.lane.run('registration', async () => {
                if (this.pending.get(connectionId)?.proofId !== proofId)
                    return;
                this.cancelPairing(connectionId);
                // listViews already treats an elapsed authorization as unpaired.
            });
        }
        catch {
            logger.warn({ connectionId }, 'Could not expire QQ pairing');
        }
    }
    async readBindingSnapshot() {
        const [bindings, views] = await Promise.all([
            this.store.list(),
            this.options.connections.listViews('qq'),
        ]);
        const live = new Map(views.map((view) => [view.connection.connectionId, view.binding?.clientName]));
        return { bindings, live };
    }
    async hasSavedBot(appId, connectionId) {
        const { bindings, live } = await this.readBindingSnapshot();
        return bindings.some((binding) => binding.appId === appId &&
            binding.connectionId !== connectionId &&
            live.get(binding.connectionId) === binding.clientName);
    }
    async assertAppAvailable(appId, connectionId) {
        const sameBot = [...this.active.values()].some(({ binding }) => binding.appId === appId && binding.connectionId !== connectionId);
        const pendingBot = [...this.pending.entries()].some(([id, pairing]) => id !== connectionId && pairing.credentials.appId === appId);
        if (sameBot || pendingBot || (await this.hasSavedBot(appId, connectionId))) {
            throw new LocalImConnectionError(409, QQ_BOT_ALREADY_IN_USE, 'This QQ Bot is already connected or pairing.');
        }
    }
    async receivePairingMessage(id, pairing, message) {
        const active = this.active.get(id);
        if (active?.peer === pairing.peer)
            return active.adapter.receive(message);
        if (this.pending.get(id) !== pairing ||
            pairing.expiresAt <= this.options.nowMs() ||
            message.text !== pairing.code)
            return;
        const committed = await this.lane.run('registration', async () => {
            if (this.pending.get(id) !== pairing ||
                this.closed ||
                pairing.expiresAt <= this.options.nowMs())
                return;
            const binding = {
                ...pairing.credentials,
                connectionId: id,
                ownerOpenId: message.ownerOpenId,
                proofId: pairing.proofId,
                clientName: `qq:${id}:${pairing.proofId}`,
            };
            try {
                await this.saveBinding(binding);
            }
            catch (err) {
                await this.handlePairingCommitFailure(id, pairing, err);
                return;
            }
            if (this.pending.get(id) !== pairing || this.closed)
                return;
            clearTimeout(pairing.timer);
            this.pending.delete(id);
            this.register(binding, pairing.peer, false);
            return true;
        });
        if (!committed || this.active.get(id)?.peer !== pairing.peer)
            return;
        try {
            await pairing.peer.send({ scope: 'c2c', targetId: message.ownerOpenId, msgId: message.messageId }, isChannelEnglishLocale()
                ? 'Connected to MiniMax Code. You can send messages here now.'
                : '已连接 MiniMax Code。现在可以在这里发消息。');
        }
        catch {
            // QQ can reject the acknowledgement after the binding has committed.
        }
    }
    async handlePairingCommitFailure(id, pairing, error) {
        logger.warn({ connectionId: id }, 'QQ Bot pairing was not committed');
        if (error instanceof LocalImConnectionError &&
            error.code === QQ_BOT_ALREADY_IN_USE &&
            this.pending.get(id) === pairing) {
            this.cancelPairing(id);
            await this.options.connections.markAuthorizationError(id, 'qq', error.code);
        }
    }
    async saveBinding(binding) {
        await this.assertAppAvailable(binding.appId, binding.connectionId);
        try {
            await this.store.save(binding);
            await this.options.connections.bind({
                connectionId: binding.connectionId,
                clientName: binding.clientName,
                expectedPlatformSessionId: binding.proofId,
            });
        }
        catch (err) {
            await this.store.remove(binding.connectionId, binding.proofId);
            throw err;
        }
    }
    register(binding, peer, attachMessageHandler) {
        const adapter = new QQAdapter(binding, peer, this.options.runner, {
            questions: new QQQuestionnaire(this.options.answerEntries, this.options.questionnaireStatePort, this.options.nowMs, async (ctx) => {
                const route = await this.options.connections.peekRoute(ctx);
                // Bunny keeps its main chat on /new and can relay questions from its tasks.
                return isCoordinatorAgentName(route?.agentName) ? null : route?.sessionId;
            }),
            dataDir: this.options.dataDir,
        });
        this.active.set(binding.connectionId, { binding, adapter, peer });
        this.options.adapters.register(adapter);
        this.options.runner.clients.registerExact(adapter);
        if (attachMessageHandler)
            peer.onMessage((message) => adapter.receive(message));
        peer.onButton((click) => adapter.clicked(click));
    }
}
function readQQCredentials(input) {
    const appId = input.appId?.trim();
    const appSecret = input.appSecret?.trim();
    if (!appId || !/^\d{5,32}$/u.test(appId) || !appSecret || appSecret.length > 512) {
        throw new LocalImConnectionError(400, 'QQ_INVALID_CREDENTIALS', 'Enter a QQ Bot App ID and App Secret.');
    }
    return { appId, appSecret };
}
//# sourceMappingURL=qq-connection.js.map