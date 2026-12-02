import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
/** Startup items of the child session run right after logon, well within this window. */
export let SHADOW_CHILD_MARKER_MAX_AGE_MS = 5 * 60000;
function shadowChildMarker(env) {
    const local = env.LOCALAPPDATA;
    return local ? path.win32.join(local, 'MiniMax', 'ShadowDesktop', 'child-session') : null;
}
function parseSessionId(text) {
    const id = Number.parseInt(text.trim(), 10);
    return Number.isInteger(id) && id > 0 ? id : null;
}
// CSV columns: image name, PID, session name, session number, memory. Only the digits are used,
// so localized session names and memory units do not matter.
export function tasklistSessionId(output, pid) {
    for (const line of output.split(/\r?\n/)) {
        const match = /^"[^"]*","(\d+)","[^"]*","(\d+)"/.exec(line.trim());
        if (match && Number(match[1]) === pid)
            return Number(match[2]);
    }
    return null;
}
const defaultProbe = {
    platform: process.platform,
    env: process.env,
    pid: process.pid,
    readMarker: (file) => ({ text: readFileSync(file, 'utf8'), mtimeMs: statSync(file).mtimeMs }),
    now: () => Date.now(),
    uptimeMs: () => os.uptime() * 1000,
    listProcess: (pid, env) => execFileSync(path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'tasklist.exe'), ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 3000, windowsHide: true }),
};
/** Fails open: any error reading the marker or the own session keeps the app running. */
export function runsInShadowChildSession(probe = defaultProbe) {
    if (probe.platform !== 'win32')
        return false;
    const marker = shadowChildMarker(probe.env);
    if (!marker)
        return false;
    let child;
    try {
        const { text, mtimeMs } = probe.readMarker(marker);
        const now = probe.now();
        const bootedAt = now - probe.uptimeMs();
        if (mtimeMs < bootedAt || now - mtimeMs > SHADOW_CHILD_MARKER_MAX_AGE_MS)
            return false;
        child = parseSessionId(text);
    }
    catch {
        return false;
    }
    if (child === null)
        return false;
    try {
        return tasklistSessionId(probe.listProcess(probe.pid, probe.env), probe.pid) === child;
    }
    catch {
        return false;
    }
}
