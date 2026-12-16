import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname } from 'node:path';
import lockfile from 'proper-lockfile';
import { prepareAuthDirectory } from './fs/owned-directory.js';
import { CredentialStorePermissionError } from './credential-store/types.js';
import { toPosixPermissionError } from './fs/permission-error.js';
// Allow brief sleep or event-loop stalls without declaring the lock abandoned.
export const DEFAULT_AUTH_LOCK_STALE_MS = 90_000;
const LOCK_RETRY_FACTOR = 1.15;
const LOCK_RETRY_MIN_TIMEOUT_MS = 5;
const LOCK_RETRY_MAX_TIMEOUT_MS = 250;
const TRY_LOCK_TRANSIENT_RETRIES = 5;
const RETRYABLE_LOCK_ACQUIRE_CODES = new Set([
    'ELOCKED',
    'EBUSY',
    'EPERM',
    'EACCES',
    'EAGAIN',
    'ENOTEMPTY',
    'ENOENT',
    'EMFILE',
    'ENFILE',
]);
export class CrossProcessAuthLock {
    lockPath;
    root;
    staleMs;
    retries;
    constructor(lockPath, options = {}) {
        this.lockPath = lockPath;
        this.root = options.root;
        this.staleMs = options.staleMs ?? DEFAULT_AUTH_LOCK_STALE_MS;
        this.retries = options.retries ?? 120;
    }
    withLock(operation, acquireOptions) {
        return this.run(operation, undefined, acquireOptions);
    }
    /** Skip a busy writer, but still surface permission, operation and release failures. */
    tryWithLock(operation) {
        return this.run(operation, () => undefined);
    }
    async run(operation, onBusy, acquireOptions) {
        if (acquireOptions?.signal?.aborted) {
            throw createSignalAbortError(acquireOptions);
        }
        if (!onBusy &&
            acquireOptions?.deadlineMs !== undefined &&
            performance.now() >= acquireOptions.deadlineMs) {
            throw createLockBusyError();
        }
        // The lock directory is the auth home or a namespace under it. Report a denied
        // mkdir or chmod as a credential permission problem, so Desktop explains it and
        // offers Reset sign-in instead of a generic sign-in error.
        await prepareAuthDirectory(dirname(this.lockPath), { root: this.root, create: true }).catch((error) => {
            throw toPosixPermissionError(error);
        });
        const flags = process.platform === 'win32'
            ? 'a'
            : constants.O_APPEND |
                constants.O_WRONLY |
                constants.O_CREAT |
                constants.O_NOFOLLOW |
                constants.O_NONBLOCK;
        const handle = await open(this.lockPath, flags, 0o600).catch((error) => {
            if (error.code === 'ELOOP')
                throw new CredentialStorePermissionError({ cause: error });
            throw toPosixPermissionError(error);
        });
        await handle.close();
        let compromise;
        const onCompromised = (error) => {
            compromise ??= error;
        };
        const acquired = await this.acquireReleaseHandle(onCompromised, onBusy, acquireOptions);
        if (acquired.kind === 'busy')
            return acquired.value;
        const release = acquired.release;
        try {
            return await operation();
        }
        finally {
            try {
                await release();
            }
            catch (error) {
                if (!compromise)
                    throw error;
            }
            if (compromise)
                throw compromise;
        }
    }
    async acquireReleaseHandle(onCompromised, onBusy, acquireOptions) {
        const updateMs = Math.min(15_000, this.staleMs / 2);
        let lastError;
        for (let attempt = 0;; attempt += 1) {
            if (acquireOptions?.signal?.aborted) {
                throw createSignalAbortError(acquireOptions);
            }
            if (!onBusy &&
                acquireOptions?.deadlineMs !== undefined &&
                performance.now() >= acquireOptions.deadlineMs) {
                throw lastError ?? createLockBusyError();
            }
            try {
                const release = await lockfile.lock(this.lockPath, {
                    realpath: false,
                    stale: this.staleMs,
                    // Older clients consider the lock stale after 30s. Keep renewing on their cadence.
                    update: updateMs,
                    retries: 0,
                    onCompromised,
                });
                if (acquireOptions?.signal?.aborted) {
                    await release().catch(() => undefined);
                    throw createSignalAbortError(acquireOptions);
                }
                return { kind: 'acquired', release };
            }
            catch (error) {
                const code = error?.code;
                if (code === 'ELOCKED' && onBusy)
                    return { kind: 'busy', value: onBusy() };
                if (!isRetryableLockAcquireError(code))
                    throw error;
                const maxRetries = onBusy
                    ? Math.min(this.retries, TRY_LOCK_TRANSIENT_RETRIES)
                    : this.retries;
                if (attempt >= maxRetries)
                    throw error;
                lastError = error;
                const backoffMs = Math.min(LOCK_RETRY_MAX_TIMEOUT_MS, Math.round(LOCK_RETRY_MIN_TIMEOUT_MS * LOCK_RETRY_FACTOR ** attempt));
                let delayMs = backoffMs;
                if (acquireOptions?.deadlineMs !== undefined) {
                    const remainingMs = acquireOptions.deadlineMs - performance.now();
                    if (remainingMs <= 0)
                        throw error;
                    delayMs = Math.min(backoffMs, Math.max(1, Math.ceil(remainingMs)));
                }
                await waitForLockRetry(delayMs, acquireOptions);
            }
        }
    }
}
function isRetryableLockAcquireError(code) {
    return typeof code === 'string' && RETRYABLE_LOCK_ACQUIRE_CODES.has(code);
}
function createLockBusyError() {
    return Object.assign(new Error('Lock file is already being held'), {
        code: 'ELOCKED',
    });
}
function createSignalAbortError(options) {
    if (options.createAbortError)
        return options.createAbortError();
    if (options.signal?.reason !== undefined)
        return options.signal.reason;
    const error = new Error('The lock acquisition was aborted.');
    error.name = 'AbortError';
    return error;
}
function waitForLockRetry(delayMs, options) {
    const signal = options?.signal;
    if (!signal) {
        return new Promise((resolve) => {
            setTimeout(resolve, delayMs);
        });
    }
    if (signal.aborted)
        return Promise.reject(createSignalAbortError(options));
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(createSignalAbortError(options));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, delayMs);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}
//# sourceMappingURL=cross-process-lock.js.map