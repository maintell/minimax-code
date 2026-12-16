export class BunnyFirstStepError extends Error {
    status;
    code;
    constructor(message, status, code) {
        super(message);
        this.status = status;
        this.code = code;
        this.name = 'BunnyFirstStepError';
    }
}
//# sourceMappingURL=contracts.js.map