/** A request the read-state owner refuses; `status` is the HTTP status it answers with. */
export class BunnyReadStateError extends Error {
    status;
    code;
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
        this.name = 'BunnyReadStateError';
    }
}
const ID_LIMIT = 512;
/** Desktop compacts its read history to about 2000 replies; this leaves wide headroom. */
const STATE_LIMIT = 4 * 1024 * 1024;
export function requiredId(value, field) {
    if (typeof value !== 'string' || !value.trim() || value.length > ID_LIMIT)
        throw invalid(`${field} is required`);
    return value;
}
/** Desktop's read structure is opaque here; it only has to be a bounded JSON object. */
export function requiredState(value) {
    if (typeof value !== 'string' || value.length > STATE_LIMIT)
        throw invalid('state_json must be a JSON object');
    let parsed;
    try {
        parsed = JSON.parse(value);
    }
    catch {
        throw invalid('state_json must be a JSON object');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw invalid('state_json must be a JSON object');
    return value;
}
export function invalid(message) {
    return new BunnyReadStateError(400, 'INVALID_ARGUMENTS', message);
}
//# sourceMappingURL=read-state-values.js.map