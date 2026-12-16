/**
 * Reads the major brand and all compatible brands from a leading ISO-BMFF
 * `ftyp` box, or returns `undefined` when `bytes` does not start with a
 * structurally valid FileTypeBox.
 */
export function readIsoBmffBrands(bytes) {
    if (bytes.byteLength < 16)
        return undefined;
    if (bytes[4] !== 0x66 || bytes[5] !== 0x74 || bytes[6] !== 0x79 || bytes[7] !== 0x70) {
        return undefined;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const boxSize = view.getUint32(0, false);
    if (boxSize < 16 || boxSize > bytes.byteLength || (boxSize - 16) % 4 !== 0) {
        return undefined;
    }
    const brands = [asciiFourCc(bytes, 8)];
    for (let offset = 16; offset < boxSize; offset += 4) {
        brands.push(asciiFourCc(bytes, offset));
    }
    return brands;
}
function asciiFourCc(bytes, offset) {
    return Buffer.from(bytes.subarray(offset, offset + 4)).toString('latin1');
}
//# sourceMappingURL=iso-bmff.js.map