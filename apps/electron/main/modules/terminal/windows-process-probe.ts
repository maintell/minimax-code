import { spawn } from "node:child_process";
import path from "node:path";
const WARMUP_TIMEOUT_MS = 3000;
const QUERY_TIMEOUT_MS = 600;
const READY_MARKER = '__MCODE_PROBE_READY__';
const IGNORED_CONSOLE_HELPERS = new Set(['conhost', 'openconsole']);
const swallowStreamError = () => { };
// Persistent stdin/stdout probe script.
// - Outer I/O uses only built-in cmdlets and operators (`Read-Host`, `Write-Output`,
//   `-replace`, `-split`, `-match`, `Get-CimInstance`, `ConvertTo-Json`) so the
//   worker starts and serves batched queries under ConstrainedLanguage too.
// - Note: `-NonInteractive` must NOT be passed to powershell.exe because it
//   disables `Read-Host` even when stdin is a redirected pipe.
// - Under FullLanguage, compiles a Win32 Toolhelp32 snapshot helper once (~1ms).
const WINDOWS_PROBE_DAEMON_SCRIPT = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    '$useToolhelp = $false',
    "if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') {",
    '  [Console]::InputEncoding = [Text.Encoding]::UTF8',
    '  [Console]::OutputEncoding = [Text.Encoding]::UTF8',
    '  try {',
    "    Add-Type -TypeDefinition @'",
    'using System;',
    'using System.Collections.Generic;',
    'using System.Runtime.InteropServices;',
    'public static class MCodeProcProbe {',
    '  private const uint TH32CS_SNAPPROCESS = 0x00000002;',
    '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
    '  private struct PROCESSENTRY32W {',
    '    public uint dwSize;',
    '    public uint cntUsage;',
    '    public uint th32ProcessID;',
    '    public IntPtr th32DefaultHeapID;',
    '    public uint th32ModuleID;',
    '    public uint cntThreads;',
    '    public uint th32ParentProcessID;',
    '    public int pcPriClassBase;',
    '    public uint dwFlags;',
    '    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]',
    '    public string szExeFile;',
    '  }',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);',
    '  [DllImport("kernel32.dll")]',
    '  private static extern bool CloseHandle(IntPtr hObject);',
    '  public static Dictionary<uint, string> FindFirstChildren(uint[] parentPids) {',
    '    var wanted = new HashSet<uint>(parentPids);',
    '    var found = new Dictionary<uint, string>();',
    '    IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);',
    '    if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return found;',
    '    try {',
    '      var entry = new PROCESSENTRY32W();',
    '      entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));',
    '      if (!Process32FirstW(snap, ref entry)) return found;',
    '      do {',
    '        uint ppid = entry.th32ParentProcessID;',
    '        if (!wanted.Contains(ppid) || found.ContainsKey(ppid)) continue;',
    '        string name = entry.szExeFile ?? string.Empty;',
    '        if (string.Equals(name, "conhost.exe", StringComparison.OrdinalIgnoreCase) ||',
    '            string.Equals(name, "OpenConsole.exe", StringComparison.OrdinalIgnoreCase)) continue;',
    '        if (name.Length > 0) found[ppid] = name;',
    '      } while (Process32NextW(snap, ref entry));',
    '    } finally {',
    '      CloseHandle(snap);',
    '    }',
    '    return found;',
    '  }',
    '}',
    "'@ -ErrorAction Stop",
    '    $useToolhelp = $true',
    '  } catch {}',
    '}',
    `Write-Output '${READY_MARKER}'`,
    'while ($null -ne ($line = Read-Host)) {',
    "  $parts = ($line -replace '^ +| +$', '') -split ' ', 2",
    '  if ($parts.Count -lt 2) { continue }',
    '  $reqId = $parts[0]',
    "  $rawPids = @(($parts[1] -split ',') | Where-Object { $_ -match '^[0-9]+$' })",
    '  $result = @{}',
    '  if ($rawPids.Count -gt 0) {',
    '    if ($useToolhelp) {',
    '      $typedPids = @($rawPids | ForEach-Object { [uint32]$_ })',
    '      $map = [MCodeProcProbe]::FindFirstChildren([uint32[]]$typedPids)',
    '      foreach ($p in $typedPids) {',
    '        $key = "$p"',
    '        $result[$key] = if ($map.ContainsKey($p)) { $map[$p] } else { $null }',
    '      }',
    '    } else {',
    '      $clause = ($rawPids | ForEach-Object { "ParentProcessId = $_" }) -join \' OR \'',
    "      $rows = @(Get-CimInstance -ClassName Win32_Process -Property Name,ParentProcessId -Filter \"($clause) AND Name <> 'conhost.exe' AND Name <> 'OpenConsole.exe'\")",
    '      foreach ($p in $rawPids) {',
    '        $pidNum = [int]$p',
    '        $hit = $rows | Where-Object { $_.ParentProcessId -eq $pidNum } | Select-Object -First 1',
    '        $result[$p] = if ($null -ne $hit) { "$($hit.Name)" } else { $null }',
    '      }',
    '    }',
    '  }',
    '  $json = $result | ConvertTo-Json -Compress',
    '  Write-Output "$reqId $json"',
    '}',
].join('\n');
export function isIgnoredWindowsConsoleHelper(rawName) {
    const trimmed = rawName.trim().split(/[\\/]/).pop() ?? '';
    const normalized = trimmed.replace(/\.exe$/i, '').toLowerCase();
    return IGNORED_CONSOLE_HELPERS.has(normalized);
}
function defaultSpawnProcess(command, args) {
    return spawn(command, [...args], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
    });
}
function resolvePowerShellPath() {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    return path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}
function resolveAllNull(resolvers) {
    for (const list of resolvers.values()) {
        for (const resolve of list)
            resolve(null);
    }
}
class PersistentWindowsProcessProbe {
    constructor(options) {
        this.child = null;
        this.readyPromise = null;
        this.resolveReady = null;
        this.warmupTimer = null;
        this.stdoutBuffer = '';
        this.nextRequestId = 1;
        this.inflightBatches = new Map();
        this.queuedResolvers = new Map();
        this.flushScheduled = false;
        this.spawnProc = options.spawnProcess ?? defaultSpawnProcess;
        this.warmupTimeoutMs = options.warmupTimeoutMs ?? WARMUP_TIMEOUT_MS;
        this.queryTimeoutMs = options.queryTimeoutMs ?? QUERY_TIMEOUT_MS;
        this.encodedScript = Buffer.from(WINDOWS_PROBE_DAEMON_SCRIPT, 'utf16le').toString('base64');
    }
    warmUp() {
        void this.ensureReady();
    }
    probe(shellPid) {
        return new Promise((resolve) => {
            const list = this.queuedResolvers.get(shellPid) ?? [];
            list.push(resolve);
            this.queuedResolvers.set(shellPid, list);
            if (!this.flushScheduled) {
                this.flushScheduled = true;
                queueMicrotask(() => this.flushQueued());
            }
        });
    }
    dispose() {
        resolveAllNull(this.queuedResolvers);
        this.queuedResolvers.clear();
        this.teardownWorker();
    }
    flushQueued() {
        this.flushScheduled = false;
        if (this.queuedResolvers.size === 0)
            return;
        const snapshot = new Map(this.queuedResolvers);
        this.queuedResolvers.clear();
        void this.dispatchBatch(snapshot);
    }
    async dispatchBatch(resolvers) {
        const ready = await this.ensureReady();
        const activeChild = this.child;
        if (!ready || !activeChild?.stdin) {
            resolveAllNull(resolvers);
            return;
        }
        const reqId = String(this.nextRequestId++);
        const pids = [...resolvers.keys()];
        const timer = setTimeout(() => this.teardownWorker(), this.queryTimeoutMs);
        timer.unref?.();
        this.inflightBatches.set(reqId, { resolvers, timer });
        try {
            activeChild.stdin.write(`${reqId} ${pids.join(',')}\n`);
        }
        catch {
            this.teardownWorker();
        }
    }
    ensureReady() {
        if (this.readyPromise)
            return this.readyPromise;
        this.readyPromise = new Promise((resolve) => {
            this.resolveReady = resolve;
            this.startWorkerProcess(resolve);
        });
        return this.readyPromise;
    }
    startWorkerProcess(onInitialResolve) {
        let proc;
        try {
            proc = this.spawnProc(resolvePowerShellPath(), [
                '-NoLogo',
                '-NoProfile',
                '-EncodedCommand',
                this.encodedScript,
            ]);
        }
        catch {
            this.resolveReady = null;
            this.readyPromise = null;
            onInitialResolve(false);
            return;
        }
        this.child = proc;
        proc.unref?.();
        // Keep a permanent error sink on stdin so async EPIPE during or after
        // teardown can never escape as an uncaught stream error in Main.
        proc.stdin?.on('error', swallowStreamError);
        proc.stdin?.on('error', () => {
            if (this.child === proc)
                this.teardownWorker();
        });
        proc.stdout?.setEncoding?.('utf8');
        proc.stdout?.on('data', (chunk) => this.handleStdoutChunk(chunk));
        proc.once('error', () => this.teardownWorker());
        proc.once('exit', () => this.teardownWorker());
        this.warmupTimer = setTimeout(() => this.teardownWorker(), this.warmupTimeoutMs);
        this.warmupTimer.unref?.();
    }
    handleStdoutChunk(chunk) {
        this.stdoutBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        let newlineIdx = this.stdoutBuffer.indexOf('\n');
        while (newlineIdx !== -1) {
            const line = this.stdoutBuffer.slice(0, newlineIdx);
            this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
            this.handleLine(line);
            newlineIdx = this.stdoutBuffer.indexOf('\n');
        }
    }
    handleLine(rawLine) {
        const line = rawLine.trim();
        if (!line)
            return;
        if (line === READY_MARKER) {
            if (this.warmupTimer !== null) {
                clearTimeout(this.warmupTimer);
                this.warmupTimer = null;
            }
            const done = this.resolveReady;
            this.resolveReady = null;
            done?.(true);
            return;
        }
        this.settleBatchLine(line);
    }
    settleBatchLine(line) {
        const spaceIdx = line.indexOf(' ');
        if (spaceIdx <= 0)
            return;
        const reqId = line.slice(0, spaceIdx);
        const batch = this.inflightBatches.get(reqId);
        if (!batch)
            return;
        this.inflightBatches.delete(reqId);
        clearTimeout(batch.timer);
        const parsed = parseBatchPayload(line.slice(spaceIdx + 1));
        for (const [pid, list] of batch.resolvers.entries()) {
            const value = parsed[String(pid)];
            const name = typeof value === 'string' && value.trim() ? value.trim() : null;
            for (const resolve of list)
                resolve(name);
        }
    }
    teardownWorker() {
        if (this.warmupTimer !== null) {
            clearTimeout(this.warmupTimer);
            this.warmupTimer = null;
        }
        const pendingReady = this.resolveReady;
        this.resolveReady = null;
        this.readyPromise = null;
        this.stdoutBuffer = '';
        const proc = this.child;
        this.child = null;
        if (proc) {
            proc.removeAllListeners();
            proc.stdin?.on('error', swallowStreamError);
            try {
                proc.stdin?.end();
            }
            catch {
                // Ignore broken pipe during teardown.
            }
            try {
                proc.kill();
            }
            catch {
                // Process may already have exited.
            }
        }
        pendingReady?.(false);
        for (const batch of this.inflightBatches.values()) {
            clearTimeout(batch.timer);
            resolveAllNull(batch.resolvers);
        }
        this.inflightBatches.clear();
    }
}
function parseBatchPayload(rawJson) {
    try {
        const json = JSON.parse(rawJson);
        if (json && typeof json === 'object')
            return json;
    }
    catch {
        // Malformed line resolves every PID in this batch as null.
    }
    return {};
}
export function createWindowsChildProcessProbe(options = {}) {
    return new PersistentWindowsProcessProbe(options);
}
