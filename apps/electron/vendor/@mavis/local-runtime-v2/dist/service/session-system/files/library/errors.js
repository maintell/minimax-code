export class ArtifactCatalogError extends Error {
    status;
    code;
    constructor(message, status = 400, code) {
        super(message);
        this.status = status;
        this.code = code;
    }
}
export function codedCatalogError(message, status, code, extra = {}) {
    return Object.assign(new ArtifactCatalogError(message, status, code), extra);
}
//# sourceMappingURL=errors.js.map