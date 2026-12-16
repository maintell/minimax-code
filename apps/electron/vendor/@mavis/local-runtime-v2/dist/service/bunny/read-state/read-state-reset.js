import { bunnyReadStates } from '../../../infra/db/schema/bunny-store.js';
/** Bunny initialization backs the read states up with the rest of its data and clears them. */
export function bunnyReadStateResetOwner(db) {
    return {
        name: 'readStates',
        snapshot: () => db.select().from(bunnyReadStates).all(),
        clear: (tx) => {
            tx.delete(bunnyReadStates).run();
        },
    };
}
//# sourceMappingURL=read-state-reset.js.map