/**
 * Network channel (N1) for workspace HTML: serves an SSH project Runtime's HTML preview sessions on
 * this machine's loopback, so the in-app Browser and the system browser can open a page from the
 * host with its relative images, styles and scripts.
 *
 * - The Runtime's HTTP routes are reached over the project's own connection (RuntimeTransport),
 *   not a TCP port on the host, so this is a relay rather than an `ssh -L` forward.
 * - One loopback listener per project Runtime; the URL path is the Runtime's own preview path, so a
 *   page's relative links resolve inside its preview session.
 * - Only GET/HEAD under the preview route pass; every resource is still checked by the Runtime
 *   against its random session token and workspace.
 * - Closed with the project's host and on shutdown.
 */
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { sshProjectIdFromRuntimeId } from "@mavis/shared/desktop-runtime";
export let SSH_PREVIEW_RELAY_PATH = '/mavis/api/file/html-preview/';
/** Hop-by-hop or length headers Node sets itself for the relayed body. */
const SKIPPED_RESPONSE_HEADERS = new Set(['connection', 'transfer-encoding', 'keep-alive']);
/**
 * Parents allowed to frame a relayed page. The Runtime answers `frame-ancestors 'self'`, which holds
 * on this Desktop's own Runtime (the renderer reaches it on its own origin) but blocks the
 * renderer (`app://`, or a loopback dev server) from framing the relay's loopback origin.
 */
const RELAY_FRAME_ANCESTORS = "frame-ancestors 'self' app://* http://localhost:* http://127.0.0.1:*";
/** Widens only a `frame-ancestors 'self'` directive; every other directive is kept as sent. */
export function relayContentSecurityPolicy(value) {
    return value
        .split(';')
        .map((directive) => /^\s*frame-ancestors\s+'self'\s*$/iu.test(directive)
        ? `${directive.match(/^\s*/u)?.[0] ?? ''}${RELAY_FRAME_ANCESTORS}`
        : directive)
        .join(';');
}
export class SshPreviewRelayRegistry {
    constructor(projects, fetchRuntime) {
        this.projects = projects;
        this.fetchRuntime = fetchRuntime;
        this.relays = new Map();
    }
    async open(input) {
        const runtimeId = input && typeof input === 'object' ? input.runtimeId : undefined;
        if (typeof runtimeId !== 'string')
            return { success: false, error: 'invalid_input' };
        const projectId = sshProjectIdFromRuntimeId(runtimeId);
        if (!projectId)
            return { success: false, error: 'invalid_input' };
        const project = this.projects.list().find((candidate) => candidate.id === projectId);
        if (!project)
            return { success: false, error: 'project_not_found' };
        const relay = this.relays.get(runtimeId) ?? this.start(runtimeId, project.host);
        try {
            return { success: true, origin: await relay.origin };
        }
        catch {
            if (this.relays.get(runtimeId) === relay)
                this.relays.delete(runtimeId);
            return { success: false, error: 'relay_failed' };
        }
    }
    closeHost(alias) {
        for (const [runtimeId, relay] of this.relays) {
            if (relay.host !== alias)
                continue;
            this.relays.delete(runtimeId);
            relay.server.close();
            relay.server.closeAllConnections?.();
        }
    }
    closeAll() {
        for (const relay of this.relays.values()) {
            relay.server.close();
            relay.server.closeAllConnections?.();
        }
        this.relays.clear();
    }
    start(runtimeId, host) {
        const server = createServer((req, res) => void this.handle(runtimeId, req, res));
        const origin = new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => {
                server.off('error', reject);
                const address = server.address();
                if (address && typeof address === 'object')
                    resolve(`http://127.0.0.1:${address.port}`);
                else
                    reject(new Error('no_address'));
            });
        });
        const relay = { host, server, origin };
        this.relays.set(runtimeId, relay);
        return relay;
    }
    async handle(runtimeId, req, res) {
        const method = req.method ?? 'GET';
        const rawPath = req.url ?? '/';
        let parsedUrl;
        try {
            parsedUrl = new URL(rawPath, 'http://runtime');
        }
        catch {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'not_found' }));
            return;
        }
        if ((method !== 'GET' && method !== 'HEAD') ||
            !rawPath.startsWith(SSH_PREVIEW_RELAY_PATH) ||
            !parsedUrl.pathname.startsWith(SSH_PREVIEW_RELAY_PATH) ||
            /%2e|%2f|%5c/iu.test(rawPath)) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'not_found' }));
            return;
        }
        const abort = new AbortController();
        res.once('close', () => abort.abort());
        const headers = new Headers();
        const range = req.headers.range;
        if (typeof range === 'string')
            headers.set('range', range);
        try {
            const response = await this.fetchRuntime(runtimeId,
            // The Runtime only reads the path; its preview route answers HEAD as not allowed, so a
            // HEAD is asked as GET and the body dropped here.
            new Request(parsedUrl.toString(), { method: 'GET', headers, signal: abort.signal }));
            const outgoing = {};
            response.headers.forEach((value, key) => {
                const name = key.toLowerCase();
                if (SKIPPED_RESPONSE_HEADERS.has(name))
                    return;
                outgoing[key] =
                    name === 'content-security-policy' ? relayContentSecurityPolicy(value) : value;
            });
            res.writeHead(response.status, outgoing);
            if (method === 'HEAD' || !response.body) {
                await response.body?.cancel().catch(() => undefined);
                res.end();
                return;
            }
            Readable.fromWeb(response.body)
                .on('error', () => res.destroy())
                .pipe(res);
        }
        catch {
            if (res.headersSent) {
                res.destroy();
                return;
            }
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'project_runtime_unavailable' }));
        }
    }
}

