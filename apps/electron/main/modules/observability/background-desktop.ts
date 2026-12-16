import { isOutboxOwnerUserId } from "./owner";
export let BACKGROUND_DESKTOP_RUNTIME_EVENT = 'background_desktop.runtime_state';
const SESSION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const TARGET_DESKTOPS = new Set(['shadow', 'host', 'refused']);
const RESULT_TYPES = new Set(['0', '1']);
const END_REASONS = new Set([
    'idle_logoff',
    'unexpected_disconnect',
    'reconnect_auth_failed',
    'app_quit',
]);
const ALLOWED_FALLBACK_REASONS = new Set([
    'none',
    'shadow_unsupported',
    'shadow_unsupported_edition',
    'shadow_policy_blocked',
    'shadow_not_enabled',
    'shadow_relogon_required',
    'shadow_host_missing',
    'shadow_host_untrusted',
    'shadow_host_invalid',
    'shadow_identity_mismatch',
    'shadow_driver_untrusted',
    'shadow_credentials_required',
    'shadow_credentials_rejected',
    'shadow_child_session_foreign',
    'shadow_busy',
    'shadow_connect_timeout',
    'shadow_launch_failed',
    'shadow_capture_failed',
    'shadow_admission_timeout',
    'shadow_setup_changed',
]);
function boundedNonNegativeInt(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
        return undefined;
    return Math.min(Math.round(value), Number.MAX_SAFE_INTEGER);
}
/**
 * Persisted and replayed outbox records admit only allowlisted enums, bounded IDs,
 * and non-negative integers; never usernames, paths, window titles, or error text.
 */
export function sanitizeBackgroundDesktopRuntimePayload(payload) {
    const owner = payload.owner_user_id;
    if (!isOutboxOwnerUserId(owner))
        return {};
    const stage = payload.stage;
    const resultType = payload.resultType ?? payload.result_type;
    const durationMs = boundedNonNegativeInt(payload.durationMs ?? payload.duration_ms);
    if ((stage !== 'admission' && stage !== 'end') ||
        typeof resultType !== 'string' ||
        !RESULT_TYPES.has(resultType) ||
        durationMs === undefined) {
        return {};
    }
    const rawSessionId = payload.sessionId ?? payload.session_id;
    const sessionId = typeof rawSessionId === 'string' && SESSION_ID_PATTERN.test(rawSessionId) ? rawSessionId : '';
    if (stage === 'admission') {
        const targetDesktop = payload.targetDesktop ?? payload.target_desktop;
        const interactive = payload.interactive ?? payload.is_interactive;
        const reused = payload.reused;
        const rawFallback = payload.fallbackReason ?? payload.fallback_reason;
        if (typeof targetDesktop !== 'string' ||
            !TARGET_DESKTOPS.has(targetDesktop) ||
            typeof interactive !== 'boolean' ||
            typeof reused !== 'boolean') {
            return {};
        }
        const fallbackReason = typeof rawFallback === 'string' && ALLOWED_FALLBACK_REASONS.has(rawFallback)
            ? rawFallback
            : 'other';
        return {
            owner_user_id: owner,
            stage: 'admission',
            session_id: sessionId,
            is_interactive: interactive,
            target_desktop: targetDesktop,
            result_type: resultType,
            fallback_reason: fallbackReason,
            reused,
            duration_ms: durationMs,
        };
    }
    const endReason = payload.endReason ?? payload.end_reason;
    const takeoverCount = boundedNonNegativeInt(payload.takeoverCount ?? payload.takeover_count);
    if (typeof endReason !== 'string' || !END_REASONS.has(endReason) || takeoverCount === undefined) {
        return {};
    }
    return {
        owner_user_id: owner,
        stage: 'end',
        session_id: sessionId,
        result_type: resultType,
        end_reason: endReason,
        duration_ms: durationMs,
        takeover_count: takeoverCount,
    };
}
