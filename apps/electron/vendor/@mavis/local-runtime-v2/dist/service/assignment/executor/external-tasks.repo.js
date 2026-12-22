import { and, eq, inArray, lte } from 'drizzle-orm';
import { readPeerMeta, writePeerMeta } from './identity.js';
import { assignmentExecutorTasks, assignmentPeerMeta } from '../../../infra/db/schema/bunny-store.js';
const SESSION_MARK_BATCH_SIZE = 500;
/**
 * Persists external assignments dispatched from another Desktop's Bunny into the isolated
 * `assignment_executor_tasks` table. Never touches this machine's own Bunny task ledger, and
 * guards read paths with `storeGate.hasData()` so hosts with no external tasks never create
 * `bunny.sqlite` eagerly.
 */
export class ExternalAssignmentTasksRepository {
    db;
    storeGate;
    loadedIndex = false;
    knownSessionIds = new Set();
    constructor(db, storeGate) {
        this.db = db;
        this.storeGate = storeGate;
    }
    hasSync(sessionId) {
        return this.knownSessionIds.has(sessionId);
    }
    async has(sessionId) {
        return this.hasSync(sessionId);
    }
    async get(sessionId) {
        if (!this.hasSync(sessionId) || !this.canReadStore())
            return undefined;
        const row = this.db
            .select()
            .from(assignmentExecutorTasks)
            .where(eq(assignmentExecutorTasks.sessionId, sessionId))
            .get();
        if (!row)
            return undefined;
        this.knownSessionIds.add(row.sessionId);
        return decodeTaskRow(row);
    }
    /** Display only. External tasks must never enter this host's scheduling or permission ledger. */
    sessionMarks(sessionIds) {
        const marks = new Map();
        const ids = sessionIds.filter((id) => this.hasSync(id));
        if (!ids.length || !this.canReadStore())
            return marks;
        const table = assignmentExecutorTasks;
        for (let offset = 0; offset < ids.length; offset += SESSION_MARK_BATCH_SIZE) {
            const rows = this.db
                .select({
                id: table.sessionId,
                coordinator: table.coordinatorJson,
                at: table.createdAtMs,
                state: table.state,
            })
                .from(table)
                .where(inArray(table.sessionId, ids.slice(offset, offset + SESSION_MARK_BATCH_SIZE)))
                .all();
            for (const row of rows) {
                const origin = parseJson(row.coordinator, null);
                if (typeof origin?.sessionId !== 'string' ||
                    !origin.sessionId ||
                    typeof origin.agentName !== 'string' ||
                    !origin.agentName)
                    continue;
                marks.set(row.id, {
                    assignerSessionId: origin.sessionId,
                    assignerAgentName: origin.agentName,
                    assignedAt: row.at,
                    reportBack: row.state === 'running',
                    via: 'external',
                    depth: 1,
                });
            }
        }
        return marks;
    }
    insert(task, initialSubmission) {
        this.storeGate?.open();
        this.db.transaction((tx) => {
            tx.insert(assignmentExecutorTasks)
                .values({
                sessionId: task.sessionId,
                coordinatorId: task.coordinatorId,
                coordinatorJson: JSON.stringify(task.coordinator),
                projectDir: task.projectDir,
                workspaceDir: task.workspaceDir,
                runLocation: task.runLocation,
                permissionMode: task.permissionMode ?? null,
                reminderJson: JSON.stringify(task.reminder),
                skillsJson: JSON.stringify(task.skills),
                state: task.state,
                createdAtMs: task.createdAtMs,
                closedAtMs: task.closedAtMs ?? null,
            })
                .run();
            if (initialSubmission) {
                const value = JSON.stringify(initialSubmission);
                tx.insert(assignmentPeerMeta)
                    .values({ key: initialSubmissionKey(task.sessionId), value })
                    .onConflictDoUpdate({ target: assignmentPeerMeta.key, set: { value } })
                    .run();
            }
        });
        this.knownSessionIds.add(task.sessionId);
    }
    pendingInitialSubmission(sessionId) {
        const raw = readPeerMeta(this.db, initialSubmissionKey(sessionId));
        // Absence is a legacy task. Only an explicitly saved pending request may be replayed.
        return raw ? JSON.parse(raw) : undefined;
    }
    confirmInitialSubmission(sessionId) {
        writePeerMeta(this.db, initialSubmissionKey(sessionId), '');
    }
    updateReminder(sessionId, reminder) {
        if (!this.canReadStore())
            return;
        this.db
            .update(assignmentExecutorTasks)
            .set({ reminderJson: JSON.stringify(reminder) })
            .where(eq(assignmentExecutorTasks.sessionId, sessionId))
            .run();
    }
    markClosed(sessionId, state, closedAtMs) {
        if (!this.canReadStore())
            return false;
        const result = this.db
            .update(assignmentExecutorTasks)
            .set({ state, closedAtMs })
            .where(eq(assignmentExecutorTasks.sessionId, sessionId))
            .run();
        return result.changes > 0;
    }
    reopenCompleted(sessionId, startedAtMs) {
        if (!this.canReadStore())
            return;
        const table = assignmentExecutorTasks;
        this.db
            .update(table)
            .set({ state: 'running', closedAtMs: null })
            .where(and(eq(table.sessionId, sessionId), eq(table.state, 'completed'), lte(table.closedAtMs, startedAtMs)))
            .run();
    }
    delete(sessionId) {
        if (!this.hasSync(sessionId) || !this.canReadStore())
            return;
        this.db
            .delete(assignmentExecutorTasks)
            .where(eq(assignmentExecutorTasks.sessionId, sessionId))
            .run();
        this.knownSessionIds.delete(sessionId);
    }
    listRunning() {
        if (!this.canReadStore())
            return [];
        const rows = this.db
            .select()
            .from(assignmentExecutorTasks)
            .where(eq(assignmentExecutorTasks.state, 'running'))
            .all();
        for (const row of rows)
            this.knownSessionIds.add(row.sessionId);
        return rows.map(decodeTaskRow);
    }
    /** Load persisted ownership outside ordinary Session reads and event handling. */
    initializeIndex() {
        if (!this.canReadStore() || this.loadedIndex)
            return;
        const rows = this.db
            .select({ sessionId: assignmentExecutorTasks.sessionId })
            .from(assignmentExecutorTasks)
            .all();
        for (const row of rows)
            this.knownSessionIds.add(row.sessionId);
        this.loadedIndex = true;
    }
    canReadStore() {
        if (this.storeGate && (!this.storeGate.hasData() || this.storeGate.unavailable !== undefined)) {
            return false;
        }
        // Reading a method on a lazy db opens the store. Check availability again after it opens.
        return typeof this.db?.select === 'function' && this.storeGate?.unavailable === undefined;
    }
}
function decodeTaskRow(row) {
    const coordinator = parseJson(row.coordinatorJson, {
        coordinatorId: row.coordinatorId,
        deviceName: '',
        sessionId: '',
        agentName: 'bunny',
        agentDisplayName: 'Bunny',
    });
    const reminder = parseJson(row.reminderJson, {
        title: '',
        doneWhen: [],
    });
    const skills = parseJson(row.skillsJson, []);
    const state = row.state === 'running' ||
        row.state === 'completed' ||
        row.state === 'cancelled' ||
        row.state === 'taken_over'
        ? row.state
        : 'closed';
    return {
        sessionId: row.sessionId,
        coordinatorId: row.coordinatorId,
        coordinator,
        projectDir: row.projectDir,
        workspaceDir: row.workspaceDir,
        runLocation: row.runLocation,
        ...(row.permissionMode ? { permissionMode: row.permissionMode } : {}),
        reminder,
        skills: Array.isArray(skills) ? skills : [],
        state,
        createdAtMs: row.createdAtMs,
        ...(row.closedAtMs !== null ? { closedAtMs: row.closedAtMs } : {}),
    };
}
function parseJson(raw, fallback) {
    try {
        return JSON.parse(raw);
    }
    catch {
        return fallback;
    }
}
function initialSubmissionKey(sessionId) {
    return `initial_submission:${sessionId}`;
}
//# sourceMappingURL=external-tasks.repo.js.map