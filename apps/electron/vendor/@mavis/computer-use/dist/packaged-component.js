import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile, } from 'node:fs/promises';
import path from 'node:path';
import { assertNoSymlink, componentInstallRoot, CUA_VERSION, discoverComponent, isIgnoredOsMetadataFile, resolveProfileDataDir, } from './component.js';
import { ComputerUseError, sanitizeComponentDiagnosticEntry, } from './contracts.js';
import { privateDirectory, processAlive, renameSettled, } from './desktop-lock.js';
import { decodeReleaseDigests } from './release-token.js';
const releasePrefix = 'minimax-cu-release-v1.';
function releaseDigest(token, target) {
    try {
        const digests = decodeReleaseDigests(token, releasePrefix, /^(darwin|win32)-(arm64|x64)$/, 2048);
        if (!Object.hasOwn(digests, target))
            throw new Error('Missing release target.');
        return digests[target];
    }
    catch {
        throw new ComputerUseError('computer_component_untrusted', 'The host has no trusted packaged Computer Use release for this platform/architecture. Install a matching signed product build.');
    }
}
/** Host-owned paths and a build-injected release token only; no runtime trust-file discovery. */
export async function prepareInstalledPackagedComponent(input) {
    const platform = input.platform ?? process.platform;
    const arch = input.arch ?? process.arch;
    const target = `${platform}-${arch}`;
    if (!/^(darwin|win32)-(arm64|x64)$/.test(target)) {
        throw new ComputerUseError('computer_platform_unsupported', 'Computer Use requires macOS or Windows on arm64/x64.');
    }
    const manifestSha256 = releaseDigest(input.releaseToken, target);
    if (!path.isAbsolute(input.dataDir) || !path.isAbsolute(input.packagedRoot)) {
        throw new ComputerUseError('computer_component_invalid', 'Component and profile roots must be absolute host-owned paths.', 'not_started', { reason: 'path' });
    }
    const dataDir = await resolveProfileDataDir(input.dataDir);
    const source = path.join(input.packagedRoot, CUA_VERSION, target);
    const verify = async (root, stage) => {
        try {
            await discoverComponent({
                dataDir,
                platform,
                arch,
                trustedInstalledComponent: { root, manifestSha256 },
            });
        }
        catch (error) {
            if (error instanceof ComputerUseError)
                throw error.withStage(stage);
            throw error;
        }
    };
    // Even a cached installation must correspond to the complete, verified product resources.
    try {
        await verify(source, 'packaged_source');
    }
    catch (error) {
        if (error.code === 'ENOENT' ||
            (error instanceof ComputerUseError && error.code === 'computer_component_missing')) {
            const entry = error instanceof ComputerUseError ? error.details?.entry : undefined;
            throw new ComputerUseError('computer_component_missing', 'Packaged Computer Use resources are missing. Install a complete signed product build; development builds must prepare reviewed component resources.', 'not_started', { stage: 'packaged_source', reason: 'missing_file', ...(entry ? { entry } : {}) });
        }
        throw error;
    }
    const parent = componentInstallRoot(dataDir, platform, arch);
    await privateDirectory(parent);
    const root = path.join(parent, manifestSha256);
    const trusted = { root, manifestSha256 };
    return installVerifiedCopy(source, parent, root, async (candidate, installed) => {
        await verify(candidate, installed ? 'installed_copy' : 'staging_copy');
        if (installed)
            await privateDirectory(candidate);
        return trusted;
    }, input.onRepaired ? { onRepaired: input.onRepaired } : undefined);
}
const renameConflicts = new Set(['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY']);
const repairableInstallCodes = new Set([
    'computer_component_invalid',
    'computer_component_missing',
    'computer_component_untrusted',
    'shadow_host_invalid',
    'shadow_host_untrusted',
    'ENOENT',
    'ENOTDIR',
]);
const REPAIR_LOCK_NAME = '.install-repair.lock';
const REPAIR_LOCK_TIMEOUT_MS = 8_000;
const REPAIR_LOCK_STALE_MS = 15_000;
const COMPONENT_RENAME_MAX_WAIT_MS = 3_200;
const COMPONENT_RENAME_MAX_STEP_MS = 320;
const STALE_STAGING_MS = 10 * 60 * 1_000;
const WINDOWS_IMAGE_FILE = /\.(?:exe|dll|node)$/i;
const DIAGNOSTIC_REASONS = new Set([
    'unlisted_file',
    'hash_mismatch',
    'missing_file',
    'symlink',
    'file_type',
    'manifest',
    'path',
]);
const activeProcessRepairLocks = new Set();
function componentRenameOptions(options) {
    return {
        maxWaitMs: options?.renameMaxWaitMs ?? COMPONENT_RENAME_MAX_WAIT_MS,
        maxStepMs: COMPONENT_RENAME_MAX_STEP_MS,
    };
}
function isRepairableInstallError(error) {
    const code = error?.code;
    return typeof code === 'string' && repairableInstallCodes.has(code);
}
function toRepairRecord(error, startedAt) {
    const rawCode = error?.code;
    const errorCode = typeof rawCode === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(rawCode) ? rawCode : 'unknown';
    const rawDetails = error?.details;
    const details = rawDetails && typeof rawDetails === 'object'
        ? rawDetails
        : undefined;
    const reason = typeof details?.reason === 'string' &&
        DIAGNOSTIC_REASONS.has(details.reason)
        ? details.reason
        : undefined;
    const entry = sanitizeComponentDiagnosticEntry(details?.entry);
    return Object.freeze({
        stage: 'installed_copy',
        errorCode,
        ...(reason ? { reason } : {}),
        ...(entry ? { entry } : {}),
        durationMs: Math.max(0, Date.now() - startedAt),
    });
}
function readProcessCommands() {
    return new Promise((resolve, reject) => {
        execFile('/bin/ps', ['-axww', '-o', 'command='], { encoding: 'utf8', timeout: 2_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
    });
}
/**
 * Activates a verified copy of `source` at the digest-named `root` inside `parent`. An existing
 * root is reused when verification passes; if the cached directory fails integrity checks while
 * `source` is verified, a fresh copy is staged, verified and atomically swapped in under a sibling
 * repair lock. Running component processes inside `root` (Windows image locks or macOS bundle
 * processes) abort replacement before `root` is moved and rethrow the original verification error.
 * `verify` receives `installed: false` only for the staging copy.
 */
export async function installVerifiedCopy(source, parent, root, verify, options) {
    let repairStartedAt;
    if (await exists(root)) {
        try {
            const verified = await verify(root, true);
            await sweepRetiredInstallsIfIdle(parent, options);
            return verified;
        }
        catch (error) {
            if (!isRepairableInstallError(error))
                throw error;
            repairStartedAt = Date.now();
        }
    }
    const staging = await mkdtemp(path.join(parent, '.install-'));
    const renameOptions = componentRenameOptions(options);
    try {
        await copyTree(source, staging);
        await verify(staging, false);
        if (repairStartedAt !== undefined) {
            return await replaceInvalidInstall(parent, root, staging, verify, repairStartedAt, options);
        }
        try {
            if (await exists(root)) {
                try {
                    const verified = await verify(root, true);
                    await sweepRetiredInstallsIfIdle(parent, options, staging);
                    return verified;
                }
                catch (error) {
                    if (!isRepairableInstallError(error))
                        throw error;
                    return await replaceInvalidInstall(parent, root, staging, verify, Date.now(), options);
                }
            }
            await renameSettled(staging, root, () => exists(root), renameOptions);
        }
        catch (error) {
            if (!renameConflicts.has(error.code ?? '') ||
                !(await exists(root)))
                throw error;
        }
        const verified = await verify(root, true);
        await sweepRetiredInstallsIfIdle(parent, options, staging);
        return verified;
    }
    finally {
        // Only this invocation's staging directory is disposable; installed versions coexist.
        // Best-effort cleanup keeps Windows scan/delete-pending handles from overturning a verified
        // concurrent installation or masking the original error thrown inside `try`.
        await rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
}
async function replaceInvalidInstall(parent, root, staging, verify, repairStartedAt, options) {
    const renameOptions = componentRenameOptions(options);
    return withRepairLock(parent, async () => {
        await sweepRetiredInstalls(parent, options, staging);
        let retired;
        let invalidError;
        let replacedInvalidRoot = false;
        if (await exists(root)) {
            try {
                return await verify(root, true);
            }
            catch (error) {
                if (!isRepairableInstallError(error))
                    throw error;
                invalidError = error;
            }
            retired = await retireInvalidInstall(parent, root, invalidError, renameOptions);
            replacedInvalidRoot = true;
        }
        try {
            await renameSettled(staging, root, () => exists(root), renameOptions);
        }
        catch (error) {
            if (retired && !(await exists(root))) {
                await renameSettled(retired, root, () => exists(root), renameOptions).catch(() => undefined);
                retired = undefined;
                replacedInvalidRoot = false;
            }
            if (!renameConflicts.has(error.code ?? '') ||
                !(await exists(root)))
                throw error;
        }
        finally {
            if (retired) {
                await rm(retired, {
                    recursive: true,
                    force: true,
                    maxRetries: 3,
                    retryDelay: 50,
                }).catch(() => undefined);
            }
        }
        const verified = await verify(root, true);
        if (replacedInvalidRoot && options?.onRepaired) {
            try {
                options.onRepaired(toRepairRecord(invalidError, repairStartedAt));
            }
            catch {
                // Diagnostic callbacks must never overturn a verified component repair.
            }
        }
        return verified;
    }, options);
}
/**
 * Moves an invalid `root` aside atomically only when no component binary inside it is running.
 * Any active-process or rename failure leaves `root` intact and surfaces the initial failure.
 */
async function retireInvalidInstall(parent, root, invalidError, renameOptions) {
    try {
        if (process.platform === 'win32') {
            await assertWindowsImagesUnlocked(root);
        }
        else if (process.platform === 'darwin') {
            await assertMacosBundleUnused(root);
        }
        const retired = path.join(parent, `.install-invalid-${randomUUID()}`);
        await renameSettled(root, retired, undefined, renameOptions);
        return retired;
    }
    catch {
        throw invalidError;
    }
}
async function assertMacosBundleUnused(target) {
    const info = await lstat(target);
    if (info.isSymbolicLink() || !info.isDirectory())
        return;
    const prefixes = new Set([`${path.resolve(target)}${path.sep}`]);
    try {
        prefixes.add(`${await realpath(target)}${path.sep}`);
    }
    catch {
        // Unresolvable directory still checks its literal resolved prefix.
    }
    const stdout = await readProcessCommands();
    for (const line of stdout.split('\n')) {
        for (const prefix of prefixes) {
            if (line.includes(prefix))
                throw new Error('Component bundle is in use.');
        }
    }
}
async function assertWindowsImagesUnlocked(target) {
    const info = await lstat(target);
    if (info.isSymbolicLink())
        return;
    if (info.isFile()) {
        if (!WINDOWS_IMAGE_FILE.test(target))
            return;
        if ((info.mode & 0o200) === 0)
            await chmod(target, 0o600).catch(() => undefined);
        const handle = await open(target, 'r+');
        await handle.close();
        return;
    }
    if (!info.isDirectory())
        return;
    for (const entry of await readdir(target, { withFileTypes: true })) {
        if (entry.isSymbolicLink())
            continue;
        if (entry.isDirectory() || WINDOWS_IMAGE_FILE.test(entry.name)) {
            await assertWindowsImagesUnlocked(path.join(target, entry.name));
        }
    }
}
async function latestEntryMtimeMs(target) {
    try {
        const info = await lstat(target);
        let latest = info.mtimeMs;
        if (!info.isSymbolicLink() && info.isDirectory()) {
            for (const child of await readdir(target, { withFileTypes: true })) {
                const childPath = path.join(target, child.name);
                const childTime = child.isDirectory() && !child.isSymbolicLink()
                    ? await latestEntryMtimeMs(childPath)
                    : (await lstat(childPath).catch(() => undefined))?.mtimeMs;
                if (typeof childTime === 'number' && Number.isFinite(childTime)) {
                    latest = Math.max(latest, childTime);
                }
            }
        }
        return latest;
    }
    catch {
        return undefined;
    }
}
async function findSweepableInstallTargets(parent, options, activeStaging) {
    const staleStagingMs = options?.staleStagingMs ?? STALE_STAGING_MS;
    const excluded = activeStaging ? path.resolve(activeStaging) : undefined;
    const targets = [];
    for (const name of await readdir(parent).catch(() => [])) {
        if (!name.startsWith('.install-') || name === REPAIR_LOCK_NAME)
            continue;
        const target = path.join(parent, name);
        if (excluded && path.resolve(target) === excluded)
            continue;
        const rootInfo = await lstat(target).catch(() => undefined);
        if (!rootInfo || !rootInfo.isDirectory() || rootInfo.isSymbolicLink())
            continue;
        const retiredImmediately = name.startsWith('.install-invalid-') ||
            name.startsWith('.install-lock-done-') ||
            name.startsWith('.install-lock-stale-');
        if (!retiredImmediately) {
            const latestMtimeMs = await latestEntryMtimeMs(target);
            if (latestMtimeMs === undefined || Date.now() - latestMtimeMs < staleStagingMs)
                continue;
        }
        targets.push(target);
    }
    return targets;
}
async function sweepRetiredInstalls(parent, options, activeStaging) {
    for (const target of await findSweepableInstallTargets(parent, options, activeStaging)) {
        await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
}
async function tryPublishRepairLock(parent, lockDir, lockKey, token, ownerContent) {
    if (await exists(lockDir))
        return false;
    const tempLock = path.join(parent, `.install-lock-${token}`);
    await mkdir(tempLock, { mode: 0o700 });
    try {
        await writeFile(path.join(tempLock, 'owner.json'), ownerContent, {
            flag: 'wx',
            mode: 0o600,
        });
        await renameSettled(tempLock, lockDir, () => exists(lockDir));
        activeProcessRepairLocks.add(lockKey);
        return true;
    }
    catch (error) {
        if (!(await exists(lockDir)))
            throw error;
        return false;
    }
    finally {
        await rm(tempLock, { recursive: true, force: true }).catch(() => undefined);
    }
}
/**
 * Best-effort housekeeping outside `replaceInvalidInstall`: performs a read-only eligibility
 * scan first so fresh in-flight `.install-*` directories or non-directory entries cause zero
 * lock writes, then acquires `.install-repair.lock` non-blockingly and re-checks under the lock
 * before deleting so a concurrent sibling-digest repair never loses its `.install-invalid-*`
 * rollback copy mid-swap.
 */
async function sweepRetiredInstallsIfIdle(parent, options, activeStaging) {
    if ((await findSweepableInstallTargets(parent, options, activeStaging)).length === 0)
        return;
    const lockDir = path.join(parent, REPAIR_LOCK_NAME);
    const lockKey = path.resolve(lockDir);
    const staleLockMs = options?.staleLockMs ?? REPAIR_LOCK_STALE_MS;
    const token = randomUUID();
    const ownerContent = JSON.stringify({ token, pid: process.pid, createdAt: Date.now() });
    let acquired = false;
    try {
        acquired = await tryPublishRepairLock(parent, lockDir, lockKey, token, ownerContent);
        if (!acquired && (await reclaimStaleRepairLock(parent, lockDir, lockKey, token, staleLockMs))) {
            acquired = await tryPublishRepairLock(parent, lockDir, lockKey, token, ownerContent);
        }
        if (!acquired)
            return;
        await sweepRetiredInstalls(parent, options, activeStaging);
    }
    catch {
        // Housekeeping must never overturn an already-verified component installation.
    }
    finally {
        if (acquired) {
            try {
                await releaseRepairLock(parent, lockDir, token, ownerContent);
            }
            finally {
                activeProcessRepairLocks.delete(lockKey);
            }
        }
    }
}
async function withRepairLock(parent, work, options) {
    const lockDir = path.join(parent, REPAIR_LOCK_NAME);
    const lockKey = path.resolve(lockDir);
    const lockTimeoutMs = options?.lockTimeoutMs ?? REPAIR_LOCK_TIMEOUT_MS;
    const staleLockMs = options?.staleLockMs ?? REPAIR_LOCK_STALE_MS;
    const token = randomUUID();
    const ownerContent = JSON.stringify({ token, pid: process.pid, createdAt: Date.now() });
    let acquired = false;
    for (let waitMs = 20, totalWaitMs = 0;; waitMs = Math.min(waitMs * 2, 320)) {
        if (await tryPublishRepairLock(parent, lockDir, lockKey, token, ownerContent)) {
            acquired = true;
            break;
        }
        if (await reclaimStaleRepairLock(parent, lockDir, lockKey, token, staleLockMs))
            continue;
        if (totalWaitMs >= lockTimeoutMs) {
            throw new ComputerUseError('computer_component_unavailable', 'Another process is repairing the Computer Use component; retry shortly.');
        }
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        totalWaitMs += waitMs;
    }
    try {
        return await work();
    }
    finally {
        if (acquired) {
            try {
                await releaseRepairLock(parent, lockDir, token, ownerContent);
            }
            finally {
                activeProcessRepairLocks.delete(lockKey);
            }
        }
    }
}
async function releaseRepairLock(parent, lockDir, token, ownerContent) {
    try {
        if ((await readFile(path.join(lockDir, 'owner.json'), 'utf8')) !== ownerContent)
            return;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return;
    }
    const retired = path.join(parent, `.install-lock-done-${token}`);
    try {
        await renameSettled(lockDir, retired);
        await rm(retired, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
    catch {
        await rm(lockDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
}
function isLiveRepairLockOwner(raw, lockKey, staleLockMs) {
    try {
        const parsed = JSON.parse(raw);
        if (typeof parsed.pid !== 'number' ||
            !Number.isSafeInteger(parsed.pid) ||
            parsed.pid < 1 ||
            typeof parsed.createdAt !== 'number' ||
            !Number.isFinite(parsed.createdAt)) {
            return false;
        }
        if (Date.now() - parsed.createdAt >= staleLockMs)
            return false;
        if (parsed.pid === process.pid)
            return activeProcessRepairLocks.has(lockKey);
        return processAlive(parsed.pid);
    }
    catch {
        return false;
    }
}
async function reclaimStaleRepairLock(parent, lockDir, lockKey, token, staleLockMs) {
    let raw;
    try {
        raw = await readFile(path.join(lockDir, 'owner.json'), 'utf8');
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            return false;
        try {
            const stat = await lstat(lockDir);
            if (Date.now() - stat.mtimeMs < staleLockMs)
                return false;
        }
        catch (statError) {
            return statError.code === 'ENOENT';
        }
    }
    if (raw !== undefined && isLiveRepairLockOwner(raw, lockKey, staleLockMs))
        return false;
    const stale = path.join(parent, `.install-lock-stale-${token}`);
    try {
        await renameSettled(lockDir, stale, async () => {
            if (raw === undefined)
                return !(await exists(lockDir));
            const latest = await readFile(path.join(lockDir, 'owner.json'), 'utf8').catch(() => '');
            return latest !== raw;
        });
        await rm(stale, { recursive: true, force: true }).catch(() => undefined);
        return true;
    }
    catch {
        return !(await exists(lockDir));
    }
}
export async function exists(file) {
    try {
        await lstat(file);
        return true;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return false;
        throw error;
    }
}
export async function copyTree(source, destination, prefix = '') {
    const entries = await readdir(source);
    const siblingNames = new Set(entries);
    for (const entry of entries) {
        const relative = prefix ? `${prefix}/${entry}` : entry;
        const from = path.join(source, entry);
        const to = path.join(destination, entry);
        await assertNoSymlink(from, relative);
        const info = await lstat(from);
        if (info.isDirectory()) {
            await mkdir(to, { mode: 0o700 });
            await copyTree(from, to, relative);
        }
        else if (info.isFile()) {
            if (isIgnoredOsMetadataFile(entry, siblingNames))
                continue;
            await copyFile(from, to, constants.COPYFILE_EXCL);
            await chmod(to, (info.mode & 0o111) !== 0 ? 0o700 : 0o600);
        }
        else {
            throw new ComputerUseError('computer_component_invalid', 'Unexpected component file type during installation.', 'not_started', { stage: 'packaged_source', reason: 'file_type', entry: relative });
        }
    }
}
//# sourceMappingURL=packaged-component.js.map