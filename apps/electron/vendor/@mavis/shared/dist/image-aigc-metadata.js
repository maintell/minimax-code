/** AIGC container decoding shared by feedback and the streaming media fingerprinter.
 * Label provenance checks and generation-ID normalization belong to each consumer.
 */
export const MAX_AIGC_LABEL_BYTES = 64 * 1024;
const USER_COMMENT = 0x9286;
const EXIF_IFD_POINTER = 0x8769;
const ASCII_PREFIX = new Uint8Array([65, 83, 67, 73, 73, 0, 0, 0]);
const EXIF_PREFIX = new Uint8Array([69, 120, 105, 102, 0, 0]);
const startsWith = (bytes, prefix) => prefix.every((byte, index) => bytes[index] === byte);
/** Let callers retain their existing malformed-JSON handling. */
export function parseAigcJson(text) {
    return JSON.parse(text.replace(/\0+$/u, '')).AIGC;
}
function tiffReader(segment, requireHeader) {
    const header = startsWith(segment, EXIF_PREFIX);
    if (requireHeader && !header)
        return undefined;
    const bytes = header ? segment.subarray(6) : segment;
    const little = bytes[0] === 73 && bytes[1] === 73;
    if (!little && !(bytes[0] === 77 && bytes[1] === 77))
        return undefined;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const read = (offset, size) => {
        if (offset === undefined || offset < 0 || offset + size > bytes.length)
            return undefined;
        return size === 2 ? view.getUint16(offset, little) : view.getUint32(offset, little);
    };
    const required = (offset, size) => {
        const value = read(offset, size);
        if (value === undefined)
            throw new Error('Truncated EXIF');
        return value;
    };
    const comment = (start, length) => {
        if (start < 0 || start + length > bytes.length)
            throw new Error('Truncated EXIF');
        return bytes.subarray(start, start + length);
    };
    const findEntry = (offset, tag) => {
        const count = read(offset, 2);
        if (offset === undefined || count === undefined)
            return undefined;
        for (let index = 0; index < count; index += 1) {
            const entry = offset + 2 + index * 12;
            const entryTag = read(entry, 2);
            if (entryTag === undefined)
                return undefined;
            if (entryTag === tag)
                return entry;
        }
        return undefined;
    };
    return { bytes, read, required, comment, findEntry };
}
function asciiComment(bytes) {
    return startsWith(bytes, ASCII_PREFIX) ? bytes.subarray(ASCII_PREFIX.length) : undefined;
}
/**
 * Streaming provenance keeps the historical first-comment policy: IFD0 wins,
 * an Exif prefix is required, and TIFF magic/type fields are not newly validated.
 * Unlike feedback's all-comment scan below, it must not change identity matching.
 */
export function readFirstExifUserComment(segment) {
    const tiff = tiffReader(segment, true);
    if (!tiff)
        return undefined;
    const ifd0 = tiff.read(4, 4);
    const pointer = tiff.findEntry(ifd0, EXIF_IFD_POINTER);
    const exifIfd = pointer === undefined ? undefined : tiff.read(pointer + 8, 4);
    const entry = tiff.findEntry(ifd0, USER_COMMENT) ?? tiff.findEntry(exifIfd, USER_COMMENT);
    const length = entry === undefined ? undefined : tiff.read(entry + 4, 4);
    if (entry === undefined || length === undefined)
        return undefined;
    const start = length > 4 ? tiff.read(entry + 8, 4) : entry + 8;
    if (start === undefined || start + length > tiff.bytes.length)
        return undefined;
    return asciiComment(tiff.comment(start, length));
}
/** Feedback retains all bounded comments so its consumer can reject conflicting IDs. */
function visitExifUserComments(segment, visit) {
    const tiff = tiffReader(segment, false);
    if (!tiff || tiff.required(2, 2) !== 42)
        return;
    const readIfd = (offset, nested) => {
        const count = tiff.required(offset, 2);
        if (count > 1024)
            return;
        tiff.comment(offset + 2, count * 12);
        for (let index = 0; index < count; index++) {
            const entry = offset + 2 + index * 12;
            const tag = tiff.required(entry, 2);
            if (tag === EXIF_IFD_POINTER &&
                !nested &&
                tiff.required(entry + 2, 2) === 4 &&
                tiff.required(entry + 4, 4) === 1) {
                readIfd(tiff.required(entry + 8, 4), true);
            }
            else if (tag === USER_COMMENT && tiff.required(entry + 2, 2) === 7) {
                const size = tiff.required(entry + 4, 4);
                if (size < 8 || size > MAX_AIGC_LABEL_BYTES)
                    continue;
                const comment = asciiComment(tiff.comment(tiff.required(entry + 8, 4), size));
                if (comment)
                    visit(comment);
            }
        }
    };
    readIfd(tiff.required(4, 4), false);
}
/** Full-buffer PNG/JPEG/WebP scan; malformed containers invalidate the whole scan. */
export function visitImageAigcLabels(bytes, visit) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const decoder = new TextDecoder();
    const text = (start, end) => decoder.decode(bytes.subarray(start, end));
    const readJson = (start, end) => {
        if (end - start > MAX_AIGC_LABEL_BYTES)
            return;
        visit(parseAigcJson(text(start, end)));
    };
    const exif = (start, end) => {
        visitExifUserComments(bytes.subarray(start, end), (comment) => {
            visit(parseAigcJson(decoder.decode(comment)));
        });
    };
    try {
        if (bytes.length >= 8 &&
            text(1, 4) === 'PNG' &&
            bytes[0] === 137 &&
            view.getUint32(4) === 0x0d0a1a0a) {
            for (let offset = 8; offset + 12 <= bytes.length;) {
                const size = view.getUint32(offset);
                const end = offset + 8 + size;
                if (end + 4 > bytes.length)
                    return false;
                if (text(offset + 4, offset + 8) === 'tEXt' && text(offset + 8, offset + 13) === 'AIGC\0') {
                    readJson(offset + 13, end);
                }
                offset = end + 4;
            }
        }
        else if (bytes[0] === 255 && bytes[1] === 216) {
            for (let offset = 2; offset + 4 <= bytes.length;) {
                if (bytes[offset] !== 255)
                    return false;
                const tag = bytes[offset + 1];
                if (tag === 0xda || tag === 0xd9)
                    break;
                const size = view.getUint16(offset + 2);
                if (size < 2 || offset + size + 2 > bytes.length)
                    return false;
                if (tag === 0xe1)
                    exif(offset + 4, offset + size + 2);
                offset += size + 2;
            }
        }
        else if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') {
            for (let offset = 12; offset + 8 <= bytes.length;) {
                const size = view.getUint32(offset + 4, true);
                if (offset + 8 + size > bytes.length)
                    return false;
                if (text(offset, offset + 4) === 'EXIF')
                    exif(offset + 8, offset + 8 + size);
                offset += 8 + size + (size % 2);
            }
        }
    }
    catch {
        return false;
    }
    return true;
}
//# sourceMappingURL=image-aigc-metadata.js.map