/**
 * Desktop Feishu AKSK pairing: verify the credentials against the open
 * platform, open a temporary long connection, and bind only after the user
 * proves ownership by sending the one-time pairing code to the bot in a
 * direct message.
 *
 * The pairing code, the App Secret and any access token never reach a log
 * line or an error body.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { KeyedOperationLane } from '@mavis/shared/keyed-operation-lane';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
import { settleInBackground } from '../../../../../infra/async/settle.js';
import { LocalImConnectionError } from '../../../binding/im-connection-types.js';
import { isChannelEnglishLocale } from '../../../delivery/receipt-locale.js';
import { normalizeFeishuBrand } from '../feishu-adapter-utils.js';
import { feishuClientId } from '../feishu-store.js';
import { verifyFeishuCredentials, } from './feishu-credentials.js';
import { createFeishuPairingPeer, } from './feishu-pairing-peer.js';
/** @internal Exported only for focused tests. */
export const FEISHU_PAIRING_TIMEOUT_MS = 5 * 60_000;
/** One Feishu app is one bot, so a second Agent can never take it. */
const FEISHU_APP_ALREADY_BOUND = 'FEISHU_APP_ALREADY_BOUND';
/** A refusal that also names the Agent that already owns the app. */
class FeishuPairingRefusedError extends LocalImConnectionError {
    boundAgentName;
    constructor(status, code, message, boundAgentName) {
        super(status, code, message);
        this.boundAgentName = boundAgentName;
        this.name = 'FeishuPairingRefusedError';
    }
}
export class FeishuPairingConnection {
    options;
    pending = new Map();
    lane = new KeyedOperationLane();
    verify;
    createPeer;
    closed = false;
    constructor(options) {
        this.options = options;
        this.verify = options.verifyCredentials ?? verifyFeishuCredentials;
        this.createPeer =
            options.createPeer ??
                ((credentials) => createFeishuPairingPeer({
                    ...credentials,
                    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
                }));
    }
    async beginPairing(input) {
        const connectionId = input.connectionId?.trim();
        const appId = input.appId?.trim();
        const appSecret = input.appSecret?.trim();
        const brand = normalizeFeishuBrand(input.brand);
        const brandFields = brand ? { brand } : {};
        if (!connectionId || !appId || !appSecret) {
            throw new LocalImConnectionError(400, 'VALIDATION_ERROR', 'connectionId, App ID and App Secret are required.');
        }
        return this.lane.run('registration', async () => {
            if (this.closed) {
                throw new LocalImConnectionError(503, 'FEISHU_PAIRING_UNAVAILABLE', 'Feishu pairing is unavailable.');
            }
            const connection = await this.options.connections.getConnection(connectionId);
            if (!connection) {
                throw new LocalImConnectionError(404, 'CHANNEL_CONNECTION_NOT_FOUND', 'Channel Connection not found.');
            }
            if (connection.channel !== 'feishu') {
                throw new LocalImConnectionError(409, 'CHANNEL_CONNECTION_CHANNEL_MISMATCH', 'Channel mismatch.');
            }
            const view = (await this.options.connections.listViews('feishu')).find((candidate) => candidate.connection.connectionId === connectionId);
            if (view?.binding) {
                throw new LocalImConnectionError(409, 'CHANNEL_CONNECTION_ALREADY_BOUND', 'This Channel Connection is already bound.');
            }
            await this.assertAppAvailable(appId, connectionId, connection.agentName);
            let verified;
            try {
                verified = await this.verify({
                    appId,
                    appSecret,
                    ...brandFields,
                    ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
                });
            }
            catch (err) {
                const code = err instanceof LocalImConnectionError ? err.code : 'FEISHU_VERIFY_UNAVAILABLE';
                logger.warn({ connectionId, appId, code }, 'Feishu AKSK pairing rejected: credential verification failed');
                throw err;
            }
            const proofId = randomUUID();
            const expiresAt = this.options.nowMs() + FEISHU_PAIRING_TIMEOUT_MS;
            this.cancelPairing(connectionId);
            await this.options.connections.beginAuthorization({
                connectionId,
                channel: 'feishu',
                platformSessionId: proofId,
                expiresAt,
            });
            const pairingCode = `MCode-${randomBytes(8).toString('hex')}`;
            const peer = this.createPeer({ appId, appSecret, ...brandFields });
            const timer = setTimeout(() => {
                settleInBackground(this.expirePairing(connectionId, proofId));
            }, FEISHU_PAIRING_TIMEOUT_MS);
            timer.unref();
            const pairing = {
                proofId,
                code: pairingCode,
                expiresAt,
                appId,
                appSecret,
                ...brandFields,
                appName: verified.appName,
                agentName: connection.agentName,
                peer,
                timer,
            };
            this.pending.set(connectionId, pairing);
            peer.onMessage((message) => {
                settleInBackground(this.receivePairingMessage(connectionId, pairing, message));
            });
            logger.info({ connectionId, agentName: connection.agentName, appId }, 'Feishu AKSK pairing started');
            settleInBackground(this.startPeer(connectionId, peer));
            return { connectionId, pairingCode, expiresAt, appName: verified.appName };
        });
    }
    /** Stop the temporary long connection for one Connection, if any. */
    cancelPairing(connectionId) {
        const pending = this.pending.get(connectionId);
        if (!pending)
            return;
        this.pending.delete(connectionId);
        clearTimeout(pending.timer);
        pending.peer.stop();
    }
    shutdown() {
        this.closed = true;
        for (const connectionId of [...this.pending.keys()])
            this.cancelPairing(connectionId);
    }
    async assertAppAvailable(appId, connectionId, agentName) {
        for (const [id, pairing] of this.pending) {
            if (id === connectionId || pairing.appId !== appId)
                continue;
            throw new FeishuPairingRefusedError(409, FEISHU_APP_ALREADY_BOUND, 'This Feishu bot is already being paired by another Agent.', pairing.agentName);
        }
        const duplicate = await this.options.feishu.findDuplicateAppBinding(agentName, appId);
        if (duplicate) {
            throw new FeishuPairingRefusedError(409, FEISHU_APP_ALREADY_BOUND, 'This Feishu bot is already bound to another Agent. Unbind it there before binding it here.', duplicate.agentName);
        }
    }
    async startPeer(connectionId, peer) {
        try {
            await peer.start();
        }
        catch {
            logger.warn({ connectionId }, 'Feishu pairing long connection failed');
            try {
                await this.lane.run('registration', async () => {
                    if (this.pending.get(connectionId)?.peer !== peer)
                        return;
                    this.cancelPairing(connectionId);
                    await this.options.connections.markAuthorizationError(connectionId, 'feishu', 'FEISHU_WS_CONNECT_FAILED');
                });
            }
            catch {
                logger.warn({ connectionId }, 'Could not update Feishu pairing status');
            }
        }
    }
    async expirePairing(connectionId, proofId) {
        try {
            await this.lane.run('registration', async () => {
                if (this.pending.get(connectionId)?.proofId !== proofId)
                    return;
                this.cancelPairing(connectionId);
                logger.info({ connectionId, reason: 'expired' }, 'Feishu AKSK pairing ended');
            });
        }
        catch {
            logger.warn({ connectionId }, 'Could not expire Feishu pairing');
        }
    }
    async receivePairingMessage(connectionId, pairing, message) {
        if (this.pending.get(connectionId) !== pairing)
            return;
        if (pairing.expiresAt <= this.options.nowMs())
            return;
        // Only a direct message whose text is exactly the pairing code counts;
        // everything else is dropped without entering any Agent queue.
        if (message.chatType !== 'p2p' || message.messageType !== 'text')
            return;
        if (message.text.trim() !== pairing.code)
            return;
        const senderOpenId = message.senderOpenId?.trim();
        const chatId = message.chatId?.trim();
        if (!senderOpenId?.startsWith('ou_') || !chatId)
            return;
        const committed = await this.lane.run('registration', async () => {
            if (this.pending.get(connectionId) !== pairing || this.closed)
                return false;
            if (pairing.expiresAt <= this.options.nowMs())
                return false;
            // Stop the temporary socket before the real one starts, so the two
            // never race for the same event stream.
            this.cancelPairing(connectionId);
            return this.commitPairing(connectionId, pairing, senderOpenId, chatId);
        });
        if (!committed)
            return;
        try {
            await pairing.peer.sendText(chatId, confirmationText());
        }
        catch {
            logger.warn({ connectionId }, 'Feishu pairing confirmation message was not delivered');
        }
    }
    async commitPairing(connectionId, pairing, senderOpenId, chatId) {
        const bound = await this.options.feishu.bindPairingBody({
            agentName: pairing.agentName,
            appId: pairing.appId,
            appSecret: pairing.appSecret,
            botName: pairing.appName,
            ...(pairing.brand ? { brand: pairing.brand } : {}),
            ownerOpenId: senderOpenId,
            // The chat the code arrived in is where Bunny's replies may go.
            ownerChatId: chatId,
        });
        if ('error' in bound) {
            await this.markPairingFailure(connectionId, bound.errorCode ?? 'FEISHU_PAIRING_FAILED');
            return false;
        }
        try {
            await this.options.connections.bind({
                connectionId,
                clientName: feishuClientId(pairing.agentName),
                expectedPlatformSessionId: pairing.proofId,
            });
        }
        catch (err) {
            logger.warn({ connectionId }, 'Feishu AKSK pairing was not committed');
            await this.rollbackPairingBinding(pairing.agentName);
            await this.markPairingFailure(connectionId, err instanceof LocalImConnectionError ? err.code : 'FEISHU_PAIRING_FAILED');
            return false;
        }
        logger.info({ connectionId, agentName: pairing.agentName, appId: pairing.appId }, 'Feishu AKSK pairing completed');
        return true;
    }
    async rollbackPairingBinding(agentName) {
        try {
            await this.options.feishu.unbindBody({ agentName });
        }
        catch {
            logger.warn({ agentName }, 'Feishu pairing rollback could not unbind the transport');
        }
    }
    async markPairingFailure(connectionId, code) {
        try {
            await this.options.connections.markAuthorizationError(connectionId, 'feishu', code);
        }
        catch {
            logger.warn({ connectionId }, 'Could not update Feishu pairing status');
        }
    }
}
function confirmationText() {
    return isChannelEnglishLocale()
        ? 'Identity confirmed. You can send messages here now.'
        : '身份已确认，现在可以直接发消息对话了。';
}
//# sourceMappingURL=feishu-pairing.js.map