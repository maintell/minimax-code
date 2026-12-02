import { bunnyMessageReactions } from '../../../infra/db/schema/bunny-store.js';
/** Bunny initialization backs the reactions up with the rest of its data and clears them. */
export function bunnyMessageReactionResetOwner(db) {
    return {
        name: 'messageReactions',
        snapshot: () => db.select().from(bunnyMessageReactions).all(),
        clear: (tx) => {
            tx.delete(bunnyMessageReactions).run();
        },
    };
}
//# sourceMappingURL=reaction-reset.js.map