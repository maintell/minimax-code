/** Avoid the per-character intermediate list allocated by Uint8Array.from(string). */
export function decodeBase64Bytes(content) {
    const binary = atob(content);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++)
        bytes[index] = binary.charCodeAt(index);
    return bytes;
}
//# sourceMappingURL=base64.js.map