import { isRemoteControlRequest } from '../../infra/transport/remote-control-request.js';
/** @internal */
export const QUOTA_AUTO_RESUME_WAKE_PATH = '/mavis/api/quota-auto-resume/wake';
/** @internal */
export const QUOTA_AUTO_RESUME_STATE_PATH = '/mavis/api/quota-auto-resume/state';
/** @internal */
export const QUOTA_AUTO_RESUME_CANCEL_PATH = '/mavis/api/quota-auto-resume/cancel';
/** @internal */
export const QUOTA_AUTO_RESUME_CONFIRM_PATH = '/mavis/api/quota-auto-resume/confirm';
/** @internal */
export const QUOTA_AUTO_RESUME_SETTING_PATH = '/mavis/api/quota-auto-resume/setting';
const EMPTY_SNAPSHOT = {
    instanceId: 'unavailable',
    revision: 0,
    plannedSessions: [],
    pendingConfirmation: null,
    activeBatch: null,
};
/**
 * Desktop-only routes for Token Plan auto-resume:
 * - `POST /mavis/api/quota-auto-resume/wake`: system wake or early reset card reconciliation
 * - `GET /mavis/api/quota-auto-resume/state`: current planned Sessions & pending confirmation batch
 * - `POST /mavis/api/quota-auto-resume/cancel`: cancel auto-resume for a single Session
 * - `POST /mavis/api/quota-auto-resume/confirm`: confirm or dismiss a pending multi-Session / Mini App batch
 * - `POST /mavis/api/quota-auto-resume/setting`: apply a toggled setting immediately
 */
export function mountQuotaAutoResumeWakeRoute(app, quotaAutoResume) {
    app.post(QUOTA_AUTO_RESUME_WAKE_PATH, async (context) => {
        if (isRemoteControlRequest(context.req.raw.headers)) {
            return context.json({ ok: false, error: 'quota_auto_resume_local_only' }, 403);
        }
        if (!quotaAutoResume) {
            return context.json({ ok: false, error: 'quota_auto_resume_unavailable' }, 503);
        }
        await quotaAutoResume.service.reconcile(await readWakeReason(context.req.raw));
        return context.json({ ok: true });
    });
    app.get(QUOTA_AUTO_RESUME_STATE_PATH, async (context) => {
        if (isRemoteControlRequest(context.req.raw.headers)) {
            return context.json({ ok: false, error: 'quota_auto_resume_local_only' }, 403);
        }
        if (!quotaAutoResume) {
            return context.json({ ok: false, error: 'quota_auto_resume_unavailable' }, 503);
        }
        const state = (await quotaAutoResume.service.getState?.()) ?? EMPTY_SNAPSHOT;
        return context.json({ ok: true, state });
    });
    app.post(QUOTA_AUTO_RESUME_CANCEL_PATH, async (context) => {
        if (isRemoteControlRequest(context.req.raw.headers)) {
            return context.json({ ok: false, error: 'quota_auto_resume_local_only' }, 403);
        }
        if (!quotaAutoResume) {
            return context.json({ ok: false, error: 'quota_auto_resume_unavailable' }, 503);
        }
        const body = await readJsonObject(context.req.raw);
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
        if (!sessionId) {
            return context.json({ ok: false, error: 'invalid_session_id' }, 400);
        }
        await quotaAutoResume.service.forgetSession?.(sessionId, 'user-cancelled');
        const state = (await quotaAutoResume.service.getState?.()) ?? EMPTY_SNAPSHOT;
        return context.json({ ok: true, state });
    });
    app.post(QUOTA_AUTO_RESUME_CONFIRM_PATH, async (context) => {
        if (isRemoteControlRequest(context.req.raw.headers)) {
            return context.json({ ok: false, error: 'quota_auto_resume_local_only' }, 403);
        }
        if (!quotaAutoResume) {
            return context.json({ ok: false, error: 'quota_auto_resume_unavailable' }, 503);
        }
        const body = await readJsonObject(context.req.raw);
        const action = body?.action;
        if (action !== 'confirm' && action !== 'dismiss') {
            return context.json({ ok: false, error: 'invalid_action' }, 400);
        }
        const batchId = typeof body?.batchId === 'string' && body.batchId.trim() ? body.batchId.trim() : undefined;
        const state = action === 'confirm'
            ? ((await quotaAutoResume.service.confirmPending?.(batchId)) ?? EMPTY_SNAPSHOT)
            : ((await quotaAutoResume.service.dismissPending?.(batchId)) ?? EMPTY_SNAPSHOT);
        return context.json({ ok: true, state });
    });
    app.post(QUOTA_AUTO_RESUME_SETTING_PATH, async (context) => {
        if (isRemoteControlRequest(context.req.raw.headers)) {
            return context.json({ ok: false, error: 'quota_auto_resume_local_only' }, 403);
        }
        if (!quotaAutoResume) {
            return context.json({ ok: false, error: 'quota_auto_resume_unavailable' }, 503);
        }
        const body = await readJsonObject(context.req.raw);
        if (typeof body?.enabled !== 'boolean') {
            return context.json({ ok: false, error: 'invalid_enabled' }, 400);
        }
        await quotaAutoResume.service.applySetting?.(body.enabled);
        const state = (await quotaAutoResume.service.getState?.()) ?? EMPTY_SNAPSHOT;
        return context.json({ ok: true, state });
    });
}
async function readJsonObject(request) {
    try {
        const parsed = (await request.json());
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed
            : null;
    }
    catch {
        return null;
    }
}
/** The system-wake caller sends no body; only a reset card names `quota-reset`. */
async function readWakeReason(request) {
    const body = await readJsonObject(request);
    return body?.reason === 'quota-reset' ? 'quota-reset' : 'wake';
}
//# sourceMappingURL=quota-auto-resume-wake.js.map