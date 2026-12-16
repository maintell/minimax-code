/**
 * Stdio MCP transport for Mavis runtimes.
 *
 * Ported from the retired `packages/daemon/src/mcp/runtime/transport/stdio.ts`,
 * narrowed to the surface Mavis runtimes need:
 *
 *   * `cwd: homedir()` — never inherit launchd / Electron / systemd CWD (which
 *     can be `/`), so MCP children that write workspace-relative dirs
 *     (such as Playwright's `.playwright-mcp/`) don't
 *     ENOENT against `/`.
 *   * `stderr: 'pipe'` — the SDK creates a PassThrough but no consumer
 *     attaches by default. The connection pool's `attachStderrLogging` reads
 *     this stream and emits per-line log records; without `'pipe'` here that
 *     hook would silently no-op. We also attach an error handler to the raw
 *     child stderr pipe because Node does not forward source stream errors
 *     through `.pipe()`.
 *   * `env` starts from a sanitized copy of `process.env` (MCode runtime-boundary
 *     keys and host LLM/cloud credentials stripped), then overlays `config.env`
 *     and `injected.env` (case-insensitively on Windows; see `buildProcessEnv`).
 *     Explicit server config or host-injected overrides still win when a server
 *     legitimately requires one of those keys.
 *   * `maxBufferSize: MCP_STDIO_MAX_MESSAGE_BYTES` — the SDK default (10 MiB)
 *     closes the connection when one JSON-RPC message is larger, which a single
 *     full-resolution image result easily exceeds. Oversized images are
 *     re-encoded later, before they reach a model request.
 */
import { homedir } from 'node:os';
import { SHARED_HOST_CREDENTIAL_SCRUB_KEYS, expandWithGitHubActionInputAliases, stripRuntimeBoundaryKeysFrom, } from '@mavis/shared/runtime-boundary-env';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
export const MCP_STDIO_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
export function createStdioTransport(config, options) {
    return new SafeStdioClientTransport({
        command: config.command,
        args: config.args,
        env: buildProcessEnv(config.env, options?.env),
        cwd: config.cwd ?? homedir(),
        stderr: 'pipe',
        maxBufferSize: MCP_STDIO_MAX_MESSAGE_BYTES,
    });
}
class SafeStdioClientTransport extends StdioClientTransport {
    async start() {
        await super.start();
        const childProcess = this._process;
        childProcess?.stderr?.on?.('error', (error) => {
            this.onerror?.(error);
        });
    }
}
/**
 * Host-level LLM, cloud, telemetry, and CI credentials that may exist in the
 * parent process / user login shell for the host's own use, but must not leak
 * implicitly to arbitrary stdio MCP children unless explicitly configured on
 * the MCP server (`configEnv`) or injected by the host (`injectedEnv`).
 */
const HOST_CREDENTIAL_PATTERN_RE = /(?:^|_)(?:API_?KEY|API_?TOKEN|AUTH_TOKEN|OAUTH_TOKEN|ACCESS_TOKEN|ACCESS_KEY(?:_ID)?|SECRET_ACCESS_KEY|SESSION_TOKEN|CLIENT_SECRET|PRIVATE_?KEY|CUSTOM_HEADERS)S?(?:_|$)/i;
const HOST_CREDENTIAL_SCRUB_NAMES = new Set(expandWithGitHubActionInputAliases(SHARED_HOST_CREDENTIAL_SCRUB_KEYS).map((key) => key.toUpperCase()));
function stripHostCredentialKeys(env) {
    for (const key of Object.keys(env)) {
        if (HOST_CREDENTIAL_PATTERN_RE.test(key) ||
            HOST_CREDENTIAL_SCRUB_NAMES.has(key.toUpperCase())) {
            delete env[key];
        }
    }
}
/**
 * Environment of a stdio MCP child: sanitized `base` (the Host process env with
 * runtime-boundary keys and host-only credentials stripped), then the server's
 * config env, then the injected env; later layers win. Windows names are
 * case-insensitive, so there a layer's `PATH` replaces the Host's `Path`
 * instead of sitting next to it.
 */
export function buildProcessEnv(configEnv, injectedEnv, base = process.env, platform = process.platform) {
    let env = {};
    for (const [key, value] of Object.entries(base)) {
        if (typeof value === 'string')
            env[key] = value;
    }
    stripRuntimeBoundaryKeysFrom(env, 'agent-runtime');
    stripHostCredentialKeys(env);
    for (const layer of [configEnv, injectedEnv]) {
        if (layer)
            env = overlayEnv(env, layer, platform);
    }
    return env;
}
function overlayEnv(base, overrides, platform) {
    if (platform !== 'win32')
        return { ...base, ...overrides };
    const replaced = new Set(Object.keys(overrides).map((key) => key.toUpperCase()));
    const merged = {};
    for (const [key, value] of Object.entries(base)) {
        if (!replaced.has(key.toUpperCase()))
            merged[key] = value;
    }
    return { ...merged, ...overrides };
}
//# sourceMappingURL=stdio.js.map