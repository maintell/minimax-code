/** Developer Tools 影子 Bunny: see artifacts/bunny-shadow/CONTRACT.md §9. */
export class BunnyShadowError extends Error {
    status;
    constructor(message, status) {
        super(message);
        this.status = status;
        this.name = 'BunnyShadowError';
    }
}
//# sourceMappingURL=contracts.js.map