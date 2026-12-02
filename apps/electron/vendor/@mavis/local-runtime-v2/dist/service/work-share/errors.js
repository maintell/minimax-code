export class WorkShareError extends Error {
    code;
    constructor(code, message, options) {
        super(message, options);
        this.code = code;
        this.name = 'WorkShareError';
    }
}
//# sourceMappingURL=errors.js.map