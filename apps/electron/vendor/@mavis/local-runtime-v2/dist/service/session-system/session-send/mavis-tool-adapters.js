import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
import { isCoordinatorAgent } from '@mavis/shared/agent-coordination';
import { logger } from '../../../infra/logging/logger.js';
import { resolveNestedTaskRefusal, resolveSessionForeignTarget, resolveShadowPreForkTask, resolveTaskToCoordinatorRefusal, } from '../../coordinator-text/index.js';
import { findSessionAncestor } from '../assignment-tasks/index.js';
import { createSessionWithFirstMessage } from './mavis-session-create.js';
import { interruptLocalSession } from './mavis-session-interrupt.js';
import { unreadableDispatchAttachments } from '../../../infra/conversation/dispatch-attachments.js';
import { describeSessionSendAdmission, sendToLocalSession } from './mavis-session-send.js';
import { sessionSendError } from './mavis-session-send-errors.js';
import { isAbortError } from './remote-sessions/device-source.js';
import { countRemoteSessionOp, localDeviceName, sendToRemoteSession, } from './remote-sessions/remote-session-send.js';
/**
 * The pre-fork task a swallowed send names. Its Session row may be missing: a slice that carries
 * only the task row (a ticket case keeps the Bunny conversation alone) existed in the real data
 * dir, so a missing row is not a 404 here. An archived one is refused the way a real send is.
 */
async function preForkTarget(deps, sessionId) {
    const target = await deps.getSessionById(sessionId);
    if (target?.archived)
        throw sessionSendError(`Session is archived: ${sessionId}`, {
            status: 409,
            code: 'SESSION_ARCHIVED',
            sessionId,
            reason: 'target-archived',
        });
    return target;
}
/** prepareAssignment's projectName: the Project the task belongs to (assignment projectDirectoryOf). */
function projectNameOf(
// The store decodes projectWorkspaceDir onto the record; the legacy type does not name it.
target) {
    if (target.isDefaultWorkspace)
        return { projectName: 'default' };
    const dir = target.projectWorkspaceDir ?? target.runLocation?.parentRepoDir ?? target.workspaceDir;
    return dir ? { projectName: basename(dir) } : {};
}
/** What the shadow writes down of a swallowed send (pre-fork-sends.jsonl). */
function preForkSendRecord(req, title, turnId) {
    return {
        atMs: Date.now(),
        tool: req.reportBack === true ? 'assignment_send' : 'session_send',
        callerSessionId: req.callerSessionId,
        ...(req.callerTurnId ? { callerTurnId: req.callerTurnId } : {}),
        sessionId: req.sessionId,
        ...(title ? { title } : {}),
        ...(req.reason ? { reason: req.reason } : {}),
        content: req.content,
        ...(req.attachments?.length ? { attachments: req.attachments.map(String) } : {}),
        turnId,
    };
}
/** The subagent execution a delivered send to the caller's own child reports. */
function preForkSubagent(target, callerSessionId, turnId) {
    if (!target || target.parentSessionId !== callerSessionId)
        return {};
    return {
        subagent_executions: [
            {
                agent_name: target.agentName,
                sub_session_id: target.sessionId,
                sub_turn_id: turnId,
                parent_session_id: callerSessionId,
                status: 'started',
            },
        ],
    };
}
/**
 * A send to a pre-fork task in a shadow host: written down and answered the way a delivered
 * send is answered, but nothing is admitted, so no round starts there with an empty history and
 * the user's real credentials. Refusing it instead pushed every compared version to open a new
 * task after its first try, which is the very choice the comparison looks at.
 */
async function swallowPreForkSend(deps, req, refuseTaskSend) {
    const target = await preForkTarget(deps, req.sessionId);
    // A delivered assignment_send to a queued, cancelled or taken-over task is refused
    // (prepareAssignment); a swallowed one meets the same refusal, so no version learns that
    // carrying on a finished task works.
    if (req.reportBack === true)
        await refuseTaskSend?.(req.sessionId);
    const turnId = randomUUID();
    const title = target?.title ?? '';
    deps.recordPreForkSend?.(preForkSendRecord(req, title, turnId));
    logger.info({ callerSessionId: req.callerSessionId, sessionId: req.sessionId, turnId }, 'Bunny shadow: recorded a send to a pre-fork task without delivering it');
    return {
        sessionId: req.sessionId,
        turnId,
        status: 'accepted',
        mode: 'activated',
        ...preForkSubagent(target, req.callerSessionId, turnId),
        note: describeSessionSendAdmission('activated'),
        // What prepareAssignment adds to a delivered assignment_send.
        ...(req.reportBack === true
            ? { reportBack: true, title, ...(target ? projectNameOf(target) : {}) }
            : {}),
    };
}
/**
 * How a shadow host treats the tasks that existed before the fork (see guardPreForkTasks); outside
 * one nothing is a pre-fork task and the assignment tools pass through unchanged.
 */
function shadowPreForkTasks(deps, ownTools) {
    const isPreForkTask = (sessionId) => deps.isPreForkTask?.(sessionId) === true;
    /** Pre-fork tasks the forked Bunny concluded here: they read as finished from then on. */
    const concluded = new Set();
    /** Refuses a pre-fork task in a shadow host; a no-op everywhere else. */
    const requireNotPreFork = (sessionId) => {
        if (sessionId === undefined || !isPreForkTask(sessionId))
            return;
        throw sessionSendError(resolveShadowPreForkTask(), {
            status: 403,
            code: 'BUNNY_SHADOW_PRE_FORK_TASK',
            sessionId,
            reason: 'shadow-pre-fork-task',
        });
    };
    /** A conclusion for a pre-fork task, accepted without touching the user's real task. */
    const concludePreFork = async (item) => {
        concluded.add(item.sessionId);
        deps.recordPreForkConclusion?.(item.sessionId);
        const target = await deps.getSessionById(item.sessionId);
        logger.info({ sessionId: item.sessionId }, 'Bunny shadow: accepted a conclusion for a pre-fork task without recording it');
        return {
            sessionId: item.sessionId,
            title: target?.title ?? '',
            summary: item.summary,
            revision: randomUUID(),
        };
    };
    return {
        isPreForkTask,
        requireNotPreFork,
        assignmentTools: deps.isPreForkTask
            ? guardPreForkTasks(ownTools, requireNotPreFork, { isPreForkTask, concludePreFork })
            : ownTools,
        /** A pre-fork task the slice carried without its Session row (a ticket case). */
        isRowless: async (sessionId) => isPreForkTask(sessionId) && !(await deps.getSessionById(sessionId)),
        /** What session_get answers for such a task; open unless done at the fork or here. */
        standIn: (sessionId) => preForkSessionStandIn(sessionId, deps.isOpenPreForkTask?.(sessionId) !== false && !concluded.has(sessionId)),
    };
}
/**
 * The coordinator's task a Session is, or sits under (a sub-Agent of a task, at any depth), or
 * undefined. A sub-Agent's result usually repeats what the task replies, so its Session is
 * screened as the task's own.
 */
async function owningTask(deps, isTask, sessionId) {
    if (isTask(sessionId))
        return sessionId;
    const get = (id) => deps.getSessionById(id);
    return (await findSessionAncestor(get, sessionId, (session) => isTask(session.sessionId)))
        ?.sessionId;
}
/**
 * Whether a read's page goes to the coordinator: the nearest Session on the reader's parent chain
 * that is a task or runs a coordinator Agent is a coordinator's (the coordinator itself or its own
 * sub-Agent), as the coordinator's Turn scope reads its standing. A task reading itself, its
 * sub-Agents and the user's other Sessions read as stored. A read with no Session behind it, or
 * whose chain cannot be followed to its root (a Session missing, a cycle, too deep), is screened.
 */
async function readsForCoordinator(deps, isTask, callerSessionId) {
    if (!callerSessionId)
        return true;
    const seen = {};
    const get = async (id) => {
        seen.last = await deps.getSessionById(id);
        return seen.last;
    };
    const anchor = await findSessionAncestor(get, callerSessionId, (session) => isTask(session.sessionId) || isCoordinatorAgent(deps.coordinationOf?.(session.agentName)));
    if (anchor)
        return !isTask(anchor.sessionId);
    // No anchor: the walk reached a root, or stopped short of one and cannot vouch for the reader.
    return !seen.last || Boolean(seen.last.parentSessionId);
}
/** The task a read's page is screened as, and the screen, when the page goes to the coordinator. */
async function readScreening(deps, task, req) {
    const { isTask, screen } = task;
    if (!screen || !isTask)
        return undefined;
    const owner = await owningTask(deps, isTask, req.sessionId);
    if (!owner || !(await readsForCoordinator(deps, isTask, req.callerSessionId)))
        return undefined;
    return { task: owner, screen };
}
/**
 * A task page through the write review. The review takes no signal, so the read checks its own:
 * a read stopped before the review sends nothing to it, and one stopped during it returns nothing.
 */
async function screenedPage(screen, taskId, read, signal) {
    signal?.throwIfAborted();
    const screened = [...(await screen(taskId, read.messages, read.view, read.callerSessionId))];
    signal?.throwIfAborted();
    return screened;
}
/**
 * A task's results reach Bunny only as its report (3.3). A message from the
 * task to a Bunny conversation would wake Bunny outside its wake sources.
 */
async function requireNotToBunny(deps, isTask, callerSessionId, sessionId) {
    if (!isTask(callerSessionId))
        return;
    const target = await deps.getSessionById(sessionId);
    if (!isBunnyAgentName(target?.agentName) || isTask(sessionId))
        return;
    throw sessionSendError(resolveTaskToCoordinatorRefusal(), {
        status: 403,
        code: 'ASSIGNMENT_TASK_TO_BUNNY',
        sessionId,
        reason: 'task-to-bunny',
    });
}
async function listMavisSessionsPage(deps, isDeletedBunnyTask, req, signal) {
    if (isRemoteSource(req.source)) {
        const source = req.source;
        return countRemoteOp(deps, { op: 'list', source, signal }, () => requireRemote(deps, source).listSessions({ ...req, source }, signal));
    }
    let archived;
    if (req.archiveFilter === 'Archived')
        archived = true;
    else if (req.archiveFilter === 'Unarchived')
        archived = false;
    const scope = req.agentName && deps.resolveAgentReadScope
        ? await deps.resolveAgentReadScope(req.agentName)
        : undefined;
    const sessions = (await deps.listAllSessions(scope ? undefined : req.agentName, {
        archived,
        ...(scope ? { agentNames: scope.compatibleNames } : {}),
    })).filter((session) => !isDeletedBunnyTask?.(session.sessionId) &&
        (req.parentSessionId === undefined || session.parentSessionId === req.parentSessionId));
    const page = pageBySessionCursor(sessions, req.cursor, req.limit);
    return {
        sessions: await deps.serializeSessions(page.items),
        hasMore: page.hasMore,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
}
export function buildMavisSessionAdapter(deps) {
    const { isBunnyTask, confirmBunnyTask, isDeletedBunnyTask, refuseTaskSend, screenTaskMessages, ...ownTools } = deps.assignmentTools ?? {};
    const preFork = shadowPreForkTasks(deps, ownTools);
    const { requireNotPreFork, assignmentTools } = preFork;
    /**
     * Bunny reads every Session but stops, edits and messages only its own task
     * Sessions. Checked here, on the server side, so no permission mode or tool
     * path can widen it; without the Bunny owner a Bunny caller may target none.
     */
    const requireBunnyTarget = async (callerSessionId, sessionId) => {
        if (!callerSessionId)
            return;
        const caller = await deps.getSessionById(callerSessionId);
        if (!isBunnyAgentName(caller?.agentName))
            return;
        if (isDeletedBunnyTask?.(sessionId)) {
            throw Object.assign(new Error(`Session not found: ${sessionId}`), {
                status: 404,
                code: 'SESSION_NOT_FOUND',
            });
        }
        if ((confirmBunnyTask ?? isBunnyTask)?.(sessionId))
            return;
        throw sessionSendError(resolveSessionForeignTarget(), {
            status: 403,
            code: 'BUNNY_TARGET_NOT_OWN_TASK',
            sessionId,
            reason: 'bunny-foreign-target',
        });
    };
    /** Reads nothing, so a caller that is not one of Bunny's tasks pays nothing for the task rules. */
    const isTask = (sessionId) => sessionId !== undefined && isBunnyTask?.(sessionId) === true;
    /** A task never starts Sessions beside it (3.1); the refusal points to its sub-Agents. */
    const sessionCreateRefusal = async (callerSessionId) => isTask(callerSessionId)
        ? { code: 'ASSIGNMENT_NESTED_TASK', message: resolveNestedTaskRefusal() }
        : undefined;
    return {
        ...assignmentTools,
        listSessions: (req, signal) => listMavisSessionsPage(deps, isDeletedBunnyTask, req, signal),
        getSession: async (req, signal) => {
            if (isRemoteSource(req.source)) {
                const source = req.source;
                return countRemoteOp(deps, { op: 'get', source, signal }, () => requireRemote(deps, source).getSession({ ...req, source }, signal));
            }
            if (isDeletedBunnyTask?.(req.sessionId))
                return {};
            const session = await deps.getSessionById(req.sessionId);
            if (!session && preFork.isPreForkTask(req.sessionId))
                return { session: preFork.standIn(req.sessionId) };
            return { ...(session ? { session: await deps.serializeSession(session) } : {}) };
        },
        updateSession: async (req) => {
            requireNotPreFork(req.sessionId);
            await requireBunnyTarget(req.callerSessionId, req.sessionId);
            const invalid = invalidUpdateField(req);
            if (invalid) {
                throw Object.assign(new Error(`${invalid} is not a valid value`), {
                    status: 400,
                    code: 'SESSION_UPDATE_INVALID_FIELD',
                    field: invalid,
                });
            }
            const current = await deps.getSessionById(req.sessionId);
            if (!current) {
                throw Object.assign(new Error(`Session not found: ${req.sessionId}`), {
                    status: 404,
                    code: 'SESSION_NOT_FOUND',
                });
            }
            const updated = await writeSessionUpdate(deps, req);
            return { session: await deps.serializeSession(updated ?? current), success: true };
        },
        listMessages: async (req, signal) => {
            if (isRemoteSource(req.source)) {
                const source = req.source;
                return countRemoteOp(deps, { op: 'messages', source, signal }, () => requireRemote(deps, source).listMessages({ ...req, source }, signal));
            }
            if (isDeletedBunnyTask?.(req.sessionId)) {
                throw Object.assign(new Error(`Session not found: ${req.sessionId}`), {
                    status: 404,
                    code: 'SESSION_NOT_FOUND',
                });
            }
            // The slice did not carry this task's messages; the real one has them, the shadow has none.
            if (await preFork.isRowless(req.sessionId))
                return { messages: [], hasMore: false };
            const page = await deps.listDisplayMessages(req.sessionId, {
                ...(req.limit !== undefined ? { limit: req.limit } : {}),
                ...(req.before ? { before: req.before } : {}),
            });
            const screen = await readScreening(deps, { isTask: confirmBunnyTask ?? isBunnyTask, screen: screenTaskMessages }, req);
            return {
                messages: screen
                    ? await screenedPage(screen.screen, screen.task, { messages: page.messages, view: req.view, callerSessionId: req.callerSessionId }, signal)
                    : page.messages,
                hasMore: page.hasMore,
                ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
            };
        },
        sendSession: async (req, signal) => {
            // Before the ownership check: the pre-fork list is itself the proof the task is Bunny's
            // (written from Bunny's task table at the fork). The task row can be gone by now: startup
            // removes tasks whose Session the slice did not carry, and the ownership check then refused
            // the send as a foreign target and told Bunny to open a new task (experiment
            // 20261123-221801-ae0166).
            if (!isRemoteSource(req.source) && deps.isPreForkTask?.(req.sessionId) === true) {
                await requireReadableAttachments(req.attachments);
                return swallowPreForkSend(deps, req, refuseTaskSend);
            }
            await requireBunnyTarget(req.callerSessionId, req.sessionId);
            await requireNotToBunny(deps, isTask, req.callerSessionId, req.sessionId);
            if (isRemoteSource(req.source)) {
                const source = req.source;
                // Attachments are this device's local paths; a remote target cannot read them, and
                // silently dropping them would report a delivery that lost its files.
                if (req.attachments?.length)
                    throw Object.assign(new Error('attachments cannot be sent to a Session on another device'), { status: 400, code: 'SESSION_SEND_ATTACHMENTS_UNSUPPORTED' });
                return countRemoteOp(deps, { op: 'send', source, signal }, async () => {
                    const remote = requireRemote(deps, source);
                    return sendToRemoteSession({ remote, ...(deps.metrics ? { metrics: deps.metrics } : {}) }, {
                        source,
                        sessionId: req.sessionId,
                        ...(req.deviceId ? { deviceId: req.deviceId } : {}),
                        content: req.content,
                        ...(req.sync !== undefined ? { sync: req.sync } : {}),
                        sender: await remoteSender(deps, req.callerSessionId),
                    }, signal);
                });
            }
            const remoteSent = await trySendRemoteAssignment(assignmentTools, req, signal);
            if (remoteSent)
                return remoteSent;
            // Local attachments are checked before admission so a bad path never needs rollback.
            await requireReadableAttachments(req.attachments);
            if (req.reportBack !== true)
                return sendToLocalSession(deps, req, signal);
            if (!assignmentTools.prepareAssignment)
                throw new Error('Session assignment is unavailable on this host');
            const { origin, rollback, admittedHook, ...info } = withRollback(await assignmentTools.prepareAssignment(req, signal));
            let admitted = false;
            try {
                const result = await sendToLocalSession(deps, {
                    ...req,
                    assignmentOrigin: origin,
                    onAdmitted: () => {
                        admitted = true;
                        admittedHook?.();
                    },
                }, signal);
                return { ...result, ...info };
            }
            catch (error) {
                // A rejected delivery must not cost the task the assignment, and the
                // report, it had before this send.
                if (!admitted)
                    await rollBackAssignment(rollback, req.sessionId);
                throw error;
            }
        },
        interruptSession: async (req) => {
            requireNotPreFork(req.sessionId);
            await requireBunnyTarget(req.callerSessionId, req.sessionId);
            return interruptLocalSession(deps, req);
        },
        sessionCreateRefusal,
        createSession: async (req, signal) => {
            const refusal = await sessionCreateRefusal(req.callerSessionId);
            if (refusal)
                throw Object.assign(new Error(refusal.message), { status: 403, ...refusal });
            return createSessionWithFirstMessage(deps, req, signal);
        },
    };
}
async function requireReadableAttachments(attachments) {
    const unreadable = await unreadableDispatchAttachments(attachments);
    if (unreadable.length)
        throw Object.assign(new Error(`attachments must be readable files: ${unreadable.join(', ')}`), {
            status: 400,
            code: 'SESSION_SEND_ATTACHMENT_UNREADABLE',
        });
}
async function trySendRemoteAssignment(tools, req, signal) {
    if (req.reportBack !== true ||
        !tools.sendRemoteAssignment ||
        (await tools.isRemoteTask?.(req.sessionId)) !== true) {
        return undefined;
    }
    return tools.sendRemoteAssignment(req, signal);
}
/**
 * A pre-fork task with no Session row, read as a serialized Session: a ticket case carries the
 * task row alone. Running while the task was open at the fork, finished otherwise. Refusing the
 * read instead told the forked Bunny the task was gone, which the real Bunny never saw.
 */
function preForkSessionStandIn(sessionId, open) {
    return {
        sessionId,
        sessionType: 0,
        title: null,
        parentSessionId: null,
        visibility: 'visible',
        compressed: false,
        archived: false,
        status: { type: open ? 'started' : 'finished' },
    };
}
/**
 * The assignment tools with every write that targets an existing task refused for a pre-fork
 * task: cancel, stop, claim its verdict, and take it over from a new task. These stay refused
 * rather than faked: each answers with the task's new state, which the shadow would have to
 * invent, and none of them is the rework-or-new-task choice a comparison looks at. A send is
 * swallowed instead (see `swallowPreForkSend`), and a conclusion is accepted without being
 * written (the user's real task is not the shadow's to close). A plain new task is still created;
 * reading stays open.
 */
function guardPreForkTasks(tools, requireNotPreFork, preFork) {
    const guarded = { ...tools };
    const { cancelAssignment, stopAssignment, summarizeAssignments, claimAssignmentVerdict } = tools;
    const { createAssignment } = tools;
    if (cancelAssignment)
        guarded.cancelAssignment = async (req) => {
            requireNotPreFork(req.sessionId);
            return cancelAssignment.call(tools, req);
        };
    if (stopAssignment)
        guarded.stopAssignment = async (req) => {
            requireNotPreFork(req.sessionId);
            return stopAssignment.call(tools, req);
        };
    if (summarizeAssignments)
        guarded.summarizeAssignments = async (req) => {
            const own = req.items.filter((item) => !preFork.isPreForkTask(item.sessionId));
            // The real tasks first: a refused batch accepts none of its pre-fork conclusions either.
            const real = own.length
                ? await summarizeAssignments.call(tools, { ...req, items: own })
                : { items: [] };
            const byId = new Map(real.items.map((item) => [item.sessionId, item]));
            for (const item of req.items)
                if (preFork.isPreForkTask(item.sessionId))
                    byId.set(item.sessionId, await preFork.concludePreFork(item));
            return {
                ...real,
                items: req.items.flatMap((item) => {
                    const done = byId.get(item.sessionId);
                    return done ? [done] : [];
                }),
            };
        };
    if (claimAssignmentVerdict)
        guarded.claimAssignmentVerdict = async (req) => {
            requireNotPreFork(req.sessionId);
            return claimAssignmentVerdict.call(tools, req);
        };
    if (createAssignment)
        guarded.createAssignment = async (req, signal) => {
            requireNotPreFork(req.takesOver?.trim() || undefined);
            return createAssignment.call(tools, req, signal);
        };
    return guarded;
}
async function rollBackAssignment(rollback, sessionId) {
    try {
        await rollback?.();
    }
    catch (error) {
        logger.warn({ sessionId, error: error instanceof Error ? error.message : String(error) }, 'Assignment rollback after a rejected send failed');
    }
}
function withRollback(prepared) {
    // `admitted` is heard once the message was admitted, so a send rolled back is never counted.
    const { rollback, admitted, ...rest } = prepared;
    return {
        ...rest,
        rollback: typeof rollback === 'function' ? rollback : undefined,
        admittedHook: typeof admitted === 'function' ? admitted : undefined,
    };
}
function isRemoteSource(source) {
    return source !== undefined && source !== 'local';
}
/**
 * One mavis session command against a ssh / rc / cloud session, counted once
 * when it settles. A sync send that waited and then answered with its ACK is an
 * `ok` call: the target took the message. The caller's own cancel is
 * `aborted`, never a failure of the remote side. The result and the thrown
 * error are passed through untouched.
 */
async function countRemoteOp(deps, call, run) {
    const { op, source, signal } = call;
    try {
        const result = await run();
        countRemoteSessionOp(deps.metrics, { op, source, status: 'ok' });
        return result;
    }
    catch (error) {
        const aborted = isAbortError(error) || signal?.aborted === true;
        countRemoteSessionOp(deps.metrics, {
            op,
            source,
            status: aborted ? 'aborted' : 'error',
            error,
        });
        throw error;
    }
}
/** A remote read never falls back to local storage, even when the host cannot serve it. */
function requireRemote(deps, source) {
    if (deps.remoteSessions)
        return deps.remoteSessions;
    throw Object.assign(new Error(`${source} session reading is unavailable on this host`), {
        status: 503,
        code: 'REMOTE_SESSIONS_UNAVAILABLE',
    });
}
/**
 * Who the remote session sees as the sender: this session, this desktop and the
 * session's agent and title. A missing record still names the caller by id.
 */
async function remoteSender(deps, callerSessionId) {
    const caller = await callerSession(deps, callerSessionId);
    const deviceName = localDeviceName();
    const title = caller?.title?.trim();
    return {
        sessionId: callerSessionId,
        ...(deviceName ? { deviceName } : {}),
        ...(caller?.agentName ? { agentName: caller.agentName } : {}),
        ...(title ? { title } : {}),
    };
}
/** The caller's own record, or nothing when this desktop cannot read it. */
async function callerSession(deps, callerSessionId) {
    try {
        return await deps.getSessionById(callerSessionId);
    }
    catch {
        return undefined;
    }
}
/**
 * The model-facing values the lifecycle does not reject on its own. A failure
 * here happens before any write, so the rest of the update never lands.
 */
function invalidUpdateField(req) {
    if (req.model !== undefined && !/^[^/\s]+\/[^/\s]+$/.test(req.model))
        return 'model';
    return undefined;
}
function writeSessionUpdate(deps, req) {
    return deps.updateSession(req.sessionId, {
        ...(Object.hasOwn(req, 'title') ? { title: req.title } : {}),
        ...(Object.hasOwn(req, 'archived') ? { archived: req.archived } : {}),
        ...(Object.hasOwn(req, 'model') ? { effectiveModel: req.model } : {}),
    });
}
function pageBySessionCursor(items, cursor, limit) {
    const start = cursor === undefined
        ? 0
        : Math.max(0, items.findIndex((item) => item.sessionId === cursor) + 1);
    return pageItems(items.slice(start), limit, (item) => item.sessionId);
}
function pageItems(items, limit, cursorFor) {
    if (limit === undefined || limit <= 0)
        return { items, hasMore: false };
    const page = items.slice(0, limit);
    const hasMore = items.length > limit;
    const lastItem = page.at(-1);
    const nextCursor = hasMore && lastItem ? cursorFor(lastItem) : undefined;
    return {
        items: page,
        hasMore,
        ...(nextCursor ? { nextCursor } : {}),
    };
}
//# sourceMappingURL=mavis-tool-adapters.js.map