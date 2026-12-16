/** @internal Route paths shared with the route regression tests. */
export const STORAGE_SMART_CLEANUP_PREVIEW_PATH = '/mavis/api/storage/smart-cleanup/preview';
const UNAVAILABLE = { ok: false, error: 'storage_smart_cleanup_unavailable' };
/** Owner-local cleanup. Manual runs bypass age, never in-use protections. */
export function mountStorageSmartCleanupRoutes(app, service) {
    app.get(STORAGE_SMART_CLEANUP_PREVIEW_PATH, async (context) => {
        if (!service)
            return context.json(UNAVAILABLE, 503);
        return context.json({ ok: true, plan: await service.preview() });
    });
    app.post('/mavis/api/storage/smart-cleanup/run', async (context) => {
        if (!service?.run)
            return context.json(UNAVAILABLE, 503);
        let body;
        try {
            const text = await context.req.text();
            body = text ? JSON.parse(text) : {};
        }
        catch {
            return context.json({ ok: false, error: 'invalid_cleanup_request' }, 400);
        }
        const ids = body && typeof body === 'object' ? Reflect.get(body, 'protectedSessionIds') : undefined;
        if (ids !== undefined &&
            (!Array.isArray(ids) ||
                ids.length > 100 ||
                !ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 512)))
            return context.json({ ok: false, error: 'invalid_cleanup_request' }, 400);
        return context.json({ ok: true, result: await service.run(context.req.raw.signal, ids) });
    });
}
//# sourceMappingURL=storage-smart-cleanup.js.map