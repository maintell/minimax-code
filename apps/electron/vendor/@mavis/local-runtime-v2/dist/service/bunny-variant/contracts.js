export class BunnyVariantError extends Error {
    status;
    requestStatus;
    constructor(message, status, 
    /** Set when the request body of the call cannot be read back. */
    requestStatus) {
        super(message);
        this.status = status;
        this.requestStatus = requestStatus;
        this.name = 'BunnyVariantError';
    }
}
//# sourceMappingURL=contracts.js.map