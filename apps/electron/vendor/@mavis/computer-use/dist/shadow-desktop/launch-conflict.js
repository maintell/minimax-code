import { execFile } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { record, structured } from '../contracts.js';
import { processAlive } from '../desktop-lock.js';
const WINDOWS_ABSOLUTE = /^[a-zA-Z]:[\\/]/;
const LIST_TIMEOUT_MS = 10_000;
/** Bounds the window checks before a conflict is reported; one list_windows call per process. */
const MAX_WINDOW_CHECKS = 8;
// Every image line is "<pid>|<session>|<path>"; a path cannot contain '|'.
const LIST_SCRIPT = [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ',
    'Get-CimInstance Win32_Process -Property ProcessId,SessionId,ExecutablePath |',
    ' Where-Object { $_.ExecutablePath } |',
    " ForEach-Object { '{0}|{1}|{2}' -f $_.ProcessId, $_.SessionId, $_.ExecutablePath }",
].join('');
/**
 * The process a shadow-desktop launch started, when it reported no window and its executable is
 * a known absolute path. Other launches (UWP AUMIDs, apps that opened a window) are not checked.
 */
export function shadowLaunchedProcess(payload, result) {
    const outer = record(result);
    if (!outer || outer.isError)
        return undefined;
    const launched = structured(outer) ?? outer;
    const pid = launched.pid;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0)
        return undefined;
    if (Array.isArray(launched.windows) && launched.windows.length > 0)
        return undefined;
    const executable = [payload.launch_path, launched.name, payload.bundle_id].find((value) => typeof value === 'string' && WINDOWS_ABSOLUTE.test(value.trim()));
    return executable ? { pid, executable: executable.trim() } : undefined;
}
/**
 * Same image, or an image under the executable's own directory: Feishu's launcher
 * (Feishu/Feishu.exe) runs the app as Feishu/app/Feishu.exe, Update.exe launchers start the
 * real app from a version folder. Under the Windows directory only the exact image matches.
 */
function normalizeImage(value) {
    return value.trim().replaceAll('/', '\\').toLowerCase();
}
export function sameProgram(image, executable, windowsDir) {
    const normalize = normalizeImage;
    const target = normalize(executable);
    const candidate = normalize(image);
    if (candidate === target)
        return true;
    const dir = target.slice(0, target.lastIndexOf('\\') + 1);
    if (dir.length < 4)
        return false;
    const system = windowsDir ? normalize(windowsDir).replace(/\\?$/, '\\') : undefined;
    if (system && dir.startsWith(system))
        return false;
    return candidate.startsWith(dir);
}
/**
 * A single-instance app (Feishu, ...) started on the shadow desktop cannot open there while its
 * copy already runs on another of the user's desktops: the launcher exits or lingers without a
 * window, and the app itself never starts on the shadow desktop. Returns how many processes of
 * that program run elsewhere when exactly this happened, otherwise undefined.
 * Only reads process state; never signals any process.
 */
export async function detectShadowLaunchConflict(input) {
    const alive = input.alive ?? processAlive;
    // Feishu's launcher keeps running without a window when the app is open elsewhere, so a
    // launcher still alive after the wait does not settle anything by itself.
    const deadline = Date.now() + (input.timeoutMs ?? 3_000);
    while (alive(input.launched.pid) && Date.now() < deadline) {
        await delay(input.intervalMs ?? 250, undefined, { signal: input.signal });
    }
    let processes;
    try {
        processes = await (input.listProcesses ?? listWindowsProcesses)(input.signal);
    }
    catch {
        input.signal.throwIfAborted();
        // Without an inventory nothing is claimed; the model observes the desktop as usual.
        return undefined;
    }
    const launcher = normalizeImage(input.launched.executable);
    let here = 0;
    let elsewhere = 0;
    const candidates = [];
    for (const item of processes) {
        // Session 0 hosts services, never a user's app.
        if (item.session === 0 ||
            !sameProgram(item.image, input.launched.executable, process.env.SystemRoot))
            continue;
        if (item.session !== input.session)
            elsewhere++;
        // The launcher image itself (the launched process or a leftover of an earlier launch) is
        // not by itself proof that the app runs on the shadow desktop; its window is checked below.
        else if (normalizeImage(item.image) !== launcher)
            here++;
        else
            candidates.push(item.pid);
    }
    if (here > 0 || elsewhere === 0)
        return undefined;
    const hasWindow = input.hasWindow;
    if (hasWindow) {
        const launcherAlive = alive(input.launched.pid);
        if (!candidates.includes(input.launched.pid) && launcherAlive)
            candidates.unshift(input.launched.pid);
        const windowShown = async () => {
            for (const pid of candidates.slice(0, MAX_WINDOW_CHECKS)) {
                input.signal.throwIfAborted();
                try {
                    if (await hasWindow(pid, input.signal))
                        return true;
                }
                catch {
                    input.signal.throwIfAborted();
                    // A process that exited or cannot be listed proves nothing either way.
                }
            }
            return false;
        };
        if (await windowShown())
            return undefined;
        // A launcher that is the app itself (Excel, Word) may still be starting; look once more.
        if (launcherAlive) {
            await delay(input.settleMs ?? 5_000, undefined, { signal: input.signal });
            if (await windowShown())
                return undefined;
        }
    }
    return elsewhere;
}
export function parseProcessList(output) {
    const processes = [];
    for (const line of output.split(/\r?\n/)) {
        const [pid, session, ...image] = line.split('|');
        const entry = { pid: Number(pid), session: Number(session), image: image.join('|').trim() };
        if (Number.isInteger(entry.pid) &&
            entry.pid > 0 &&
            Number.isInteger(entry.session) &&
            entry.image)
            processes.push(entry);
    }
    return processes;
}
function listWindowsProcesses(signal) {
    const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return new Promise((resolve, reject) => {
        execFile(powershell, [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            LIST_SCRIPT,
        ], {
            windowsHide: true,
            timeout: LIST_TIMEOUT_MS,
            maxBuffer: 16 * 1024 * 1024,
            encoding: 'utf8',
            signal,
        }, (error, stdout) => (error ? reject(error) : resolve(parseProcessList(stdout))));
    });
}
//# sourceMappingURL=launch-conflict.js.map