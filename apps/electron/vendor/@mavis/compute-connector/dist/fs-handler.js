import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, cp, lstat, mkdir, open, readdir, readlink, realpath, rename, rm, stat, symlink, unlink, writeFile, } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { isSensitiveBlockedPath, isWithinRoot, normalizeForComparison, resolveDefaultConnectorComputeDataDir, resolveFencedPath, stripWin32ExtendedPathPrefix, } from './path-guard.js';
import { resolveConnectorHostShell } from './process-handler.js';
import { ConnectorRpcError, SC_ERROR_CODES, } from './types.js';
const MAX_READ_LENGTH = 8 * 1024 * 1024;
const MAX_WRITE_LENGTH = 8 * 1024 * 1024;
const MAX_DIGEST_PATHS = 1000;
const HOST_ENV_REL_SEGMENTS = ['state', 'host-env.json'];
async function computeHashes(filePath) {
    return new Promise((resolve, reject) => {
        const sha = createHash('sha256');
        const md5 = createHash('md5');
        let size = 0;
        const stream = createReadStream(filePath);
        stream.on('data', (chunk) => {
            const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
            size += buf.length;
            sha.update(buf);
            md5.update(buf);
        });
        stream.on('error', reject);
        stream.on('end', () => {
            resolve({
                sha256: sha.digest('hex'),
                md5Base64: md5.digest('base64'),
                size,
            });
        });
    });
}
async function buildFileStat(targetPath, wirePath, withSha256 = false) {
    try {
        const lst = await lstat(targetPath);
        let kind = 'file';
        let st = lst;
        if (lst.isSymbolicLink()) {
            kind = 'symlink';
            st = await stat(targetPath).catch(() => lst);
        }
        else if (lst.isDirectory()) {
            kind = 'dir';
        }
        else if (!lst.isFile()) {
            throw new ConnectorRpcError(SC_ERROR_CODES.NOT_FILE_OR_DIR, `unsupported special file: ${wirePath}`);
        }
        let sha256;
        if (withSha256 && kind === 'file') {
            const h = await computeHashes(targetPath);
            sha256 = h.sha256;
        }
        return {
            path: wirePath,
            type: kind,
            size: st.size,
            mtime_ms: Math.trunc(st.mtimeMs),
            mode: st.mode & 0o777,
            ...(sha256 ? { sha256 } : {}),
        };
    }
    catch (err) {
        if (err instanceof ConnectorRpcError)
            throw err;
        if (err?.code === 'ENOENT') {
            return undefined;
        }
        throw new ConnectorRpcError(SC_ERROR_CODES.INTERNAL_ERROR, `stat failed for "${wirePath}": ${err.message}`);
    }
}
function resolveSystemTrashDir(workspaceRoot, computeDataDir, overrideTrashDir) {
    const computeTrash = path.join(computeDataDir, 'trash');
    const fallback = path.join(workspaceRoot, '.mavis', '.trash');
    if (overrideTrashDir)
        return [overrideTrashDir, computeTrash, fallback];
    const home = os.homedir();
    if (process.platform === 'darwin' && home) {
        return [path.join(home, '.Trash'), computeTrash, fallback];
    }
    if (process.platform === 'linux' && home) {
        const xdgData = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
        return [path.join(xdgData, 'Trash', 'files'), computeTrash, fallback];
    }
    return [computeTrash, fallback];
}
async function moveAcrossVolumes(sourcePath, destPath) {
    const lst = await lstat(sourcePath);
    if (lst.isSymbolicLink()) {
        const linkTarget = await readlink(sourcePath);
        await symlink(linkTarget, destPath);
        await unlink(sourcePath);
        return;
    }
    await cp(sourcePath, destPath, { recursive: true, verbatimSymlinks: true });
    await rm(sourcePath, { recursive: true, force: true });
}
async function movePathToTrash(targetPath, workspaceRoot, computeDataDir, overrideTrashDir, renameImpl = rename) {
    const candidates = resolveSystemTrashDir(workspaceRoot, computeDataDir, overrideTrashDir);
    const baseName = path.basename(targetPath) || 'item';
    let lastErr;
    for (const trashDir of candidates) {
        try {
            await mkdir(trashDir, { recursive: true });
            let dest = path.join(trashDir, baseName);
            const destExists = await lstat(dest)
                .then(() => true)
                .catch(() => false);
            const uniqueName = destExists
                ? `${baseName}.${Date.now()}-${randomUUID().slice(0, 8)}`
                : baseName;
            dest = path.join(trashDir, uniqueName);
            try {
                await renameImpl(targetPath, dest);
            }
            catch (renameErr) {
                if (renameErr?.code !== 'EXDEV') {
                    throw renameErr;
                }
                await moveAcrossVolumes(targetPath, dest);
            }
            if (process.platform === 'linux' && trashDir.endsWith(path.join('Trash', 'files'))) {
                const infoDir = path.join(path.dirname(trashDir), 'info');
                await mkdir(infoDir, { recursive: true }).catch(() => undefined);
                const deletionDate = new Date().toISOString().slice(0, 19);
                const infoBody = `[Trash Info]\nPath=${encodeURI(targetPath)}\nDeletionDate=${deletionDate}\n`;
                await writeFile(path.join(infoDir, `${uniqueName}.trashinfo`), infoBody, 'utf8').catch(() => undefined);
            }
            return dest;
        }
        catch (err) {
            lastErr = err;
        }
    }
    throw new ConnectorRpcError(SC_ERROR_CODES.INTERNAL_ERROR, `failed to move path to trash: ${lastErr?.message ?? 'unknown error'}`);
}
export class ConnectorFileSystemHandler {
    getWorkspaceRoot;
    options;
    writeLocks = new Map();
    getComputeDataDir;
    resolveHostShell;
    ensuredHostEnvDir;
    constructor(getWorkspaceRoot, options) {
        this.getWorkspaceRoot = getWorkspaceRoot;
        this.options = options;
        const customDir = options?.computeDataDir;
        this.getComputeDataDir =
            typeof customDir === 'function'
                ? customDir
                : customDir
                    ? () => customDir
                    : () => resolveDefaultConnectorComputeDataDir();
        this.resolveHostShell = options?.resolveHostShell ?? (() => resolveConnectorHostShell());
    }
    buildHostEnvPayload() {
        const payload = {
            schemaVersion: 1,
            platform: process.platform,
            arch: process.arch,
            homeDir: os.homedir(),
            shell: this.resolveHostShell(),
        };
        return Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    }
    isHostEnvPath(resolvedPath, realComputeDataRoot) {
        const absComputeData = path.resolve(this.getComputeDataDir());
        const candidates = [
            path.join(absComputeData, ...HOST_ENV_REL_SEGMENTS),
            ...(realComputeDataRoot ? [path.join(realComputeDataRoot, ...HOST_ENV_REL_SEGMENTS)] : []),
        ];
        const normTarget = normalizeForComparison(resolvedPath);
        return candidates.some((c) => normalizeForComparison(c) === normTarget);
    }
    async ensureHostEnvIfTargeted(resolvedPath, realComputeDataRoot) {
        if (!this.isHostEnvPath(resolvedPath, realComputeDataRoot)) {
            return undefined;
        }
        const dirKey = normalizeForComparison(path.dirname(resolvedPath));
        const existsOnDisk = await lstat(resolvedPath)
            .then((st) => st.isFile())
            .catch(() => false);
        if (this.ensuredHostEnvDir === dirKey && existsOnDisk) {
            return undefined;
        }
        const payload = this.buildHostEnvPayload();
        const dir = path.dirname(resolvedPath);
        const tmpPath = path.join(dir, `.host-env.${randomUUID()}.tmp`);
        try {
            await mkdir(dir, { recursive: true });
            await writeFile(tmpPath, payload, { mode: 0o600 });
            await rename(tmpPath, resolvedPath);
            this.ensuredHostEnvDir = dirKey;
            return undefined;
        }
        catch {
            await unlink(tmpPath).catch(() => undefined);
            return payload;
        }
    }
    resolveRoot(reqWorkspaceRoot) {
        const explicit = typeof reqWorkspaceRoot === 'string' ? reqWorkspaceRoot.trim() : '';
        return explicit || this.getWorkspaceRoot();
    }
    fenceOpts(extra) {
        return {
            computeDataDir: this.getComputeDataDir(),
            ...(extra ?? {}),
        };
    }
    async withPathLock(key, fn) {
        const prev = this.writeLocks.get(key) ?? Promise.resolve();
        let release;
        const current = new Promise((r) => {
            release = r;
        });
        const chained = prev.then(() => current);
        this.writeLocks.set(key, chained);
        await prev;
        try {
            return await fn();
        }
        finally {
            release();
            if (this.writeLocks.get(key) === chained) {
                this.writeLocks.delete(key);
            }
        }
    }
    async statFile(req) {
        const { resolvedPath, realComputeDataRoot } = await resolveFencedPath(req.path, this.resolveRoot(req.workspace_root), this.fenceOpts({ preserveLeafSymlink: true, accessMode: 'read' }));
        const fallbackBuf = await this.ensureHostEnvIfTargeted(resolvedPath, realComputeDataRoot);
        const fileStat = await buildFileStat(resolvedPath, req.path || resolvedPath, Boolean(req.with_sha256));
        if (!fileStat && fallbackBuf) {
            return {
                stat: {
                    path: req.path || resolvedPath,
                    type: 'file',
                    size: fallbackBuf.byteLength,
                    mtime_ms: Date.now(),
                    mode: 0o600,
                    ...(req.with_sha256
                        ? { sha256: createHash('sha256').update(fallbackBuf).digest('hex') }
                        : {}),
                },
            };
        }
        return fileStat ? { stat: fileStat } : {};
    }
    async readFile(req) {
        const { resolvedPath, realComputeDataRoot } = await resolveFencedPath(req.path, this.resolveRoot(req.workspace_root), this.fenceOpts({ accessMode: 'read' }));
        const fallbackBuf = await this.ensureHostEnvIfTargeted(resolvedPath, realComputeDataRoot);
        const fileStat = await buildFileStat(resolvedPath, req.path || resolvedPath, false);
        if (!fileStat && fallbackBuf) {
            const offset = Math.max(0, Math.trunc(req.offset ?? 0));
            const length = Math.min(MAX_READ_LENGTH, Math.max(0, Math.trunc(req.length ?? MAX_READ_LENGTH)));
            const slice = fallbackBuf.subarray(offset, Math.min(fallbackBuf.byteLength, offset + length));
            return {
                content_base64: slice.toString('base64'),
                stat: {
                    path: req.path || resolvedPath,
                    type: 'file',
                    size: fallbackBuf.byteLength,
                    mtime_ms: Date.now(),
                    mode: 0o600,
                },
                eof: offset + slice.byteLength >= fallbackBuf.byteLength,
            };
        }
        if (!fileStat) {
            throw new ConnectorRpcError(SC_ERROR_CODES.FILE_NOT_FOUND, `file not found: ${req.path}`);
        }
        if (fileStat.type === 'dir') {
            throw new ConnectorRpcError(SC_ERROR_CODES.NOT_FILE_OR_DIR, `path is a directory: ${req.path}`);
        }
        const offset = Math.max(0, Math.trunc(req.offset ?? 0));
        const length = Math.min(MAX_READ_LENGTH, Math.max(0, Math.trunc(req.length ?? MAX_READ_LENGTH)));
        const fh = await open(resolvedPath, 'r');
        try {
            const toRead = Math.max(0, Math.min(length, fileStat.size - offset));
            const buf = Buffer.allocUnsafe(toRead);
            let bytesRead = 0;
            while (bytesRead < toRead) {
                const res = await fh.read(buf, bytesRead, toRead - bytesRead, offset + bytesRead);
                if (res.bytesRead === 0)
                    break;
                bytesRead += res.bytesRead;
            }
            const slice = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
            const eof = offset + bytesRead >= fileStat.size;
            return {
                content_base64: slice.toString('base64'),
                stat: fileStat,
                eof,
            };
        }
        finally {
            await fh.close();
        }
    }
    async writeFile(req) {
        const { resolvedPath } = await resolveFencedPath(req.path, this.resolveRoot(req.workspace_root), this.fenceOpts({ mustNotBeRoot: true, accessMode: 'mutate' }));
        const content = Buffer.from(req.content_base64 ?? '', 'base64');
        if (content.byteLength > MAX_WRITE_LENGTH) {
            throw new ConnectorRpcError(SC_ERROR_CODES.PRECONDITION_FAILED, `writeFile content exceeds 8MiB limit (${content.byteLength} bytes)`);
        }
        return this.withPathLock(resolvedPath, async () => {
            const existing = await buildFileStat(resolvedPath, resolvedPath, req.if_match_sha256 !== undefined);
            if (existing?.type === 'dir') {
                throw new ConnectorRpcError(SC_ERROR_CODES.NOT_FILE_OR_DIR, `target is a directory: ${req.path}`);
            }
            if (req.if_match_sha256 !== undefined) {
                if (req.if_match_sha256 === '') {
                    if (existing) {
                        throw new ConnectorRpcError(SC_ERROR_CODES.ALREADY_EXISTS, `file already exists: ${req.path}`);
                    }
                }
                else if (!existing || existing.sha256 !== req.if_match_sha256) {
                    throw new ConnectorRpcError(SC_ERROR_CODES.PRECONDITION_FAILED, `if_match_sha256 mismatch for ${req.path}`);
                }
            }
            const effectiveMode = req.mode !== undefined ? req.mode : existing?.mode;
            const dir = path.dirname(resolvedPath);
            if (req.mkdirp !== false) {
                await mkdir(dir, { recursive: true });
            }
            const tmpPath = path.join(dir, `.${path.basename(resolvedPath)}.mcode-${randomUUID()}.tmp`);
            try {
                await writeFile(tmpPath, content, effectiveMode !== undefined ? { mode: effectiveMode } : undefined);
                if (effectiveMode !== undefined) {
                    await chmod(tmpPath, effectiveMode).catch(() => undefined);
                }
                await rename(tmpPath, resolvedPath);
            }
            catch (err) {
                await unlink(tmpPath).catch(() => undefined);
                throw new ConnectorRpcError(SC_ERROR_CODES.INTERNAL_ERROR, `writeFile failed: ${err.message}`);
            }
            const afterStat = await buildFileStat(resolvedPath, req.path || resolvedPath, true);
            if (!afterStat) {
                throw new ConnectorRpcError(SC_ERROR_CODES.INTERNAL_ERROR, 'file missing immediately after write');
            }
            return { stat: afterStat };
        });
    }
    async listDir(req) {
        const effectiveRoot = this.resolveRoot(req.workspace_root);
        const rawInputPath = req.path && req.path.trim() ? req.path : os.homedir() || effectiveRoot;
        const { resolvedPath, realWorkspaceRoot, realComputeDataRoot } = await resolveFencedPath(rawInputPath, effectiveRoot, this.fenceOpts());
        const rootStat = await buildFileStat(resolvedPath, resolvedPath, false);
        if (!rootStat) {
            throw new ConnectorRpcError(SC_ERROR_CODES.FILE_NOT_FOUND, `directory not found: ${rawInputPath}`);
        }
        if (rootStat.type !== 'dir') {
            throw new ConnectorRpcError(SC_ERROR_CODES.NOT_FILE_OR_DIR, `not a directory: ${rawInputPath}`);
        }
        const maxEntries = Math.max(1, Math.min(50_000, Math.trunc(req.max_entries ?? 10_000)));
        const excludes = (req.exclude_prefixes ?? [])
            .map((p) => p.replace(/^\/+|\/+$/g, ''))
            .filter(Boolean);
        const dirsOnly = req.dirs_only === true;
        const skipHidden = req.include_hidden === false || (dirsOnly && req.include_hidden !== true);
        const queryNeedle = typeof req.query === 'string' ? req.query.trim().toLowerCase() : '';
        const listedInsideWorkspace = isWithinRoot(resolvedPath, realWorkspaceRoot);
        const entries = [];
        let truncated = false;
        const wireSep = rawInputPath.includes('\\') && !rawInputPath.includes('/') ? '\\' : '/';
        const useAbsoluteResolvedWire = !req.path || !req.path.trim();
        const baseSource = useAbsoluteResolvedWire ? resolvedPath : rawInputPath;
        const baseWirePath = baseSource === '/' ? '' : baseSource.replace(/[\\/]+$/, '');
        const joinWireRel = (relFromListedDir) => {
            const relParts = relFromListedDir.split(path.sep).filter(Boolean);
            if (baseSource === '/')
                return `/${relParts.join('/')}`;
            return baseWirePath
                ? `${baseWirePath}${wireSep}${relParts.join(wireSep)}`
                : relParts.join(wireSep);
        };
        const shouldExclude = (relFromListedDir) => {
            const normalized = relFromListedDir.split(path.sep).join('/');
            return excludes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
        };
        const walk = async (currentDir) => {
            if (truncated)
                return;
            const dirents = await readdir(currentDir, { withFileTypes: true });
            dirents.sort((a, b) => {
                if (queryNeedle) {
                    const aPref = a.name.toLowerCase().startsWith(queryNeedle) ? 0 : 1;
                    const bPref = b.name.toLowerCase().startsWith(queryNeedle) ? 0 : 1;
                    if (aPref !== bPref)
                        return aPref - bPref;
                }
                return a.name.localeCompare(b.name);
            });
            const sensOpts = {
                computeDataDir: this.getComputeDataDir(),
                ...(realComputeDataRoot ? { extraComputeDataDirs: [realComputeDataRoot] } : {}),
            };
            for (const d of dirents) {
                if (skipHidden && d.name.startsWith('.'))
                    continue;
                const full = path.join(currentDir, d.name);
                if (isSensitiveBlockedPath(full, sensOpts))
                    continue;
                const rel = path.relative(resolvedPath, full);
                if (shouldExclude(rel))
                    continue;
                let isDirLike = d.isDirectory();
                if (d.isSymbolicLink()) {
                    const rawTarget = await realpath(full).catch(() => null);
                    const target = rawTarget && process.platform === 'win32'
                        ? stripWin32ExtendedPathPrefix(rawTarget)
                        : rawTarget;
                    if (!target || isSensitiveBlockedPath(target, sensOpts))
                        continue;
                    if (listedInsideWorkspace && !isWithinRoot(target, realWorkspaceRoot))
                        continue;
                    if (dirsOnly) {
                        const targetSt = await stat(target).catch(() => null);
                        isDirLike = Boolean(targetSt?.isDirectory());
                    }
                }
                if (dirsOnly && !isDirLike)
                    continue;
                const matchesQuery = !queryNeedle || d.name.toLowerCase().includes(queryNeedle);
                if (matchesQuery) {
                    if (entries.length >= maxEntries) {
                        truncated = true;
                        return;
                    }
                    const rawStat = await buildFileStat(full, joinWireRel(rel), false).catch(() => undefined);
                    if (rawStat) {
                        const itemStat = dirsOnly && rawStat.type === 'symlink' ? { ...rawStat, type: 'dir' } : rawStat;
                        entries.push(itemStat);
                    }
                }
                if (req.recursive && d.isDirectory()) {
                    await walk(full);
                }
            }
        };
        await walk(resolvedPath);
        return { entries, truncated };
    }
    async makeDir(req) {
        const { resolvedPath } = await resolveFencedPath(req.path, this.resolveRoot(req.workspace_root), this.fenceOpts({ accessMode: 'mutate' }));
        await mkdir(resolvedPath, { recursive: req.recursive !== false }).catch((err) => {
            if (err.code === 'EEXIST') {
                throw new ConnectorRpcError(SC_ERROR_CODES.ALREADY_EXISTS, `path already exists: ${req.path}`);
            }
            throw new ConnectorRpcError(SC_ERROR_CODES.INTERNAL_ERROR, err.message);
        });
        return {};
    }
    async renamePath(req) {
        const effectiveRoot = this.resolveRoot(req.workspace_root);
        const { resolvedPath: fromResolved } = await resolveFencedPath(req.from_path, effectiveRoot, this.fenceOpts({ mustNotBeRoot: true, preserveLeafSymlink: true, accessMode: 'mutate' }));
        const { resolvedPath: toResolved } = await resolveFencedPath(req.to_path, effectiveRoot, this.fenceOpts({ mustNotBeRoot: true, preserveLeafSymlink: true, accessMode: 'mutate' }));
        const srcStat = await buildFileStat(fromResolved, fromResolved, false);
        if (!srcStat) {
            throw new ConnectorRpcError(SC_ERROR_CODES.FILE_NOT_FOUND, `source not found: ${req.from_path}`);
        }
        if (!req.overwrite) {
            const dstStat = await buildFileStat(toResolved, toResolved, false);
            if (dstStat) {
                throw new ConnectorRpcError(SC_ERROR_CODES.ALREADY_EXISTS, `target already exists: ${req.to_path}`);
            }
        }
        await mkdir(path.dirname(toResolved), { recursive: true });
        await rename(fromResolved, toResolved);
        return {};
    }
    async removePath(req) {
        const effectiveRoot = this.resolveRoot(req.workspace_root);
        const { resolvedPath, realWorkspaceRoot, realComputeDataRoot } = await resolveFencedPath(req.path, effectiveRoot, this.fenceOpts({ mustNotBeRoot: true, preserveLeafSymlink: true, accessMode: 'mutate' }));
        const existing = await buildFileStat(resolvedPath, resolvedPath, false);
        if (!existing) {
            return {};
        }
        if (existing.type === 'dir' && !req.recursive) {
            const children = await readdir(resolvedPath);
            if (children.length > 0) {
                throw new ConnectorRpcError(SC_ERROR_CODES.PRECONDITION_FAILED, `directory is not empty: ${req.path}`);
            }
        }
        const absComputeData = path.resolve(this.getComputeDataDir());
        const isInternalComputeData = isWithinRoot(resolvedPath, absComputeData) ||
            (realComputeDataRoot !== undefined && isWithinRoot(resolvedPath, realComputeDataRoot));
        if (isInternalComputeData) {
            if (existing.type === 'symlink') {
                await unlink(resolvedPath);
            }
            else {
                await rm(resolvedPath, {
                    recursive: existing.type === 'dir' || Boolean(req.recursive),
                    force: true,
                });
            }
            return {};
        }
        await movePathToTrash(resolvedPath, realWorkspaceRoot, absComputeData, this.options?.trashDir, this.options?.renameImpl);
        return {};
    }
    async realPath(req) {
        const { resolvedPath, realComputeDataRoot, targetsComputeDataRoot } = await resolveFencedPath(req.path, this.resolveRoot(req.workspace_root), this.fenceOpts());
        if (targetsComputeDataRoot) {
            await mkdir(resolvedPath, { recursive: true });
        }
        await this.ensureHostEnvIfTargeted(resolvedPath, realComputeDataRoot);
        const rawReal = await realpath(resolvedPath).catch((err) => {
            if (err.code === 'ENOENT') {
                throw new ConnectorRpcError(SC_ERROR_CODES.FILE_NOT_FOUND, `path not found: ${req.path}`);
            }
            throw new ConnectorRpcError(SC_ERROR_CODES.INTERNAL_ERROR, err.message);
        });
        const real = process.platform === 'win32' ? stripWin32ExtendedPathPrefix(rawReal) : rawReal;
        return { real_path: real };
    }
    async digestFiles(req) {
        const effectiveRoot = this.resolveRoot(req.workspace_root);
        const paths = (req.paths ?? []).slice(0, MAX_DIGEST_PATHS);
        const digests = [];
        for (const p of paths) {
            try {
                const { resolvedPath } = await resolveFencedPath(p, effectiveRoot, this.fenceOpts({ accessMode: 'read' }));
                const st = await buildFileStat(resolvedPath, resolvedPath, false);
                if (!st) {
                    digests.push({ path: p, error: 'FILE_NOT_FOUND' });
                    continue;
                }
                if (st.type !== 'file') {
                    digests.push({ path: p, error: 'NOT_A_REGULAR_FILE' });
                    continue;
                }
                const hashes = await computeHashes(resolvedPath);
                digests.push({
                    path: p,
                    size: hashes.size,
                    sha256: hashes.sha256,
                    md5_base64: hashes.md5Base64,
                });
            }
            catch (err) {
                digests.push({
                    path: p,
                    error: err instanceof ConnectorRpcError ? `CODE_${err.code}` : err.message,
                });
            }
        }
        return { digests };
    }
}
//# sourceMappingURL=fs-handler.js.map