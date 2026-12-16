import { findMcpAuthRequiredError, McpAuthRequiredError, } from '@mavis/mcp';
import { publicAuthTarget } from './bindings.js';
const AUTH_REQUIRED_ERROR = 'MCP server requires authorization.';
const REAUTH_REQUIRED_ERROR = 'MCP server authorization expired or is insufficient. Reauthorize to continue.';
/** Public status text; shared verbatim with the TUI `/mcp` allowlist. */
export function publicAuthRequiredError(error) {
    return error.reason === 'auth_required' ? AUTH_REQUIRED_ERROR : REAUTH_REQUIRED_ERROR;
}
/**
 * One connection attempt. Remembers an authorization failure raised by the
 * authorizer so a timeout that wins the race after a 401 still classifies as
 * authorization (plan §5.4).
 */
export class McpAuthAttempt {
    authorizer;
    failure;
    constructor(inner) {
        this.authorizer = inner && {
            authorize: (signal) => inner.authorize(signal),
            onChallenge: async (input) => {
                try {
                    return await inner.onChallenge(input);
                }
                catch (error) {
                    this.failure ??= findMcpAuthRequiredError(error);
                    throw error;
                }
            },
        };
    }
    classify(error) {
        return findMcpAuthRequiredError(error) ?? this.failure;
    }
}
/**
 * Background and interactive connection policy for user/project servers:
 * background paths never connect while authorization is needed, every outcome
 * is reported to the OAuth state, and Turn discovery announces user-scoped
 * initial `auth_required` once per target and other cases once per Session and target.
 */
export class McpConnectionAuthGate {
    options;
    announced = new Set();
    constructor(options) {
        this.options = options;
    }
    get enabled() {
        return this.options.oauth !== undefined;
    }
    begin(binding) {
        return new McpAuthAttempt(binding && this.options.oauth?.authorizerFor(binding));
    }
    /** Error to report when a background path must not connect, otherwise undefined. */
    async skipBackground(binding) {
        const oauth = this.options.oauth;
        if (!binding || !oauth || !(await oauth.shouldSkipBackground(binding)))
            return undefined;
        const state = await oauth.getState(binding);
        return new McpAuthRequiredError(state.authState === 'needs_reauth' ? 'reauth_required' : 'auth_required');
    }
    /** Best effort: a failed state write must not turn a working connection into a failure. */
    async observe(binding, outcome) {
        const oauth = this.options.oauth;
        if (!binding || !oauth || binding.staticAuthorization)
            return;
        try {
            await oauth.markObserved(binding, outcome);
        }
        catch {
            this.options.logger?.warn('mcp.oauth.observe_failed', { kind: binding.target.kind });
        }
    }
    announce(binding, error, turn) {
        if (!turn.sessionId || !this.options.publish)
            return;
        const key = announcementKey(turn.sessionId, binding, error.reason);
        if (this.announced.has(key))
            return;
        this.announced.add(key);
        try {
            this.options.publish({
                type: 'mcp.auth_required',
                payload: {
                    target: publicAuthTarget(binding.target),
                    reason: error.reason,
                    sessionId: turn.sessionId,
                    ...(turn.turnId ? { turnId: turn.turnId } : {}),
                },
            });
        }
        catch {
            this.options.logger?.warn('mcp.oauth.announce_failed', { kind: binding.target.kind });
        }
    }
    /** A committed state or configuration change re-arms announcements for the target. */
    forgetTarget(target) {
        const suffix = targetKey(target);
        for (const key of this.announced) {
            if (key.endsWith(suffix))
                this.announced.delete(key);
        }
    }
    forgetSession(sessionId) {
        if (!sessionId || sessionId.startsWith('\u0000'))
            return;
        const prefix = `${sessionId}\u0000`;
        for (const key of this.announced) {
            if (key.startsWith(prefix))
                this.announced.delete(key);
        }
    }
}
/**
 * User-scoped servers have a persistent Settings entry, so an initial `auth_required`
 * announces once across all Sessions until the config or auth state changes; project
 * servers and mid-use credential degradations remain per Session.
 */
function announcementKey(sessionId, binding, reason) {
    const scope = binding.target.kind === 'user' && reason === 'auth_required' ? '\u0000global' : sessionId;
    return `${scope}\u0000${binding.namespace}\u0000${binding.connectionFingerprint ?? ''}\u0000${reason}${targetKey(binding.target)}`;
}
/**
 * Matches all workspace spellings (including symlinks) of a `user` or `project`
 * server when `forgetTarget` re-arms it; `binding.namespace` separates workspaces in `announce`.
 */
function targetKey(target) {
    return `\u0000${target.kind}\u0000${target.serverName}`;
}
//# sourceMappingURL=connection-gate.js.map