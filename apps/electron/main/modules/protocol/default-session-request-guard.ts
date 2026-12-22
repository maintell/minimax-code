import { session } from "electron";
const guards = new Map();
let installedSession = null;
/**
 * `session.defaultSession.webRequest.onBeforeRequest` 每个 Session 只能挂一个监听函数，
 * 后注册会静默覆盖前者。这里统一收口按名称分发，确保文档预览与 GenUI 沙箱互不覆盖。
 */
export function registerDefaultSessionBeforeRequestGuard(name, guard) {
    guards.delete(name);
    guards.set(name, guard);
    const defaultSession = session.defaultSession;
    if (installedSession !== defaultSession) {
        installedSession = defaultSession;
        defaultSession.webRequest.onBeforeRequest((details, callback) => {
            for (const candidate of guards.values()) {
                const decision = candidate(details);
                if (decision !== null) {
                    callback(decision);
                    return;
                }
            }
            callback({});
        });
    }
    return () => {
        if (guards.get(name) === guard)
            guards.delete(name);
    };
}
export function resetDefaultSessionBeforeRequestGuardsForTesting() {
    guards.clear();
    installedSession = null;
}
