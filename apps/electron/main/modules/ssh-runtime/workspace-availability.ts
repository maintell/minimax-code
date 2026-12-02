import { sshProjectIdFromRuntimeId } from "@mavis/shared/desktop-runtime";
import { isSafeAbsoluteRemotePath } from "./config";
import { quoteRemoteShellArg } from "./ssh-command";
const WORKSPACE_AVAILABILITY_MARKER = '__MCODE_SSH_WORKSPACE_AVAILABILITY_V1__';
/** One sidebar or project picker never shows more folders than this at once. */
export let MAX_WORKSPACE_AVAILABILITY_PATHS = 200;
/**
 * Whether directories exist on an SSH project's host, in one SSH command per call. Only a host
 * that is connected and still the same machine answers; anything else is `unknown`, so a lost
 * connection never shows a folder as missing.
 */
export async function checkSshWorkspaceAvailability(deps, input) {
    const parsed = parseInput(input);
    if (!parsed)
        return { success: false, error: 'invalid_input' };
    const projectId = sshProjectIdFromRuntimeId(parsed.runtimeId);
    const host = projectId ? deps.hostOf(projectId) : null;
    if (!host)
        return { success: false, error: 'project_not_found' };
    const unknown = () => ({
        success: true,
        workspaces: Object.fromEntries(parsed.paths.map((path) => [path, 'unknown'])),
    });
    const connection = deps.connectionOf(host);
    if (!connection || !deps.isHostConnected(host))
        return unknown();
    const revision = deps.identityRevision(host);
    let stdout;
    try {
        ({ stdout } = await deps.run(connection, buildRemoteWorkspaceAvailabilityCommand(parsed.paths)));
    }
    catch {
        return unknown();
    }
    // The answer must come from the machine the request was made for.
    if (deps.identityRevision(host) !== revision || deps.hostOf(projectId) !== host)
        return unknown();
    const states = parseRemoteWorkspaceAvailabilityOutput(stdout, parsed.paths.length);
    if (!states)
        return unknown();
    return {
        success: true,
        workspaces: Object.fromEntries(parsed.paths.map((path, index) => [path, states[index]])),
    };
}
export function buildRemoteWorkspaceAvailabilityCommand(paths) {
    return [
        `printf '${WORKSPACE_AVAILABILITY_MARKER}\\n'`,
        ...paths.map((path, index) => `if [ -d ${quoteRemoteShellArg(path)} ]; then printf '${index}=present\\n'; else printf '${index}=missing\\n'; fi`),
    ].join('; ');
}
/** States in request order, or null when the output is not a complete answer. */
export function parseRemoteWorkspaceAvailabilityOutput(output, count) {
    const markerIndex = output.indexOf(WORKSPACE_AVAILABILITY_MARKER);
    if (markerIndex < 0)
        return null;
    // Dense, so a line the host never printed counts as missing from the answer.
    const states = Array.from({ length: count }, () => undefined);
    for (const line of output
        .slice(markerIndex + WORKSPACE_AVAILABILITY_MARKER.length)
        .split(/\r?\n/u)) {
        const match = /^(\d+)=(present|missing)$/u.exec(line.trim());
        if (!match)
            continue;
        const index = Number(match[1]);
        if (index < count && states[index] === undefined) {
            states[index] = match[2];
        }
    }
    return states.every((state) => state !== undefined)
        ? states
        : null;
}
function parseInput(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return null;
    const record = value;
    if (typeof record.runtimeId !== 'string' || !Array.isArray(record.paths))
        return null;
    if (record.paths.length === 0 || record.paths.length > MAX_WORKSPACE_AVAILABILITY_PATHS) {
        return null;
    }
    const paths = [];
    for (const path of record.paths) {
        if (typeof path !== 'string' || !isSafeAbsoluteRemotePath(path))
            return null;
        if (!paths.includes(path))
            paths.push(path);
    }
    return { runtimeId: record.runtimeId, paths };
}
