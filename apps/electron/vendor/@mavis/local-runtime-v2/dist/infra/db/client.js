import { mkdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { drizzle } from 'drizzle-orm/better-sqlite3';
const DB_FILE = 'runtime-state.sqlite';
const DB_RELATIVE_PATH = join('v2', 'sqlite', DB_FILE);
const INCREMENTAL_AUTO_VACUUM = 2;
const RECLAIM_STEP_BYTES = 16 * 1024 * 1024;
/**
 * Only a file without tables can switch to incremental auto-vacuum, so the pragma runs for new
 * files only. On a database that is already incremental the same pragma still takes the write
 * lock, so running it on every open would fail whenever another connection is writing.
 */
const NEW_DATABASE_PRAGMAS = 'PRAGMA auto_vacuum = INCREMENTAL;';
/**
 * Applied to runtime SQLite connections (writable and read-only) so temporary B-trees and
 * statement subjournals stay in process memory instead of opening `etilqs_*` files under the
 * host OS `%TMP%` / `%TEMP%` / `TMPDIR` directory. `hasValidIntegrity` keeps its isolated
 * verification connection on the default setting with a bounded 32 MiB page cache.
 */
const CONNECTION_PRAGMAS = `
  PRAGMA busy_timeout = 5000;
  PRAGMA temp_store = MEMORY;
  PRAGMA cache_size = -32768;
`;
/**
 * Connection PRAGMAs shared by the v2 client and the v1 compatibility connection.
 * journal_size_limit truncates the WAL after a checkpoint so one large transaction does not keep
 * its WAL size on disk.
 */
const WRITABLE_CONNECTION_PRAGMAS = `
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA journal_size_limit = 67108864;
`;
export class DatabaseClient {
    rawDb_ = null;
    drizzleDb = null;
    dbPath;
    options;
    constructor(options) {
        this.options = options;
        this.dbPath = join(options.dataDir, options.relativePath ?? DB_RELATIVE_PATH);
    }
    get db() {
        if (!this.drizzleDb)
            this.open();
        if (!this.drizzleDb)
            throw new Error('Database connection was not initialized');
        return this.drizzleDb;
    }
    /** 数据库主文件路径（备份 campaign identity 与磁盘预检需要读取源文件元数据）。 */
    get databasePath() {
        return this.dbPath;
    }
    /** 获取底层 better-sqlite3 句柄（用于 raw SQL / migration） */
    get rawDb() {
        if (!this.rawDb_)
            this.open();
        const rawDb = this.rawDb_;
        if (!rawDb)
            throw new Error('Database connection was not initialized');
        return rawDb;
    }
    /** 使用 SQLite 在线备份 API 将当前连接保存到指定文件。 */
    async backup(destinationPath) {
        await this.rawDb.backup(destinationPath);
    }
    /** 使用独立只读连接检查备份；只有单行 `ok` 视为通过。 */
    hasValidIntegrity(databasePath) {
        const Database = loadSqlite3Constructor(this.options.sqlite3ModulePath);
        const verificationDb = new Database(databasePath, {
            readonly: true,
            fileMustExist: true,
        });
        try {
            // Connection-scoped 32 MiB page cache (negative = KiB): the full check
            // over a multi-GiB backup thrashed the default cache. Not persisted and
            // released with the connection; the check itself stays complete.
            verificationDb.exec('PRAGMA cache_size = -32768');
            const rows = verificationDb.prepare('PRAGMA integrity_check').all();
            return rows.length === 1 && isIntegrityOkRow(rows[0]);
        }
        finally {
            verificationDb.close();
        }
    }
    /**
     * Returns free pages to the file system in 16 MiB steps until none are left or `shouldStop`
     * turns true. Each step holds the write lock, so the caller's pause runs between steps. Only
     * databases created with incremental auto-vacuum can do this; older files report
     * `not_incremental` and keep their size.
     */
    async reclaimFreePages(limits) {
        if (this.options.readonly)
            return { outcome: 'not_incremental', freedBytes: 0 };
        const db = this.rawDb;
        if (readPragmaNumber(db, 'auto_vacuum') !== INCREMENTAL_AUTO_VACUUM) {
            return { outcome: 'not_incremental', freedBytes: 0 };
        }
        const pageSize = readPragmaNumber(db, 'page_size');
        const stepPages = Math.max(1, Math.floor((limits.stepBytes ?? RECLAIM_STEP_BYTES) / pageSize));
        let freedPages = 0;
        for (let free = freePages(db); free > 0; free = freePages(db)) {
            if (limits.shouldStop())
                return { outcome: 'partial', freedBytes: freedPages * pageSize };
            // exec steps the pragma to completion; a prepared statement's run() frees a single page.
            db.exec(`PRAGMA incremental_vacuum(${Math.min(stepPages, free)})`);
            const left = freePages(db);
            if (left >= free)
                return { outcome: 'partial', freedBytes: freedPages * pageSize };
            freedPages += free - left;
            if (left > 0)
                await limits.yieldToOtherWriters();
        }
        return {
            outcome: freedPages > 0 ? 'reclaimed' : 'nothing_to_reclaim',
            freedBytes: freedPages * pageSize,
        };
    }
    close() {
        if (this.rawDb_) {
            this.rawDb_.close();
            this.rawDb_ = null;
            this.drizzleDb = null;
        }
    }
    open() {
        if (!this.options.readonly)
            mkdirSync(dirname(this.dbPath), { recursive: true });
        const isNewDatabaseFile = !this.options.readonly && isMissingOrEmptyFile(this.dbPath);
        const Database = loadSqlite3Constructor(this.options.sqlite3ModulePath);
        const sqlite = new Database(this.dbPath, this.options.readonly ? { readonly: true, fileMustExist: true } : undefined);
        try {
            sqlite.exec(CONNECTION_PRAGMAS);
            // v1 和 v2 暂时通过独立 connection 访问同一数据库文件，PRAGMA 必须保持一致。
            if (!this.options.readonly) {
                if (isNewDatabaseFile)
                    sqlite.exec(NEW_DATABASE_PRAGMAS);
                sqlite.exec(WRITABLE_CONNECTION_PRAGMAS);
            }
            const drizzleDb = drizzle({ client: sqlite });
            this.rawDb_ = sqlite;
            this.drizzleDb = drizzleDb;
            return sqlite;
        }
        catch (error) {
            try {
                sqlite.close();
            }
            catch {
                // Preserve the connection initialization error.
            }
            throw error;
        }
    }
}
/** Resolve the native SQLite constructor for target and read-only source connections. */
export function loadSqlite3Constructor(overrideModulePath) {
    const overridePath = overrideModulePath?.trim() || process.env.MAVIS_SQLITE3_MODULE_PATH?.trim();
    const require = createRequire(import.meta.url);
    if (overridePath) {
        const loaded = createRequire(join(overridePath, 'package.json'))('better-sqlite3');
        return resolveSqliteConstructor(loaded);
    }
    const loaded = require('better-sqlite3');
    return resolveSqliteConstructor(loaded);
}
function resolveSqliteConstructor(loaded) {
    if (typeof loaded === 'function')
        return loaded;
    if (isObject(loaded) && typeof loaded.default === 'function') {
        return loaded.default;
    }
    throw new TypeError('better-sqlite3 module does not export a database constructor');
}
function isMissingOrEmptyFile(path) {
    try {
        return statSync(path).size === 0;
    }
    catch {
        return true;
    }
}
function freePages(db) {
    return readPragmaNumber(db, 'freelist_count');
}
function readPragmaNumber(db, name) {
    const row = db.prepare(`PRAGMA ${name}`).get();
    const value = isObject(row) ? row[name] : undefined;
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
        throw new Error(`SQLite PRAGMA ${name} returned no integer`);
    }
    return value;
}
function isIntegrityOkRow(row) {
    return isObject(row) && row.integrity_check === 'ok';
}
function isObject(value) {
    return typeof value === 'object' && value !== null;
}
//# sourceMappingURL=client.js.map