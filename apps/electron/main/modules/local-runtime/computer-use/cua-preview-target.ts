import { structured } from "@mavis/computer-use";
/** Only mapped driver targets are eligible; app discovery never picks a window. */
export function mappedPreviewTarget(request, payload) {
    const nested = payload.target;
    const target = nested && typeof nested === 'object' ? nested : payload;
    const base = { sessionId: request.sessionId, turnId: request.turnId };
    if (request.kind === 'desktop_state' || target.kind === 'desktop') {
        return { ...base, kind: 'desktop' };
    }
    if (Number.isSafeInteger(target.pid) &&
        Number(target.pid) > 0 &&
        Number.isSafeInteger(target.window_id) &&
        Number(target.window_id) > 0) {
        return { ...base, kind: 'window', pid: Number(target.pid), windowId: Number(target.window_id) };
    }
    return undefined;
}
export function createPreviewTargetPublisher(runtime, publish) {
    const names = new Map();
    const activeTargets = new Map();
    return async (request, payload) => {
        const target = mappedPreviewTarget(request, payload);
        if (!target)
            return;
        const previous = activeTargets.get(request.sessionId);
        // A desktop observation can support an app task without changing its preview.
        // Actual desktop input still publishes a desktop target below.
        if (request.kind === 'desktop_state' &&
            previous?.kind === 'window' &&
            previous.turnId === request.turnId)
            return;
        if (target.pid && !names.has(target.pid)) {
            // list_apps does not refresh AX observations/tokens. Metadata failure must
            // never prevent the actual action, nor choose a different capture target.
            try {
                const raw = await runtime.callTool('list_apps', { session: payload.session }, AbortSignal.timeout(1500));
                const record = raw;
                const json = record.structuredJson ?? record.rawJson;
                const apps = (json ? JSON.parse(json) : record).apps;
                if (Array.isArray(apps)) {
                    names.clear();
                    for (const app of apps) {
                        if (typeof app.pid === 'number' && typeof app.name === 'string')
                            names.set(app.pid, {
                                appName: app.name,
                                ...(typeof app.launch_path === 'string' ? { appPath: app.launch_path } : {}),
                            });
                    }
                }
            }
            catch {
                /* Optional presentation metadata. */
            }
        }
        try {
            const next = { ...target, ...(target.pid ? names.get(target.pid) : {}) };
            publish(next);
            activeTargets.set(request.sessionId, next);
            const oldest = activeTargets.keys().next().value;
            if (activeTargets.size > 32 && oldest)
                activeTargets.delete(oldest);
        }
        catch {
            /* Preview delivery must never fail the computer action. */
        }
    };
}
const MAX_RAW_FRAME_BASE64_LENGTH = 16 * 1024 * 1024;
/**
 * Passively extracts a driver-captured screenshot from an already-completed tool result
 * so off-Space or auxiliary-surface turns still have a visible preview frame without
 * issuing extra native driver calls.
 */
export function extractPreviewResultFrame(request, payload, result) {
    if (!result || typeof result !== 'object' || Array.isArray(result))
        return undefined;
    const record = result;
    if (record.isError === true)
        return undefined;
    if (request.kind === 'app_state' && isUnresolvedWindowResult(record))
        return undefined;
    const target = mappedPreviewTarget(request, payload);
    if (!target || (target.kind !== 'window' && target.kind !== 'desktop'))
        return undefined;
    if (!Array.isArray(record.images) || record.images.length === 0)
        return undefined;
    const first = record.images[0];
    if (!first || typeof first !== 'object' || Array.isArray(first))
        return undefined;
    const img = first;
    const rawData = typeof img.dataBase64 === 'string'
        ? img.dataBase64
        : typeof img.data === 'string'
            ? img.data
            : undefined;
    if (!rawData ||
        rawData.length > MAX_RAW_FRAME_BASE64_LENGTH ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(rawData))
        return undefined;
    const mimeType = img.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png';
    if (img.mimeType !== undefined && img.mimeType !== 'image/png' && img.mimeType !== 'image/jpeg')
        return undefined;
    return {
        sessionId: target.sessionId,
        ...(target.turnId ? { turnId: target.turnId } : {}),
        kind: target.kind,
        ...(target.pid ? { pid: target.pid } : {}),
        ...(target.windowId ? { windowId: target.windowId } : {}),
        mimeType,
        dataBase64: rawData,
    };
}
function isUnresolvedWindowResult(record) {
    const reason = structured(record)?.degraded_reason;
    return typeof reason === 'string' && reason.startsWith('ax_window_unresolved');
}
