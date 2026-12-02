import JSZip from 'jszip';
import { WorkShareError } from '../errors.js';
/** Fixed entry timestamp so identical content always yields identical archive bytes. */
const FIXED_ENTRY_DATE = new Date('1980-01-01T00:00:00Z');
const REGULAR_FILE_TYPE = 0o100000;
const FILE_TYPE_MASK = 0o170000;
const SYMLINK_TYPE = 0o120000;
const DIRECTORY_TYPE = 0o040000;
/** Summary field for the latest local modification of the packed files: the work's own update date. */
export function contentUpdatedAt(files) {
    let latest;
    for (const file of files) {
        if (file.modifiedAtMs !== undefined && (latest === undefined || file.modifiedAtMs > latest)) {
            latest = file.modifiedAtMs;
        }
    }
    return latest === undefined ? {} : { contentUpdatedAtMs: latest };
}
/** Any execute bit on the source file makes the packaged entry 0755. */
export function normalizedShareMode(mode) {
    return (mode & 0o111) === 0 ? 0o644 : 0o755;
}
/**
 * Writes a deterministic DEFLATE ZIP: files only (no directory entries), sorted by
 * UTF-8 path bytes, fixed 1980-01-01 timestamps, UNIX platform and 0644/0755 modes.
 */
export async function writeShareArchive(files) {
    const zip = new JSZip();
    const sorted = [...files].sort((left, right) => Buffer.from(left.path, 'utf8').compare(Buffer.from(right.path, 'utf8')));
    for (const file of sorted) {
        zip.file(file.path, file.content, {
            binary: true,
            createFolders: false,
            date: FIXED_ENTRY_DATE,
            unixPermissions: REGULAR_FILE_TYPE | file.mode,
        });
    }
    return zip.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
        compressionOptions: { level: 9 },
        platform: 'UNIX',
        streamFiles: false,
    });
}
/**
 * Reads a share archive into regular file entries. Symlinks and special entries are
 * rejected; declared sizes are bounded before inflation and re-checked afterwards.
 * Path validation and the content digest are left to the package contract.
 */
export async function readShareArchive(archive, limits) {
    let zip;
    try {
        zip = await JSZip.loadAsync(archive, { checkCRC32: true });
    }
    catch (error) {
        throw invalid('archive is not a valid ZIP', error);
    }
    const entries = Object.values(zip.files);
    if (entries.length > limits.maxEntries)
        throw invalid('archive has too many entries');
    const declared = { total: 0 };
    const pending = entries.flatMap((item) => admitEntry(item, declared, limits));
    const files = [];
    let total = 0;
    for (const { item, mode } of pending) {
        let content;
        try {
            content = await item.async('nodebuffer');
        }
        catch (error) {
            throw invalid(`${item.name} could not be extracted`, error);
        }
        total += content.length;
        if (content.length > limits.maxFileBytes || total > limits.maxTotalBytes) {
            throw invalid('archive exceeds the size limit');
        }
        files.push({ path: item.name, content, mode });
    }
    return files;
}
/** Regular files are admitted against declared sizes; directories are implied by paths. */
function admitEntry(item, declared, limits) {
    if (item.unsafeOriginalName !== undefined && item.unsafeOriginalName !== item.name) {
        throw invalid('archive contains an unsafe path');
    }
    const permissions = typeof item.unixPermissions === 'number' ? item.unixPermissions : 0;
    if (isDirectoryEntry(item, permissions))
        return [];
    assertRegularFileEntry(item, permissions);
    const size = declaredUncompressedSize(item);
    if (size > limits.maxFileBytes)
        throw invalid(`${item.name} exceeds the file limit`);
    declared.total += size;
    if (declared.total > limits.maxTotalBytes)
        throw invalid('archive exceeds the size limit');
    return [{ item, mode: normalizedShareMode(permissions) }];
}
function isDirectoryEntry(item, permissions) {
    return item.dir || (permissions & FILE_TYPE_MASK) === DIRECTORY_TYPE;
}
function assertRegularFileEntry(item, permissions) {
    const type = permissions & FILE_TYPE_MASK;
    if (type === SYMLINK_TYPE)
        throw invalid(`${item.name} is a symlink`);
    if (type !== 0 && type !== REGULAR_FILE_TYPE)
        throw invalid(`${item.name} is not a file`);
}
function declaredUncompressedSize(entry) {
    const value = entry._data
        ?.uncompressedSize;
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
function invalid(detail, cause) {
    return new WorkShareError('WORK_SHARE_PACKAGE_INVALID', `Shared package is invalid: ${detail}`, cause === undefined ? undefined : { cause });
}
//# sourceMappingURL=archive.js.map