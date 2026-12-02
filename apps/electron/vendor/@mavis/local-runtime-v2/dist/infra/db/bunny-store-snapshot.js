/**
 * Reads the Bunny-store rows a Bunny step snapshot keeps (service/bunny-step-snapshot). Raw SQL
 * by table name lives here, next to the other Bunny-store files, so the snapshot service never
 * names the store's tables or runs complete statements itself; it only reads, never writes.
 */
import { sql } from 'drizzle-orm';
import { BUNNY_STEP_HIGH_WATER_TABLE_NAMES, BUNNY_STEP_SNAPSHOT_TABLE_NAMES, } from './schema/bunny-store.js';
function rowsOf(db, table) {
    try {
        return db.all(sql.raw(`SELECT * FROM "${table}" ORDER BY rowid`));
    }
    catch {
        // An older store without this table: nothing to restore for it.
        return undefined;
    }
}
function maxSeq(db, table) {
    try {
        const [row] = db.all(sql.raw(`SELECT max(seq) AS seq FROM "${table}"`));
        return row?.seq ?? 0;
    }
    catch {
        return undefined;
    }
}
/** The snapshot tables' rows and the event tables' high-water seq; empty without a store. */
export function readBunnyStoreSnapshot(db) {
    const dumps = [];
    const highWater = {};
    if (!db)
        return { dumps, highWater };
    for (const table of BUNNY_STEP_SNAPSHOT_TABLE_NAMES) {
        const rows = rowsOf(db, table);
        if (rows)
            dumps.push([table, rows]);
    }
    for (const table of BUNNY_STEP_HIGH_WATER_TABLE_NAMES) {
        const seq = maxSeq(db, table);
        if (seq !== undefined)
            highWater[table] = seq;
    }
    return { dumps, highWater };
}
//# sourceMappingURL=bunny-store-snapshot.js.map