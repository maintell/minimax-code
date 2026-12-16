/**
 * Persisted outbound audit history for the channel layer.
 *
 * Extracted from `ingress/runner.ts` so the runner stays inside the layout
 * line budget; behaviour is unchanged and `runner.ts` re-exports every public
 * name, so existing import sites keep working. It sits beside
 * `outbound-message.ts`, the other half of the outbound delivery seam.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import yaml from 'js-yaml';
/** Persisted outbound audit history used by real platform clients. */
export class LocalChannelOutboundStore {
    dataDir;
    nowMs;
    makeId;
    loaded = false;
    messages = [];
    constructor(dataDir, nowMs, makeId) {
        this.dataDir = dataDir;
        this.nowMs = nowMs;
        this.makeId = makeId;
    }
    async list(filter = {}) {
        await this.load();
        return this.messages
            .filter((message) => !filter.sessionId || message.sessionId === filter.sessionId)
            .filter((message) => !filter.chatId || message.chatId === filter.chatId)
            .map((message) => ({ ...message }));
    }
    async append(input) {
        await this.load();
        const message = {
            id: this.makeId('channel_outbound'),
            platform: input.ctx.platform,
            clientName: input.ctx.clientName,
            chatId: input.ctx.chatId,
            senderId: input.ctx.senderId,
            ...(input.ctx.threadId ? { threadId: input.ctx.threadId } : {}),
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            ...(input.queueItemId ? { queueItemId: input.queueItemId } : {}),
            text: input.text,
            ...(input.media && input.media.length > 0 ? { media: input.media } : {}),
            status: input.status ?? 'sent',
            createdAt: this.nowMs(),
            ...(input.error ? { error: input.error } : {}),
        };
        this.messages.push(message);
        await this.save();
        return { ...message };
    }
    async clear() {
        await this.load();
        const count = this.messages.length;
        this.messages = [];
        await this.save();
        return count;
    }
    async load() {
        if (this.loaded)
            return;
        this.loaded = true;
        // v1 semantics: any read failure (first boot included) starts empty.
        let raw;
        try {
            raw = await readFile(this.filePath, 'utf8');
        }
        catch {
            return;
        }
        if (!raw)
            return;
        const parsed = yaml.load(raw);
        const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
        this.messages = messages.flatMap((message) => normalizeOutboundMessage(message));
    }
    async save() {
        const payload = {
            schemaVersion: 1,
            messages: this.messages,
        };
        await mkdir(dirname(this.filePath), { recursive: true });
        await writeFile(this.filePath, yaml.dump(payload, { lineWidth: 120, noRefs: true }), 'utf8');
    }
    get filePath() {
        return join(this.dataDir(), 'channel-outbound-messages.yaml');
    }
}
function normalizeOutboundMessage(value) {
    if (!value || typeof value !== 'object')
        return [];
    const raw = value;
    if (!hasRequiredOutboundColumns(raw))
        return [];
    return [
        {
            id: raw.id,
            platform: raw.platform,
            clientName: raw.clientName,
            chatId: raw.chatId,
            senderId: raw.senderId,
            ...(typeof raw.threadId === 'string' ? { threadId: raw.threadId } : {}),
            ...(typeof raw.sessionId === 'string' ? { sessionId: raw.sessionId } : {}),
            ...(typeof raw.queueItemId === 'string' ? { queueItemId: raw.queueItemId } : {}),
            text: raw.text,
            status: raw.status === 'error' ? 'error' : 'sent',
            createdAt: raw.createdAt,
            ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
        },
    ];
}
/** A row missing any required audit column is dropped (v1 semantics). */
function hasRequiredOutboundColumns(raw) {
    return (typeof raw.id === 'string' &&
        typeof raw.platform === 'string' &&
        typeof raw.clientName === 'string' &&
        typeof raw.chatId === 'string' &&
        typeof raw.senderId === 'string' &&
        typeof raw.text === 'string' &&
        typeof raw.createdAt === 'number');
}
//# sourceMappingURL=outbound-store.js.map