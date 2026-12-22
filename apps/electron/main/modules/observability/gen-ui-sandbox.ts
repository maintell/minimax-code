export let GENUI_SANDBOX_CRASH_EVENT = 'genui.sandbox_crash';
const GENUI_SANDBOX_CRASH_REASONS = new Set([
    'crashed',
    'attach_timeout',
    'export_capture_crashed',
]);
const GENUI_PROCESS_REASONS = new Set([
    'clean-exit',
    'abnormal-exit',
    'killed',
    'crashed',
    'oom',
    'launch-failed',
    'integrity-failure',
    'memory-eviction',
]);
const MAX_ACTIVE_SANDBOXES = 256;
function boundedCount(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
        return undefined;
    return Math.min(MAX_ACTIVE_SANDBOXES, Math.floor(value));
}
function boundedEnum(value, allowed) {
    return typeof value === 'string' && allowed.has(value) ? value : 'other';
}
function exitCodeFields(value) {
    if (typeof value !== 'number' || !Number.isInteger(value))
        return {};
    const unsigned = value >>> 0;
    return {
        exit_code: unsigned,
        exit_code_hex: '0x' + unsigned.toString(16).toUpperCase(),
    };
}
/**
 * Fail-closed allowlist for `genui.sandbox_crash`.
 * Keeps only bounded enums/counts and native exit codes — never sandboxId, URLs, HTML or console text.
 */
export function sanitizeGenUiSandboxCrashPayload(payload) {
    const activeSandboxes = boundedCount(payload.active_sandboxes);
    const hostActiveSandboxes = boundedCount(payload.host_active_sandboxes);
    return {
        domain: 'genui',
        incident: GENUI_SANDBOX_CRASH_EVENT,
        reason: boundedEnum(payload.reason, GENUI_SANDBOX_CRASH_REASONS),
        ...(payload.process_reason !== undefined
            ? { process_reason: boundedEnum(payload.process_reason, GENUI_PROCESS_REASONS) }
            : {}),
        ...(activeSandboxes !== undefined ? { active_sandboxes: activeSandboxes } : {}),
        ...(hostActiveSandboxes !== undefined ? { host_active_sandboxes: hostActiveSandboxes } : {}),
        ...(typeof payload.loaded === 'boolean' ? { loaded: payload.loaded } : {}),
        ...exitCodeFields(payload.exit_code),
    };
}
/**
 * Bounded GenUI attribution fields attached to host `app.crash` / `desktop.abnormal_page`.
 * Omitted entirely when no GenUI sandbox or export capture was active.
 */
export function sanitizeGenUiCrashAttribution(payload) {
    const activeSandboxes = boundedCount(payload.genui_active_sandboxes);
    const hostSandboxes = boundedCount(payload.genui_host_sandboxes);
    const exportActive = payload.genui_export_active === true;
    const hasAttribution = (activeSandboxes !== undefined && activeSandboxes > 0) ||
        (hostSandboxes !== undefined && hostSandboxes > 0) ||
        exportActive;
    if (!hasAttribution)
        return {};
    return {
        ...(activeSandboxes !== undefined && activeSandboxes > 0
            ? { genui_active_sandboxes: activeSandboxes }
            : {}),
        ...(hostSandboxes !== undefined && hostSandboxes > 0
            ? { genui_host_sandboxes: hostSandboxes }
            : {}),
        ...(exportActive ? { genui_export_active: true } : {}),
    };
}
