import { createHash } from 'node:crypto';
import { miniAppReviewMaterial } from '../../service/miniapp-suggestion/index.js';
const MAX_REVIEW_HISTORY_BYTES = 16 * 1024 * 1024;
const MAX_WATCHED_SOURCES = 32;
/** Cache the evidence before a proposal. Appends can only change the later messages. */
export class MiniAppReviewHistory {
    messages;
    watched = new Map();
    constructor(messages) {
        this.messages = messages;
    }
    async read(sessionId, messageId) {
        const tracked = this.watch(sessionId, messageId);
        const isCurrent = tracked && this.checkRevision(sessionId, tracked);
        const prefix = tracked?.prefix;
        const rows = await this.readPages(sessionId, prefix ? messageId : undefined);
        if (!rows || isCurrent?.() === false)
            return undefined;
        if (prefix)
            return reviewSource(prefix.material, rows, isCurrent);
        const at = rows.findIndex((row) => row.msg_id === messageId);
        const reply = rows[at];
        if (reply?.role !== 'assistant')
            return null;
        const originals = rows.slice(0, at + 1);
        const material = miniAppReviewMaterial(originals);
        if (!material)
            return null;
        if (tracked) {
            tracked.prefix = {
                material,
                ids: new Set(originals.flatMap((row) => (row.msg_id ? [row.msg_id] : []))),
            };
        }
        return reviewSource(material, rows.slice(at + 1), isCurrent);
    }
    close() {
        for (const source of this.watched.values())
            source.release();
        this.watched.clear();
    }
    checkRevision(sessionId, tracked) {
        const revision = tracked.revision;
        return () => this.watched.get(sessionId) === tracked && tracked.revision === revision;
    }
    watch(sessionId, messageId) {
        if (!this.messages.watchWrites)
            return undefined;
        const previous = this.watched.get(sessionId);
        if (previous?.messageId === messageId) {
            this.watched.delete(sessionId);
            this.watched.set(sessionId, previous);
            return previous;
        }
        previous?.release();
        this.watched.delete(sessionId);
        if (this.watched.size >= MAX_WATCHED_SOURCES) {
            const oldest = this.watched.keys().next().value;
            if (oldest !== undefined) {
                this.watched.get(oldest)?.release();
                this.watched.delete(oldest);
            }
        }
        const source = { messageId, revision: 0, release: () => { } };
        source.release = this.messages.watchWrites(sessionId, (changedId) => {
            source.revision += 1;
            if (!changedId || source.prefix?.ids.has(changedId))
                source.prefix = undefined;
        });
        this.watched.set(sessionId, source);
        return source;
    }
    async readPages(sessionId, afterMessageId) {
        const pages = [];
        const cursors = new Set();
        let before;
        let bytes = 0;
        do {
            const page = await this.messages.list(sessionId, {
                limit: 500,
                before,
                ...(afterMessageId ? { afterMessageId, role: 'user' } : {}),
            });
            bytes += page.rowStats?.bytes ?? 0;
            if (bytes > MAX_REVIEW_HISTORY_BYTES)
                return undefined;
            pages.push(page.messages);
            if (!page.hasMore)
                break;
            if (!page.nextCursor || cursors.has(page.nextCursor))
                return undefined;
            before = page.nextCursor;
            cursors.add(before);
        } while (before);
        return pages.reverse().flat();
    }
}
function reviewSource(material, rows, isCurrent) {
    const followUps = rows
        .filter((message) => message.role === 'user')
        .map((message) => message.editContent ?? message.msg_content);
    if (!followUps.every((text) => typeof text === 'string'))
        return null;
    return {
        ...material,
        followUps,
        followUpRevision: hashFollowUps(followUps),
        isCurrent,
    };
}
export function hashFollowUps(followUps) {
    return createHash('sha256').update(JSON.stringify(followUps)).digest('hex');
}
//# sourceMappingURL=miniapp-review-history.js.map