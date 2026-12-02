import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { renameSettled } from '../desktop-lock.js';
/**
 * The user's choice "Use my desktop when the background desktop isn't available", kept per
 * profile next to the host's own files. On by default when there is no file, as before the
 * background desktop existed; an explicit off makes Computer Use refuse to run on the user's own
 * desktop when the background desktop isn't available. A file that is there but cannot be read or
 * holds no choice counts as off, like the list of conversations let through: it may hold an
 * explicit off, and the switch in the settings shows off until the user turns it on again.
 */
function preferenceFile(dataDir) {
    return path.join(dataDir, 'shadow-desktop', 'use-host-desktop.json');
}
/** Conversations the user let use their own desktop once, until the background desktop works. */
function sessionsFile(dataDir) {
    return path.join(dataDir, 'shadow-desktop', 'host-desktop-sessions.json');
}
// Old conversations rarely come back while the background desktop waits for a new sign-in.
const MAX_HOST_DESKTOP_SESSIONS = 100;
/** The saved choice, or undefined when the file holds none (damaged). */
function parse(text) {
    try {
        const value = JSON.parse(text);
        const saved = typeof value === 'object' && value !== null
            ? value.useHostDesktop
            : undefined;
        return typeof saved === 'boolean' ? saved : undefined;
    }
    catch {
        return undefined;
    }
}
function missing(error) {
    return error?.code === 'ENOENT';
}
/**
 * Synchronous: read only when the background desktop isn't available, before dispatch.
 * `undefined` means the user never chose (no file). A file that cannot be read or holds no choice
 * counts as off; `onUnreadable` gets why (the read error code, or `damaged`).
 */
export function readHostDesktopChoiceSync(dataDir, onUnreadable) {
    let text;
    try {
        text = readFileSync(preferenceFile(dataDir), 'utf8');
    }
    catch (error) {
        if (missing(error))
            return undefined;
        onUnreadable?.(error?.code ?? 'unreadable');
        return false;
    }
    const saved = parse(text);
    if (saved === undefined)
        onUnreadable?.('damaged');
    return saved ?? false;
}
export async function readHostDesktopChoice(dataDir) {
    try {
        return parse(await readFile(preferenceFile(dataDir), 'utf8')) ?? false;
    }
    catch (error) {
        return missing(error) ? undefined : false;
    }
}
export function readUseHostDesktopSync(dataDir) {
    return readHostDesktopChoiceSync(dataDir) ?? true;
}
export async function readUseHostDesktop(dataDir) {
    return (await readHostDesktopChoice(dataDir)) ?? true;
}
let temporaries = 0;
async function writeJson(file, value) {
    await mkdir(path.dirname(file), { recursive: true });
    // Unique per write: two writes from one process must not share a temporary file.
    temporaries += 1;
    const temporary = `${file}.${process.pid}.${temporaries}.tmp`;
    try {
        await writeFile(temporary, JSON.stringify(value), 'utf8');
        await renameSettled(temporary, file);
    }
    catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
    }
}
export async function writeUseHostDesktop(dataDir, useHostDesktop) {
    await writeJson(preferenceFile(dataDir), { useHostDesktop });
}
function parseSessions(text) {
    try {
        const value = JSON.parse(text);
        const sessions = typeof value === 'object' && value !== null
            ? value.sessions
            : undefined;
        return Array.isArray(sessions)
            ? sessions.filter((session) => typeof session === 'string')
            : [];
    }
    catch {
        return [];
    }
}
/** Synchronous, like the choice: an unreadable list allows no conversation. */
export function isHostDesktopAllowedForSessionSync(dataDir, sessionId) {
    try {
        return parseSessions(readFileSync(sessionsFile(dataDir), 'utf8')).includes(sessionId);
    }
    catch {
        return false;
    }
}
/**
 * One change to a list at a time: conversations allowed together must all stay on it. Only the
 * Electron main process writes the list, so a queue in this process is enough.
 */
const sessionWrites = new Map();
/** "Use my desktop this time": only this conversation, and only while the user never chose. */
export async function allowHostDesktopForSession(dataDir, sessionId) {
    const file = sessionsFile(dataDir);
    const write = (sessionWrites.get(file) ?? Promise.resolve()).then(() => addHostDesktopSession(file, sessionId));
    const settled = write.catch(() => undefined);
    sessionWrites.set(file, settled);
    try {
        await write;
    }
    finally {
        if (sessionWrites.get(file) === settled)
            sessionWrites.delete(file);
    }
}
async function addHostDesktopSession(file, sessionId) {
    let sessions = [];
    try {
        sessions = parseSessions(await readFile(file, 'utf8'));
    }
    catch {
        // A missing or unreadable list starts empty.
    }
    await writeJson(file, {
        sessions: [...sessions.filter((session) => session !== sessionId), sessionId].slice(-MAX_HOST_DESKTOP_SESSIONS),
    });
}
//# sourceMappingURL=host-desktop-preference.js.map