import { copyFileSync, existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUNNY_DATABASE_RELATIVE_PATH } from '@mavis/shared/local-runtime-paths';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { DatabaseClient, loadSqlite3Constructor } from './client.js';
import { runMigrations } from './migrate.js';
import { logger } from '../logging/logger.js';
import { incrementMetric } from '../logging/metrics.js';
import { BUNNY_INITIALIZED_AT_KEY, BUNNY_STORE_CREATED_AT_KEY, readBunnySetting, writeBunnySetting, } from './bunny-store.js';
import { BUNNY_STORE_MIGRATION_HISTORY_TABLE, BUNNY_STORE_MIGRATIONS, } from './bunny-store-migrations.js';
import { BUNNY_ASSIGNMENT_TASK_TABLE_NAME, BUNNY_STORE_TABLE_METADATA } from './schema/bunny-store.js';
class BunnyStoreSchemaMismatchError extends Error {
    mismatch;
    constructor(mismatch) {
        super(`BunnyStoreSchemaMismatchError: Bunny store schema mismatch (${mismatch})`);
        this.name = 'BunnyStoreSchemaMismatchError';
        this.mismatch = mismatch;
    }
}
function bunnyStoreOpenMetricLabels(store) {
    if (store.unavailable !== undefined)
        return { outcome: 'unavailable', reason: 'open_error' };
    if (store.rebuiltFrom !== undefined) {
        return { outcome: 'rebuilt', reason: store.rebuildReason ?? 'integrity_check_failed' };
    }
    return { outcome: 'ok', reason: 'none' };
}
/** 每次 runtime 启动报一次 Bunny 库打开结果；指标失败不影响启动。 */
export function recordBunnyStoreOpenMetric(metrics, store) {
    // Metrics are observational only: incrementMetric never throws.
    incrementMetric(metrics, 'bunny_store_open_total', 1, bunnyStoreOpenMetricLabels(store));
}
/**
 * `<dataDir>/bunny/data/bunny.sqlite`，第一次用到时才打开：读 `db` 的任一成员、备份或 `open()`。
 * 打开走 openBunnyStoreOrUnavailable，打不开时换成 `unavailable` 的内存空库。没打开之前库文件
 * 不会被创建，`unavailable` 等状态都是 undefined；关闭之后不再打开。
 */
export function openBunnyStoreLazily(options) {
    const path = join(options.dataDir, BUNNY_DATABASE_RELATIVE_PATH);
    const listeners = [];
    let store;
    let closed = false;
    let hasData = false;
    const open = () => {
        // Closed wins over open: the store's connection would otherwise reconnect on the next query.
        if (closed)
            throw new Error('Bunny store is closed');
        if (store)
            return store;
        const opened = openBunnyStoreOrUnavailable(options);
        store = opened;
        for (const listener of listeners.splice(0))
            notify(listener, opened);
        return opened;
    };
    return {
        db: lazyConnection(() => open().db),
        get path() {
            return store?.path ?? path;
        },
        get unavailable() {
            return store?.unavailable;
        },
        get rebuiltFrom() {
            return store?.rebuiltFrom;
        },
        get rebuildReason() {
            return store?.rebuildReason;
        },
        backup: (destinationPath) => open().backup(destinationPath),
        hasData: () => {
            // Nothing deletes the file while the runtime runs, so once seen it stays seen.
            if (!hasData)
                hasData = store !== undefined || existsSync(path);
            return hasData;
        },
        open: () => {
            open();
        },
        whenOpened: (listener) => {
            if (store)
                notify(listener, store);
            else
                listeners.push(listener);
        },
        close: () => {
            closed = true;
            store?.close();
        },
    };
}
function notify(listener, store) {
    try {
        listener(store);
    }
    catch (error) {
        logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'Bunny store open listener failed');
    }
}
/**
 * 代替连接的代理：第一次读它的成员时打开库，之后把成员转给真连接（方法绑定到真连接）。
 * 原型也取真连接的，Drizzle 按类判断连接种类时看到的是真连接。每次读成员都先经 `connect`，
 * 库关闭后它抛错，缓存的绑定方法不会再被交出去。
 */
function lazyConnection(connect) {
    const bound = new Map();
    return new Proxy({}, {
        get(_target, property) {
            const db = connect();
            if (bound.has(property))
                return bound.get(property);
            const value = Reflect.get(db, property, db);
            if (typeof value !== 'function')
                return value;
            const method = value.bind(db);
            bound.set(property, method);
            return method;
        },
        has: (_target, property) => Reflect.has(connect(), property),
        getPrototypeOf: () => Reflect.getPrototypeOf(connect()),
    });
}
/**
 * 打开 Bunny 库；打不开时（目录不可写、文件被占用、迁移失败等，损坏和结构不符
 * 已在 openBunnyStore 里改名重建）记 error，返回一个标了 `unavailable` 的内存空库。
 * Bunny 库的失败只关掉 Bunny，不挡住 runtime 启动；瞬时错误不改名、不重建，下次
 * 启动原样重试。
 *
 * @internal 运行时经 openBunnyStoreLazily 打开；导出只给测试用。
 */
export function openBunnyStoreOrUnavailable(options) {
    try {
        return openBunnyStore(options);
    }
    catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.error({ dataDir: options.dataDir, reason }, 'Bunny store could not be opened; Bunny is off for this run and the rest of the runtime starts');
        return openUnavailableBunnyStore(options, reason);
    }
}
function openUnavailableBunnyStore(options, reason) {
    const Database = loadSqlite3Constructor(options.sqlite3ModulePath);
    const sqlite = new Database(':memory:');
    try {
        // Same connection rules as a file-backed Bunny store.
        sqlite.exec('PRAGMA foreign_keys = ON;');
        runMigrations(sqlite, BUNNY_STORE_MIGRATIONS, {
            historyTable: BUNNY_STORE_MIGRATION_HISTORY_TABLE,
        });
        const appDb = drizzle({ client: sqlite });
        const db = appDb;
        seedSettings(db, (options.nowMs ?? Date.now)());
        return {
            db,
            path: ':memory:',
            unavailable: reason,
            backup: () => Promise.reject(new Error(`Bunny store is unavailable: ${reason}`)),
            hasData: () => true,
            open: () => undefined,
            close: () => sqlite.close(),
        };
    }
    catch (error) {
        sqlite.close();
        throw error;
    }
}
/**
 * 打开 `<dataDir>/bunny/data/bunny.sqlite` 并跑完 Bunny 库迁移。
 *
 * 仅在确认物理损坏或非 SQLite 文件时改名为 `bunny.sqlite.corrupt-<ms>` 并新建空库；
 * 迁移完成后仍缺表/缺列（`schema_mismatch`）或遇到权限、锁忙等非损坏错误时，严禁改名或覆写原库，
 * 直接抛出错误并由 `openBunnyStoreOrUnavailable` 无损降级为内存空库。
 *
 * @internal 运行时经 openBunnyStoreLazily 打开；导出只给需要真实 Bunny 库的测试用。
 */
export function openBunnyStore(options) {
    const nowMs = options.nowMs ?? Date.now;
    const clientOptions = {
        dataDir: options.dataDir,
        relativePath: BUNNY_DATABASE_RELATIVE_PATH,
        ...(options.sqlite3ModulePath ? { sqlite3ModulePath: options.sqlite3ModulePath } : {}),
    };
    const path = join(options.dataDir, BUNNY_DATABASE_RELATIVE_PATH);
    let rebuild;
    if (existsSync(path)) {
        const inspected = inspectExistingStore(options.sqlite3ModulePath, path);
        if (inspected.status === 'corrupt') {
            rebuild = quarantine(path, nowMs(), 'integrity_check_failed');
        }
        else if (inspected.status === 'schema_mismatch') {
            throw new BunnyStoreSchemaMismatchError(inspected.mismatch);
        }
    }
    const client = new DatabaseClient(clientOptions);
    try {
        migrate(client.rawDb);
        const mismatch = schemaMismatchRaw(client.rawDb);
        if (mismatch) {
            throw new BunnyStoreSchemaMismatchError(mismatch);
        }
        seedSettings(client.db, nowMs());
    }
    catch (error) {
        try {
            client.close();
        }
        catch {
            // Keep the initialization error.
        }
        throw error;
    }
    const opened = client;
    return {
        get db() {
            return opened.db;
        },
        path,
        ...(rebuild ? { rebuiltFrom: rebuild.from, rebuildReason: rebuild.reason } : {}),
        backup: (destinationPath) => opened.backup(destinationPath),
        hasData: () => true,
        open: () => undefined,
        close: () => opened.close(),
    };
}
/**
 * 回移到不支持 SSH 的构建时传 supportsSsh=false；历史 SSH v19/22/23 与本机库版本重叠。
 * 在迁移和启动清扫前拒开，避免把没有本机会话的远端任务误删。
 * @internal
 */
export function assertBunnyStoreCompatibility(db, supported, supportsSsh) {
    const history = BUNNY_STORE_MIGRATION_HISTORY_TABLE;
    const hasHistory = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(history);
    if (hasHistory &&
        db.prepare(`SELECT 1 FROM ${history} WHERE version > ? LIMIT 1`).get(supported)) {
        throw new Error(`newer Bunny store, supported through v${supported}`);
    }
    if (!supportsSsh &&
        (db
            .prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?')
            .get(BUNNY_ASSIGNMENT_TASK_TABLE_NAME, 'executor_runtime_id') ||
            db
                .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IN (
            'assignment_peer_cursors', 'assignment_peer_seen', 'assignment_peer_meta',
            'assignment_executor_tasks', 'assignment_executor_outbox'
          ) LIMIT 1`)
                .get())) {
        throw new Error('SSH Bunny store is not supported by this build');
    }
}
function migrate(db) {
    assertBunnyStoreCompatibility(db, Math.max(...BUNNY_STORE_MIGRATIONS.map((step) => step.version)), BUNNY_STORE_TABLE_METADATA.some((table) => table.name === BUNNY_ASSIGNMENT_TASK_TABLE_NAME &&
        table.columns.some((column) => column === 'executor_runtime_id')));
    runMigrations(db, BUNNY_STORE_MIGRATIONS, {
        historyTable: BUNNY_STORE_MIGRATION_HISTORY_TABLE,
    });
}
function isPhysicalCorruptionError(error) {
    const code = typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code ?? '')
        : '';
    if (code.startsWith('SQLITE_CORRUPT') || code.startsWith('SQLITE_NOTADB'))
        return true;
    const message = error instanceof Error ? error.message : String(error);
    return /file is not a database|database disk image is malformed/iu.test(message);
}
function isIntegrityCheckOk(rows) {
    if (rows.length !== 1 || typeof rows[0] !== 'object' || rows[0] === null)
        return false;
    return Object.values(rows[0])[0] === 'ok';
}
function inspectCopiedProbeDb(probeDb) {
    probeDb.exec('PRAGMA cache_size = -32768');
    if (!isIntegrityCheckOk(probeDb.prepare('PRAGMA integrity_check').all())) {
        return { status: 'corrupt' };
    }
    migrate(probeDb);
    const mismatch = schemaMismatchRaw(probeDb);
    return mismatch ? { status: 'schema_mismatch', mismatch } : { status: 'ok' };
}
/**
 * Dry-runs physical integrity, pending idempotent migrations, and post-migration schema verification
 * on an isolated temporary copy of `bunny.sqlite` (and `-wal` when present) before opening any
 * SQLite handle on the live path. When a store has a schema mismatch (even on an older migration
 * version or with live `-wal`/`-shm` sidecars), the live `bunny.sqlite`, `-wal`, and `-shm` files
 * are never opened or touched by SQLite and keep their exact bytes.
 */
function inspectExistingStore(sqlite3ModulePath, databasePath) {
    const probeDir = mkdtempSync(join(tmpdir(), 'bunny-store-probe-'));
    const probePath = join(probeDir, 'bunny.sqlite');
    let probeDb;
    try {
        copyFileSync(databasePath, probePath);
        if (existsSync(`${databasePath}-wal`)) {
            copyFileSync(`${databasePath}-wal`, `${probePath}-wal`);
        }
        const Database = loadSqlite3Constructor(sqlite3ModulePath);
        try {
            probeDb = new Database(probePath, { fileMustExist: true });
        }
        catch (error) {
            if (isPhysicalCorruptionError(error))
                return { status: 'corrupt' };
            throw error;
        }
        try {
            return inspectCopiedProbeDb(probeDb);
        }
        catch (error) {
            if (isPhysicalCorruptionError(error))
                return { status: 'corrupt' };
            throw error;
        }
    }
    finally {
        try {
            probeDb?.close();
        }
        catch {
            // Ignore probe cleanup close error.
        }
        rmSync(probeDir, { recursive: true, force: true });
    }
}
/** 返回第一处结构不符的描述；结构正确时返回 undefined。 */
function schemaMismatchRaw(rawDb) {
    for (const table of BUNNY_STORE_TABLE_METADATA) {
        const columns = new Set(rawDb
            .prepare(`PRAGMA table_info(${table.name})`)
            .all()
            .map((row) => row.name));
        for (const column of table.columns)
            if (!columns.has(column))
                return `${table.name}.${column}`;
    }
    return undefined;
}
/** 首次建库写入建库时间和初始化时间；已有值保持不变。 */
function seedSettings(db, now) {
    db.transaction((tx) => {
        if (readBunnySetting(tx, BUNNY_STORE_CREATED_AT_KEY) === undefined)
            writeBunnySetting(tx, BUNNY_STORE_CREATED_AT_KEY, now);
        if (readBunnySetting(tx, BUNNY_INITIALIZED_AT_KEY) === undefined)
            writeBunnySetting(tx, BUNNY_INITIALIZED_AT_KEY, now);
    });
}
function quarantine(path, now, reason, detail) {
    const target = `${path}.corrupt-${now}`;
    for (const suffix of ['', '-wal', '-shm']) {
        if (existsSync(`${path}${suffix}`))
            renameSync(`${path}${suffix}`, `${target}${suffix}`);
    }
    logger.error({ path, quarantinedTo: target, reason: detail ? `${reason}:${detail}` : reason }, 'Bunny store was unreadable; moved it aside and created an empty one');
    return { from: target, reason };
}
//# sourceMappingURL=bunny-store-open.js.map