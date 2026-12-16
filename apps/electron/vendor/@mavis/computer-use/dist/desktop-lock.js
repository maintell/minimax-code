import { mkdir, lstat, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ComputerUseError } from './contracts.js';
/** One lock per OS account, deliberately independent of product/profile/owner. */
export function desktopLockRoot() {
    return path.join(homedir(), '.minimax-computer-use', 'locks');
}
/**
 * Creates missing runtime directories as 0700. The permissions, ownership and links of the
 * user's home and other existing ancestors are left alone: they are user environment, and
 * component integrity is enforced by manifest hashes rather than by directory modes.
 */
export async function privateDirectory(directory) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
}
/** Signal-0 probe; EPERM means the PID exists under another account and counts as alive. */
export function processAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error.code !== 'ESRCH';
    }
}
export function desktopLockName(target = 'host') {
    return target === 'shadow' ? 'shadow-control.lock' : 'control.lock';
}
const OWNER_FILE = 'owner.json';
const DAEMON_FILE = 'daemon.json';
/**
 * The lock directory is published by renaming a fully written staging directory, so a
 * visible lock always carries its owner record. A lock is reclaimed only when its host
 * process has exited and any recorded daemon is confirmed stopped; never on age alone.
 */
export async function acquireDesktopLock(root, ownerId, options = {}) {
    await privateDirectory(root);
    const lockName = desktopLockName(options.target);
    const directory = path.join(root, lockName);
    const token = randomUUID();
    const content = JSON.stringify({ token, pid: process.pid, ownerId, createdAt: Date.now() });
    let recovered;
    for (let attempt = 0;; attempt++) {
        if (await publishLock(root, lockName, token, content))
            break;
        if (attempt >= 2)
            throw new ComputerUseError('computer_busy', 'Another control session acquired the desktop at the same time; retry shortly.');
        recovered = (await reclaimStaleLock(root, lockName, token, options)) ?? recovered;
    }
    const ownerFile = path.join(directory, OWNER_FILE);
    const daemonFile = path.join(directory, DAEMON_FILE);
    let recordedDaemon = '';
    let released = false;
    const assertOwned = async () => {
        if ((await readFile(ownerFile, 'utf8')) !== content) {
            throw new ComputerUseError('computer_lock_ownership_lost', 'Desktop lock ownership changed; cleanup was refused.');
        }
    };
    return {
        recovered,
        async recordDaemon(daemon) {
            if (released)
                return;
            const next = daemon ? JSON.stringify({ pid: daemon.pid, endpoint: daemon.endpoint }) : '';
            if (next === recordedDaemon)
                return;
            await assertOwned();
            if (!daemon)
                await rm(daemonFile, { force: true });
            else {
                const staged = path.join(directory, `${DAEMON_FILE}.${randomUUID()}`);
                await writeFile(staged, next, { flag: 'wx', mode: 0o600 });
                await renameSettled(staged, daemonFile);
            }
            recordedDaemon = next;
        },
        async release() {
            if (released)
                return;
            await assertOwned();
            // Move the verified lock out of the shared name first so no successor can observe a
            // half-deleted lock directory.
            const retired = path.join(root, `.${lockName}.${token}.released`);
            await renameSettled(directory, retired);
            released = true;
            await rm(retired, { recursive: true, force: true });
        },
    };
}
async function publishLock(root, lockName, token, content) {
    const directory = path.join(root, lockName);
    // POSIX rename replaces an empty directory; an empty lock left by an older client stays
    // fail-closed instead of being overwritten.
    if (await exists(directory))
        return false;
    const staging = path.join(root, `.${lockName}.${token}`);
    await mkdir(staging, { mode: 0o700 });
    try {
        await writeFile(path.join(staging, OWNER_FILE), content, { flag: 'wx', mode: 0o600 });
        try {
            await renameSettled(staging, directory, () => exists(directory));
            return true;
        }
        catch (error) {
            // POSIX reports ENOTEMPTY/EEXIST and Windows EPERM for an existing lock directory.
            if (await exists(directory))
                return false;
            throw error;
        }
    }
    finally {
        await rm(staging, { recursive: true, force: true });
    }
}
/** Returns recovery evidence, undefined when the lock vanished, or throws computer_busy. */
async function reclaimStaleLock(root, lockName, token, options) {
    const directory = path.join(root, lockName);
    const owner = await readOwner(directory);
    if (owner === null)
        return undefined;
    if (!owner)
        throw new ComputerUseError('computer_busy', `Desktop control lock ${directory} has no valid owner record. Confirm no MiniMax Computer Use task is running, then remove that directory.`);
    const heldMs = Math.max(0, Date.now() - owner.createdAt);
    if (processAlive(owner.pid))
        throw new ComputerUseError('computer_busy', `Computer Use is in use by ${owner.ownerId} (pid ${owner.pid}, held ${Math.round(heldMs / 1000)}s). Wait for that task to finish or quit that app, then retry.`);
    const daemon = await readDaemon(directory);
    if (daemon === undefined)
        throw new ComputerUseError('computer_busy', `The previous Computer Use owner (pid ${owner.pid}) exited, but its daemon record is unreadable; the lock at ${directory} was kept.`);
    let daemonStopped = false;
    if (daemon && processAlive(daemon.pid)) {
        try {
            if (!options.stopOrphanDaemon)
                throw new Error('no daemon stopper');
            await options.stopOrphanDaemon(daemon);
            daemonStopped = true;
        }
        catch (error) {
            throw new ComputerUseError('computer_busy', `The previous Computer Use owner (pid ${owner.pid}) exited, but its daemon (pid ${daemon.pid}) could not be confirmed stopped: ${error instanceof ComputerUseError ? error.code : 'unreachable'}. Quit MiniMax Computer Use from Activity Monitor/Task Manager, then retry.`);
        }
    }
    // Another successor may have reclaimed and re-acquired while the daemon was stopping.
    const current = await readOwner(directory);
    if (!current || current.raw !== owner.raw)
        return undefined;
    const stale = path.join(root, `.${lockName}.${token}.stale`);
    // A Windows retry may outlive the stale owner: once another successor holds the lock under the
    // shared name, stop retrying instead of moving that live lock away.
    let replaced = false;
    try {
        await renameSettled(directory, stale, async () => {
            const latest = await readOwner(directory).catch(() => owner);
            replaced = latest?.raw !== owner.raw;
            return replaced;
        });
    }
    catch (error) {
        if (replaced || error.code === 'ENOENT')
            return undefined;
        throw error;
    }
    const moved = await readOwner(stale);
    if (!moved || moved.raw !== owner.raw) {
        // Lost a reclaim race between the check and the move; hand the live lock back with the same
        // retries, never over a lock published again meanwhile.
        const restored = await renameSettled(stale, directory, () => exists(directory)).then(() => undefined, (error) => error.code ?? 'unknown');
        throw new ComputerUseError('computer_busy', restored === undefined
            ? 'Another control session acquired the desktop at the same time; retry shortly.'
            : `Another control session acquired the desktop at the same time, and its lock could not be moved back from ${stale} (${restored}). Quit the other MiniMax Computer Use task, then retry.`);
    }
    await rm(stale, { recursive: true, force: true });
    return { ownerId: owner.ownerId, pid: owner.pid, heldMs, daemonStopped };
}
/** null: lock directory is gone; undefined: present but without a valid owner record. */
async function readOwner(directory) {
    let raw;
    try {
        raw = await readFile(path.join(directory, OWNER_FILE), 'utf8');
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
        return (await exists(directory)) ? undefined : null;
    }
    try {
        const value = JSON.parse(raw);
        if (typeof value.pid !== 'number' ||
            !Number.isSafeInteger(value.pid) ||
            value.pid < 1 ||
            typeof value.ownerId !== 'string' ||
            typeof value.createdAt !== 'number')
            return undefined;
        return { raw, ownerId: value.ownerId, pid: value.pid, createdAt: value.createdAt };
    }
    catch {
        return undefined;
    }
}
/** null: no daemon was recorded; undefined: a record exists but is invalid. */
async function readDaemon(directory) {
    let raw;
    try {
        raw = await readFile(path.join(directory, DAEMON_FILE), 'utf8');
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return null;
        throw error;
    }
    try {
        const value = JSON.parse(raw);
        if (typeof value.pid !== 'number' ||
            !Number.isSafeInteger(value.pid) ||
            value.pid < 1 ||
            typeof value.endpoint !== 'string' ||
            !value.endpoint)
            return undefined;
        return { pid: value.pid, endpoint: value.endpoint };
    }
    catch {
        return undefined;
    }
}
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const DEFAULT_RENAME_MAX_STEP_MS = 640;
/**
 * Windows briefly denies renaming a freshly written file or directory while antivirus or the search
 * indexer still holds a handle. Retries only those codes, only on Windows, for about 1.3s by
 * default (or up to `options.maxWaitMs` for multi-binary component trees); `settled` reports a
 * real conflict (such as an existing lock) that must not be retried.
 */
export async function renameSettled(from, to, settled, options) {
    const maxWaitMs = options?.maxWaitMs;
    const maxStepMs = options?.maxStepMs ?? DEFAULT_RENAME_MAX_STEP_MS;
    let waitedMs = 0;
    for (let delay = 10;; delay = maxWaitMs === undefined ? delay * 2 : Math.min(delay * 2, maxStepMs)) {
        try {
            await rename(from, to);
            return;
        }
        catch (error) {
            const code = error.code ?? '';
            const budgetExhausted = maxWaitMs === undefined ? delay > DEFAULT_RENAME_MAX_STEP_MS : waitedMs >= maxWaitMs;
            if (process.platform !== 'win32' || !TRANSIENT_RENAME_CODES.has(code) || budgetExhausted)
                throw error;
            if (settled && (await settled()))
                throw error;
            const sleepMs = maxWaitMs === undefined ? delay : Math.min(delay, Math.max(0, maxWaitMs - waitedMs));
            if (sleepMs <= 0)
                throw error;
            await new Promise((resolve) => setTimeout(resolve, sleepMs));
            waitedMs += sleepMs;
        }
    }
}
async function exists(target) {
    try {
        await lstat(target);
        return true;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return false;
        throw error;
    }
}
//# sourceMappingURL=desktop-lock.js.map