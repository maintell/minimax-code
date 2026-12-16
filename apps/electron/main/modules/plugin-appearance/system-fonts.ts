import { execFile } from "node:child_process";
import path from "node:path";
import { isSafeSystemFontName, SYSTEM_FONT_LIST_LIMIT, SYSTEM_FONT_LIST_TIMEOUT_MS } from "@mavis/shared/desktop-appearance";
import logger from "../../utils/logger";
import { pluginAppearanceSystemFontFault } from "./startup-fault";
/**
 * Font families installed on this computer, for the font menus of the plugin settings area
 * (spec 2.5a–2.5c, verify R51). Listed in the main process with a system command, because the
 * renderer's local font access needs a user gesture and a permission. The first request runs the
 * command; a successful result is kept for this run, a failure is not (the next request tries
 * again). A request answers `available: false` after SYSTEM_FONT_LIST_TIMEOUT_MS at the latest;
 * the command itself may run up to SYSTEM_FONT_COMMAND_TIMEOUT_MS, so a slow listing still
 * finishes in the background and serves the next request.
 * The same command also tells which families can draw both Chinese and English, for the UI font
 * menu.
 */
/**
 * How long the listing command may run before it is killed. Longer than the 3 seconds a request
 * waits (SYSTEM_FONT_LIST_TIMEOUT_MS), so a computer that lists slowly still gets its fonts on the
 * next request; still finite, so a hung command does not stay around.
 */
export let SYSTEM_FONT_COMMAND_TIMEOUT_MS = 30000;
export let UNAVAILABLE_SYSTEM_FONTS = Object.freeze({
    available: false,
    families: [],
    truncated: false,
});
/**
 * macOS: every family, plus the families of the font descriptors whose character set covers both
 * Chinese characters and Latin letters and digits (one Core Text match, no per-font loading).
 * `chinese` is null when the match fails.
 */
const MAC_SCRIPT = [
    'ObjC.import("AppKit")',
    'var families = ObjC.deepUnwrap($.NSFontManager.sharedFontManager.availableFontFamilies)',
    'var chinese = []',
    'try {',
    '  var key = "NSCTFontCharacterSetAttribute"',
    '  var probe = $.NSFontDescriptor.fontDescriptorWithFontAttributes($.NSDictionary.dictionaryWithObjectForKey($.NSCharacterSet.characterSetWithCharactersInString("\u4e2d\u6587\u5b57\u4f53AZaz09"), key))',
    '  var matches = probe.matchingFontDescriptorsWithMandatoryKeys($.NSSet.setWithObject(key))',
    '  for (var i = 0; i < matches.count; i++) {',
    '    var family = matches.objectAtIndex(i).objectForKey("NSFontFamilyAttribute")',
    '    if (family) chinese.push(ObjC.unwrap(family))',
    '  }',
    '} catch (error) { chinese = null }',
    'JSON.stringify({ families: families, chinese: chinese })',
].join('\n');
/**
 * Windows: every family, plus the families that have a Chinese name (zh-CN, zh-TW, zh-HK) or a
 * name written in Chinese characters; fonts that can draw Chinese carry one, and they also carry
 * Latin letters. `chinese` is null when that check fails.
 */
const WINDOWS_SCRIPT = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Drawing',
    '$collection = New-Object System.Drawing.Text.InstalledFontCollection',
    '$names = @($collection.Families | ForEach-Object { $_.Name })',
    "try { $chinese = @(foreach ($family in $collection.Families) { $english = $family.GetName(1033); $localized = @(@(2052, 1028, 3076) | ForEach-Object { $family.GetName($_) } | Where-Object { $_ -ne $english }); if ($family.Name -match '\\p{IsCJKUnifiedIdeographs}' -or $localized.Count -gt 0) { $family.Name } }) } catch { $chinese = $null }",
    'ConvertTo-Json -Compress -InputObject @{ families = $names; chinese = $chinese }',
].join('; ');
/**
 * Windows PowerShell from the system directory, not whatever `powershell.exe` comes first on
 * PATH; the same as the other PowerShell callers of the main process.
 */
function trustedWindowsPowerShell(env) {
    const systemRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
    return path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}
/** The listing command for a platform; null where none is supported. */
export function systemFontCommand(platform, env = process.env) {
    if (platform === 'darwin') {
        return { file: '/usr/bin/osascript', args: ['-l', 'JavaScript', '-e', MAC_SCRIPT] };
    }
    if (platform === 'win32') {
        return {
            file: trustedWindowsPowerShell(env),
            args: [
                '-NoProfile',
                '-NonInteractive',
                '-ExecutionPolicy',
                'Bypass',
                '-Command',
                WINDOWS_SCRIPT,
            ],
        };
    }
    return null;
}
/**
 * Symbol fonts cannot be used for text (spec 2.5b). Exact names (case-insensitive), so text fonts
 * like "Symbol Neu for Powerline" stay listed.
 */
const SYMBOL_FAMILY_NAMES = new Set([
    'Symbol',
    'Apple Symbols',
    'Apple Color Emoji',
    'Marlett',
    'Segoe MDL2 Assets',
    'Segoe Fluent Icons',
    'Segoe UI Symbol',
    'Segoe UI Emoji',
    'HoloLens MDL2 Assets',
    'Bookshelf Symbol 7',
    'MS Reference Specialty',
    'MS Outlook',
    'LastResort',
    'Last Resort',
].map((name) => name.toLowerCase()));
/**
 * Whole words that mark emoji, Braille, dingbat/icon and ornament families anywhere in the name
 * (`Bodoni Ornaments`, `Hoefler Text Ornaments`).
 */
const SYMBOL_FAMILY_WORDS = /(?:^|[\s_-])(?:emoji|braille|dingbats|webdings|wingdings|icons|ornaments)(?:$|[\s_\-\d])/i;
export function isSymbolFontFamily(name) {
    return SYMBOL_FAMILY_NAMES.has(name.toLowerCase()) || SYMBOL_FAMILY_WORDS.test(name);
}
/** A JSON array of names, or one name for one font (PowerShell unwraps one-item arrays). */
function nameList(value) {
    if (typeof value === 'string')
        return [value];
    if (!Array.isArray(value))
        return null;
    return value.filter((name) => typeof name === 'string');
}
/**
 * The command output: `{ families, chinese }`, or (fault replacement, older command) only the
 * family names.
 */
export function parseSystemFontOutput(stdout) {
    let parsed;
    try {
        parsed = JSON.parse(stdout.trim());
    }
    catch {
        return null;
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed;
        const names = nameList(record.families);
        return names ? { names, chinese: nameList(record.chinese) } : null;
    }
    const names = nameList(parsed);
    return names ? { names, chinese: null } : null;
}
/**
 * Drop hidden (leading dot), symbol and unstorable names; de-duplicate case-insensitively; sort
 * by name; keep the first SYSTEM_FONT_LIST_LIMIT. `chinese` (when known) marks which of them can
 * draw both Chinese and English; those are listed in full in `chineseLatinFamilies`.
 */
export function normalizeSystemFontFamilies(names, chinese = null) {
    const seen = new Set();
    const families = [];
    for (const raw of names) {
        const name = typeof raw === 'string' ? raw.trim() : '';
        if (!name || name.startsWith('.') || !isSafeSystemFontName(name) || isSymbolFontFamily(name)) {
            continue;
        }
        const key = name.toLowerCase();
        if (seen.has(key))
            continue;
        seen.add(key);
        families.push(name);
    }
    families.sort((left, right) => left.localeCompare(right));
    const truncated = families.length > SYSTEM_FONT_LIST_LIMIT;
    const list = {
        available: true,
        families: truncated ? families.slice(0, SYSTEM_FONT_LIST_LIMIT) : families,
        truncated,
    };
    if (chinese) {
        const keys = new Set(chinese.map((name) => name.trim().toLowerCase()));
        list.chineseLatinFamilies = families
            .filter((name) => keys.has(name.toLowerCase()))
            .slice(0, SYSTEM_FONT_LIST_LIMIT);
    }
    return list;
}
export function createSystemFontLister(deps) {
    const timeoutMs = deps.timeoutMs ?? SYSTEM_FONT_LIST_TIMEOUT_MS;
    const commandTimeoutMs = Math.max(timeoutMs, deps.commandTimeoutMs ?? SYSTEM_FONT_COMMAND_TIMEOUT_MS);
    let cached = null;
    let inflight = null;
    const enumerate = async () => {
        const fault = deps.readFault();
        if (fault?.delayMs)
            await deps.sleep(fault.delayMs);
        if (fault?.fail) {
            deps.log('[SystemFonts] test-fault list-failed');
            return UNAVAILABLE_SYSTEM_FONTS;
        }
        let names;
        let chinese = null;
        if (fault?.replace) {
            names = [...fault.replace];
        }
        else {
            const command = systemFontCommand(deps.platform);
            if (!command)
                return UNAVAILABLE_SYSTEM_FONTS;
            const parsed = parseSystemFontOutput(await deps.run(command, commandTimeoutMs));
            if (!parsed) {
                deps.log('[SystemFonts] list failed: unreadable output');
                return UNAVAILABLE_SYSTEM_FONTS;
            }
            names = parsed.names;
            chinese = parsed.chinese;
        }
        return normalizeSystemFontFamilies([...names, ...(fault?.extra ?? [])], chinese);
    };
    const start = () => {
        inflight ?? (inflight = enumerate()
            .catch((error) => {
            deps.log(`[SystemFonts] list failed: ${error instanceof Error ? error.message : String(error)}`);
            return UNAVAILABLE_SYSTEM_FONTS;
        })
            .then((result) => {
            // A late success still helps the next request; a failure is tried again next time.
            if (result.available)
                cached = result;
            inflight = null;
            return result;
        }));
        return inflight;
    };
    return {
        list() {
            if (cached)
                return Promise.resolve(cached);
            const work = start();
            return new Promise((resolve) => {
                const timer = setTimeout(() => {
                    deps.log(`[SystemFonts] list timed out after ${timeoutMs} ms`);
                    resolve(UNAVAILABLE_SYSTEM_FONTS);
                }, timeoutMs);
                void work.then((result) => {
                    clearTimeout(timer);
                    resolve(result);
                });
            });
        },
    };
}
function runCommand(command, timeoutMs) {
    return new Promise((resolve, reject) => {
        execFile(command.file, command.args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
            if (error)
                reject(error);
            else
                resolve(stdout);
        });
    });
}
let defaultLister = null;
/** The process-wide lister used by the plugin appearance IPC. */
export function listSystemFonts() {
    defaultLister ?? (defaultLister = createSystemFontLister({
        platform: process.platform,
        run: runCommand,
        readFault: () => pluginAppearanceSystemFontFault(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        log: (message) => logger.info(message),
    }));
    return defaultLister.list();
}
