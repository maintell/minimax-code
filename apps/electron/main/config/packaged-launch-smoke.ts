import * as path from "node:path";
export let PACKAGED_LAUNCH_SMOKE_STATUS_FILE_ENV = 'MAVIS_PACKAGED_LAUNCH_SMOKE_STATUS_FILE';
export let PACKAGED_LAUNCH_SMOKE_LOGS_DIR_ENV = 'MAVIS_PACKAGED_LAUNCH_SMOKE_LOGS_DIR';
function readAbsoluteEnvPath(env, key) {
    const raw = env[key]?.trim();
    return raw && path.isAbsolute(raw) ? path.resolve(raw) : null;
}
function consumeSmokeEnvPaths(env) {
    const statusFile = readAbsoluteEnvPath(env, PACKAGED_LAUNCH_SMOKE_STATUS_FILE_ENV);
    const logsDir = readAbsoluteEnvPath(env, PACKAGED_LAUNCH_SMOKE_LOGS_DIR_ENV);
    delete env[PACKAGED_LAUNCH_SMOKE_STATUS_FILE_ENV];
    delete env[PACKAGED_LAUNCH_SMOKE_LOGS_DIR_ENV];
    return { statusFile, logsDir };
}
const startupSmokePaths = consumeSmokeEnvPaths(process.env);
export function isPackagedLaunchSmokeEnabled() {
    return startupSmokePaths.statusFile !== null;
}
export function getPackagedLaunchSmokeStatusFile() {
    return startupSmokePaths.statusFile;
}
export function getPackagedLaunchSmokeLogsDir() {
    return startupSmokePaths.statusFile ? startupSmokePaths.logsDir : null;
}
