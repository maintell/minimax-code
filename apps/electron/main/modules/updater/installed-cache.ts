import { realpathSync, lstatSync, unlinkSync } from "node:fs";
import { lstat, realpath, readFile, mkdir, writeFile, rename, readdir } from "node:fs/promises";
import path from "node:path";
/** Only a download registered by this app, unchanged since download, can be reclaimed. */
export function createInstalledUpdateCache(options) {
    const receiptFile = path.join(options.userDataDir, 'storage-history', 'update-download.json');
    let pending = Promise.resolve();
    function enqueue(operation) {
        const result = pending.then(operation);
        pending = result.catch(() => undefined);
        return result;
    }
    async function cacheDirectory() {
        const cacheDir = await options.resolveCacheDir();
        if (!cacheDir || !['darwin', 'win32'].includes(options.platform))
            return undefined;
        try {
            if (!(await lstat(cacheDir)).isDirectory() ||
                path.relative(await realpath(cacheDir), path.resolve(cacheDir)) !== '')
                return undefined;
            return cacheDir;
        }
        catch (error) {
            if (isMissing(error))
                return undefined;
            throw error;
        }
    }
    async function pendingDirectory() {
        const cacheDir = await cacheDirectory();
        if (!cacheDir)
            return undefined;
        const directory = path.join(cacheDir, 'pending');
        try {
            return (await lstat(directory)).isDirectory() &&
                path.relative(await realpath(directory), directory) === ''
                ? directory
                : undefined;
        }
        catch (error) {
            if (isMissing(error))
                return undefined;
            throw error;
        }
    }
    async function candidate() {
        const directory = await pendingDirectory();
        if (!directory)
            return undefined;
        let receipt;
        try {
            const info = await lstat(receiptFile);
            if (!info.isFile() || info.size > 16 * 1024)
                return undefined;
            receipt = JSON.parse(await readFile(receiptFile, 'utf8'));
        }
        catch (error) {
            if (isMissing(error) || error instanceof SyntaxError)
                return undefined;
            throw error;
        }
        if (receipt?.schemaVersion !== 1 ||
            typeof receipt.version !== 'string' ||
            typeof receipt.fromVersion !== 'string' ||
            typeof receipt.file !== 'string' ||
            typeof receipt.identity !== 'string' ||
            !isInstaller(receipt.file, directory, options.platform))
            return undefined;
        try {
            const info = await lstat(receipt.file, { bigint: true });
            return info.isFile() && identity(info) === receipt.identity ? { receipt, info } : undefined;
        }
        catch (error) {
            if (isMissing(error))
                return undefined;
            throw error;
        }
    }
    return {
        record(file, version) {
            return enqueue(async () => {
                const directory = await pendingDirectory();
                if (!directory || !version || !isInstaller(file, directory, options.platform))
                    return;
                const info = await lstat(file, { bigint: true });
                if (!info.isFile())
                    return;
                const receipt = {
                    schemaVersion: 1,
                    version,
                    fromVersion: options.currentVersion(),
                    file,
                    identity: identity(info),
                };
                await mkdir(path.dirname(receiptFile), { recursive: true });
                const temporary = `${receiptFile}.tmp`;
                await writeFile(temporary, JSON.stringify(receipt), { mode: 0o600 });
                await rename(temporary, receiptFile);
            });
        },
        async usage(dataDir) {
            await pending;
            try {
                const cacheDir = await cacheDirectory();
                if (!cacheDir)
                    return { bytes: 0, lowerBound: false };
                const pendingDir = await pendingDirectory();
                const root = dataDir ? await realpath(dataDir) : undefined;
                let bytes = 0;
                let inDataDirBytes = 0;
                let lowerBound = false;
                const deadline = performance.now() + 1000;
                for (const directory of [cacheDir, ...(pendingDir ? [pendingDir] : [])]) {
                    if (performance.now() > deadline) {
                        lowerBound = true;
                        break;
                    }
                    const entries = await readdir(directory, { withFileTypes: true });
                    if (entries.length > 500)
                        lowerBound = true;
                    for (const entry of entries.slice(0, 500)) {
                        if (performance.now() > deadline) {
                            lowerBound = true;
                            break;
                        }
                        if (!entry.isFile() ||
                            (!/\.(zip|exe|7z|blockmap)$/iu.test(entry.name) && entry.name !== 'update-info.json'))
                            continue;
                        const file = path.join(directory, entry.name);
                        const info = await lstat(file);
                        if (!info.isFile())
                            continue;
                        bytes += info.size;
                        const relative = root ? path.relative(root, file) : undefined;
                        if (relative !== undefined &&
                            relative !== '..' &&
                            !relative.startsWith(`..${path.sep}`) &&
                            !path.isAbsolute(relative))
                            inDataDirBytes += info.size;
                    }
                }
                return { bytes, lowerBound, ...(inDataDirBytes ? { inDataDirBytes } : {}) };
            }
            catch {
                return { bytes: 0, lowerBound: true };
            }
        },
        clean() {
            return enqueue(async () => {
                const startedAt = Date.now();
                let outcome = 'ok';
                let deletedEntries = 0;
                let deletedBytes = 0;
                try {
                    const value = await candidate();
                    // Equality proves this running app has reached the downloaded version. An older
                    // download might instead be an intentional downgrade, so never infer from age/order.
                    if (value &&
                        value.receipt.version === options.currentVersion() &&
                        value.receipt.fromVersion !== value.receipt.version) {
                        // Keep the final busy/identity check and unlink in one Main event-loop turn.
                        // This prevents a new download from replacing the file between those operations.
                        if (!options.isBusy() &&
                            path.relative(realpathSync(path.dirname(value.receipt.file)), path.dirname(value.receipt.file)) === '') {
                            const current = lstatSync(value.receipt.file, { bigint: true });
                            if (current.isFile() && identity(current) === value.receipt.identity) {
                                unlinkSync(value.receipt.file);
                                deletedEntries = 1;
                                deletedBytes = Number(current.size);
                            }
                        }
                    }
                }
                catch (error) {
                    if (!isMissing(error))
                        outcome = 'partial';
                }
                return {
                    policy: 'installer_cache',
                    outcome,
                    deletedEntries,
                    deletedBytes,
                    durationMs: Date.now() - startedAt,
                };
            });
        },
    };
}
function identity(info) {
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
}
function isInstaller(file, directory, platform) {
    return (path.isAbsolute(file) &&
        path.relative(directory, path.dirname(file)) === '' &&
        path.extname(file).toLowerCase() === (platform === 'darwin' ? '.zip' : '.exe'));
}
function isMissing(error) {
    return error?.code === 'ENOENT';
}
