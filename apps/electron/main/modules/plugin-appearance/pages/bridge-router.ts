import { PageBridgeError } from "./contract";
/**
 * Routes bridge calls by sender. A failing call settles only that call with `{ ok: false }`;
 * the router never throws or leaves a rejected promise behind (spec 3.6.2).
 */
export class PageBridgeRouter {
    constructor(log = () => undefined) {
        this.log = log;
        this.hosts = new Map();
    }
    register(webContentsId, host) {
        this.hosts.set(webContentsId, host);
        return () => {
            if (this.hosts.get(webContentsId) === host)
                this.hosts.delete(webContentsId);
        };
    }
    has(webContentsId) {
        return this.hosts.has(webContentsId);
    }
    init(webContentsId) {
        const host = this.hosts.get(webContentsId);
        if (!host)
            return null;
        try {
            return host.init();
        }
        catch (error) {
            this.log(`[PluginPage] init failed slot=${host.slot}: ${String(error)}`);
            return null;
        }
    }
    async call(webContentsId, method, args, context) {
        const host = this.hosts.get(webContentsId);
        if (!host)
            return { ok: false, code: 'unavailable' };
        if (typeof method !== 'string' || !Array.isArray(args)) {
            return { ok: false, code: 'invalid_argument' };
        }
        try {
            const value = await host.call(method, args, context);
            return value === undefined ? { ok: true } : { ok: true, value };
        }
        catch (error) {
            if (error instanceof PageBridgeError)
                return { ok: false, code: error.code };
            this.log(`[PluginPage] bridge call failed slot=${host.slot} method=${method}: ${String(error)}`);
            return { ok: false, code: 'host_error' };
        }
    }
}

