import { record } from './contracts.js';
const sha256Pattern = /^[a-f0-9]{64}$/;
/**
 * Decodes a build-embedded release token: `prefix` followed by the base64url of the canonical
 * (key-sorted) JSON map from `<platform>-<arch>` to manifest SHA-256. Throws a plain Error on any
 * malformed, non-canonical or out-of-pattern token; each sealed component maps that failure and
 * decides itself whether an empty map or a missing target is acceptable.
 */
export function decodeReleaseDigests(token, prefix, targetPattern, maxEncodedLength) {
    if (!token.startsWith(prefix))
        throw new Error('Unexpected release token prefix.');
    const encoded = token.slice(prefix.length);
    if (!/^[A-Za-z0-9_-]+$/.test(encoded) || encoded.length > maxEncodedLength)
        throw new Error('Malformed release token.');
    const bytes = Buffer.from(encoded, 'base64url');
    if (bytes.toString('base64url') !== encoded)
        throw new Error('Malformed release token.');
    const json = bytes.toString('utf8');
    const digests = record(JSON.parse(json));
    if (!digests ||
        Object.entries(digests).some(([key, value]) => !targetPattern.test(key) || typeof value !== 'string' || !sha256Pattern.test(value)))
        throw new Error('Invalid release token digests.');
    const canonical = Object.fromEntries(Object.keys(digests)
        .sort()
        .map((key) => [key, digests[key]]));
    if (JSON.stringify(canonical) !== json)
        throw new Error('Non-canonical release token.');
    return digests;
}
//# sourceMappingURL=release-token.js.map