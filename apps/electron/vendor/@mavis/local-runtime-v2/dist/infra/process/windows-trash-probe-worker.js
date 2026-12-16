import { existsSync } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { WINDOWS_TRASH_RUNTIME_FILES } from './trash-script-win.js';
const TRASH_PROBE_TIMEOUT_MS = 5_000;
const TRASH_PROBE_GUARD_GRACE_MS = 1_500;
const TRASH_WORKER_TERMINATE_DRAIN_MS = 1_000;
const TRASH_PROBE_WORKER_SOURCE = [
    "'use strict';",
    "const { spawn } = require('node:child_process');",
    "const { parentPort, workerData } = require('node:worker_threads');",
    'const startedAt = Date.now();',
    'const abortView = workerData.abortBuffer ? new Int32Array(workerData.abortBuffer) : null;',
    'const isAborted = () => abortView !== null && Atomics.load(abortView, 0) !== 0;',
    'let finished = false;',
    'let timedOut = false;',
    "let stderr = '';",
    'let spawnError = null;',
    'function reply(payload) {',
    '  if (finished) return;',
    '  finished = true;',
    '  if (timer) clearTimeout(timer);',
    '  parentPort?.postMessage({ kind: "result", payload });',
    '}',
    'let child;',
    'if (!isAborted()) {',
    '  try {',
    '    child = spawn(workerData.commandInterpreter, workerData.args, {',
    '      windowsHide: true,',
    '      windowsVerbatimArguments: true,',
    "      stdio: ['ignore', 'ignore', 'pipe'],",
    '      env: workerData.env,',
    '    });',
    '    if (child.pid) parentPort?.postMessage({ kind: "pid", pid: child.pid });',
    '    if (isAborted()) {',
    '      finished = true;',
    '      child = undefined;',
    '    }',
    '  } catch (err) {',
    '    reply({',
    '      durationMs: Date.now() - startedAt,',
    '      status: null,',
    '      signal: null,',
    "      stderr: '',",
    '      errorCode: err && typeof err.code === "string" ? err.code : undefined,',
    '      syscall: err && typeof err.syscall === "string" ? err.syscall : undefined,',
    '      hasError: true,',
    '    });',
    '  }',
    '}',
    'const timer = finished || isAborted() ? null : setTimeout(() => {',
    '  if (finished) return;',
    '  timedOut = true;',
    '  reply({',
    '    durationMs: Date.now() - startedAt,',
    '    status: null,',
    "    signal: 'SIGTERM',",
    '    stderr,',
    "    errorCode: 'ETIMEDOUT',",
    "    syscall: 'spawnSync ' + workerData.commandInterpreter,",
    '    hasError: true,',
    '  });',
    '}, workerData.timeoutMs);',
    'if (child) {',
    '  child.stderr?.setEncoding("utf8");',
    '  child.stderr?.on("data", (chunk) => {',
    '    if (stderr.length < 16384) stderr += chunk;',
    '  });',
    '  child.once("error", (err) => {',
    '    spawnError = err;',
    '    reply({',
    '      durationMs: Date.now() - startedAt,',
    '      status: null,',
    '      signal: null,',
    '      stderr,',
    '      errorCode: err && typeof err.code === "string" ? err.code : undefined,',
    '      syscall: err && typeof err.syscall === "string" ? err.syscall : undefined,',
    '      hasError: true,',
    '    });',
    '  });',
    '  child.once("close", (code, signal) => {',
    '    if (spawnError) return;',
    '    if (timedOut) {',
    '      reply({',
    '        durationMs: Date.now() - startedAt,',
    '        status: null,',
    "        signal: signal || 'SIGTERM',",
    '        stderr,',
    "        errorCode: 'ETIMEDOUT',",
    "        syscall: 'spawnSync ' + workerData.commandInterpreter,",
    '        hasError: true,',
    '      });',
    '      return;',
    '    }',
    '    reply({',
    '      durationMs: Date.now() - startedAt,',
    '      status: code,',
    '      signal: signal ?? null,',
    '      stderr,',
    '      hasError: false,',
    '    });',
    '  });',
    '}',
].join('\n');
const WINDOWS_TREE_KILL_WORKER_SOURCE = [
    "'use strict';",
    "const { spawnSync } = require('node:child_process');",
    "const { workerData } = require('node:worker_threads');",
    'let handledByTaskkill = false;',
    'try {',
    "  const res = spawnSync(workerData.taskkillPath, ['/F', '/T', '/PID', String(workerData.pid)], {",
    "    stdio: 'ignore',",
    '    windowsHide: true,',
    '    timeout: 5000,',
    '  });',
    '  handledByTaskkill = !res.error && (res.status === 0 || res.status === 128);',
    '} catch {}',
    'if (!handledByTaskkill) {',
    '  try {',
    '    process.kill(workerData.pid);',
    '  } catch {}',
    '}',
].join('\n');
const pendingTrashProbes = new Map();
const queuedStartupTrashProbes = new Map();
const pendingTrashOperations = new Set();
const terminatingTrashWorkers = new Set();
let startupTrashProbeGate = Promise.resolve();
export function normalizeTrashDataDirKey(dataDir) {
    return path.resolve(dataDir).toLowerCase();
}
/**
 * Tracks a multi-step async trash inspection/repair operation (including
 * serialized waiters ahead of a Worker launch) so Host `beginShutdown()` and
 * `close()` cancel queued waiters before they can spawn a new probe Worker.
 */
export async function runWithTrashShutdownTracking(dataDir, isShuttingDown, run) {
    let cancelled = isShuttingDown?.() === true;
    const isCancelled = () => cancelled || isShuttingDown?.() === true;
    let markDone;
    const done = new Promise((resolve) => {
        markDone = resolve;
    });
    const entry = {
        dataDirKey: normalizeTrashDataDirKey(dataDir),
        cancelSync: () => {
            cancelled = true;
        },
        promise: done,
    };
    pendingTrashOperations.add(entry);
    try {
        return await run(isCancelled);
    }
    finally {
        pendingTrashOperations.delete(entry);
        markDone();
    }
}
async function terminateTrashWorkerQuietly(worker) {
    if (!worker)
        return;
    try {
        await worker.terminate();
    }
    catch {
        // Worker may have already exited.
    }
}
function startTrackedTrashWorkerTermination(worker, dataDirKey) {
    if (!worker)
        return Promise.resolve();
    worker.unref();
    let resolveDone;
    const done = new Promise((resolve) => {
        resolveDone = resolve;
    });
    const entry = { dataDirKey, done };
    terminatingTrashWorkers.add(entry);
    const terminate = async () => {
        try {
            await terminateTrashWorkerQuietly(worker);
        }
        finally {
            terminatingTrashWorkers.delete(entry);
            resolveDone();
        }
    };
    queueMicrotask(terminate);
    return done;
}
async function settleWithDrainBound(tasks, drainTimeoutMs) {
    if (tasks.length === 0)
        return;
    let timer;
    const deadline = new Promise((resolve) => {
        timer = setTimeout(resolve, drainTimeoutMs);
        timer.unref?.();
    });
    try {
        await Promise.race([Promise.allSettled(tasks), deadline]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
function detachStartupTrashProbe(task) {
    const launch = () => enqueueStartupTrashProbe(task);
    queueMicrotask(launch);
}
async function enqueueStartupTrashProbe(task) {
    const previous = startupTrashProbeGate;
    let release;
    startupTrashProbeGate = new Promise((resolve) => {
        release = resolve;
    });
    await previous;
    try {
        await task();
    }
    catch {
        // Diagnostics must never throw out of the background queue.
    }
    finally {
        release();
    }
}
export function scheduleWindowsStartupTrashProbe(dataDir, inspect, onUnavailable) {
    const dataDirKey = normalizeTrashDataDirKey(dataDir);
    const entry = { cancelled: false };
    let bucket = queuedStartupTrashProbes.get(dataDirKey);
    if (!bucket) {
        bucket = new Set();
        queuedStartupTrashProbes.set(dataDirKey, bucket);
    }
    bucket.add(entry);
    const removeEntry = () => {
        const current = queuedStartupTrashProbes.get(dataDirKey);
        if (!current)
            return;
        current.delete(entry);
        if (current.size === 0)
            queuedStartupTrashProbes.delete(dataDirKey);
    };
    entry.immediate = setImmediate(() => {
        entry.immediate = undefined;
        if (entry.cancelled) {
            removeEntry();
            return;
        }
        detachStartupTrashProbe(async () => {
            try {
                if (entry.cancelled)
                    return;
                const launcherPath = path.join(dataDir, 'bin', WINDOWS_TRASH_RUNTIME_FILES.cmdLauncher.name);
                if (!existsSync(launcherPath))
                    return;
                const outcome = await inspect();
                if (!entry.cancelled && !outcome.cancelled && !outcome.status.available) {
                    onUnavailable(outcome.status);
                }
            }
            finally {
                removeEntry();
            }
        });
    });
    entry.immediate.unref?.();
}
function cancelQueuedStartupTrashProbesSync(targetKey) {
    for (const [key, bucket] of queuedStartupTrashProbes.entries()) {
        if (targetKey !== undefined && key !== targetKey)
            continue;
        for (const entry of bucket) {
            entry.cancelled = true;
            if (entry.immediate) {
                clearImmediate(entry.immediate);
                entry.immediate = undefined;
            }
        }
        queuedStartupTrashProbes.delete(key);
    }
}
function matchesTrashTarget(dataDirKey, targetKey) {
    return targetKey === undefined || dataDirKey === targetKey;
}
/** Synchronous fast-path used by Host beginShutdown so queued probes never start. */
export function abortPendingTrashRuntimeProbesSync(dataDir) {
    const targetKey = dataDir === undefined ? undefined : normalizeTrashDataDirKey(dataDir);
    cancelQueuedStartupTrashProbesSync(targetKey);
    for (const operation of [...pendingTrashOperations]) {
        if (matchesTrashTarget(operation.dataDirKey, targetKey))
            operation.cancelSync();
    }
    for (const probe of [...pendingTrashProbes.values()]) {
        if (matchesTrashTarget(probe.dataDirKey, targetKey))
            probe.cancelSync();
    }
}
export async function cancelPendingTrashRuntimeProbes(dataDir, drainTimeoutMs = TRASH_WORKER_TERMINATE_DRAIN_MS) {
    const targetKey = dataDir === undefined ? undefined : normalizeTrashDataDirKey(dataDir);
    cancelQueuedStartupTrashProbesSync(targetKey);
    const cancellations = [];
    for (const operation of [...pendingTrashOperations]) {
        if (matchesTrashTarget(operation.dataDirKey, targetKey)) {
            operation.cancelSync();
            cancellations.push(operation.promise);
        }
    }
    for (const probe of [...pendingTrashProbes.values()]) {
        if (matchesTrashTarget(probe.dataDirKey, targetKey))
            cancellations.push(probe.cancel());
    }
    for (const terminating of [...terminatingTrashWorkers]) {
        if (matchesTrashTarget(terminating.dataDirKey, targetKey))
            cancellations.push(terminating.done);
    }
    await settleWithDrainBound(cancellations, drainTimeoutMs);
}
/**
 * Dispatch `taskkill /F /T` inside an unreferenced Worker thread so even a slow
 * AV-hooked `CreateProcessW` on `taskkill.exe` never runs on the Runtime main
 * event loop or delays probe timeout / shutdown settlement.
 */
function resolveWindowsTaskkillPath() {
    const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    return path.win32.join(systemRoot, 'System32', 'taskkill.exe');
}
function killRootProcessOnWin32BestEffort(pid) {
    if (process.platform !== 'win32')
        return;
    try {
        process.kill(pid);
    }
    catch {
        // Process may have already exited.
    }
}
export function scheduleOffThreadWindowsProcessTreeKill(pid, workerSource = WINDOWS_TREE_KILL_WORKER_SOURCE, createWorker) {
    if (!pid || pid <= 0)
        return;
    if (process.platform !== 'win32' && workerSource === WINDOWS_TREE_KILL_WORKER_SOURCE)
        return;
    const makeWorker = createWorker ?? ((source, opts) => new Worker(source, opts));
    try {
        const killer = makeWorker(workerSource, {
            eval: true,
            execArgv: [],
            workerData: { pid, taskkillPath: resolveWindowsTaskkillPath() },
        });
        killer.on('error', () => undefined);
        killer.unref();
    }
    catch {
        killRootProcessOnWin32BestEffort(pid);
    }
}
function cloneableProcessEnv() {
    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (typeof value === 'string')
            env[key] = value;
    }
    return env;
}
export function classifyTrashProbeFailure(error, errorCode, status) {
    if (error) {
        if (errorCode === 'ETIMEDOUT')
            return 'timed-out';
        return 'spawn-failed';
    }
    if (status !== 1)
        return 'unexpected-exit';
    return 'unexpected-output';
}
export function readNodeErrorDiagnostics(error) {
    return {
        ...(readErrorString(error, 'code') ? { error_code: readErrorString(error, 'code') } : {}),
        ...(readErrorString(error, 'syscall') ? { syscall: readErrorString(error, 'syscall') } : {}),
    };
}
export function readErrorString(error, key) {
    if (!error || typeof error !== 'object')
        return undefined;
    const value = Reflect.get(error, key);
    return typeof value === 'string' && value ? value : undefined;
}
export function probeOutputDiagnostics(stderr, launcherPath) {
    const sanitize = (value) => {
        const preview = value
            .replaceAll(launcherPath, '<launcher>')
            .replaceAll(path.dirname(launcherPath), '<runtime-bin>')
            .replaceAll(process.execPath, '<runtime-executable>')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 512);
        return preview || undefined;
    };
    const stderrPreview = sanitize(stderr);
    return {
        ...(stderrPreview ? { stderr_preview: stderrPreview } : {}),
    };
}
export async function runSingleFlightWindowsTrashProbe(input, options) {
    const { dataDir, flightKey, launcherPath } = input;
    let pending = pendingTrashProbes.get(flightKey);
    if (!pending) {
        pending = startTrashProbeWorker(dataDir, flightKey, launcherPath, options);
        if (!pending.isSettled()) {
            pendingTrashProbes.set(flightKey, pending);
        }
    }
    else if (!options?.unref) {
        pending.ref();
    }
    try {
        return await pending.promise;
    }
    finally {
        if (pendingTrashProbes.get(flightKey) === pending) {
            pendingTrashProbes.delete(flightKey);
        }
    }
}
function buildTrashWorkerReplyResult(reply, context) {
    const stderr = reply.stderr ?? '';
    const stderrMarkerFound = stderr.includes('no files specified');
    if (!reply.hasError && reply.status === 1 && stderrMarkerFound) {
        return { callable: true };
    }
    const syntheticError = reply.hasError ? new Error('probe failed') : undefined;
    const failure = classifyTrashProbeFailure(syntheticError, reply.errorCode, reply.status);
    return {
        callable: false,
        diagnostics: {
            phase: 'probe',
            failure,
            command_interpreter_source: context.commandInterpreterSource,
            command_interpreter_basename: context.commandInterpreterBasename,
            runtime_kind: context.runtimeKind,
            runtime_executable_basename: context.runtimeExecutableBasename,
            duration_ms: reply.durationMs,
            exit_status: reply.status,
            signal: reply.signal,
            expected_stderr_marker_found: stderrMarkerFound,
            ...(reply.errorCode ? { error_code: reply.errorCode } : {}),
            ...(reply.syscall ? { syscall: reply.syscall } : {}),
            ...probeOutputDiagnostics(stderr, context.launcherPath),
        },
    };
}
function startTrashProbeWorker(dataDir, flightKey, launcherPath, options) {
    const commandInterpreter = process.env.ComSpec || 'cmd.exe';
    const commandInterpreterSource = process.env.ComSpec
        ? 'ComSpec'
        : 'default';
    const commandInterpreterBasename = path.win32.basename(commandInterpreter);
    const runtimeKind = process.versions.electron ? 'electron' : 'node';
    const runtimeExecutableBasename = path.win32.basename(process.execPath);
    const timeoutMs = options?.timeoutMs ?? TRASH_PROBE_TIMEOUT_MS;
    const guardGraceMs = options?.guardGraceMs ?? TRASH_PROBE_GUARD_GRACE_MS;
    const startedAt = Date.now();
    const dataDirKey = normalizeTrashDataDirKey(dataDir);
    const abortBuffer = new SharedArrayBuffer(4);
    const abortSignal = new Int32Array(abortBuffer);
    let workerRef;
    let childPid;
    let awaitingLatePid = false;
    let guardTimerRef;
    let terminationPromise;
    let cancelPromise;
    let settlePromise;
    let settled = false;
    const requestWorkerTermination = () => {
        terminationPromise ??= startTrackedTrashWorkerTermination(workerRef, dataDirKey);
        return terminationPromise;
    };
    const retireOrAwaitLateChild = () => {
        Atomics.store(abortSignal, 0, 1);
        if (childPid !== undefined) {
            awaitingLatePid = false;
            terminationPromise ??= startTrackedTrashWorkerTermination(workerRef, dataDirKey);
            scheduleOffThreadWindowsProcessTreeKill(childPid, options?.treeKillWorkerSource, options?.createWorker);
            return;
        }
        // `CreateProcessW` inside the Worker has not returned a PID yet. Keep the
        // unreferenced Worker alive until it posts the late PID (or exits) so the
        // late child process tree is still reaped instead of orphaned.
        awaitingLatePid = true;
        workerRef?.unref();
    };
    const buildTimedOutResult = () => ({
        callable: false,
        diagnostics: {
            phase: 'probe',
            failure: 'timed-out',
            command_interpreter_source: commandInterpreterSource,
            command_interpreter_basename: commandInterpreterBasename,
            runtime_kind: runtimeKind,
            runtime_executable_basename: runtimeExecutableBasename,
            duration_ms: Date.now() - startedAt,
            exit_status: null,
            signal: 'SIGTERM',
            expected_stderr_marker_found: false,
            error_code: 'ETIMEDOUT',
            syscall: `spawnSync ${commandInterpreter}`,
        },
    });
    const buildWorkerErrorResult = (error) => {
        const errorCode = readErrorString(error, 'code');
        return {
            callable: false,
            diagnostics: {
                phase: 'probe',
                failure: classifyTrashProbeFailure(error, errorCode, null),
                command_interpreter_source: commandInterpreterSource,
                command_interpreter_basename: commandInterpreterBasename,
                runtime_kind: runtimeKind,
                runtime_executable_basename: runtimeExecutableBasename,
                duration_ms: Date.now() - startedAt,
                exit_status: null,
                signal: null,
                expected_stderr_marker_found: false,
                ...readNodeErrorDiagnostics(error),
            },
        };
    };
    const promise = new Promise((resolve) => {
        settlePromise = resolve;
        const finish = (value, terminate) => {
            if (settled)
                return;
            settled = true;
            if (guardTimerRef)
                clearTimeout(guardTimerRef);
            pendingTrashProbes.delete(flightKey);
            if (terminate) {
                terminationPromise ??= startTrackedTrashWorkerTermination(workerRef, dataDirKey);
            }
            resolve(value);
        };
        const makeWorker = options?.createWorker ?? ((source, opts) => new Worker(source, opts));
        let worker;
        try {
            worker = makeWorker(options?.workerSource ?? TRASH_PROBE_WORKER_SOURCE, {
                eval: true,
                execArgv: [],
                workerData: {
                    commandInterpreter,
                    args: ['/d', '/s', '/c', `call "${launcherPath.replaceAll('"', '""')}" --`],
                    env: cloneableProcessEnv(),
                    timeoutMs,
                    abortBuffer,
                },
            });
        }
        catch (error) {
            finish({ cancelled: false, result: buildWorkerErrorResult(error) }, false);
            return;
        }
        workerRef = worker;
        guardTimerRef = setTimeout(() => {
            finish({ cancelled: false, result: buildTimedOutResult() }, false);
            retireOrAwaitLateChild();
        }, timeoutMs + guardGraceMs);
        if (options?.unref) {
            worker.unref();
            guardTimerRef.unref?.();
        }
        worker.on('message', (msg) => {
            if (msg.kind === 'pid') {
                childPid = msg.pid;
                if (settled) {
                    awaitingLatePid = false;
                    terminationPromise ??= startTrackedTrashWorkerTermination(worker, dataDirKey);
                    scheduleOffThreadWindowsProcessTreeKill(msg.pid, options?.treeKillWorkerSource, options?.createWorker);
                }
                return;
            }
            const result = buildTrashWorkerReplyResult(msg.payload, {
                launcherPath,
                commandInterpreterSource,
                commandInterpreterBasename,
                runtimeKind,
                runtimeExecutableBasename,
            });
            finish({ cancelled: false, result }, true);
            if (msg.payload.errorCode === 'ETIMEDOUT' && childPid !== undefined) {
                scheduleOffThreadWindowsProcessTreeKill(childPid, options?.treeKillWorkerSource, options?.createWorker);
            }
        });
        worker.once('error', (error) => {
            finish({ cancelled: false, result: buildWorkerErrorResult(error) }, true);
        });
        worker.once('exit', () => {
            finish({ cancelled: false, result: buildTimedOutResult() }, false);
        });
    });
    const abortNow = () => {
        if (settled)
            return;
        settled = true;
        if (guardTimerRef)
            clearTimeout(guardTimerRef);
        pendingTrashProbes.delete(flightKey);
        settlePromise({ cancelled: true, result: buildTimedOutResult() });
        retireOrAwaitLateChild();
    };
    return {
        dataDirKey,
        promise,
        isSettled: () => settled,
        ref: () => {
            workerRef?.ref();
            guardTimerRef?.ref?.();
        },
        cancelSync: () => {
            abortNow();
        },
        cancel: () => {
            if (cancelPromise)
                return cancelPromise;
            cancelPromise = (async () => {
                abortNow();
                if (!awaitingLatePid) {
                    await requestWorkerTermination();
                }
            })();
            return cancelPromise;
        },
    };
}
//# sourceMappingURL=windows-trash-probe-worker.js.map