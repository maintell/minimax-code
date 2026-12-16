import { createReadStream } from "node:fs";
import { realpath, lstat, readdir } from "node:fs/promises";
import { isAbsolute, join, relative, sep, dirname } from "node:path";
import { Readable } from "node:stream";
/**
 * A folder on this Desktop as one tar stream (POSIX ustar with pax records for long or
 * non-ASCII names and large sizes), built in Node so it works the same on macOS and Windows,
 * where no `tar` binary may exist. The host extracts it with its own `tar`.
 *
 * - Directory levels, empty directories and hidden entries are kept.
 * - A symbolic link is never followed. One whose real target is inside the folder is kept as a
 *   relative link to the same place; one that leads outside the folder, or nowhere, is left out
 *   and counted in `skippedLinks`. Sockets, FIFOs and devices are left out the same way.
 * - Modes are private (`0700` for directories and executables, `0600` otherwise), as for a
 *   single uploaded file, and owners are not carried.
 *
 * The size is known before the first byte: every header is computed from the walk, and each
 * file must still have the size it had then. A file that grows, shrinks or disappears while it
 * is sent fails the stream with `LocalFolderChangedError`.
 */
const BLOCK = 512;
/** Archives are padded to whole tar records, as `tar` writes them. */
const RECORD = 20 * BLOCK;
const MAX_USTAR_SIZE = 0o77777777777;
export class LocalFolderChangedError extends Error {
    constructor() {
        super('A file in the local folder changed while it was being uploaded.');
    }
}

export class LocalFolderPermissionError extends Error {
    constructor() {
        super('A file in the local folder cannot be read.');
    }
}

/**
 * Walk `folderPath` and describe the archive that stores it as `rootName/`. Throws
 * `LocalFolderPermissionError` when a directory cannot be listed, and an `ENOENT`/`ENOTDIR`
 * error when `folderPath` is not a directory.
 */
export async function prepareLocalFolderArchive(folderPath, rootName) {
    if (!isAbsolute(folderPath))
        throw Object.assign(new Error('not absolute'), { code: 'ENOENT' });
    const root = await realpath(folderPath);
    const rootInfo = await lstat(root);
    if (!rootInfo.isDirectory())
        throw Object.assign(new Error('not a folder'), { code: 'ENOTDIR' });
    const entries = [
        { type: 'directory', name: `${rootName}/`, mtimeSec: seconds(rootInfo.mtimeMs) },
    ];
    let fileBytes = 0;
    let skippedLinks = 0;
    let skippedSpecial = 0;
    const pending = [{ path: root, name: rootName }];
    while (pending.length > 0) {
        const directory = pending.pop();
        let children;
        try {
            children = (await readdir(directory.path)).sort();
        }
        catch (error) {
            throw mapReadError(error);
        }
        const subdirectories = [];
        for (const child of children) {
            const path = join(directory.path, child);
            const name = `${directory.name}/${child}`;
            let info;
            try {
                info = await lstat(path);
            }
            catch (error) {
                throw mapReadError(error);
            }
            if (info.isDirectory()) {
                entries.push({ type: 'directory', name: `${name}/`, mtimeSec: seconds(info.mtimeMs) });
                subdirectories.push({ path, name });
            }
            else if (info.isFile()) {
                entries.push({
                    type: 'file',
                    name,
                    path,
                    size: info.size,
                    mode: (info.mode & 0o111) !== 0 ? 0o700 : 0o600,
                    mtimeSec: seconds(info.mtimeMs),
                });
                fileBytes += info.size;
            }
            else if (info.isSymbolicLink()) {
                const target = await linkTargetInside(root, path);
                if (target === null)
                    skippedLinks += 1;
                else
                    entries.push({ type: 'symlink', name, target, mtimeSec: seconds(info.mtimeMs) });
            }
            else {
                skippedSpecial += 1;
            }
        }
        // Depth first in name order, so a directory's entries follow it.
        pending.push(...subdirectories.reverse());
    }
    let archiveBytes = 0;
    for (const entry of entries) {
        archiveBytes += entryHeader(entry).byteLength;
        if (entry.type === 'file')
            archiveBytes += padded(entry.size);
    }
    const trailerBytes = trailerLength(archiveBytes);
    archiveBytes += trailerBytes;
    return {
        archiveBytes,
        fileBytes,
        entryCount: entries.length,
        skippedLinks,
        skippedSpecial,
        open: () => Readable.from(generateArchive(entries, trailerBytes)),
    };
}
async function* generateArchive(entries, trailerBytes) {
    for (const entry of entries) {
        yield entryHeader(entry);
        if (entry.type !== 'file')
            continue;
        let sent = 0;
        // One byte past the recorded size is read, so a file that grew is noticed without reading
        // what it grew by.
        const stream = createReadStream(entry.path, { start: 0, end: entry.size });
        try {
            for await (const chunk of stream) {
                sent += chunk.byteLength;
                if (sent > entry.size)
                    throw new LocalFolderChangedError();
                yield chunk;
            }
        }
        catch (error) {
            throw error instanceof LocalFolderChangedError ? error : mapStreamError(error);
        }
        finally {
            stream.destroy();
        }
        if (sent !== entry.size)
            throw new LocalFolderChangedError();
        const padding = padded(entry.size) - entry.size;
        if (padding > 0)
            yield Buffer.alloc(padding);
    }
    yield Buffer.alloc(trailerBytes);
}
/**
 * The link's target relative to the link, when its real path is inside `root`; otherwise null.
 * Windows separators become `/`, as the host is POSIX.
 */
async function linkTargetInside(root, linkPath) {
    let target;
    try {
        target = await realpath(linkPath);
    }
    catch {
        return null;
    }
    const fromRoot = relative(root, target);
    if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot))
        return null;
    const fromLink = relative(dirname(linkPath), target);
    return (fromLink || '.').split(sep).join('/');
}
function mapReadError(error) {
    const code = errorCode(error);
    if (code === 'EACCES' || code === 'EPERM')
        return new LocalFolderPermissionError();
    return error instanceof Error ? error : new Error(String(error));
}
/** A file that went away during the transfer changed; one that became unreadable is denied. */
function mapStreamError(error) {
    const code = errorCode(error);
    if (code === 'EACCES' || code === 'EPERM')
        return new LocalFolderPermissionError();
    return new LocalFolderChangedError();
}
function errorCode(error) {
    return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}
function seconds(ms) {
    return Math.max(0, Math.floor(ms / 1000));
}
function padded(size) {
    return Math.ceil(size / BLOCK) * BLOCK;
}
/** Two zero blocks, then zeros up to a whole record. */
function trailerLength(bytesBefore) {
    const end = bytesBefore + 2 * BLOCK;
    return Math.ceil(end / RECORD) * RECORD - bytesBefore;
}
/** The header blocks (pax record first when needed) for one entry. */
function entryHeader(entry) {
    const size = entry.type === 'file' ? entry.size : 0;
    const linkName = entry.type === 'symlink' ? entry.target : '';
    const pax = [];
    if (!fitsUstar(entry.name))
        pax.push(['path', entry.name]);
    if (linkName && !fitsUstar(linkName))
        pax.push(['linkpath', linkName]);
    if (size > MAX_USTAR_SIZE)
        pax.push(['size', String(size)]);
    const header = ustarHeader({
        name: fitsUstar(entry.name) ? entry.name : asciiFallback(entry.name),
        mode: entry.type === 'file' ? entry.mode : entry.type === 'directory' ? 0o700 : 0o777,
        size: size > MAX_USTAR_SIZE ? 0 : size,
        mtimeSec: entry.mtimeSec,
        type: entry.type === 'file' ? '0' : entry.type === 'directory' ? '5' : '2',
        linkName: fitsUstar(linkName) ? linkName : asciiFallback(linkName),
    });
    if (pax.length === 0)
        return header;
    const body = Buffer.from(pax.map(([key, value]) => paxRecord(key, value)).join(''), 'utf8');
    const paxHeader = ustarHeader({
        name: 'PaxHeader',
        mode: 0o600,
        size: body.byteLength,
        mtimeSec: entry.mtimeSec,
        type: 'x',
        linkName: '',
    });
    return Buffer.concat([
        paxHeader,
        body,
        Buffer.alloc(padded(body.byteLength) - body.byteLength),
        header,
    ]);
}
function fitsUstar(value) {
    return Buffer.byteLength(value, 'utf8') <= 100 && /^[\x20-\x7e]*$/u.test(value);
}
/** Readable stand-in in the ustar field; the pax record carries the real value. */
function asciiFallback(value) {
    return value.replace(/[^\x20-\x7e]/gu, '_').slice(0, 100);
}
/** `"<length> <key>=<value>\n"`, where the length counts the whole record in bytes. */
function paxRecord(key, value) {
    const rest = ` ${key}=${value}\n`;
    const restBytes = Buffer.byteLength(rest, 'utf8');
    let length = restBytes + 1;
    while (String(length).length + restBytes !== length)
        length = String(length).length + restBytes;
    return `${length}${rest}`;
}
function ustarHeader(fields) {
    const header = Buffer.alloc(BLOCK);
    header.write(fields.name, 0, 100, 'utf8');
    writeOctal(header, fields.mode, 100, 8);
    writeOctal(header, 0, 108, 8);
    writeOctal(header, 0, 116, 8);
    writeOctal(header, fields.size, 124, 12);
    writeOctal(header, fields.mtimeSec, 136, 12);
    header.fill(0x20, 148, 156);
    header.write(fields.type, 156, 1, 'ascii');
    header.write(fields.linkName, 157, 100, 'utf8');
    header.write('ustar\u000000', 257, 8, 'ascii');
    let checksum = 0;
    for (const byte of header)
        checksum += byte;
    header.write(`${checksum.toString(8).padStart(6, '0')}\u0000 `, 148, 8, 'ascii');
    return header;
}
/** Zero-padded octal, NUL-terminated, in a field of `length` bytes. */
function writeOctal(header, value, offset, length) {
    header.write(`${Math.floor(value)
        .toString(8)
        .padStart(length - 1, '0')}\u0000`, offset, length, 'ascii');
}
