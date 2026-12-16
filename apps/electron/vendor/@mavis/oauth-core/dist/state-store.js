import { dirname } from 'node:path';
import { readFile } from 'node:fs/promises';
import { prepareAuthDirectory } from './fs/owned-directory.js';
import { atomicWritePrivateFile } from './fs/atomic-write.js';
import { toPosixPermissionError } from './fs/permission-error.js';
export const AUTH_STATE_SCHEMA_VERSION = 2;
export const AUTH_STATE_MIN_SUPPORTED_SCHEMA_VERSION = 1;
const SENSITIVE_KEY_PATTERN = /access[_-]?token|refresh[_-]?token|device[_-]?code|code[_-]?verifier/iu;
function assertNoSensitiveKeys(value) {
    if (typeof value !== 'object' || value === null)
        return;
    for (const [key, child] of Object.entries(value)) {
        if (SENSITIVE_KEY_PATTERN.test(key)) {
            throw new TypeError('Sensitive OAuth fields cannot be persisted in auth-state.json.');
        }
        assertNoSensitiveKeys(child);
    }
}
function parseState(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new TypeError('Invalid OAuth state.');
    }
    const state = value;
    const valid = typeof state.schemaVersion === 'number' &&
        Number.isInteger(state.schemaVersion) &&
        state.schemaVersion >= AUTH_STATE_MIN_SUPPORTED_SCHEMA_VERSION &&
        state.schemaVersion <= AUTH_STATE_SCHEMA_VERSION &&
        [
            'anonymous',
            'authorizing',
            'authenticated',
            'refreshing',
            'scope_upgrade_required',
            'logging_out',
            'logout_pending',
            'expired',
            'error',
        ].includes(state.status) &&
        ((state.schemaVersion === 1 &&
            (state.storeKind === 'os-keyring' || state.storeKind === 'file')) ||
            (state.schemaVersion === AUTH_STATE_SCHEMA_VERSION && state.storeKind === 'file')) &&
        state.clientId === 'mcode-public' &&
        Array.isArray(state.scopes) &&
        state.scopes.every((scope) => typeof scope === 'string') &&
        state.audience === 'agent-backend' &&
        isOptionalAuthScope(state.buildEnv, state.region) &&
        (state.expiresAtMs === undefined ||
            (typeof state.expiresAtMs === 'number' && Number.isFinite(state.expiresAtMs))) &&
        Number.isSafeInteger(state.generation) &&
        state.generation >= 0 &&
        (state.rotationConflictGeneration === undefined ||
            (Number.isSafeInteger(state.rotationConflictGeneration) &&
                state.rotationConflictGeneration >= 0)) &&
        (state.authorization === undefined || isAuthorizationLease(state.authorization)) &&
        (state.refresh === undefined || isRefreshTransaction(state.refresh));
    if (!valid)
        throw new TypeError('Invalid OAuth state.');
    assertNoSensitiveKeys(state);
    return state;
}
function isOptionalAuthScope(buildEnv, region) {
    if (buildEnv === undefined && region === undefined)
        return true;
    return ((buildEnv === 'dev' || buildEnv === 'test' || buildEnv === 'staging' || buildEnv === 'prod') &&
        (region === 'cn' || region === 'en'));
}
function isRefreshOwner(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return false;
    const owner = value;
    return (Number.isSafeInteger(owner.pid) &&
        owner.pid > 0 &&
        Number.isSafeInteger(owner.startedAtMs) &&
        owner.startedAtMs > 0);
}
function isRefreshTransaction(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return false;
    const transaction = value;
    if (typeof transaction.id !== 'string' || !transaction.id.length)
        return false;
    return transaction.owner === undefined || isRefreshOwner(transaction.owner);
}
function isAuthorizationLease(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return false;
    const lease = value;
    return (typeof lease.leaseId === 'string' &&
        lease.leaseId.length > 0 &&
        typeof lease.leaseExpiresAtMs === 'number' &&
        Number.isFinite(lease.leaseExpiresAtMs) &&
        (lease.owner === undefined || isRefreshOwner(lease.owner)) &&
        isOptionalString(lease.userCode) &&
        isOptionalString(lease.verificationUri) &&
        isOptionalString(lease.verificationUriComplete));
}
function isOptionalString(value) {
    return value === undefined || typeof value === 'string';
}
export class AuthStateStore {
    path;
    root;
    constructor(path, root) {
        this.path = path;
        this.root = root;
    }
    async read() {
        let raw;
        try {
            if (this.root && !(await prepareAuthDirectory(dirname(this.path), { root: this.root })))
                return null;
            raw = await readFile(this.path, 'utf8');
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return null;
            // auth-state.json is read before auth.json, so a file left unreadable (for
            // example by `sudo mcode`) must offer the same local reset.
            throw toPosixPermissionError(error);
        }
        try {
            return parseState(JSON.parse(raw));
        }
        catch (error) {
            if (error instanceof TypeError)
                throw error;
            throw new TypeError('Invalid OAuth state.');
        }
    }
    async write(state) {
        const validated = parseState(state);
        await atomicWritePrivateFile(this.path, `${JSON.stringify(validated, null, 2)}\n`, this.root);
    }
}
//# sourceMappingURL=state-store.js.map