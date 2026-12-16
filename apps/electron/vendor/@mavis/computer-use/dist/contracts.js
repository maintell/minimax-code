/** Relative component entry only; rejects host paths, drive letters and parent segments. */
export function sanitizeComponentDiagnosticEntry(value) {
    if (typeof value !== 'string' || !value || value.length > 256)
        return undefined;
    if (value.startsWith('/') ||
        value.includes('\\') ||
        value.includes(':') ||
        value.includes('\0') ||
        value.split('/').some((part) => !part || part === '..')) {
        return undefined;
    }
    if (value === '.' || /^[A-Za-z0-9._/ -]{1,128}$/.test(value))
        return value;
    const ext = /(\.[A-Za-z0-9]{1,16})$/.exec(value)?.[1];
    return ext ? `*${ext}` : '<redacted>';
}
export class ComputerUseError extends Error {
    code;
    completion;
    name = 'ComputerUseError';
    details;
    constructor(code, message, completion = 'not_started', details) {
        super(`${code}: ${message}`);
        this.code = code;
        this.completion = completion;
        if (details)
            this.details = Object.freeze({ ...details });
    }
    withStage(stage) {
        this.details = Object.freeze({ ...this.details, stage });
        return this;
    }
}
export function record(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value
        : undefined;
}
export function structured(value) {
    const outer = record(value);
    if (outer?.isError)
        return undefined;
    const data = outer?.structuredJson ?? outer?.structuredContent ?? outer?.rawJson;
    try {
        return typeof data === 'string' ? record(JSON.parse(data)) : record(data);
    }
    catch {
        return undefined;
    }
}
//# sourceMappingURL=contracts.js.map