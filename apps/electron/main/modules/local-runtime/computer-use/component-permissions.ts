import { isComputerUseOsSupported, sanitizeComponentDiagnosticEntry, createComputerUseClient, discoverComponent } from "@mavis/computer-use";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { shell } from "electron";
import { prepareDesktopComputerUseComponent } from "./packaged-component";
import { getCategoryLogger } from "../../../utils/logger";
const logger = getCategoryLogger('main', 'computer-use');
/** The component cannot report system permissions; this is not an OS policy restriction. */
const unavailable = () => ({
    accessibility: 'unavailable',
    screenRecording: 'unavailable',
    captureReady: false,
});
/** Checked before preparing or launching the component, which older macOS refuses to open. */
function osUnsupported(operation) {
    if (isComputerUseOsSupported())
        return undefined;
    logUnavailable(operation, 'computer_os_version_unsupported');
    return { ...unavailable(), unavailableReason: 'os_version_unsupported' };
}
/** Error codes and names only; arbitrary messages may contain private profile paths. */
function failureCode(error) {
    const code = error?.code;
    if (typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code))
        return code;
    if (error instanceof Error) {
        return /^[a-z][a-z0-9_]{0,63}$/.test(error.message) ? error.message : error.name;
    }
    return 'unknown';
}
const DIAGNOSTIC_STAGES = new Set(['packaged_source', 'staging_copy', 'installed_copy']);
function failureDetails(error) {
    const syscall = error?.syscall;
    const rawDetails = error?.details;
    const details = rawDetails && typeof rawDetails === 'object'
        ? rawDetails
        : undefined;
    const stage = typeof details?.stage === 'string' && DIAGNOSTIC_STAGES.has(details.stage)
        ? details.stage
        : undefined;
    const reason = typeof details?.reason === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(details.reason)
        ? details.reason
        : undefined;
    const entry = sanitizeComponentDiagnosticEntry(details?.entry);
    return {
        ...(typeof syscall === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(syscall) ? { syscall } : {}),
        ...(stage ? { stage } : {}),
        ...(reason ? { reason } : {}),
        ...(entry ? { entry } : {}),
    };
}
function logUnavailable(operation, errorCode, details = {}) {
    logger.warn('computer_use_permission_unavailable', {
        operation,
        errorCode,
        ...(details.causeCode ? { causeCode: details.causeCode } : {}),
        ...(details.syscall ? { syscall: details.syscall } : {}),
        ...(details.stage ? { stage: details.stage } : {}),
        ...(details.reason ? { reason: details.reason } : {}),
        ...(details.entry ? { entry: details.entry } : {}),
    });
}
function dataDir() {
    // Electron freezes this profile selection before registering the IPC bridge.
    const value = process.env.MINIMAX_DATA_DIR;
    if (!value || !path.isAbsolute(value))
        throw new Error('computer_profile_required');
    return value;
}
function validateKind(kind) {
    if (kind !== 'accessibility' && kind !== 'screen-recording') {
        throw new Error('computer_permission_kind_invalid');
    }
}
function snapshot(status, operation) {
    if (!status.supported ||
        !status.componentVersion ||
        (status.code &&
            status.code !== 'computer_permission_required' &&
            status.code !== 'computer_capture_verification_required')) {
        const fallback = status.supported
            ? 'computer_component_version_missing'
            : 'computer_unsupported';
        const causeCode = typeof status.causeCode === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(status.causeCode)
            ? status.causeCode
            : undefined;
        logUnavailable(operation, failureCode({ code: status.code ?? fallback }), { causeCode });
        return unavailable();
    }
    if (process.platform === 'win32') {
        if (status.granted) {
            return { accessibility: 'not-required', screenRecording: 'not-required', captureReady: true };
        }
        logUnavailable(operation, 'computer_not_granted');
        return unavailable();
    }
    if (process.platform !== 'darwin') {
        logUnavailable(operation, 'computer_platform_unsupported');
        return unavailable();
    }
    return {
        accessibility: status.accessibility ? 'granted' : 'denied',
        screenRecording: status.screenRecording ? 'granted' : 'denied',
        captureReady: status.granted,
    };
}
function logRepaired(operation, record) {
    const entry = sanitizeComponentDiagnosticEntry(record.entry);
    logger.warn('computer_use_component_repaired', {
        operation,
        stage: record.stage,
        errorCode: failureCode({ code: record.errorCode }),
        ...(record.reason && /^[a-z][a-z0-9_]{0,63}$/.test(record.reason)
            ? { reason: record.reason }
            : {}),
        ...(entry ? { entry } : {}),
        durationMs: typeof record.durationMs === 'number' && Number.isFinite(record.durationMs)
            ? Math.max(0, Math.round(record.durationMs))
            : 0,
    });
}
/** User-initiated setup only. These clients never acquire a control session. */
async function inspect(request) {
    const profileDataDir = dataDir();
    const operation = request ? 'request' : 'status';
    const client = createComputerUseClient({
        dataDir: profileDataDir,
        ...(await prepareDesktopComputerUseComponent(profileDataDir, (record) => logRepaired(operation, record))),
        ownerId: `desktop-permission-${randomUUID()}`,
        sdkRuntimeDirectory: __dirname,
    });
    try {
        return await (request ? client.requestPermissions() : client.getStatus());
    }
    finally {
        // A permission probe owns only its own daemon, never the control client's daemon.
        await client.close();
    }
}
export async function getComputerUsePermissionStatus() {
    const unsupported = osUnsupported('status');
    if (unsupported)
        return unsupported;
    try {
        return snapshot(await inspect(false), 'status');
    }
    catch (error) {
        logUnavailable('status', failureCode(error), failureDetails(error));
        return unavailable();
    }
}
export async function requestComputerUsePermission(kind) {
    validateKind(kind);
    if (osUnsupported('request'))
        return { status: 'unavailable', message: 'MiniMax Computer Use requires macOS 13 or later.' };
    try {
        const result = await inspect(true);
        const status = snapshot(result, 'request')[kind === 'accessibility' ? 'accessibility' : 'screenRecording'];
        return {
            status,
            message: result.message ??
                (status === 'granted' || status === 'not-required'
                    ? 'MiniMax Computer Use permission granted'
                    : 'Grant permissions to MiniMax Computer Use in System Settings.'),
        };
    }
    catch (error) {
        logUnavailable('request', failureCode(error), failureDetails(error));
        return {
            status: 'unavailable',
            message: 'MiniMax Computer Use is unavailable. Install a trusted matching component and try again.',
        };
    }
}
export async function getVerifiedComputerUseAppBundle() {
    if (process.platform !== 'darwin')
        return undefined;
    const profileDataDir = dataDir();
    const options = await prepareDesktopComputerUseComponent(profileDataDir, (record) => logRepaired('bundle', record));
    const component = options.resolveComponent
        ? await options.resolveComponent()
        : await discoverComponent({ dataDir: profileDataDir, ...options });
    return component.appBundle;
}
export async function openComputerUsePermissionSettings(kind) {
    validateKind(kind);
    if (process.platform !== 'darwin')
        return;
    // Opening settings must not prime Electron's separate screen-capture TCC entry.
    const pane = kind === 'accessibility' ? 'Privacy_Accessibility' : 'Privacy_ScreenCapture';
    await shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane}`);
}
