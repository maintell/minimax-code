import { isTransferId } from "./attachment-upload";
/** Progress is pushed at most this often per transfer, plus once at the end. */
const PROGRESS_INTERVAL_MS = 200;
/** Transfer ids are chosen by renderers, so they are only unique within one sender. */
function transferKey(senderId, transferId) {
    return `${senderId}:${transferId}`;
}
/**
 * Owns renderer-started SSH transfers: each one can be cancelled by its id, reports progress
 * only to the renderer that started it, and ends when that renderer goes away.
 */
export class SshTransferRegistry {
    constructor(progressChannel) {
        this.progressChannel = progressChannel;
        /** Keyed by `transferKey`; another renderer reusing an id never touches this one. */
        this.active = new Map();
        this.boundSenders = new WeakSet();
    }
    /** Run `work` as transfer `transferId` (if given) owned by `sender`. */
    async run(sender, transferId, work) {
        const controller = new AbortController();
        const id = isTransferId(transferId) ? transferId : null;
        const key = id ? transferKey(sender.id, id) : null;
        if (key) {
            // Reusing an id within the same renderer replaces its earlier transfer.
            this.active.get(key)?.controller.abort();
            this.active.set(key, { senderId: sender.id, controller });
            this.bindSender(sender);
        }
        let lastSentAt = 0;
        const send = (progress) => {
            if (!sender.isDestroyed())
                sender.send(this.progressChannel, progress);
        };
        const onProgress = (transferredBytes, totalBytes) => {
            if (!id)
                return;
            const now = Date.now();
            if (transferredBytes < totalBytes && now - lastSentAt < PROGRESS_INTERVAL_MS)
                return;
            lastSentAt = now;
            send({ transferId: id, transferredBytes, totalBytes });
        };
        try {
            return await work({ signal: controller.signal, onProgress });
        }
        finally {
            if (key && this.active.get(key)?.controller === controller)
                this.active.delete(key);
        }
    }
    /** Cancel a transfer started by `sender`. Another renderer's transfer is left alone. */
    cancel(sender, transferId) {
        if (!isTransferId(transferId))
            return false;
        const key = transferKey(sender.id, transferId);
        const transfer = this.active.get(key);
        if (!transfer)
            return false;
        transfer.controller.abort();
        this.active.delete(key);
        return true;
    }
    cancelAll() {
        for (const transfer of this.active.values())
            transfer.controller.abort();
        this.active.clear();
    }
    bindSender(sender) {
        if (this.boundSenders.has(sender))
            return;
        this.boundSenders.add(sender);
        sender.once('destroyed', () => {
            for (const [key, transfer] of this.active) {
                if (transfer.senderId !== sender.id)
                    continue;
                transfer.controller.abort();
                this.active.delete(key);
            }
        });
    }
}

