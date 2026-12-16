import { and, asc, eq } from 'drizzle-orm';
import { bunnyMessageReactions } from '../../../infra/db/schema/bunny-store.js';
import { isReactionEmoji } from './reaction-values.js';
/** A request the reaction owner refuses; `status` is the HTTP status it answers with. */
export class BunnyMessageReactionError extends Error {
    status;
    code;
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
        this.name = 'BunnyMessageReactionError';
    }
}
const ID_LIMIT = 512;
/**
 * The user's emoji on Bunny's replies in its main conversation, at most one per bubble. Only the
 * current main conversation takes them. They are stored and shown back to the user; Bunny's Turns
 * do not read them yet.
 */
export function createBunnyMessageReactions(options) {
    const { db } = options;
    return {
        /** A session's reactions, oldest change first. */
        list: (sessionId) => db
            .select()
            .from(bunnyMessageReactions)
            .where(eq(bunnyMessageReactions.sessionId, sessionId))
            .orderBy(asc(bunnyMessageReactions.updatedAtMs))
            .all(),
        async set(input) {
            const sessionId = requiredId(input.sessionId, 'session_id');
            const messageId = requiredId(input.messageId, 'message_id');
            const partId = requiredId(input.partId, 'part_id');
            const emoji = input.emoji ?? '';
            if (emoji && !isReactionEmoji(emoji))
                throw invalid('emoji must be a single emoji');
            if (!(await options.isMainConversation(sessionId)))
                throw invalid('session_id is not the Bunny main conversation');
            const key = and(eq(bunnyMessageReactions.sessionId, sessionId), eq(bunnyMessageReactions.messageId, messageId), eq(bunnyMessageReactions.partId, partId));
            if (!emoji) {
                db.delete(bunnyMessageReactions).where(key).run();
                return undefined;
            }
            const changed = {
                emoji,
                updatedAtMs: options.nowMs(),
            };
            db.insert(bunnyMessageReactions)
                .values({ sessionId, messageId, partId, ...changed })
                .onConflictDoUpdate({
                target: [
                    bunnyMessageReactions.sessionId,
                    bunnyMessageReactions.messageId,
                    bunnyMessageReactions.partId,
                ],
                set: changed,
            })
                .run();
            return { sessionId, messageId, partId, ...changed };
        },
    };
}
function requiredId(value, field) {
    if (typeof value !== 'string' || !value.trim() || value.length > ID_LIMIT)
        throw invalid(`${field} is required`);
    return value;
}
function invalid(message) {
    return new BunnyMessageReactionError(400, 'INVALID_ARGUMENTS', message);
}
//# sourceMappingURL=message-reactions.js.map