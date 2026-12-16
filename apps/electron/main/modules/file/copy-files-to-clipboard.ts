import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
let onClipboardFilesReplaced = null;
/** Registers a callback notified before local workspace files replace the system clipboard. */
export function setOnClipboardFilesReplaced(listener) {
    onClipboardFilesReplaced = listener;
}
// Use native file lists so receiving applications can paste attachments with their original bytes.
const MAC_COPY_FILES = `ObjC.import('AppKit');
function run(paths) {
  const files = $.NSMutableArray.alloc.init;
  for (const path of paths) files.addObject($.NSURL.fileURLWithPath(path));
  const board = $.NSPasteboard.generalPasteboard;
  board.clearContents;
  if (!board.writeObjects(files)) throw Error('Pasteboard write failed');
}`;
const MAC_READ_FILES = `ObjC.import('AppKit');
function run() {
  const board = $.NSPasteboard.generalPasteboard;
  const opts = $.NSDictionary.dictionaryWithObjectForKey(
    $(true),
    $.NSPasteboardURLReadingFileURLsOnlyKey
  );
  const urls = board.readObjectsForClassesOptions($([$.NSURL]), opts);
  const out = [];
  if (urls && !urls.isNil()) {
    const count = urls.count;
    for (let i = 0; i < count; i++) {
      const fileUrl = urls.objectAtIndex(i).filePathURL;
      const p = fileUrl && !fileUrl.isNil() ? fileUrl.path : null;
      if (p && !p.isNil()) out.push(ObjC.unwrap(p));
    }
  }
  return JSON.stringify(out);
}`;
const WINDOWS_COPY_FILES = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$paths = [System.Collections.Specialized.StringCollection]::new()
$paths.AddRange([string[]](ConvertFrom-Json ([Console]::In.ReadToEnd())))
[System.Windows.Forms.Clipboard]::SetFileDropList($paths)
`;
const WINDOWS_READ_FILES = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$list = [System.Windows.Forms.Clipboard]::GetFileDropList()
$out = @()
if ($null -ne $list) {
  foreach ($item in $list) { $out += [string]$item }
}
ConvertTo-Json -Compress -InputObject @($out)
`;
const CLIPBOARD_STAT_BATCH_SIZE = 32;
export async function copyWorkspaceFilesToClipboard(workspaceDir, relativePaths) {
    const root = await realpath(workspaceDir);
    const files = await Promise.all(relativePaths.map(async (relativePath) => {
        if (path.isAbsolute(relativePath))
            throw new Error('Expected a workspace-relative path');
        const file = await realpath(path.resolve(root, relativePath));
        const relative = path.relative(root, file);
        if (!relative ||
            relative === '..' ||
            relative.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relative) ||
            !(await stat(file)).isFile()) {
            throw new Error('Expected a file within the session workspace');
        }
        return file;
    }));
    await writeFileListToClipboard(files);
    onClipboardFilesReplaced?.();
}
/** Put absolute paths of files on this Desktop on the system clipboard as a native file list. */
export async function writeFileListToClipboard(files) {
    if (process.platform === 'darwin') {
        await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_COPY_FILES, ...files], { timeout: 5000 });
        return;
    }
    if (process.platform !== 'win32')
        throw new Error('File clipboard unavailable');
    const executable = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)\n' + WINDOWS_COPY_FILES;
    const running = execFileAsync(executable, [
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64'),
    ], { timeout: 10000, windowsHide: true });
    running.child.stdin?.on('error', () => {
        /* execFile reports process startup failures. */
    });
    running.child.stdin?.end(JSON.stringify(files), 'utf8');
    await running;
}
export function parseClipboardFilePaths(stdout) {
    const trimmed = stdout.trim();
    if (!trimmed)
        return [];
    const parsed = JSON.parse(trimmed);
    const raw = Array.isArray(parsed) ? parsed : typeof parsed === 'string' ? [parsed] : [];
    const seen = new Set();
    const paths = [];
    for (const entry of raw) {
        if (typeof entry !== 'string' ||
            !entry ||
            entry.includes('\0') ||
            !path.isAbsolute(entry) ||
            seen.has(entry)) {
            continue;
        }
        seen.add(entry);
        paths.push(entry);
    }
    return paths;
}
/** Read existing regular file paths from the Desktop system clipboard file list. */
export async function readFileListFromClipboard() {
    let stdout = '';
    if (process.platform === 'darwin') {
        ({ stdout } = await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_READ_FILES], { timeout: 5000 }));
    }
    else if (process.platform === 'win32') {
        const executable = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        ({ stdout } = await execFileAsync(executable, [
            '-NoProfile',
            '-NonInteractive',
            '-STA',
            '-EncodedCommand',
            Buffer.from(WINDOWS_READ_FILES, 'utf16le').toString('base64'),
        ], { timeout: 10000, windowsHide: true }));
    }
    else {
        return [];
    }
    const candidates = parseClipboardFilePaths(stdout);
    const files = [];
    for (let offset = 0; offset < candidates.length; offset += CLIPBOARD_STAT_BATCH_SIZE) {
        const batch = candidates.slice(offset, offset + CLIPBOARD_STAT_BATCH_SIZE);
        const checked = await Promise.all(batch.map(async (candidate) => {
            try {
                return (await stat(candidate)).isFile() ? candidate : null;
            }
            catch {
                // Skip deleted or unreadable paths.
                return null;
            }
        }));
        for (const file of checked) {
            if (file)
                files.push(file);
        }
    }
    return files;
}
