import fs from 'node:fs';
import path from 'node:path';
import { unlinkMigrationFileIfPresent } from '@mavis/shared/local-runtime-migration-lock';
import { loadBetterSqlite3Module } from './better-sqlite3-loader.js';
import { registerLocalAssetSync } from '../file/assets-store.js';
import { openLocalRuntimeDb } from './db.js';
import {} from './database-contracts.js';
import { getLocalRuntimeSqliteTableRoleLegend } from './sqlite-table-roles.js';
import { logger } from '../logging/logger.js';
import { formatV2TimestampParts, isPathInside, resolveV2DirectoryContract, resolveV2MigrationManifestDir, } from './v2-paths.js';
import { dedupeRootSessionsSync } from './v2-root-session-dedup.js';
import { isLayoutMigrationReceiptCurrent, writeLayoutMigrationReceipt, LAYOUT_RECEIPT_CURRENT_SKIP, LAYOUT_RECEIPT_WRITE_FAILED_NOTE, } from './layout-receipt.js';
const MANIFEST_PREFIX = 'current-local-runtime';
const ASSET_REF_MIGRATION_VERSION = 1;
const ASSET_REF_MIGRATION_CURRENT_SKIP = 'sqlite:asset-refs:migration-current';
const ROW_KEY_PAGE_SIZE = 1000;
const RESERVED_RECONCILE_TABLES = new Set(['local_runtime_schema_migrations']);
const REQUIRED_LOCAL_RUNTIME_TABLES = getLocalRuntimeSqliteTableRoleLegend().tables.map((entry) => entry.table);
const V2_LAYOUT_MIGRATION_RECEIPT_BRAND = Symbol('v2-layout-migration-receipt-brand');
/**
 * Internal carrier shared only by the V2 composition root and the V1 host
 * boundary. Its value is still validated with the private migration brand.
 */
const V2_LAYOUT_MIGRATION_RECEIPT_CARRIER = Symbol.for('mavis.local-runtime.v2-layout-migration-receipt');
/** @internal Exported only for focused tests. */
export function ensureCurrentLocalRuntimeDataMigratedToV2(options) {
    const nowMs = options.nowMs ?? (() => Date.now());
    const dataDir = resolveDataDir(options.dataDir);
    const startedAtMs = nowMs();
    const stamp = formatV2TimestampParts(startedAtMs);
    const manifest = {
        schemaVersion: 1,
        assetRefMigrationVersion: ASSET_REF_MIGRATION_VERSION,
        migrationId: `${MANIFEST_PREFIX}-${stamp.compact}`,
        source: 'current-local-runtime',
        status: 'completed',
        startedAtMs,
        finishedAtMs: startedAtMs,
        copied: [],
        skipped: [],
        assetRefsUpdated: 0,
        errors: [],
    };
    try {
        // 三方 identity(legacy 两个源 + v2 目标)与上次成功回执完全一致时,跳过
        // sqlite copy/reconcile 块:常驻 INSERT OR IGNORE 不允许把用户已删除的数据
        // 从 legacy 库复活。任何不一致都回到完整迁移路径。receipt 指纹只覆盖 sqlite
        // 文件,所以 ledgers/snapshots 不受 receipt 门控,每次启动都执行(仍是
        // copy-if-missing 语义,不覆盖已存在的目标文件)。
        const layoutReceiptCurrent = isLayoutMigrationReceiptCurrent(dataDir);
        if (layoutReceiptCurrent) {
            manifest.skipped.push(LAYOUT_RECEIPT_CURRENT_SKIP);
        }
        else {
            copyCurrentLocalRuntimeSqliteStores(dataDir, manifest);
        }
        copyCurrentLocalRuntimeLedgersAndSnapshots(dataDir, manifest);
        const copyPhaseErrorCount = manifest.errors.length;
        manifest.assetRefMigrationDbIdentity = readCurrentRuntimeDbIdentity(dataDir);
        const skipAssetRefMigration = isAssetRefMigrationCurrent(dataDir, manifest);
        const result = migrateCurrentLocalRuntimeAssetRefs({
            dataDir,
            nowMs,
            manifest,
            skipAssetRefMigration,
            // Route through the runtime logger: stdout belongs to embedding CLIs (machine-readable exec output).
            logLine: options.logLine ?? ((line) => logger.info({ line }, 'v2 layout migration')),
            onCompleted: (completedManifest) => {
                // 只有 copy/reconcile 相关步骤真正跑过且零 error 的完成态才落 receipt;
                // 写失败不致命 —— 迁移结果不变,下次启动重跑完整路径即可。
                if (layoutReceiptCurrent || copyPhaseErrorCount > 0)
                    return;
                try {
                    writeLayoutMigrationReceipt(dataDir, nowMs());
                }
                catch {
                    completedManifest.skipped.push(LAYOUT_RECEIPT_WRITE_FAILED_NOTE);
                }
            },
            onDone: (finishedManifest) => writeMigrationManifest(dataDir, nowMs(), finishedManifest),
            onError: options.onError,
        });
        reportV2LayoutMigration(options.metrics, result.status, nowMs() - startedAtMs);
        if (result.status === 'completed') {
            markCompletedV2LayoutMigrationReceipt(result, dataDir);
        }
        return result;
    }
    catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        manifest.status = 'failed';
        manifest.errors.push(error.message);
        manifest.finishedAtMs = nowMs();
        // Emit before the manifest write so a failing write can't drop the metric.
        reportV2LayoutMigration(options.metrics, 'failed', manifest.finishedAtMs - startedAtMs);
        writeMigrationManifest(dataDir, manifest.finishedAtMs, manifest);
        options.onError?.(error);
        return manifest;
    }
}
function reportV2LayoutMigration(metrics, status, durationMs) {
    if (!metrics)
        return;
    const outcome = status === 'completed' ? 'ok' : 'error';
    metrics.incr('legacy_migration_total', { layer: 'v2_layout', status: outcome });
    if (outcome === 'ok') {
        metrics.latency('legacy_migration_duration_ms', durationMs, { layer: 'v2_layout' });
    }
}
function assertV2MigrationSucceeded(manifest) {
    if (manifest.status !== 'failed')
        return;
    const reason = manifest.errors.length > 0 ? manifest.errors.join('; ') : 'unknown';
    throw new Error(`current_local_runtime_v2_migration_failed:${reason}`);
}
export function ensureCurrentLocalRuntimeDataMigratedToV2OrThrow(dataDir, nowMs, metrics) {
    const manifest = ensureCurrentLocalRuntimeDataMigratedToV2({ dataDir, nowMs, metrics });
    assertV2MigrationSucceeded(manifest);
    return manifest;
}
/** @internal Preserve a V2-owned receipt while constructing the V1 shell. */
export function copyV2LayoutMigrationReceipt(source, target) {
    const receipt = readV2LayoutMigrationReceipt(source);
    if (receipt === undefined)
        return target;
    return attachV2LayoutMigrationReceipt(target, receipt);
}
/** @internal Fail closed unless this exact completed migration created the receipt. */
export function hasCompletedV2LayoutMigrationReceipt(carrier, dataDir) {
    const receipt = readV2LayoutMigrationReceipt(carrier);
    if (!receipt || typeof receipt !== 'object')
        return false;
    try {
        const manifest = receipt;
        const resolvedDataDir = resolveDataDir(dataDir);
        return (manifest.status === 'completed' &&
            manifest.source === 'current-local-runtime' &&
            Reflect.get(manifest, V2_LAYOUT_MIGRATION_RECEIPT_BRAND) === resolvedDataDir);
    }
    catch {
        return false;
    }
}
function attachV2LayoutMigrationReceipt(target, receipt) {
    Object.defineProperty(target, V2_LAYOUT_MIGRATION_RECEIPT_CARRIER, {
        value: receipt,
        enumerable: false,
        configurable: false,
        writable: false,
    });
    return target;
}
function readV2LayoutMigrationReceipt(carrier) {
    try {
        return Reflect.get(carrier, V2_LAYOUT_MIGRATION_RECEIPT_CARRIER);
    }
    catch {
        return undefined;
    }
}
function markCompletedV2LayoutMigrationReceipt(manifest, dataDir) {
    Object.defineProperty(manifest, V2_LAYOUT_MIGRATION_RECEIPT_BRAND, {
        value: dataDir,
        enumerable: false,
        configurable: false,
        writable: false,
    });
}
/**
 * Sqlite copy/reconcile block. This is the only part gated by the layout
 * receipt: the receipt fingerprints exactly these source/target files.
 */
function copyCurrentLocalRuntimeSqliteStores(dataDir, manifest) {
    const v2 = resolveV2DirectoryContract(dataDir);
    runMigrationStep('sqlite:dev-draft-v2:copy', () => copyOrReconcileSqliteSnapshot({
        source: v2.legacyDraftDb,
        target: v2.db,
        label: 'sqlite:dev-draft-v2',
        manifest,
        managedRoot: v2.root,
    }));
    runMigrationStep('sqlite:dev-draft-v2:schema-check', () => ensureCurrentRuntimeSqliteSchemaIfPresent(dataDir));
    runMigrationStep('sqlite:legacy-current:copy', () => copyOrReconcileSqliteSnapshot({
        source: path.join(dataDir, 'local-runtime', 'local-runtime.sqlite'),
        target: v2.db,
        label: 'sqlite',
        manifest,
        managedRoot: v2.root,
    }));
    runMigrationStep('sqlite:runtime-state:schema-check', () => ensureCurrentRuntimeSqliteSchemaIfPresent(dataDir));
}
/**
 * Ledgers/snapshots directory copies. The layout receipt does not fingerprint
 * these directories, so they must run on every start regardless of the
 * receipt — otherwise entries added to the legacy directories after a receipt
 * hit would never reach the v2 target. Copy semantics stay copy-if-missing:
 * existing target files are never overwritten.
 */
function copyCurrentLocalRuntimeLedgersAndSnapshots(dataDir, manifest) {
    const v2 = resolveV2DirectoryContract(dataDir);
    runMigrationStep('ledgers:copy', () => copyDirIfMissing({
        source: path.join(dataDir, 'local-runtime', 'ledgers'),
        target: v2.legacyDraftLedgers,
        label: 'ledgers',
        manifest,
        managedRoot: v2.root,
    }));
    runMigrationStep('snapshots:copy', () => copyDirIfMissing({
        source: path.join(dataDir, 'local-runtime', 'snapshots'),
        target: v2.legacyDraftSnapshots,
        label: 'snapshots',
        manifest,
        managedRoot: v2.root,
    }));
}
function migrateCurrentLocalRuntimeAssetRefs(input) {
    try {
        const migratedAssets = new Map();
        const db = runMigrationStep('sqlite:runtime-state:open', () => openLocalRuntimeDb(input.dataDir));
        input.manifest.assetRefMigrationDbIdentity ??= readCurrentRuntimeDbIdentity(input.dataDir);
        runMigrationStep('sqlite:runtime-state:schema-check', () => assertCurrentRuntimeSqliteSchemaComplete(db));
        if (input.skipAssetRefMigration) {
            input.manifest.skipped.push(ASSET_REF_MIGRATION_CURRENT_SKIP);
        }
        else {
            input.manifest.assetRefsUpdated += runMigrationStep('sqlite:message-rows:asset-ref-migration', () => migrateJsonRows(db, {
                table: 'local_runtime_message_rows',
                idColumn: 'id',
                jsonColumn: 'data_json',
                sessionColumn: 'session_id',
                dataDir: input.dataDir,
                nowMs: input.nowMs,
                errors: input.manifest.errors,
                migratedAssets,
            }));
            input.manifest.assetRefsUpdated += runMigrationStep('sqlite:queue-items:asset-ref-migration', () => migrateJsonRows(db, {
                table: 'local_runtime_queue_items',
                idColumn: 'id',
                jsonColumn: 'data_json',
                sessionColumn: 'session_id',
                dataDir: input.dataDir,
                nowMs: input.nowMs,
                errors: input.manifest.errors,
                migratedAssets,
            }));
            input.manifest.assetRefsUpdated += runMigrationStep('sqlite:packed-messages:asset-ref-migration', () => migratePackedMessageRows(db, {
                dataDir: input.dataDir,
                nowMs: input.nowMs,
                errors: input.manifest.errors,
                migratedAssets,
            }));
        }
        runMigrationStep('sqlite:root-sessions:dedupe', () => dedupeRootSessionsBestEffort(db, input));
        input.manifest.status = 'completed';
        input.onCompleted?.(input.manifest);
    }
    catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        input.manifest.status = 'failed';
        input.manifest.errors.push(error.message);
        input.onError?.(error);
    }
    finally {
        input.manifest.finishedAtMs = input.nowMs();
        input.onDone(input.manifest);
    }
    return input.manifest;
}
function isAssetRefMigrationCurrent(dataDir, manifest) {
    const currentDbIdentity = manifest.assetRefMigrationDbIdentity;
    if (!currentDbIdentity)
        return false;
    if (manifest.copied.some((entry) => entry === 'sqlite' || entry.startsWith('sqlite:'))) {
        return false;
    }
    const previous = readLatestV2LayoutMigrationManifest(dataDir);
    return Boolean(previous &&
        previous.status === 'completed' &&
        previous.source === 'current-local-runtime' &&
        previous.assetRefMigrationVersion === ASSET_REF_MIGRATION_VERSION &&
        isSameDbIdentity(previous.assetRefMigrationDbIdentity, currentDbIdentity) &&
        previous.errors.length === 0);
}
function readCurrentRuntimeDbIdentity(dataDir) {
    try {
        const stats = fs.statSync(resolveV2DirectoryContract(dataDir).db);
        return stats.isFile()
            ? { dev: stats.dev, ino: stats.ino, birthtimeMs: Math.floor(stats.birthtimeMs) }
            : undefined;
    }
    catch {
        return undefined;
    }
}
function isSameDbIdentity(previous, current) {
    return Boolean(previous && previous.ino === current.ino && previous.birthtimeMs === current.birthtimeMs);
}
function readLatestV2LayoutMigrationManifest(dataDir) {
    const root = resolveV2DirectoryContract(dataDir).migrationManifests;
    const manifestPath = collectV2LayoutMigrationManifestPaths(root).sort().at(-1);
    if (!manifestPath)
        return undefined;
    try {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        return isV2LayoutMigrationManifest(parsed) ? parsed : undefined;
    }
    catch {
        return undefined;
    }
}
function collectV2LayoutMigrationManifestPaths(directory, depth = 0) {
    if (depth > 3 || !fs.existsSync(directory))
        return [];
    try {
        return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
            if (entry.isSymbolicLink())
                return [];
            const entryPath = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                return collectV2LayoutMigrationManifestPaths(entryPath, depth + 1);
            }
            return entry.isFile() && isV2LayoutMigrationManifestFile(entry.name) ? [entryPath] : [];
        });
    }
    catch {
        return [];
    }
}
function isV2LayoutMigrationManifestFile(fileName) {
    return fileName.startsWith(`${MANIFEST_PREFIX}-`) && fileName.endsWith('.json');
}
function isV2LayoutMigrationManifest(value) {
    if (!value || typeof value !== 'object')
        return false;
    const manifest = value;
    return (manifest.schemaVersion === 1 &&
        typeof manifest.assetRefMigrationVersion === 'number' &&
        (manifest.status === 'completed' || manifest.status === 'failed') &&
        Array.isArray(manifest.errors));
}
function runMigrationStep(step, fn) {
    try {
        return fn();
    }
    catch (err) {
        throw new Error(`${step}:${formatMigrationError(err)}`);
    }
}
function formatMigrationError(err) {
    return err instanceof Error ? err.message : String(err);
}
/**
 * Run the multi-root session dedup step, isolated so that a dedup failure can
 * never fail the surrounding v2 migration (P0: `status='failed'` would make
 * `ensureCurrentLocalRuntimeDataMigratedToV2OrThrow` brick host construction;
 * a dedup bug must only degrade to the previous multi-root behavior).
 *
 * Errors — both per-item soft errors returned by the dedup routine and a
 * thrown hard failure — land exclusively in `manifest.rootSessionsDedupErrors`.
 */
function dedupeRootSessionsBestEffort(db, input) {
    const log = (event, payload) => {
        try {
            input.logLine(`[local-runtime][v2-root-dedup] ${JSON.stringify({ event, ...payload })}`);
        }
        catch {
            // Logging must never break the migration.
        }
    };
    try {
        const result = dedupeRootSessionsSync({ db, dataDir: input.dataDir, nowMs: input.nowMs, log });
        if (result.deduped.length > 0)
            input.manifest.rootSessionsDeduped = result.deduped;
        if (result.errors.length > 0)
            input.manifest.rootSessionsDedupErrors = result.errors;
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        input.manifest.rootSessionsDedupErrors = [
            ...(input.manifest.rootSessionsDedupErrors ?? []),
            `dedup-fatal:${message}`,
        ];
        log('error', { stage: 'dedup-fatal', message });
    }
}
function migrateJsonRows(db, input) {
    if (!tableExists(db, input.table))
        return 0;
    const selectRow = db.prepare(`SELECT ${input.jsonColumn} AS data, ${input.sessionColumn} AS sessionId FROM ${input.table} WHERE ${input.idColumn} = ?`);
    const updateRow = db.prepare(`UPDATE ${input.table} SET ${input.jsonColumn} = ? WHERE ${input.idColumn} = ?`);
    let updated = 0;
    forEachAttachmentRowKey(db, { table: input.table, keyColumn: input.idColumn, jsonColumns: [input.jsonColumn] }, (id) => {
        const row = selectRow.get(id);
        if (!row)
            return;
        const parsed = parseJsonRecord(row.data);
        if (parsed === undefined)
            return;
        const result = migrateAttachmentRefs(parsed, { ...input, sessionId: row.sessionId });
        if (!result.changed)
            return;
        updateRow.run(JSON.stringify(result.value), id);
        updated += result.updated;
    });
    return updated;
}
/**
 * Visits the keys of rows whose JSON columns mention `"attachments"`, one
 * keyset page of keys at a time; the caller loads and rewrites one row per
 * key. migrateAttachmentRefs only rewrites entries of `attachments` arrays,
 * so every other row is filtered inside SQLite without entering the JS heap,
 * and peak memory stays at a single row even on multi-GB databases. Each key
 * page is fully read before the caller's UPDATEs run on the same connection.
 */
function forEachAttachmentRowKey(db, input, visit) {
    const mentionsAttachments = input.jsonColumns
        .map((column) => `instr(${column}, '"attachments"') > 0`)
        .join(' OR ');
    const select = `SELECT ${input.keyColumn} AS rowKey FROM ${input.table}`;
    const order = `ORDER BY ${input.keyColumn} LIMIT ?`;
    const selectFirstPage = db.prepare(`${select} WHERE (${mentionsAttachments}) ${order}`);
    const selectNextPage = db.prepare(`${select} WHERE ${input.keyColumn} > ? AND (${mentionsAttachments}) ${order}`);
    let cursor;
    for (;;) {
        const page = (cursor === undefined
            ? selectFirstPage.all(ROW_KEY_PAGE_SIZE)
            : selectNextPage.all(cursor, ROW_KEY_PAGE_SIZE));
        const last = page.at(-1);
        if (!last)
            return;
        cursor = last.rowKey;
        for (const row of page)
            visit(row.rowKey);
    }
}
function migratePackedMessageRows(db, input) {
    if (!tableExists(db, 'local_runtime_messages'))
        return 0;
    const selectRow = db.prepare('SELECT display_messages_json AS displayMessages, pi_history_json AS piHistory FROM local_runtime_messages WHERE session_id = ?');
    const updateRow = db.prepare('UPDATE local_runtime_messages SET display_messages_json = ?, pi_history_json = ? WHERE session_id = ?');
    let updated = 0;
    forEachAttachmentRowKey(db, {
        table: 'local_runtime_messages',
        keyColumn: 'session_id',
        jsonColumns: ['display_messages_json', 'pi_history_json'],
    }, (sessionId) => {
        const row = selectRow.get(sessionId);
        if (!row)
            return;
        updated += migratePackedMessageRow({ sessionId: String(sessionId), ...row }, updateRow, input);
    });
    return updated;
}
function migratePackedMessageRow(row, updateRow, input) {
    const displayMessages = parseJsonRecord(row.displayMessages);
    const piHistory = parseJsonRecord(row.piHistory);
    let changed = false;
    let rowUpdated = 0;
    if (displayMessages !== undefined) {
        const result = migrateAttachmentRefs(displayMessages, { ...input, sessionId: row.sessionId });
        changed = changed || result.changed;
        rowUpdated += result.updated;
        row.displayMessages = JSON.stringify(result.value);
    }
    if (piHistory !== undefined) {
        const result = migrateAttachmentRefs(piHistory, { ...input, sessionId: row.sessionId });
        changed = changed || result.changed;
        rowUpdated += result.updated;
        row.piHistory = JSON.stringify(result.value);
    }
    if (!changed)
        return 0;
    updateRow.run(row.displayMessages, row.piHistory, row.sessionId);
    return rowUpdated;
}
function migrateAttachmentRefs(value, input) {
    let changed = false;
    let updated = 0;
    const visitAttachment = (attachment) => {
        if (!isAttachmentRecord(attachment))
            return visit(attachment);
        const migrated = migrateOneAttachment(attachment, input);
        if (migrated !== attachment) {
            changed = true;
            updated += 1;
        }
        return migrated;
    };
    const visit = (item) => {
        if (Array.isArray(item)) {
            const next = [];
            for (const child of item)
                next.push(visit(child));
            return next;
        }
        if (!item || typeof item !== 'object')
            return item;
        const record = item;
        if (Array.isArray(record.attachments)) {
            record.attachments = record.attachments.map(visitAttachment);
        }
        for (const [key, child] of Object.entries(record)) {
            if (key === 'attachments')
                continue;
            record[key] = visit(child);
        }
        return record;
    };
    return { value: visit(value), changed, updated };
}
function migrateOneAttachment(attachment, input) {
    const { dataDir, sessionId } = input;
    if (isAttachmentSessionScopedV2Asset(attachment, dataDir, sessionId))
        return attachment;
    const filePath = readString(attachment.file_path) ?? readString(attachment.filePath);
    const dataUrl = readString(attachment.data_url) ?? readString(attachment.dataUrl);
    if (!filePath && !dataUrl?.startsWith('data:'))
        return attachment;
    if (filePath && !fs.existsSync(filePath) && !dataUrl?.startsWith('data:'))
        return attachment;
    const asset = registerMigratedAttachment(attachment, { filePath, dataUrl }, input);
    if (!asset)
        return attachment;
    return {
        ...attachment,
        file_path: asset.absolutePath,
        filePath: asset.absolutePath,
        file_name: asset.fileName,
        fileName: asset.fileName,
        mime_type: asset.mimeType,
        mimeType: asset.mimeType,
        asset_id: asset.assetId,
        assetId: asset.assetId,
        data_url: undefined,
        dataUrl: undefined,
    };
}
function attachmentFileMetadata(attachment, filePath) {
    return {
        fileName: readString(attachment.file_name) ??
            readString(attachment.fileName) ??
            (filePath ? path.basename(filePath) : 'attachment'),
        mimeType: readString(attachment.mime_type) ??
            readString(attachment.mimeType) ??
            'application/octet-stream',
    };
}
function registerMigratedAttachment(attachment, source, input) {
    const { dataDir, nowMs, errors, sessionId, migratedAssets } = input;
    const { filePath, dataUrl } = source;
    const { fileName, mimeType } = attachmentFileMetadata(attachment, filePath);
    const cacheKeys = getMigrationAttachmentCacheKeys({ attachment, filePath, sessionId });
    let asset = cacheKeys
        .map((key) => migratedAssets.get(key))
        .find((cached) => cached !== undefined);
    if (!asset) {
        try {
            asset = registerLocalAssetSync({
                dataDir,
                fileName,
                mimeType,
                sourcePath: filePath,
                dataUrl: dataUrl?.startsWith('data:') ? dataUrl : undefined,
                sourceKind: 'current-migration',
                sessionId,
                nowMs,
            });
        }
        catch (err) {
            errors.push(`attachment:${fileName}:${formatMigrationError(err)}`);
            return undefined;
        }
        for (const key of cacheKeys)
            migratedAssets.set(key, asset);
    }
    return asset;
}
function getMigrationAttachmentCacheKeys(input) {
    const historicalAssetId = readString(input.attachment.asset_id) ?? readString(input.attachment.assetId);
    if (historicalAssetId)
        return [`${input.sessionId}\u0000asset:${historicalAssetId}`];
    const fileKey = readString(input.attachment.file_key) ?? readString(input.attachment.fileKey);
    if (fileKey)
        return [`${input.sessionId}\u0000file-key:${fileKey}`];
    if (!input.filePath)
        return [];
    try {
        return [`${input.sessionId}\u0000source-path:${fs.realpathSync(input.filePath)}`];
    }
    catch {
        return [];
    }
}
function isAttachmentSessionScopedV2Asset(attachment, dataDir, sessionId) {
    const assetId = readString(attachment.asset_id) ?? readString(attachment.assetId);
    const filePath = readString(attachment.file_path) ?? readString(attachment.filePath);
    if (!assetId || !filePath)
        return false;
    try {
        const v2 = resolveV2DirectoryContract(dataDir);
        const assetPath = fs.realpathSync(filePath);
        const assetsRoot = fs.realpathSync(v2.assets);
        if (!isPathInside(assetsRoot, assetPath))
            return false;
        const sidecarPath = `${filePath}.asset.json`;
        const sidecarInfo = fs.lstatSync(sidecarPath);
        if (!sidecarInfo.isFile() || sidecarInfo.isSymbolicLink())
            return false;
        const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf-8'));
        return sidecarMatchesAsset(sidecar, { assetId, sessionId, root: v2.root, assetPath });
    }
    catch {
        return false;
    }
}
function sidecarMatchesAsset(sidecar, input) {
    const relativePath = readString(sidecar.relativePath);
    if (readString(sidecar.assetId) !== input.assetId ||
        readString(sidecar.sessionId) !== input.sessionId ||
        !relativePath)
        return false;
    return fs.realpathSync(path.join(input.root, relativePath)) === input.assetPath;
}
function copyOrReconcileSqliteSnapshot(input) {
    const { source, target, label, manifest, managedRoot } = input;
    if (!fs.existsSync(source)) {
        manifest.skipped.push(`${label}:source-missing`);
        return;
    }
    if (!fs.statSync(source).isFile()) {
        manifest.skipped.push(`${label}:source-not-file`);
        return;
    }
    ensureManagedDirectory(path.dirname(target), managedRoot);
    ensureManagedWriteTarget(target, managedRoot);
    if (fs.existsSync(target)) {
        const inserted = reconcileMissingSqliteRows(source, target, label, manifest);
        if (inserted > 0)
            manifest.copied.push(`${label}:reconciled:${inserted}`);
        else
            manifest.skipped.push(`${label}:target-current`);
        return;
    }
    const tempTarget = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2)}`;
    const Database = loadBetterSqlite3Module();
    const sourceDb = new Database(source, { readonly: true, fileMustExist: true });
    try {
        sourceDb.exec('PRAGMA temp_store = MEMORY;');
        sourceDb.prepare('VACUUM INTO ?').run(tempTarget);
    }
    catch (err) {
        unlinkMigrationFileIfPresent(tempTarget);
        throw err;
    }
    finally {
        sourceDb.close();
    }
    const published = publishSqliteSnapshot(tempTarget, target);
    if (!published)
        manifest.skipped.push(`${label}:target-created-race`);
    else
        manifest.copied.push(label);
}
function reconcileMissingSqliteRows(source, target, label, manifest) {
    const Database = loadBetterSqlite3Module();
    const db = new Database(target);
    let inserted = 0;
    try {
        db.exec('PRAGMA temp_store = MEMORY;');
        db.prepare('ATTACH DATABASE ? AS source_db').run(source);
        try {
            const targetTables = new Set(listUserTables(db, 'main'));
            for (const table of listUserTables(db, 'source_db')) {
                inserted += reconcileTableRows(db, { table, label, manifest, targetTables });
            }
        }
        finally {
            db.prepare('DETACH DATABASE source_db').run();
        }
    }
    finally {
        db.close();
    }
    return inserted;
}
function reconcileTableRows(db, input) {
    const { table, label, manifest, targetTables } = input;
    if (RESERVED_RECONCILE_TABLES.has(table)) {
        manifest.skipped.push(`${label}:${table}:reserved`);
        return 0;
    }
    if (!targetTables.has(table)) {
        if (isKnownLocalRuntimeTable(table))
            throw new Error(`${label}:${table}:target-table-missing`);
        manifest.skipped.push(`${label}:${table}:target-table-missing`);
        return 0;
    }
    const commonColumns = intersectColumns(tableColumns(db, 'source_db', table), tableColumns(db, 'main', table));
    if (commonColumns.length === 0) {
        manifest.skipped.push(`${label}:${table}:no-common-columns`);
        return 0;
    }
    try {
        const quotedColumns = commonColumns.map(quoteIdentifier).join(', ');
        db.prepare(`INSERT OR IGNORE INTO ${quoteIdentifier(table)} (${quotedColumns}) ` +
            `SELECT ${quotedColumns} FROM source_db.${quoteIdentifier(table)}`).run();
        return readSqliteChanges(db);
    }
    catch (err) {
        manifest.errors.push(`${label}:${table}:reconcile_failed:${formatMigrationError(err)}`);
        return 0;
    }
}
function ensureCurrentRuntimeSqliteSchemaIfPresent(dataDir) {
    if (!fs.existsSync(resolveV2DirectoryContract(dataDir).db))
        return;
    const db = openLocalRuntimeDb(dataDir);
    assertCurrentRuntimeSqliteSchemaComplete(db);
}
function assertCurrentRuntimeSqliteSchemaComplete(db) {
    const missing = REQUIRED_LOCAL_RUNTIME_TABLES.filter((table) => !tableExists(db, table));
    if (missing.length === 0)
        return;
    throw new Error(`current_local_runtime_schema_incomplete:${missing.join(',')}`);
}
function isKnownLocalRuntimeTable(table) {
    return REQUIRED_LOCAL_RUNTIME_TABLES.includes(table);
}
/** @internal Exported for focused unit coverage of non-ASCII snapshot lock cleanup. */
export function publishSqliteSnapshot(tempTarget, target, unlinkFileFn) {
    const lockPath = `${target}.promote.lock`;
    const lockFd = acquireSqliteSnapshotPublishLock(lockPath, target);
    if (lockFd === undefined) {
        unlinkMigrationFileIfPresent(tempTarget, unlinkFileFn);
        return false;
    }
    try {
        if (fs.existsSync(target)) {
            unlinkMigrationFileIfPresent(tempTarget, unlinkFileFn);
            return false;
        }
        ensureManagedWriteTarget(target, path.dirname(path.dirname(target)));
        fs.renameSync(tempTarget, target);
        return true;
    }
    finally {
        if (!unlinkMigrationFileIfPresent(lockPath, unlinkFileFn)) {
            try {
                fs.futimesSync(lockFd, 0, 0);
            }
            catch {
                // Best-effort backdate so next publisher reclaims immediately.
            }
        }
        fs.closeSync(lockFd);
    }
}
function acquireSqliteSnapshotPublishLock(lockPath, target) {
    const startedAt = Date.now();
    for (;;) {
        if (fs.existsSync(target))
            return undefined;
        try {
            const fd = fs.openSync(lockPath, 'wx');
            fs.writeSync(fd, `${process.pid}\n${startedAt}\n`);
            return fd;
        }
        catch (err) {
            if (!isAlreadyExistsError(err))
                throw err;
            removeStaleSqliteSnapshotPublishLock(lockPath);
            if (Date.now() - startedAt > 10_000) {
                throw new Error(`sqlite_snapshot_publish_lock_timeout:${lockPath}`);
            }
            sleepSync(50);
        }
    }
}
function removeStaleSqliteSnapshotPublishLock(lockPath) {
    try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > 10 * 60_000) {
            unlinkMigrationFileIfPresent(lockPath);
        }
    }
    catch {
        // Lock disappeared between open attempts.
    }
}
function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function isAlreadyExistsError(err) {
    return Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST');
}
function copyDirIfMissing(input) {
    const { source, target, label, manifest, managedRoot } = input;
    if (!fs.existsSync(source)) {
        manifest.skipped.push(`${label}:source-missing`);
        return;
    }
    const sourceInfo = fs.statSync(source);
    if (!sourceInfo.isDirectory()) {
        manifest.skipped.push(`${label}:source-not-directory`);
        return;
    }
    if (fs.existsSync(target) && !fs.statSync(target).isDirectory()) {
        throw new Error(`${label}:target-not-directory`);
    }
    ensureManagedDirectory(target, managedRoot);
    const copied = copyMissingDirEntries(source, target, managedRoot);
    if (copied > 0) {
        manifest.copied.push(`${label}:${copied}`);
    }
    else {
        manifest.skipped.push(`${label}:target-current`);
    }
}
function copyMissingDirEntries(source, target, managedRoot) {
    let copied = 0;
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
        const sourcePath = path.join(source, entry.name);
        const targetPath = path.join(target, entry.name);
        if (entry.isDirectory()) {
            ensureManagedDirectory(targetPath, managedRoot);
            copied += copyMissingDirEntries(sourcePath, targetPath, managedRoot);
        }
        else if (entry.isFile()) {
            ensureManagedDirectory(path.dirname(targetPath), managedRoot);
            ensureManagedWriteTarget(targetPath, managedRoot);
            if (fs.existsSync(targetPath))
                continue;
            fs.copyFileSync(sourcePath, targetPath);
            copied += 1;
        }
    }
    return copied;
}
function writeMigrationManifest(dataDir, epochMs, manifest) {
    const dir = resolveV2MigrationManifestDir(dataDir, epochMs);
    ensureManagedDirectory(dir, resolveV2DirectoryContract(dataDir).root);
    const manifestPath = path.join(dir, `${manifest.migrationId}.json`);
    ensureManagedWriteTarget(manifestPath, resolveV2DirectoryContract(dataDir).root);
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
}
function listUserTables(db, schema) {
    return db
        .prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`)
        .all()
        .map((row) => row.name)
        .filter((name) => typeof name === 'string' && name.length > 0);
}
function tableColumns(db, schema, table) {
    return db.prepare(`PRAGMA ${schema}.table_info(${quoteIdentifier(table)})`).all()
        .map((row) => row.name)
        .filter((name) => typeof name === 'string' && name.length > 0);
}
function intersectColumns(sourceColumns, targetColumns) {
    const target = new Set(targetColumns);
    return sourceColumns.filter((column) => target.has(column));
}
function readSqliteChanges(db) {
    const row = db.prepare('SELECT changes() AS changes').get();
    return typeof row?.changes === 'number' ? row.changes : 0;
}
function quoteIdentifier(value) {
    return `"${value.replace(/"/g, '""')}"`;
}
function ensureManagedDirectory(dirPath, managedRoot) {
    const resolvedRoot = path.resolve(managedRoot);
    const resolvedDir = path.resolve(dirPath);
    if (!isPathInside(resolvedRoot, resolvedDir)) {
        throw new Error(`Unsafe v2 migration directory outside managed root: ${dirPath}`);
    }
    fs.mkdirSync(resolvedRoot, { recursive: true });
    ensureExistingPathNotSymlink(resolvedRoot);
    let current = resolvedRoot;
    for (const segment of path.relative(resolvedRoot, resolvedDir).split(path.sep).filter(Boolean)) {
        current = path.join(current, segment);
        ensureExistingPathNotSymlink(current);
    }
    fs.mkdirSync(resolvedDir, { recursive: true });
}
function ensureManagedWriteTarget(filePath, managedRoot) {
    const resolvedRoot = path.resolve(managedRoot);
    const resolvedFile = path.resolve(filePath);
    if (!isPathInside(resolvedRoot, resolvedFile)) {
        throw new Error(`Unsafe v2 migration file outside managed root: ${filePath}`);
    }
    ensureManagedDirectory(path.dirname(resolvedFile), resolvedRoot);
    try {
        const stat = fs.lstatSync(resolvedFile);
        if (stat.isSymbolicLink())
            throw new Error(`Unsafe v2 migration symlink target: ${filePath}`);
        if (stat.isDirectory())
            throw new Error(`Unsafe v2 migration directory target: ${filePath}`);
    }
    catch (err) {
        if (err.code === 'ENOENT')
            return;
        throw err;
    }
}
function ensureExistingPathNotSymlink(filePath) {
    try {
        if (fs.lstatSync(filePath).isSymbolicLink()) {
            throw new Error(`Unsafe v2 migration symlink path: ${filePath}`);
        }
    }
    catch (err) {
        if (err.code === 'ENOENT')
            return;
        throw err;
    }
}
function tableExists(db, table) {
    const row = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table);
    return row?.name === table;
}
function isAttachmentRecord(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    const record = value;
    return (typeof record.file_path === 'string' ||
        typeof record.filePath === 'string' ||
        typeof record.data_url === 'string' ||
        typeof record.dataUrl === 'string');
}
function parseJsonRecord(raw) {
    try {
        return JSON.parse(raw);
    }
    catch {
        return undefined;
    }
}
function readString(value) {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}
function resolveDataDir(dataDir) {
    return typeof dataDir === 'function' ? dataDir() : dataDir;
}
//# sourceMappingURL=v2-migration.js.map