/** Use native typed array codecs when available, including on chunked/subarray writes. */
export function encodeBase64Bytes(bytes) {
    const view = bytes;
    if (view.toBase64)
        return view.toBase64();
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += 32768)
        chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 32768)));
    return btoa(chunks.join(''));
}
/** Avoid the per-character intermediate list allocated by Uint8Array.from(string). */
export function decodeBase64Bytes(content) {
    const codec = Uint8Array;
    if (codec.fromBase64) {
        try {
            return codec.fromBase64(content);
        }
        catch (error) {
            // Keep atob's InvalidCharacterError contract for malformed input.
            if (!(error instanceof SyntaxError))
                throw error;
        }
    }
    const binary = atob(content);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++)
        bytes[index] = binary.charCodeAt(index);
    return bytes;
}
//# sourceMappingURL=base64.js.map