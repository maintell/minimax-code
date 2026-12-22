import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { remapTaskCompletionPathsInTx } from '../../../assignment-tasks/repo/drizzle.js';
import { logger } from '../../../../../infra/logging/logger.js';
import { deleteBunnySetting, readBunnySetting, writeBunnySetting, } from '../../../../../infra/db/bunny-store.js';
import { sessions } from '../../../../../infra/db/schema/sessions.js';
import { relocatePathPrefix } from './space-ledger.js';
const PENDING_TASK_DIR_MOVES_KEY = 'pending_task_dir_moves';
export function readPendingTaskDirectoryMoves(bunnyDb) {
    const raw = readBunnySetting(bunnyDb, PENDING_TASK_DIR_MOVES_KEY);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
}
export function tryRealpathSync(target) {
    try {
        return existsSync(target) ? realpathSync(target) : undefined;
    }
    catch {
        return undefined;
    }
}
export function commitRelocatedTaskCompletions(tx, sessionIds, nowMs) {
    const pending = readPendingTaskDirectoryMoves(tx);
    for (const sessionId of sessionIds) {
        const move = pending[sessionId];
        if (!move)
            continue;
        const realToDir = move.realFromDir ? tryRealpathSync(move.toDir) : undefined;
        remapTaskCompletionPathsInTx(tx, sessionId, (value) => {
            if (!path.isAbsolute(value))
                return value;
            const normalized = path.normalize(value);
            let mapped = relocatePathPrefix(normalized, move.fromDir, move.toDir);
            if (mapped === normalized && move.realFromDir && realToDir) {
                mapped = relocatePathPrefix(normalized, move.realFromDir, realToDir);
            }
            return mapped === normalized ? value : mapped;
        }, nowMs);
    }
}
export function recordPendingTaskDirectoryMove(bunnyDb, entry) {
    if (!bunnyDb)
        return;
    const map = readPendingTaskDirectoryMoves(bunnyDb);
    map[entry.sessionId] = entry;
    writeBunnySetting(bunnyDb, PENDING_TASK_DIR_MOVES_KEY, map);
}
export function clearPendingTaskDirectoryMoves(bunnyDb, sessionIds) {
    if (!bunnyDb || sessionIds.length === 0)
        return;
    const map = readPendingTaskDirectoryMoves(bunnyDb);
    let changed = false;
    for (const id of sessionIds) {
        if (id in map) {
            delete map[id];
            changed = true;
        }
    }
    if (!changed)
        return;
    if (Object.keys(map).length === 0) {
        deleteBunnySetting(bunnyDb, PENDING_TASK_DIR_MOVES_KEY);
    }
    else {
        writeBunnySetting(bunnyDb, PENDING_TASK_DIR_MOVES_KEY, map);
    }
}
export function collectSessionsSharingTaskDirectory(db, rootSessionId, oldTaskDir, realOldDir) {
    const allRows = db.select().from(sessions).all();
    const byParent = new Map();
    for (const row of allRows) {
        if (row.parentSessionId) {
            const list = byParent.get(row.parentSessionId) ?? [];
            list.push(row);
            byParent.set(row.parentSessionId, list);
        }
    }
    const descendants = new Set([rootSessionId]);
    const queue = [rootSessionId];
    while (queue.length > 0) {
        const cur = queue.shift();
        if (!cur)
            continue;
        for (const child of byParent.get(cur) ?? []) {
            if (!descendants.has(child.sessionId)) {
                descendants.add(child.sessionId);
                queue.push(child.sessionId);
            }
        }
    }
    const matchesDir = (dir) => {
        if (!dir)
            return false;
        if (relocatePathPrefix(dir, oldTaskDir, '__probe__') !== dir)
            return true;
        if (realOldDir && realOldDir !== oldTaskDir) {
            return relocatePathPrefix(dir, realOldDir, '__probe__') !== dir;
        }
        return false;
    };
    return allRows.filter((row) => row.sessionId === rootSessionId ||
        (descendants.has(row.sessionId) &&
            (row.workspaceDir === null || matchesDir(row.workspaceDir))) ||
        matchesDir(row.workspaceDir));
}
export async function runActionsSafely(actions, context = 'space-atomic-op') {
    for (const act of actions) {
        try {
            await act();
        }
        catch (error) {
            logger.warn({ context, error: error instanceof Error ? error.message : String(error) }, 'Space atomic operation cleanup or rollback step failed; startup reconciliation will verify consistency');
        }
    }
}
export async function runUndoStack(undos, context = 'space-atomic-op-rollback') {
    await runActionsSafely([...undos].reverse(), context);
}
//# sourceMappingURL=task-relocation-pending.js.map