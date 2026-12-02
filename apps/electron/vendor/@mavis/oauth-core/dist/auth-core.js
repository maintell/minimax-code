import { randomUUID } from 'node:crypto';
import { watchFile, unwatchFile } from 'node:fs';
import { lstat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { MCODE_OAUTH_AUDIENCE, MCODE_OAUTH_CLIENT_ID, MCODE_OAUTH_SCOPES, } from './contracts.js';
import { CrossProcessAuthLock } from './cross-process-lock.js';
import { requiresLocalCredentialReset, } from './credential-store/types.js';
import { FileStore } from './credential-store/file-store.js';
import { AuthCredentialSaveError, persistAuth, reportAuthDiagnostic, } from './diagnostics.js';
import { prepareAuthDirectory } from './fs/owned-directory.js';
import { toPosixPermissionError } from './fs/permission-error.js';
import { AuthRefreshTrace, runWithAuthRefreshTrace, } from './refresh-diagnostics.js';
import { currentRefreshOwner, isRefreshOwnerAlive } from './refresh-owner.js';
import { OAuthProtocolError, } from './oauth-client.js';
import { AUTH_STATE_SCHEMA_VERSION, AuthStateStore, } from './state-store.js';
const DEFAULT_AUTHORIZATION_LEASE_MS = 10 * 60 * 1_000;
const DEFAULT_STATE_POLL_INTERVAL_MS = 250;
// Refreshes are serialized by auth.lock; the cap only bounds diagnostic memory.
const MAX_ACTIVE_REFRESH_TRACES = 8;
/** Storage/recovery failure, never evidence that Account rejected the login. */
export class AuthRefreshCommitPendingError extends Error {
    code = 'AUTH_REFRESH_COMMIT_PENDING';
    constructor() {
        super('OAuth refresh recovery is pending. Retry, or explicitly sign in again if recovery is unavailable.');
        this.name = 'AuthRefreshCommitPendingError';
    }
}
export class AuthRequiredError extends Error {
    code = 'AUTH_REQUIRED';
    constructor(options) {
        super('MCode authentication is required.', options);
        this.name = 'AuthRequiredError';
    }
}
export class AuthLoginCancelledError extends Error {
    code = 'AUTH_LOGIN_CANCELLED';
    constructor() {
        super('MCode OAuth device authorization was cancelled.');
        this.name = 'AuthLoginCancelledError';
    }
}
/** Rejects only the stale request; the current shared account remains signed in. */
export class AuthSessionChangedError extends Error {
    code = 'AUTH_SESSION_CHANGED';
    constructor() {
        super('The login changed while this request was in progress.');
        this.name = 'AuthSessionChangedError';
    }
}
export function assertSameLoginEpoch(expected, current) {
    if (!expected || expected !== current)
        throw new AuthSessionChangedError();
}
export class AuthScopeUpgradeRequiredError extends Error {
    missingScopes;
    code = 'AUTH_SCOPE_UPGRADE_REQUIRED';
    constructor(missingScopes) {
        super('The current MCode authorization does not include the required scope.');
        this.missingScopes = missingScopes;
        this.name = 'AuthScopeUpgradeRequiredError';
    }
}
export class AuthResourceContractMismatchError extends Error {
    code = 'AUTH_RESOURCE_CONTRACT_MISMATCH';
    constructor() {
        super('The stored credential does not match the MCode resource contract.');
        this.name = 'AuthResourceContractMismatchError';
    }
}
export function requiresInteractiveLogin(error) {
    return (error instanceof AuthRequiredError ||
        error instanceof AuthScopeUpgradeRequiredError ||
        error instanceof AuthResourceContractMismatchError);
}
export class AuthDomainConflictError extends Error {
    active;
    requested;
    code = 'AUTH_DOMAIN_CONFLICT';
    constructor(active, requested) {
        super(`MCode is signed in to ${active.buildEnv}/${active.region}; sign out before using ${requested.buildEnv}/${requested.region}.`);
        this.active = active;
        this.requested = requested;
        this.name = 'AuthDomainConflictError';
    }
}
export class MCodeOAuthCore {
    options;
    stateStore;
    lock;
    now;
    sleep;
    authorizationLeaseMs;
    statePollIntervalMs;
    createLeaseId;
    loginPromise;
    loginAbortController;
    initializePromise;
    refreshStore;
    pendingRefresh;
    pendingRefreshRollback;
    pendingRefreshInvalidation;
    refreshTraces = new Map();
    /** Tee existing diagnostics into the matching refresh trace, then forward unchanged. */
    diagnosticObserver = (event) => {
        try {
            this.refreshTraces.get(event.correlationId)?.observeDiagnostic(event);
        }
        catch {
            /* Diagnostics must never affect the refresh. */
        }
        try {
            this.options.onDiagnostic?.(event);
        }
        catch {
            /* Logging must not change credential commits. */
        }
    };
    constructor(options) {
        this.options = options;
        this.stateStore = new AuthStateStore(options.namespace.statePath, options.namespace.authHome);
        this.lock = new CrossProcessAuthLock(options.namespace.lockPath, {
            root: options.namespace.authHome,
        });
        // Keep the existing auth.json privacy/exclusion contract for this journal.
        this.refreshStore = new FileStore({
            authHome: join(options.namespace.namespaceHome, 'refresh'),
            root: options.namespace.authHome,
        });
        this.now = options.now ?? Date.now;
        this.sleep =
            options.sleep ?? ((durationMs) => new Promise((resolve) => setTimeout(resolve, durationMs)));
        this.authorizationLeaseMs = options.authorizationLeaseMs ?? DEFAULT_AUTHORIZATION_LEASE_MS;
        this.statePollIntervalMs = options.statePollIntervalMs ?? DEFAULT_STATE_POLL_INTERVAL_MS;
        this.createLeaseId = options.createLeaseId ?? randomUUID;
    }
    async getStatus() {
        await this.initialize();
        const state = await this.stateStore.read();
        if (!state)
            return { status: 'anonymous', generation: 0, scopes: [] };
        if (state.status === 'authorizing' ||
            state.status === 'refreshing' ||
            this.matchesPendingInvalidation(state)) {
            const recovered = await this.recoverInterruptedCredentialCommit(state);
            return toStatusSnapshot(recovered);
        }
        if (state.status === 'authenticated' || state.status === 'expired') {
            const credential = await this.options.credentialStore.get(this.options.namespace.credentialKey);
            if (!credential || credential.generation !== state.generation) {
                return toStatusSnapshot({ ...state, status: 'error' });
            }
            try {
                assertCredentialContract(credential, [...MCODE_OAUTH_SCOPES]);
            }
            catch (error) {
                if (error instanceof AuthScopeUpgradeRequiredError) {
                    return toStatusSnapshot({
                        ...authenticatedState(credential, this.options.credentialStore.kind, this.options.namespace),
                        status: 'scope_upgrade_required',
                    });
                }
                if (error instanceof AuthResourceContractMismatchError) {
                    return toStatusSnapshot({ ...state, status: 'error' });
                }
                throw error;
            }
            const current = authenticatedState(credential, this.options.credentialStore.kind, this.options.namespace);
            if (state.status === 'expired' || credential.expiresAtMs <= this.now()) {
                return toStatusSnapshot({ ...current, status: 'expired' });
            }
            return toStatusSnapshot(current);
        }
        return toStatusSnapshot(state);
    }
    login(options = {}) {
        if (!this.loginPromise) {
            const controller = new AbortController();
            const promise = this.initialize()
                .then(() => this.runLogin(options, controller.signal))
                .finally(() => {
                if (this.loginPromise !== promise)
                    return;
                this.loginPromise = undefined;
                this.loginAbortController = undefined;
            });
            this.loginAbortController = controller;
            this.loginPromise = promise;
        }
        return this.loginPromise;
    }
    async cancelLogin() {
        const controller = this.loginAbortController;
        const promise = this.loginPromise;
        if (!controller || !promise)
            return;
        controller.abort();
        try {
            await promise;
        }
        catch (error) {
            if (!(error instanceof AuthLoginCancelledError))
                throw error;
        }
    }
    async getAccessToken(options) {
        await this.initialize();
        validateRequestedScopes(options.requiredScopes);
        try {
            const initial = await this.readUsableCredential(options.requiredScopes);
            if (this.satisfiesMinValidity(initial, options.minValidityMs)) {
                return toAccessTokenLease(initial.credential);
            }
        }
        catch (error) {
            if (!(error instanceof AuthRequiredError) &&
                !(error instanceof AuthRefreshCommitPendingError))
                throw error;
            // A concurrent writer may have committed credentials before their state.
            // Recheck under the domain lock before reporting authentication as missing.
        }
        return this.lock.withLock(async () => {
            const current = await this.readUsableCredential(options.requiredScopes, true);
            if (this.satisfiesMinValidity(current, options.minValidityMs)) {
                return toAccessTokenLease(current.credential);
            }
            return this.refreshCredential(current);
        });
    }
    /**
     * Only committed authenticated leases can be reused. A refresh in progress
     * must finish under the shared lock; an expired lease must refresh successfully.
     */
    satisfiesMinValidity(current, minValidityMs) {
        if (current.state.status !== 'authenticated')
            return false;
        const remainingMs = current.credential.expiresAtMs - this.now();
        return remainingMs > 0 && remainingMs >= minValidityMs;
    }
    async handleUnauthorized(context) {
        await this.initialize();
        try {
            return await this.lock.withLock(async () => {
                const current = await this.readUsableCredential([...MCODE_OAUTH_SCOPES], true);
                if (context.loginEpoch !== undefined) {
                    assertSameLoginEpoch(context.loginEpoch, current.credential.loginEpoch);
                }
                else if (current.credential.generation > context.generation) {
                    // Older callers cannot prove that a newer generation belongs to their login.
                    throw new AuthSessionChangedError();
                }
                if (current.credential.generation > context.generation)
                    return 'retry';
                if (current.credential.generation < context.generation)
                    return 'logout';
                await this.refreshCredential(current, { rejected: true });
                return 'retry';
            });
        }
        catch (error) {
            if (requiresInteractiveLogin(error))
                return 'logout';
            throw error;
        }
    }
    async logout(options) {
        try {
            return await this.logoutStoredCredential(options);
        }
        catch (error) {
            // An unreadable or corrupt auth.json must not block signing out.
            if (!requiresLocalCredentialReset(error))
                throw error;
            return this.resetStoredCredentials({ revoke: options.revoke, requireJournalRemoved: false });
        }
    }
    /**
     * Local recovery for a credential file that cannot be read, repaired or parsed.
     * Removes the stored records without reading them and commits anonymous. The
     * server grant is not revoked because its refresh token is not readable. Rejects
     * when the refresh journal cannot be removed either: a broken one would fail the
     * next refresh and bring the user back here after signing in.
     */
    async resetLocalCredentials() {
        return this.resetStoredCredentials({ revoke: false, requireJournalRemoved: true });
    }
    /**
     * Runs the logout steps (pick the credential, bound the generation, commit
     * anonymous) but tolerates every read failure, so a broken store cannot block
     * signing out. A logout that falls back here still revokes a refresh token it
     * can read, best effort. The explicit reset leaves auth.json unread.
     */
    async resetStoredCredentials(options) {
        const result = await this.lock.withLock(async () => {
            const state = await this.stateStore.read().catch(() => undefined);
            const credential = options.revoke
                ? await this.readLogoutCredential(state, { bestEffort: true })
                : undefined;
            if (credential) {
                await this.options.oauthClient.revokeToken(credential.refreshToken).catch(() => undefined);
            }
            // Each cleanup can be retried, including after a partially completed reset.
            await this.options.credentialStore.clear();
            if (options.requireJournalRemoved)
                await this.removeRefreshJournal();
            return this.commitAnonymous(this.publishedGeneration(state, credential) + 1);
        });
        // Run the store health check again on the next request.
        this.initializePromise = undefined;
        return result;
    }
    async logoutStoredCredential(options) {
        await this.initialize();
        return this.lock.withLock(async () => {
            const state = await this.stateStore.read();
            const credential = await this.readLogoutCredential(state, { bestEffort: false });
            const currentGeneration = this.publishedGeneration(state, credential);
            if (!credential && (!state || state.status === 'anonymous')) {
                return { status: 'anonymous', generation: currentGeneration };
            }
            const logoutGeneration = currentGeneration + 1;
            await this.stateStore.write({
                ...baseState({
                    status: 'logging_out',
                    generation: logoutGeneration,
                    storeKind: this.options.credentialStore.kind,
                }, this.options.namespace),
                ...(state?.refresh ? { refresh: state.refresh } : {}),
            });
            if (options.revoke && credential) {
                try {
                    await this.options.oauthClient.revokeToken(credential.refreshToken);
                }
                catch {
                    await this.stateStore.write({
                        ...baseState({
                            status: 'logout_pending',
                            generation: logoutGeneration,
                            storeKind: this.options.credentialStore.kind,
                        }, this.options.namespace),
                        ...(state?.refresh ? { refresh: state.refresh } : {}),
                    });
                    return { status: 'logout_pending', generation: logoutGeneration };
                }
            }
            await this.options.credentialStore.delete(this.options.namespace.credentialKey);
            return this.commitAnonymous(logoutGeneration);
        });
    }
    async readLogoutCredential(state, options) {
        let unreadable = false;
        const read = (load) => options.bestEffort
            ? load.catch(() => {
                unreadable = true;
                return null;
            })
            : load;
        const committed = await read(this.options.credentialStore.get(this.options.namespace.credentialKey));
        const pending = state ? await read(this.readPendingRefresh(state)) : null;
        return pending ?? committed ?? (unreadable ? undefined : null);
    }
    /**
     * Highest generation the stored session may have handed out. Leaving the
     * session commits a larger one because callers holding an older lease compare
     * generations (handleUnauthorized, the mcode-tools lease broker). undefined
     * marks a record that was not read or could not be read. auth-state.json
     * bounds the value; without a state file a read auth.json does. Otherwise the
     * clock is the floor so the next login still outranks every earlier generation.
     */
    publishedGeneration(state, credential) {
        const bounded = state !== undefined && (state !== null || credential !== undefined);
        return Math.max(bounded ? 0 : this.now(), state?.generation ?? 0, credential?.generation ?? 0);
    }
    /** Caller holds auth.lock and has already removed the stored credential. */
    async commitAnonymous(generation) {
        await this.stateStore.write(baseState({ status: 'anonymous', generation, storeKind: this.options.credentialStore.kind }, this.options.namespace));
        await this.clearPendingRefresh();
        return { status: 'anonymous', generation };
    }
    watch(listener) {
        let sequence = 0;
        let deliveredSequence = 0;
        let stopped = false;
        const onChange = () => {
            const observation = ++sequence;
            void this.getStatus()
                .then((status) => {
                if (stopped || observation < deliveredSequence)
                    return;
                deliveredSequence = observation;
                listener(status);
            })
                .catch(() => undefined);
        };
        watchFile(this.options.namespace.statePath, { interval: this.statePollIntervalMs }, onChange);
        return () => {
            stopped = true;
            unwatchFile(this.options.namespace.statePath, onChange);
        };
    }
    initialize() {
        this.initializePromise ??= (async () => {
            await this.options.initialize?.();
            await this.options.credentialStore.healthCheck();
        })().catch((error) => {
            this.initializePromise = undefined;
            throw error;
        });
        return this.initializePromise;
    }
    async runLogin(options, signal) {
        while (true) {
            assertLoginNotCancelled(signal);
            const leaseId = this.createLeaseId();
            const decision = await this.lock.withLock(async () => {
                let state = await this.stateStore.read();
                assertLoginStateDomain(state, this.options.namespace);
                if (state?.status === 'refreshing' && state.refresh) {
                    try {
                        state = await this.resumeRefreshCommit(state);
                    }
                    catch (error) {
                        // Explicit login can replace a lost grant or failed invalidation.
                        // New-login writes still have to succeed; never replay the old RT.
                        if (!(error instanceof AuthRefreshCommitPendingError) &&
                            !(error instanceof AuthRequiredError))
                            throw error;
                    }
                }
                const credential = await this.options.credentialStore.get(this.options.namespace.credentialKey);
                if (state &&
                    credential &&
                    state.generation === credential.generation &&
                    (state.status === 'authenticated' ||
                        state.status === 'expired' ||
                        state.status === 'refreshing')) {
                    try {
                        assertCredentialContract(credential, [...MCODE_OAUTH_SCOPES]);
                        if (state.status === 'authenticated' && credential.expiresAtMs > this.now()) {
                            return { kind: 'authenticated', generation: credential.generation };
                        }
                        return { kind: 'refresh', generation: credential.generation };
                    }
                    catch (error) {
                        if (!(error instanceof AuthScopeUpgradeRequiredError) &&
                            !(error instanceof AuthResourceContractMismatchError)) {
                            throw error;
                        }
                    }
                }
                if (state?.status === 'authorizing' &&
                    state.authorization &&
                    state.authorization.leaseExpiresAtMs > this.now()) {
                    return { kind: 'wait', leaseExpiresAtMs: state.authorization.leaseExpiresAtMs };
                }
                const generation = Math.max(state?.generation ?? 0, credential?.generation ?? 0);
                await this.stateStore.write({
                    ...baseState({
                        status: 'authorizing',
                        generation,
                        storeKind: this.options.credentialStore.kind,
                    }, this.options.namespace),
                    authorization: {
                        leaseId,
                        leaseExpiresAtMs: this.now() + this.authorizationLeaseMs,
                    },
                });
                await this.clearPendingRefresh();
                return { kind: 'owner' };
            });
            if (decision.kind === 'authenticated') {
                return { status: 'authenticated', generation: decision.generation };
            }
            if (decision.kind === 'refresh') {
                try {
                    await this.lock.withLock(async () => {
                        const current = await this.readUsableCredential([...MCODE_OAUTH_SCOPES], true);
                        if (current.credential.generation > decision.generation &&
                            this.satisfiesMinValidity(current, 1))
                            return;
                        await this.refreshCredential(current);
                    });
                }
                catch (error) {
                    // The credential changed or vanished concurrently; re-evaluate.
                    if (requiresInteractiveLogin(error))
                        continue;
                    throw error;
                }
                const state = await this.stateStore.read();
                if (state?.status === 'authenticated') {
                    return { status: 'authenticated', generation: state.generation };
                }
                continue;
            }
            if (decision.kind === 'wait') {
                const result = await this.waitForAuthorization(decision.leaseExpiresAtMs, options.onDeviceAuthorization, signal);
                if (result)
                    return result;
                continue;
            }
            try {
                const authorization = await this.options.oauthClient.startDeviceAuthorization({ signal });
                await this.publishAuthorizationProgress(leaseId, authorization);
                options.onDeviceAuthorization?.(toAuthorizationPrompt(authorization));
                const grant = await this.options.oauthClient.pollDeviceToken(authorization, { signal });
                return await this.commitLogin(leaseId, grant, signal);
            }
            catch (error) {
                const cancelled = signal.aborted;
                await this.releaseAuthorizationLease(leaseId, cancelled ? 'anonymous' : 'error');
                if (cancelled)
                    throw new AuthLoginCancelledError();
                throw error;
            }
        }
    }
    async commitLogin(leaseId, grant, signal) {
        return this.lock.withLock(async () => {
            assertLoginNotCancelled(signal);
            const state = await this.stateStore.read();
            if (state?.status !== 'authorizing' || state.authorization?.leaseId !== leaseId) {
                throw new AuthRequiredError();
            }
            const credential = await this.options.credentialStore.get(this.options.namespace.credentialKey);
            assertLoginNotCancelled(signal);
            const generation = Math.max(state.generation, credential?.generation ?? 0) + 1;
            const stored = credentialFromGrant(grant, generation, this.now(), randomUUID());
            await this.options.credentialStore.put(this.options.namespace.credentialKey, stored);
            try {
                assertLoginNotCancelled(signal);
                await this.stateStore.write(authenticatedState(stored, this.options.credentialStore.kind, this.options.namespace));
                assertLoginNotCancelled(signal);
            }
            catch (error) {
                if (error instanceof AuthLoginCancelledError) {
                    // Roll back under the same lock; another client's login cannot be erased.
                    await this.stateStore.write(state);
                    if (credential) {
                        await this.options.credentialStore.put(this.options.namespace.credentialKey, credential);
                    }
                    else {
                        await this.options.credentialStore.delete(this.options.namespace.credentialKey);
                    }
                }
                throw error;
            }
            return { status: 'authenticated', generation };
        });
    }
    async waitForAuthorization(leaseExpiresAtMs, onDeviceAuthorization, signal) {
        let progressPublished = false;
        while (this.now() < leaseExpiresAtMs) {
            assertLoginNotCancelled(signal);
            const state = await this.stateStore.read();
            if (!progressPublished &&
                state?.status === 'authorizing' &&
                state.authorization?.userCode &&
                state.authorization.verificationUri) {
                onDeviceAuthorization?.({
                    userCode: state.authorization.userCode,
                    verificationUri: state.authorization.verificationUri,
                    ...(state.authorization.verificationUriComplete
                        ? { verificationUriComplete: state.authorization.verificationUriComplete }
                        : {}),
                    expiresInSec: Math.max(1, Math.ceil((state.authorization.leaseExpiresAtMs - this.now()) / 1_000)),
                });
                progressPublished = true;
            }
            if (state?.status === 'authenticated') {
                const credential = await this.options.credentialStore.get(this.options.namespace.credentialKey);
                if (credential && credential.generation === state.generation) {
                    assertCredentialContract(credential, [...MCODE_OAUTH_SCOPES]);
                    return { status: 'authenticated', generation: state.generation };
                }
            }
            if (state?.status !== 'authorizing')
                return undefined;
            await sleepWithSignal(this.sleep, this.statePollIntervalMs, signal);
        }
        return undefined;
    }
    async publishAuthorizationProgress(leaseId, authorization) {
        await this.lock.withLock(async () => {
            const state = await this.stateStore.read();
            if (state?.status !== 'authorizing' || state.authorization?.leaseId !== leaseId) {
                throw new AuthRequiredError();
            }
            await this.stateStore.write({
                ...state,
                authorization: {
                    ...state.authorization,
                    userCode: authorization.userCode,
                    verificationUri: authorization.verificationUri,
                    ...(authorization.verificationUriComplete
                        ? { verificationUriComplete: authorization.verificationUriComplete }
                        : {}),
                },
            });
        });
    }
    async releaseAuthorizationLease(leaseId, status) {
        await this.lock.withLock(async () => {
            const state = await this.stateStore.read();
            if (state?.status !== 'authorizing' || state.authorization?.leaseId !== leaseId)
                return;
            await this.stateStore.write(baseState({
                status,
                generation: state.generation,
                storeKind: this.options.credentialStore.kind,
            }, this.options.namespace));
        });
    }
    async recoverInterruptedCredentialCommit(observedState) {
        if (this.matchesPendingInvalidation(observedState)) {
            return this.lock.withLock(async () => {
                const state = await this.stateStore.read();
                const pending = this.pendingRefreshInvalidation;
                if (!state || !pending || !this.matchesPendingInvalidation(state))
                    return state ?? observedState;
                return this.observeRefreshInvalidation(pending);
            });
        }
        if (observedState.status === 'refreshing' && observedState.refresh) {
            const credential = await this.options.credentialStore.get(this.options.namespace.credentialKey);
            // Status remains a non-blocking observation while the HTTP request is in
            // flight. Token consumers still wait/recover under the shared lock.
            if (credential?.generation !== observedState.generation &&
                !(await this.readPendingRefresh(observedState)) &&
                this.pendingRefreshRollback?.id !== observedState.refresh.id &&
                isRefreshOwnerAlive(observedState.refresh.owner)) {
                return observedState;
            }
            return this.lock.withLock(async () => {
                const state = await this.stateStore.read();
                if (state?.status !== 'refreshing' || !state.refresh)
                    return state ?? observedState;
                try {
                    return await this.resumeRefreshCommit(state);
                }
                catch (error) {
                    if (error instanceof AuthRequiredError && this.matchesPendingInvalidation(state)) {
                        return this.refreshInvalidatedState(state);
                    }
                    throw error;
                }
            });
        }
        const observedCredential = await this.options.credentialStore.get(this.options.namespace.credentialKey);
        if (!observedCredential || observedCredential.generation <= observedState.generation) {
            return observedState;
        }
        assertCredentialContract(observedCredential, [...MCODE_OAUTH_SCOPES]);
        return this.lock.withLock(async () => {
            const state = await this.stateStore.read();
            const credential = await this.options.credentialStore.get(this.options.namespace.credentialKey);
            if (!state ||
                !credential ||
                (state.status !== 'authorizing' && state.status !== 'refreshing') ||
                credential.generation <= state.generation) {
                return state ?? observedState;
            }
            assertCredentialContract(credential, [...MCODE_OAUTH_SCOPES]);
            const recovered = authenticatedState(credential, this.options.credentialStore.kind, this.options.namespace);
            await this.stateStore.write(recovered);
            return recovered;
        });
    }
    async readUsableCredential(requiredScopes, locked = false) {
        let state = await this.stateStore.read();
        const pending = this.pendingRefreshInvalidation;
        if (state && pending && this.matchesPendingInvalidation(state)) {
            if (locked)
                await this.finishRefreshInvalidation(pending);
            throw new AuthRequiredError();
        }
        if (!state ||
            (state.status !== 'authenticated' &&
                state.status !== 'expired' &&
                state.status !== 'refreshing')) {
            throw new AuthRequiredError();
        }
        let credential = await this.options.credentialStore.get(this.options.namespace.credentialKey);
        if (state.status === 'refreshing' && state.refresh) {
            if (!locked)
                throw new AuthRefreshCommitPendingError();
            state = await this.resumeRefreshCommit(state);
            if (state.status === 'anonymous')
                throw new AuthRequiredError();
            credential = await this.options.credentialStore.get(this.options.namespace.credentialKey);
        }
        if (!credential || state.generation !== credential.generation)
            throw new AuthRequiredError();
        assertCredentialContract(credential, requiredScopes);
        return { state, credential };
    }
    async refreshCredential(current, options = {}) {
        const transactionId = randomUUID();
        // Observation only: the transaction below runs identically with or without a trace.
        const trace = this.startRefreshTrace(transactionId, current, options);
        try {
            const lease = await this.refreshCredentialTransaction(transactionId, current, options, trace);
            this.finishRefreshTrace(trace, 'success');
            return lease;
        }
        catch (error) {
            this.finishRefreshTrace(trace, 'failure', error);
            throw error;
        }
    }
    async refreshCredentialTransaction(transactionId, current, options, trace) {
        const refreshing = {
            ...current.state,
            status: 'refreshing',
            generation: Math.max(current.state.generation, current.credential.generation) + 1,
            refresh: { id: transactionId, owner: currentRefreshOwner() },
        };
        // Reserve the next generation before Account can consume the old RT. Even
        // an older Core cannot reuse a credential behind this durable fence.
        await this.persistRefresh(refreshing, 'prepare_refresh', 'auth-state.json', null, () => this.stateStore.write(refreshing));
        let grant;
        try {
            grant = await runWithAuthRefreshTrace(trace, () => this.options.oauthClient.refreshToken(current.credential.refreshToken));
            reportAuthDiagnostic({
                phase: 'refresh_response',
                file: 'oauth',
                correlationId: transactionId,
                generation: refreshing.generation,
                refreshResponseSucceeded: true,
            }, this.diagnosticObserver, 'success');
        }
        catch (error) {
            reportAuthDiagnostic({
                phase: 'refresh_response',
                file: 'oauth',
                correlationId: transactionId,
                generation: refreshing.generation,
                refreshResponseSucceeded: false,
            }, this.diagnosticObserver, 'failure', error);
            if (isInvalidRefreshGrant(error)) {
                trace?.recordDecision('invalid_grant_400');
                // Account already rejected this login. Storage failure must not turn it
                // back into an apparently recoverable refresh or lose the cleanup task.
                this.pendingRefreshInvalidation = { state: refreshing, refreshResponseSucceeded: false };
                await this.finishRefreshInvalidation(this.pendingRefreshInvalidation);
                throw new AuthRequiredError({ cause: error });
            }
            else {
                const preserveSession = !options.rejected &&
                    current.state.status === 'authenticated' &&
                    current.credential.expiresAtMs > this.now();
                trace?.recordDecision('refresh_exception_non_invalid_grant', preserveSession ? 'authenticated' : 'expired');
                // Keep the unsaved rollback in the original owner. A failed state write
                // must not strand this known failed request behind the refresh fence.
                // This is never set for a successful grant or invalid_grant.
                this.pendingRefreshRollback = {
                    id: transactionId,
                    state: {
                        ...current.state,
                        status: preserveSession ? 'authenticated' : 'expired',
                    },
                };
                await this.resumeRefreshCommit(refreshing);
            }
            throw error;
        }
        const stored = credentialFromGrant(grant, refreshing.generation, this.now(), current.credential.loginEpoch);
        this.pendingRefresh = { id: transactionId, credential: stored };
        await this.resumeRefreshCommit(refreshing);
        return toAccessTokenLease(stored);
    }
    async readPendingRefresh(state) {
        if (!state.refresh)
            return null;
        return this.pendingRefresh?.id === state.refresh.id
            ? this.pendingRefresh.credential
            : this.refreshStore.get({
                ...this.options.namespace.credentialKey,
                account: state.refresh.id,
            });
    }
    /** Caller holds auth.lock. Only the fenced transaction may publish its grant. */
    async resumeRefreshCommit(state) {
        const transactionId = state.refresh?.id;
        if (!transactionId)
            throw new AuthRefreshCommitPendingError();
        await this.assertRefreshCurrent(state);
        const invalidation = this.pendingRefreshInvalidation;
        if (invalidation?.state.refresh?.id === transactionId) {
            return this.finishRefreshInvalidation(invalidation);
        }
        const rollback = this.pendingRefreshRollback;
        if (rollback?.id === transactionId) {
            await this.persistRefresh(state, 'restore_state', 'auth-state.json', false, () => this.stateStore.write(rollback.state));
            this.pendingRefreshRollback = undefined;
            return rollback.state;
        }
        const committed = await this.options.credentialStore.get(this.options.namespace.credentialKey);
        const credential = committed?.generation === state.generation ? committed : await this.readPendingRefresh(state);
        if (!credential || credential.generation !== state.generation) {
            if (!isRefreshOwnerAlive(state.refresh?.owner)) {
                // The owner cannot have a surviving memory-only grant. Keep the fence
                // until anonymous is durable; never retry the uncertain predecessor RT.
                this.pendingRefreshInvalidation = { state, refreshResponseSucceeded: null };
                return this.finishRefreshInvalidation(this.pendingRefreshInvalidation);
            }
            throw new AuthRefreshCommitPendingError();
        }
        assertCredentialContract(credential, [...MCODE_OAUTH_SCOPES]);
        if (committed?.generation !== state.generation) {
            // Journal first: another process/restart can finish the canonical replace.
            // Keep the in-memory grant as well if even the journal cannot be written.
            this.pendingRefresh = { id: transactionId, credential };
            const recoveryKey = { ...this.options.namespace.credentialKey, account: transactionId };
            const staged = await this.refreshStore.get(recoveryKey);
            if (staged?.generation !== credential.generation ||
                staged.accessToken !== credential.accessToken ||
                staged.refreshToken !== credential.refreshToken ||
                staged.loginEpoch !== credential.loginEpoch) {
                await this.persistRefresh(state, 'stage_credentials', 'refresh/auth.json', true, () => this.refreshStore.put(recoveryKey, credential));
            }
            await this.assertRefreshCurrent(state);
            await this.persistRefresh(state, 'commit_credentials', 'auth.json', true, () => this.options.credentialStore.put(this.options.namespace.credentialKey, credential));
        }
        const authenticated = authenticatedState(credential, this.options.credentialStore.kind, this.options.namespace);
        await this.assertRefreshCurrent(state);
        await this.persistRefresh(state, 'commit_state', 'auth-state.json', true, () => this.stateStore.write(authenticated));
        await this.clearPendingRefresh();
        return authenticated;
    }
    refreshInvalidatedState(state) {
        return baseState({
            status: 'anonymous',
            generation: state.generation,
            storeKind: this.options.credentialStore.kind,
        }, this.options.namespace);
    }
    matchesPendingInvalidation(state) {
        const pending = this.pendingRefreshInvalidation?.state;
        return (pending !== undefined &&
            state.generation === pending.generation &&
            (state.status === 'anonymous' ||
                (state.status === 'refreshing' && state.refresh?.id === pending.refresh?.id)));
    }
    /** Caller holds auth.lock; a later login must never be cleared by old cleanup. */
    async finishRefreshInvalidation(invalidation) {
        const { state: expected, refreshResponseSucceeded } = invalidation;
        const anonymous = this.refreshInvalidatedState(expected);
        try {
            const current = await this.stateStore.read();
            if (!current || !this.matchesPendingInvalidation(current))
                throw new AuthSessionChangedError();
            if (current.status !== 'anonymous') {
                await this.persistRefresh(expected, 'invalidate_state', 'auth-state.json', refreshResponseSucceeded, () => this.stateStore.write(anonymous));
            }
            const latest = await this.stateStore.read();
            if (latest?.status !== 'anonymous' || latest.generation !== expected.generation) {
                throw new AuthSessionChangedError();
            }
            await this.persistRefresh(expected, 'delete_credentials', 'auth.json', refreshResponseSucceeded, () => this.options.credentialStore.delete(this.options.namespace.credentialKey));
        }
        catch (cause) {
            if (cause instanceof AuthSessionChangedError)
                throw cause;
            throw new AuthRequiredError({ cause });
        }
        await this.clearPendingRefresh();
        return anonymous;
    }
    async observeRefreshInvalidation(expected) {
        try {
            return await this.finishRefreshInvalidation(expected);
        }
        catch (error) {
            if (error instanceof AuthRequiredError)
                return this.refreshInvalidatedState(expected.state);
            throw error;
        }
    }
    persistRefresh(state, phase, file, refreshResponseSucceeded, operation) {
        return persistAuth({
            phase,
            file,
            correlationId: state.refresh?.id ?? randomUUID(),
            generation: state.generation,
            refreshResponseSucceeded,
        }, this.diagnosticObserver, operation);
    }
    startRefreshTrace(correlationId, current, options) {
        try {
            const trace = new AuthRefreshTrace({
                correlationId,
                trigger: options.rejected ? 'unauthorized_response' : 'min_validity',
                stateBefore: current.state.status,
                generationBefore: current.state.generation,
                credentialGenerationBefore: current.credential.generation,
                generationAttempted: Math.max(current.state.generation, current.credential.generation) + 1,
                // Wall clock on purpose: diagnostics must not consume the injected clock.
                credentialRemainingMs: current.credential.expiresAtMs - Date.now(),
            });
            if (this.refreshTraces.size >= MAX_ACTIVE_REFRESH_TRACES) {
                const oldest = this.refreshTraces.keys().next().value;
                if (oldest !== undefined)
                    this.refreshTraces.delete(oldest);
            }
            this.refreshTraces.set(correlationId, trace);
            this.emitRefreshDiagnostic(trace.startEvent());
            return trace;
        }
        catch {
            return undefined;
        }
    }
    finishRefreshTrace(trace, outcome, error) {
        if (!trace)
            return;
        try {
            this.refreshTraces.delete(trace.correlationId);
            const summary = trace.finish(outcome, {
                thrownError: error,
                fallbackDecision: refreshFailureFallbackDecision(error),
                pendingCommitPresent: Boolean(this.pendingRefresh || this.pendingRefreshRollback || this.pendingRefreshInvalidation),
            });
            if (summary)
                this.emitRefreshDiagnostic(summary);
        }
        catch {
            /* Diagnostics must never affect the refresh. */
        }
    }
    emitRefreshDiagnostic(event) {
        try {
            this.options.onRefreshDiagnostic?.(event);
        }
        catch {
            /* Logging must not change the refresh outcome. */
        }
    }
    async assertRefreshCurrent(expected) {
        const state = await this.stateStore.read();
        if (state?.status !== 'refreshing' ||
            state.generation !== expected.generation ||
            state.refresh?.id !== expected.refresh?.id) {
            throw new AuthSessionChangedError();
        }
    }
    async clearPendingRefresh() {
        this.pendingRefresh = undefined;
        this.pendingRefreshRollback = undefined;
        this.pendingRefreshInvalidation = undefined;
        // State is authoritative; an undeletable stale journal is never adopted by
        // a later login/refresh because each transaction has a distinct random id. One
        // that cannot be read still fails the next refresh; resetLocalCredentials()
        // removes it or reports that it cannot.
        await this.removeRefreshJournal().catch(() => undefined);
    }
    /**
     * Never deletes through a directory link: a linked or foreign namespace fails
     * closed, and for a linked refresh directory only the link is removed.
     */
    async removeRefreshJournal() {
        const { namespaceHome, authHome } = this.options.namespace;
        if (!(await prepareAuthDirectory(namespaceHome, { root: authHome })))
            return;
        const refreshHome = join(namespaceHome, 'refresh');
        const entry = await lstat(refreshHome).catch((error) => {
            if (error.code === 'ENOENT')
                return null;
            throw toPosixPermissionError(error);
        });
        if (!entry)
            return;
        if (entry.isSymbolicLink()) {
            await unlink(refreshHome).catch((error) => {
                throw toPosixPermissionError(error);
            });
            return;
        }
        await this.refreshStore.clear();
    }
}
function assertLoginNotCancelled(signal) {
    if (signal?.aborted)
        throw new AuthLoginCancelledError();
}
function isInvalidRefreshGrant(error) {
    return (error instanceof OAuthProtocolError &&
        error.code === 'invalid_grant' &&
        error.httpStatus === 400);
}
/** Diagnostic label for failures that did not pass the refresh-response decision. */
function refreshFailureFallbackDecision(error) {
    if (error instanceof AuthCredentialSaveError)
        return 'credential_write_failed';
    if (error instanceof AuthSessionChangedError)
        return 'session_changed';
    if (error instanceof AuthRefreshCommitPendingError)
        return 'commit_pending';
    return undefined;
}
async function sleepWithSignal(sleep, durationMs, signal) {
    if (!signal) {
        await sleep(durationMs);
        return;
    }
    assertLoginNotCancelled(signal);
    let rejectCancellation;
    const onAbort = () => rejectCancellation(new AuthLoginCancelledError());
    const cancelled = new Promise((_resolve, reject) => {
        rejectCancellation = reject;
    });
    signal.addEventListener('abort', onAbort, { once: true });
    try {
        await Promise.race([sleep(durationMs), cancelled]);
    }
    finally {
        signal.removeEventListener('abort', onAbort);
    }
}
function toAuthorizationPrompt(authorization) {
    return {
        userCode: authorization.userCode,
        verificationUri: authorization.verificationUri,
        ...(authorization.verificationUriComplete
            ? { verificationUriComplete: authorization.verificationUriComplete }
            : {}),
        expiresInSec: authorization.expiresInSec,
    };
}
function baseState(input, namespace) {
    return {
        schemaVersion: AUTH_STATE_SCHEMA_VERSION,
        status: input.status,
        storeKind: input.storeKind,
        clientId: MCODE_OAUTH_CLIENT_ID,
        scopes: [...MCODE_OAUTH_SCOPES],
        audience: MCODE_OAUTH_AUDIENCE,
        buildEnv: namespace.buildEnv,
        region: namespace.region,
        generation: input.generation,
    };
}
function authenticatedState(credential, storeKind, namespace) {
    return {
        ...baseState({ status: 'authenticated', generation: credential.generation, storeKind }, namespace),
        scopes: credential.scopes,
        expiresAtMs: credential.expiresAtMs,
    };
}
function credentialFromGrant(grant, generation, now, loginEpoch = randomUUID()) {
    const credential = {
        schemaVersion: 1,
        accessToken: grant.accessToken,
        refreshToken: grant.refreshToken,
        tokenType: grant.tokenType,
        clientId: MCODE_OAUTH_CLIENT_ID,
        scopes: grant.scopes,
        audience: MCODE_OAUTH_AUDIENCE,
        expiresAtMs: now + grant.expiresInSec * 1_000,
        generation,
        loginEpoch,
        ...(grant.subject ? { subject: grant.subject } : {}),
        ...(grant.accountId ? { accountId: grant.accountId } : {}),
    };
    assertCredentialContract(credential, [...MCODE_OAUTH_SCOPES]);
    if (grant.audience !== MCODE_OAUTH_AUDIENCE)
        throw new AuthResourceContractMismatchError();
    return credential;
}
function validateRequestedScopes(requiredScopes) {
    const unsupported = requiredScopes.filter((scope) => !MCODE_OAUTH_SCOPES.includes(scope));
    if (unsupported.length > 0)
        throw new AuthScopeUpgradeRequiredError(unsupported);
}
function assertCredentialContract(credential, requiredScopes) {
    if (credential.clientId !== MCODE_OAUTH_CLIENT_ID ||
        credential.audience !== MCODE_OAUTH_AUDIENCE ||
        credential.tokenType !== 'Bearer') {
        throw new AuthResourceContractMismatchError();
    }
    const missing = requiredScopes.filter((scope) => !credential.scopes.includes(scope));
    if (missing.length > 0)
        throw new AuthScopeUpgradeRequiredError(missing);
}
function toStatusSnapshot(state) {
    return {
        status: state.status,
        generation: state.generation,
        scopes: state.scopes,
        ...(state.buildEnv === undefined ? {} : { buildEnv: state.buildEnv }),
        ...(state.region === undefined ? {} : { region: state.region }),
        ...(state.expiresAtMs === undefined ? {} : { expiresAtMs: state.expiresAtMs }),
    };
}
function assertLoginStateDomain(state, namespace) {
    if (!state ||
        state.status === 'anonymous' ||
        state.buildEnv === undefined ||
        state.region === undefined ||
        (state.buildEnv === namespace.buildEnv && state.region === namespace.region)) {
        return;
    }
    throw new AuthDomainConflictError({ buildEnv: state.buildEnv, region: state.region }, { buildEnv: namespace.buildEnv, region: namespace.region });
}
function toAccessTokenLease(credential) {
    return {
        accessToken: credential.accessToken,
        ...(credential.loginEpoch ? { loginEpoch: credential.loginEpoch } : {}),
        expiresAtMs: credential.expiresAtMs,
        generation: credential.generation,
        scopes: MCODE_OAUTH_SCOPES,
        audience: MCODE_OAUTH_AUDIENCE,
    };
}
//# sourceMappingURL=auth-core.js.map