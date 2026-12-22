import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { dataDirFs, dataDirFsConstants } from "./data-dir-fs.js";
import { resolveLocalRuntimeDataDir, getDefaultLocalRuntimeDataParentDir, resolveLocalRuntimeDataDirFromParent, getConfiguredLocalRuntimeDataParentDir, setConfiguredLocalRuntimeDataParentDir } from "./data-dir";
import { blockUtilityRuntimeStart } from "./runtime-start-guard";
import { createPendingVerification } from "./data-dir-relocation-guard";
import { assertInternalDataDirStorage, DataDirStorageError, probeDataDirWrites, looksLikeCloudSyncedPath } from "./data-dir-storage";
export class LocalRuntimeDataDirRelocationError extends Error {
    constructor(code, message, cause,
    /** Which internal-disk rule rejected the target, with the detected enum values. */
    diskCheck) {
        super(message);
        this.code = code;
        this.cause = cause;
        this.diskCheck = diskCheck;
        this.name = 'LocalRuntimeDataDirRelocationError';
    }
}

function normalizeDir(dir) {
    return path.resolve(dir.trim());
}
function sameDir(a, b, platform) {
    const left = normalizeDir(a);
    const right = normalizeDir(b);
    return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}
function isSubPath(candidate, parent, platform) {
    const relative = path.relative(normalizeDir(parent), normalizeDir(candidate));
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`))
        return false;
    return platform === 'win32' ? !path.isAbsolute(relative) : true;
}
function isSameOrInsideDir(candidate, parent, platform) {
    return sameDir(candidate, parent, platform) || isSubPath(candidate, parent, platform);
}
function uniqueDirs(dirs, platform) {
    const seen = new Set();
    const result = [];
    for (const dir of dirs) {
        const trimmed = dir?.trim();
        if (!trimmed)
            continue;
        const normalized = normalizeDir(trimmed);
        const key = platform === 'win32' ? normalized.toLowerCase() : normalized;
        if (seen.has(key))
            continue;
        seen.add(key);
        result.push(normalized);
    }
    return result;
}
async function statDirectory(dir, code) {
    let stat;
    try {
        stat = await dataDirFs.stat(dir);
    }
    catch (error) {
        throw new LocalRuntimeDataDirRelocationError(code, `${dir} is not accessible: ${String(error)}`);
    }
    if (!stat.isDirectory()) {
        throw new LocalRuntimeDataDirRelocationError(code === 'INVALID_PARENT' ? 'PARENT_NOT_DIRECTORY' : 'TARGET_NOT_DIRECTORY', `${dir} is not a directory`);
    }
    return stat;
}
async function assertReadableWritableDirectory(dir, code) {
    await statDirectory(dir, code);
    try {
        await dataDirFs.access(dir, dataDirFsConstants.R_OK | dataDirFsConstants.W_OK);
    }
    catch (error) {
        throw new LocalRuntimeDataDirRelocationError(code, `${dir} is not readable/writable: ${String(error)}`);
    }
}
async function directoryExists(dir) {
    try {
        await dataDirFs.access(dir, dataDirFsConstants.F_OK);
        return true;
    }
    catch {
        return false;
    }
}
const PACKAGED_WINDOWS_INSTALL_EXE_PATTERN = /^(?:Uninstall )?MiniMax(?:En)?(?: (?:Inside|Internal|Staging|Test))? Code\.exe$/i;
async function isPackagedWindowsInstallRoot(dir) {
    const normalized = normalizeDir(dir);
    if (path.dirname(normalized) === normalized)
        return false;
    if (!(await directoryExists(path.join(normalized, 'resources', 'app.asar'))))
        return false;
    try {
        const entries = await dataDirFs.readdir(normalized);
        return entries.some((entry) => PACKAGED_WINDOWS_INSTALL_EXE_PATTERN.test(entry));
    }
    catch {
        return false;
    }
}
async function hasPackagedWindowsInstallAncestor(dir) {
    let current = normalizeDir(dir);
    for (;;) {
        const parent = path.dirname(current);
        if (parent === current)
            return false;
        if (await isPackagedWindowsInstallRoot(current))
            return true;
        current = parent;
    }
}
async function resolveRealInstallDirs(dirs, platform) {
    const candidates = uniqueDirs(dirs.filter((dir) => typeof dir === 'string' && dir.trim().length > 0), platform);
    const resolved = [];
    for (const dir of candidates) {
        const real = await dataDirFs.realpath(dir).catch((error) => {
            if (error.code === 'ENOENT')
                return normalizeDir(dir);
            throw error;
        });
        resolved.push(real);
    }
    return uniqueDirs(resolved, platform);
}
function overlapsAnyInstallDir(dataDir, installDirs, platform) {
    return installDirs.some((installDir) => isSameOrInsideDir(dataDir, installDir, platform) ||
        isSameOrInsideDir(installDir, dataDir, platform));
}
async function assertCurrentDataDir(dataDir) {
    try {
        const stat = await dataDirFs.stat(dataDir);
        if (!stat.isDirectory()) {
            throw new LocalRuntimeDataDirRelocationError('CURRENT_DATA_DIR_MISSING', `${dataDir} is not a directory`);
        }
    }
    catch (error) {
        if (error instanceof LocalRuntimeDataDirRelocationError)
            throw error;
        throw new LocalRuntimeDataDirRelocationError('CURRENT_DATA_DIR_MISSING', `${dataDir} is not accessible: ${String(error)}`);
    }
}
async function inspectTargetDataDir(targetDataDir) {
    try {
        const stat = await dataDirFs.stat(targetDataDir);
        if (!stat.isDirectory()) {
            throw new LocalRuntimeDataDirRelocationError('TARGET_NOT_DIRECTORY', `${targetDataDir} exists but is not a directory`);
        }
        await dataDirFs.access(targetDataDir, dataDirFsConstants.R_OK | dataDirFsConstants.W_OK);
        const entries = await dataDirFs.readdir(targetDataDir);
        return entries.length === 0 ? 'empty' : 'non-empty';
    }
    catch (error) {
        if (error instanceof LocalRuntimeDataDirRelocationError)
            throw error;
        const nodeError = error;
        if (nodeError.code === 'ENOENT')
            return 'missing';
        throw new LocalRuntimeDataDirRelocationError('TARGET_UNAVAILABLE', `${targetDataDir} is not accessible: ${String(error)}`);
    }
}
function resolveSupportedCurrentDataDirName(currentDataDir) {
    const basename = path.basename(currentDataDir);
    if (basename !== '.minimax' && !basename.startsWith('.minimax-')) {
        throw new LocalRuntimeDataDirRelocationError('CURRENT_DATA_DIR_UNSUPPORTED', `Current data directory must use .minimax or .minimax-* basename: ${currentDataDir}`);
    }
    return basename;
}
function deriveCurrentParentDir(currentDataDir) {
    resolveSupportedCurrentDataDirName(currentDataDir);
    return path.dirname(currentDataDir);
}
function remapSymlinkTarget(linkSourcePath, linkTarget, sourceRoot, targetRoot, platform) {
    const absoluteSourceTarget = path.isAbsolute(linkTarget)
        ? normalizeDir(linkTarget)
        : normalizeDir(path.resolve(path.dirname(linkSourcePath), linkTarget));
    if (sameDir(absoluteSourceTarget, sourceRoot, platform) ||
        isSubPath(absoluteSourceTarget, sourceRoot, platform)) {
        return path.join(targetRoot, path.relative(sourceRoot, absoluteSourceTarget));
    }
    return linkTarget;
}
function isInternalSymlinkTarget(linkSourcePath, linkTarget, sourceRoot, platform) {
    const absoluteSourceTarget = path.isAbsolute(linkTarget)
        ? normalizeDir(linkTarget)
        : normalizeDir(path.resolve(path.dirname(linkSourcePath), linkTarget));
    return (sameDir(absoluteSourceTarget, sourceRoot, platform) ||
        isSubPath(absoluteSourceTarget, sourceRoot, platform));
}
async function copyFileWithMetadata(sourcePath, targetPath) {
    await dataDirFs.copyFile(sourcePath, targetPath);
    const stat = await dataDirFs.stat(sourcePath);
    await dataDirFs.chmod(targetPath, stat.mode).catch(() => { });
    await dataDirFs.utimes(targetPath, stat.atime, stat.mtime).catch(() => { });
}
// Hash paths instead of logging user names, workspace names or raw fs messages.
// The ASAR marker still makes virtual-filesystem regressions diagnosable.
function describeMigrationPath(filePath) {
    const id = createHash('sha256').update(filePath).digest('hex').slice(0, 12);
    const asar = filePath.split(/[\\/]/).some((part) => part.endsWith('.asar'));
    return `${id}(asar=${asar})`;
}
function describeMigrationError(error) {
    if (error instanceof DataDirCopyError)
        return error.message;
    const nodeError = error;
    const code = typeof nodeError?.code === 'string' && /^[A-Z_0-9]+$/.test(nodeError.code)
        ? nodeError.code
        : 'unknown';
    const syscall = typeof nodeError?.syscall === 'string' && /^[a-zA-Z0-9_]+$/.test(nodeError.syscall)
        ? nodeError.syscall
        : 'unknown';
    return `code=${code}; syscall=${syscall}`;
}
class DataDirCopyError extends Error {
    constructor(operation, sourcePath, targetPath, cause) {
        super(`operation=${operation}; source=${describeMigrationPath(sourcePath)}; target=${describeMigrationPath(targetPath)}; ${describeMigrationError(cause)}`);
        this.cause = cause;
    }
}
// Process-scoped Runtime state that is only valid for the Runtime that created it. The
// Runtime has exited before copying, recreates these directories on start, and a sync client
// or antivirus can keep the stale files locked, so copying them only risks failing migration.
const RUNTIME_PROCESS_STATE_DIRS = [path.join('v2', 'runtime-owner-leases')];
function isRuntimeProcessStateDir(sourceRoot, sourcePath) {
    const relative = path.relative(sourceRoot, sourcePath);
    return RUNTIME_PROCESS_STATE_DIRS.some((dir) => relative.toLowerCase() === dir.toLowerCase());
}
async function copyDataDirEntry(sourceRoot, sourcePath, targetPath, pendingSymlinks) {
    let operation = 'lstat';
    try {
        const stat = await dataDirFs.lstat(sourcePath);
        if (stat.isSymbolicLink()) {
            operation = 'readlink';
            pendingSymlinks.push({
                sourcePath,
                targetPath,
                linkTarget: await dataDirFs.readlink(sourcePath),
            });
            return;
        }
        if (stat.isDirectory()) {
            if (isRuntimeProcessStateDir(sourceRoot, sourcePath))
                return;
            operation = 'mkdir';
            await dataDirFs.mkdir(targetPath, { recursive: true, mode: stat.mode });
            operation = 'readdir';
            const entries = await dataDirFs.readdir(sourcePath);
            for (const entry of entries) {
                await copyDataDirEntry(sourceRoot, path.join(sourcePath, entry), path.join(targetPath, entry), pendingSymlinks);
            }
            await dataDirFs.utimes(targetPath, stat.atime, stat.mtime).catch(() => { });
            return;
        }
        if (stat.isFile()) {
            operation = 'mkdir';
            await dataDirFs.mkdir(path.dirname(targetPath), { recursive: true });
            operation = 'copy-file';
            await copyFileWithMetadata(sourcePath, targetPath);
            return;
        }
        operation = 'unsupported-entry';
        throw new Error('Unsupported data directory entry');
    }
    catch (error) {
        if (error instanceof DataDirCopyError)
            throw error;
        throw new DataDirCopyError(operation, sourcePath, targetPath, error);
    }
}
async function copyPendingSymlink(pending, sourceRoot, targetRoot, platform, targetPath = pending.targetPath) {
    const isInternal = isInternalSymlinkTarget(pending.sourcePath, pending.linkTarget, sourceRoot, platform);
    await dataDirFs.mkdir(path.dirname(targetPath), { recursive: true });
    let targetStat;
    try {
        targetStat = await dataDirFs.stat(pending.sourcePath);
    }
    catch {
        targetStat = null;
    }
    const remappedTarget = isInternal
        ? remapSymlinkTarget(pending.sourcePath, pending.linkTarget, sourceRoot, targetRoot, platform)
        : pending.linkTarget;
    if (platform === 'win32') {
        if (!isInternal || !targetStat) {
            return;
        }
        if (targetStat?.isDirectory()) {
            await dataDirFs.symlink(remappedTarget, targetPath, 'junction');
            return;
        }
        if (targetStat?.isFile()) {
            await copyFileWithMetadata(pending.sourcePath, targetPath);
            return;
        }
    }
    await dataDirFs.symlink(remappedTarget, targetPath, targetStat?.isDirectory() ? 'dir' : 'file');
}
async function copyLocalRuntimeDataDirEntries(sourceRoot, targetRoot) {
    const pendingSymlinks = [];
    await copyDataDirEntry(sourceRoot, sourceRoot, targetRoot, pendingSymlinks);
    return pendingSymlinks;
}
function captureDataDirEnv() {
    return {
        minimaxDataDir: process.env.MINIMAX_DATA_DIR,
        mavisDataDir: process.env.MAVIS_DATA_DIR,
        legacyDataDir: process.env.__MAVIS_RUNTIME_DATA_DIR,
        legacyProfile: process.env.__MAVIS_RUNTIME_PROFILE,
    };
}
function restoreDataDirEnv(snapshot) {
    if (snapshot.minimaxDataDir === undefined)
        delete process.env.MINIMAX_DATA_DIR;
    else
        process.env.MINIMAX_DATA_DIR = snapshot.minimaxDataDir;
    if (snapshot.mavisDataDir === undefined)
        delete process.env.MAVIS_DATA_DIR;
    else
        process.env.MAVIS_DATA_DIR = snapshot.mavisDataDir;
    if (snapshot.legacyDataDir === undefined)
        delete process.env.__MAVIS_RUNTIME_DATA_DIR;
    else
        process.env.__MAVIS_RUNTIME_DATA_DIR = snapshot.legacyDataDir;
    if (snapshot.legacyProfile === undefined)
        delete process.env.__MAVIS_RUNTIME_PROFILE;
    else
        process.env.__MAVIS_RUNTIME_PROFILE = snapshot.legacyProfile;
}
/**
 * app.relaunch() inherits process.env, and an inherited data-dir env wins over the
 * desktop config. Clear it before any relaunch that changes the configured directory.
 */
export function clearDataDirEnv() {
    delete process.env.MINIMAX_DATA_DIR;
    delete process.env.MAVIS_DATA_DIR;
    delete process.env.__MAVIS_RUNTIME_DATA_DIR;
    delete process.env.__MAVIS_RUNTIME_PROFILE;
}
export function getLocalRuntimeDataDirInfo(config) {
    const configuredParent = typeof config.localRuntimeDataParentDir === 'string' && config.localRuntimeDataParentDir.trim()
        ? normalizeDir(config.localRuntimeDataParentDir)
        : null;
    const currentDataDir = resolveLocalRuntimeDataDir(undefined, os.homedir());
    const defaultParentDir = path.basename(currentDataDir) === '.minimax' ||
        path.basename(currentDataDir).startsWith('.minimax-')
        ? path.dirname(currentDataDir)
        : getDefaultLocalRuntimeDataParentDir(os.homedir());
    const parentDir = configuredParent ?? defaultParentDir;
    const dataDirName = path.basename(currentDataDir);
    const dataDir = configuredParent
        ? resolveLocalRuntimeDataDirFromParent(parentDir, dataDirName)
        : currentDataDir;
    const previousParentDirs = Array.isArray(config.localRuntimePreviousDataParentDirs)
        ? config.localRuntimePreviousDataParentDirs.filter((dir) => typeof dir === 'string')
        : [];
    return {
        parentDir,
        dataDir,
        isCustom: Boolean(configuredParent),
        previousParentDirs: uniqueDirs(previousParentDirs, process.platform),
    };
}
const WINDOWS_TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WINDOWS_RENAME_INITIAL_DELAY_MS = 20;
const WINDOWS_RENAME_MAX_STEP_MS = 320;
const WINDOWS_RENAME_MAX_WAIT_MS = 1600;
/**
 * Windows antivirus and search indexers briefly hold handles on freshly copied binaries inside
 * `.minimax.tmp-*`, causing directory rename to fail with EPERM/EACCES/EBUSY right after copy.
 */
async function renameStagingDataDir(tmpDataDir, targetDataDir, platform) {
    let waitedMs = 0;
    let delayMs = WINDOWS_RENAME_INITIAL_DELAY_MS;
    for (;;) {
        try {
            await dataDirFs.rename(tmpDataDir, targetDataDir);
            return;
        }
        catch (error) {
            const code = error?.code ?? '';
            if (platform !== 'win32' ||
                !WINDOWS_TRANSIENT_RENAME_CODES.has(code) ||
                waitedMs >= WINDOWS_RENAME_MAX_WAIT_MS ||
                (await directoryExists(targetDataDir))) {
                throw error;
            }
            const sleepMs = Math.min(delayMs, WINDOWS_RENAME_MAX_WAIT_MS - waitedMs);
            await new Promise((resolve) => setTimeout(resolve, sleepMs));
            waitedMs += sleepMs;
            delayMs = Math.min(delayMs * 2, WINDOWS_RENAME_MAX_STEP_MS);
        }
    }
}
export async function relocateLocalRuntimeDataDir(options) {
    const platform = options.platform ?? process.platform;
    const previousConfiguredLocalRuntimeDataParentDir = getConfiguredLocalRuntimeDataParentDir();
    const previousDataDirEnv = captureDataDirEnv();
    if (platform !== 'win32') {
        throw new LocalRuntimeDataDirRelocationError('WINDOWS_ONLY', 'Local runtime data directory changes are only supported on Windows');
    }
    if (!options.targetParentDir.trim()) {
        throw new LocalRuntimeDataDirRelocationError('INVALID_PARENT', 'Target parent directory is empty');
    }
    const requestedTargetParentDir = normalizeDir(options.targetParentDir);
    await assertReadableWritableDirectory(requestedTargetParentDir, 'INVALID_PARENT');
    const targetParentDir = await dataDirFs.realpath(requestedTargetParentDir);
    // Windows also reports internal disks as removable when the BIOS enables SATA hot-plug,
    // so this rule alone asks the user instead of rejecting. Every earlier rule already passed.
    let hotPlugRisk;
    try {
        await assertInternalDataDirStorage(targetParentDir);
    }
    catch (error) {
        if (error instanceof DataDirStorageError &&
            error.code === 'TARGET_NOT_INTERNAL_DISK' &&
            error.diskCheck?.reason === 'removable') {
            hotPlugRisk = error;
        }
        else if (error instanceof DataDirStorageError) {
            throw new LocalRuntimeDataDirRelocationError(error.code, error.message, undefined, error.diskCheck);
        }
        else {
            throw error;
        }
    }
    const currentDataDir = normalizeDir(options.currentDataDir ?? resolveLocalRuntimeDataDir());
    const currentDataDirName = resolveSupportedCurrentDataDirName(currentDataDir);
    const currentParentDir = normalizeDir(options.currentParentDir ?? deriveCurrentParentDir(currentDataDir));
    const targetDataDir = resolveLocalRuntimeDataDirFromParent(targetParentDir, currentDataDirName);
    // Compare physical paths too: junctions can alias the source or the installation directory.
    // A missing source is allowed only when switching back to an existing historical directory.
    const realCurrentDataDir = await dataDirFs
        .realpath(currentDataDir)
        .catch((error) => {
        if (error.code === 'ENOENT')
            return currentDataDir;
        throw error;
    });
    const previousParentDirs = uniqueDirs(options.previousParentDirs ?? [], platform);
    const targetIsPrevious = previousParentDirs.some((dir) => sameDir(dir, targetParentDir, platform) || sameDir(dir, requestedTargetParentDir, platform));
    if (sameDir(targetDataDir, realCurrentDataDir, platform) ||
        sameDir(targetParentDir, currentParentDir, platform)) {
        throw new LocalRuntimeDataDirRelocationError('TARGET_SAME_AS_CURRENT', 'Target data directory is the current data directory');
    }
    if (isSubPath(targetDataDir, realCurrentDataDir, platform)) {
        throw new LocalRuntimeDataDirRelocationError('TARGET_INSIDE_CURRENT', 'Target data directory cannot be inside the current data directory');
    }
    const realAppInstallDirs = await resolveRealInstallDirs([options.appInstallDir, ...(options.appInstallDirs ?? [])], platform);
    if (overlapsAnyInstallDir(targetDataDir, realAppInstallDirs, platform) ||
        (await hasPackagedWindowsInstallAncestor(targetParentDir)) ||
        (!sameDir(requestedTargetParentDir, targetParentDir, platform) &&
            (await hasPackagedWindowsInstallAncestor(requestedTargetParentDir)))) {
        throw new LocalRuntimeDataDirRelocationError('TARGET_INSIDE_INSTALL_DIR', 'Target data directory cannot overlap with an app install directory');
    }
    const targetState = await inspectTargetDataDir(targetDataDir);
    if (targetState !== 'missing' && (await dataDirFs.lstat(targetDataDir)).isSymbolicLink()) {
        throw new LocalRuntimeDataDirRelocationError('TARGET_UNAVAILABLE', 'Target data directory cannot be a link');
    }
    const shouldSwitchToPrevious = targetIsPrevious && targetState === 'non-empty';
    let configCommitted = false;
    if (!shouldSwitchToPrevious && targetState === 'non-empty') {
        throw new LocalRuntimeDataDirRelocationError('TARGET_NOT_EMPTY', `${targetDataDir} must be empty or absent`);
    }
    if (!shouldSwitchToPrevious) {
        await assertCurrentDataDir(currentDataDir);
    }
    try {
        await probeDataDirWrites(targetParentDir);
    }
    catch (error) {
        throw new LocalRuntimeDataDirRelocationError('TARGET_UNAVAILABLE', `Target write probe failed: ${String(error)}`);
    }
    // Asked last so that a confirmed warning is not followed by another rejection.
    if (hotPlugRisk && !options.hotPlugRiskAcknowledged) {
        throw new LocalRuntimeDataDirRelocationError('TARGET_HOT_PLUG_SUSPECTED', `Target disk is marked removable or hot-pluggable; user confirmation is required (${hotPlugRisk.message})`, undefined, hotPlugRisk.diskCheck);
    }
    if (!options.cloudSyncRiskAcknowledged &&
        (looksLikeCloudSyncedPath(targetParentDir) ||
            looksLikeCloudSyncedPath(requestedTargetParentDir))) {
        throw new LocalRuntimeDataDirRelocationError('TARGET_CLOUD_SYNC_SUSPECTED', 'Target folder name looks like a cloud sync folder; user confirmation is required');
    }
    const candidatePreviousParentDirs = uniqueDirs([currentParentDir, ...previousParentDirs], platform);
    const nextPreviousParentDirs = [];
    for (const dir of candidatePreviousParentDirs) {
        const candidateDataDir = resolveLocalRuntimeDataDirFromParent(dir, currentDataDirName);
        if (overlapsAnyInstallDir(candidateDataDir, realAppInstallDirs, platform))
            continue;
        if (await hasPackagedWindowsInstallAncestor(dir))
            continue;
        nextPreviousParentDirs.push(dir);
    }
    const tmpDataDir = path.join(targetParentDir, `${currentDataDirName}.tmp-${process.pid}-${Date.now().toString(36)}`);
    let createdTargetByCopy = false;
    // Hold the start lock through the relaunch request so reconnecting
    // renderers cannot reopen the old runtime while this process is still alive.
    const releaseRuntimeStartBlock = blockUtilityRuntimeStart();
    let runtimeStartBlockReleased = false;
    const releaseRuntimeStartBlockOnce = () => {
        if (runtimeStartBlockReleased)
            return;
        runtimeStartBlockReleased = true;
        releaseRuntimeStartBlock();
    };
    let stage = 'stop-runtime';
    try {
        const stopResult = await options.stopLocalRuntime();
        if (stopResult.status === 'quarantined') {
            throw new LocalRuntimeDataDirRelocationError('RUNTIME_STOP_UNCONFIRMED', 'Local Runtime exit was not confirmed; data directory migration was cancelled');
        }
        if (!shouldSwitchToPrevious) {
            stage = 'clean-temp';
            await dataDirFs.rm(tmpDataDir, { recursive: true, force: true });
            stage = 'copy';
            const pendingSymlinks = await copyLocalRuntimeDataDirEntries(currentDataDir, tmpDataDir);
            stage = 'remove-empty-target';
            if (targetState === 'empty' && (await directoryExists(targetDataDir))) {
                await dataDirFs.rm(targetDataDir, { recursive: true, force: false });
            }
            stage = 'rename';
            await renameStagingDataDir(tmpDataDir, targetDataDir, platform);
            createdTargetByCopy = true;
            stage = 'rebuild-links';
            for (const pending of pendingSymlinks) {
                const finalTargetPath = path.join(targetDataDir, path.relative(tmpDataDir, pending.targetPath));
                await copyPendingSymlink(pending, currentDataDir, targetDataDir, platform, finalTargetPath);
            }
        }
        stage = 'save-config';
        await options.saveConfig({
            localRuntimeDataParentDir: targetParentDir,
            localRuntimePreviousDataParentDirs: nextPreviousParentDirs,
            localRuntimeDataDirPendingVerification: createPendingVerification(targetParentDir, options.previousConfig),
        });
        configCommitted = true;
        setConfiguredLocalRuntimeDataParentDir(targetParentDir);
        // app.relaunch() inherits process.env. Clear the old app-injected data
        // directory so the next process resolves from the saved desktop config.
        clearDataDirEnv();
        stage = 'relaunch';
        await options.relaunch();
        return {
            success: true,
            mode: shouldSwitchToPrevious ? 'switched' : 'migrated',
            parentDir: targetParentDir,
            dataDir: targetDataDir,
            previousParentDirs: nextPreviousParentDirs,
        };
    }
    catch (error) {
        const cleanupFailures = [];
        await dataDirFs.rm(tmpDataDir, { recursive: true, force: true }).catch((cleanupError) => {
            cleanupFailures.push(`temp: ${describeMigrationError(cleanupError)}`);
        });
        if (createdTargetByCopy) {
            await dataDirFs
                .rm(targetDataDir, { recursive: true, force: true })
                .catch((cleanupError) => {
                cleanupFailures.push(`target: ${describeMigrationError(cleanupError)}`);
            });
        }
        releaseRuntimeStartBlockOnce();
        if (configCommitted) {
            await options.saveConfig({
                ...options.previousConfig,
                localRuntimeDataDirPendingVerification: undefined,
            });
            setConfiguredLocalRuntimeDataParentDir(previousConfiguredLocalRuntimeDataParentDir);
            restoreDataDirEnv(previousDataDirEnv);
        }
        const runtimeExitUnconfirmed = error instanceof LocalRuntimeDataDirRelocationError &&
            error.code === 'RUNTIME_STOP_UNCONFIRMED';
        if (options.prepareLocalRuntime && !runtimeExitUnconfirmed) {
            await options.prepareLocalRuntime().catch(() => { });
        }
        if (error instanceof LocalRuntimeDataDirRelocationError)
            throw error;
        const targetDetail = stage === 'rename' ? `; target=${describeMigrationPath(targetDataDir)}` : '';
        throw new LocalRuntimeDataDirRelocationError('MIGRATION_FAILED', `Failed to relocate local runtime data directory: stage=${stage}; ${describeMigrationError(error)}; cleanup=${cleanupFailures.length ? cleanupFailures.join(', ') : 'ok'}${targetDetail}`, error);
    }
}
