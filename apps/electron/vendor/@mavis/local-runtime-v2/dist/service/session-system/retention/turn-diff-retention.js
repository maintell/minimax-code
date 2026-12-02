import { DAY_MS } from '../../../infra/storage-retention/index.js';
const TURN_DIFF_RETENTION_BATCH_SIZE = 250;
/**
 * Deletes expired Turn Diff state in bounded batches until a batch removes nothing or the run's
 * budget or deadline is spent. A store that reports no counts gets one batch per Runtime start.
 */
export function createTurnDiffRetentionPolicy(port) {
    return {
        name: 'turn_diffs',
        retention: { kind: 'age', setting: 'turnDiffsDays', defaultValue: 7, unitMs: DAY_MS },
        run: async ({ cutoffMs, consumeEntry, yieldToOtherWriters, protectedSessionIds }) => {
            let deletedEntries = 0;
            for (;;) {
                if (!consumeEntry())
                    return { deletedEntries, deletedBytes: 0, truncated: true };
                // The store accepts whole milliseconds only; fractional day settings round the cutoff down.
                const removed = await port.pruneTurnDiffs(Math.floor(cutoffMs), TURN_DIFF_RETENTION_BATCH_SIZE, protectedSessionIds);
                const removedRows = typeof removed === 'number' && removed > 0 ? removed : 0;
                deletedEntries += removedRows;
                // Deleted rows free no file bytes until the runner reclaims database space.
                if (removedRows === 0)
                    return { deletedEntries, deletedBytes: 0 };
                // Each batch is one write transaction; other writers, in any process, get the lock now.
                await yieldToOtherWriters();
            }
        },
    };
}
//# sourceMappingURL=turn-diff-retention.js.map