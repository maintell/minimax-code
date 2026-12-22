import path from 'node:path';
import { BUNNY_AGENT_NAME } from '../../bunny/index.js';
import { stoppedByUser } from '../../session-system/index.js';
import { renderWakeLine } from '../../turn-system/index.js';
import { escapeAssignmentData, mcodeStateBlock, panelViewLine, recentProjectLine, resolveStaleStateLine, resolveStateNone, resolveTaskStoppedByUserDetail, resolveTaskStoppedDetail, spaceOverviewLine, STATE_SECTIONS, stateTimeLine, taskRow, taskTakenOverDetail, userMessageLanguageLine, } from '../../coordinator-text/index.js';
import { renderTaskDelta } from '../state/task-delta.js';
import { renderContextDelta } from '../state/context-delta.js';
import { OptionalReads, owedParts, settleOwed, } from '../state/unreadable-items.js';
import { taskErrorReason } from '../state/task-error-reason.js';
/** Baseline key of the space the Bunny panel showed. */
const UI_SPACE_KEY = 'ui:space';
/** Baseline key prefix of a working-state ledger entry. */
const LEDGER_KEY = 'ledger:';
/**
 * Bunny's delta block (spec 9): the wake line, then everything outside Bunny's
 * own actions that changed since the last delivered block. Without a baseline
 * it is the full state, sorted and counted the same way.
 */
export class AssignmentSnapshotService {
    options;
    constructor(options) {
        this.options = options;
    }
    async render(context) {
        const reads = new OptionalReads(context.skipUnreadable === true);
        const baseline = this.options.baseline.read(context.sessionId);
        const full = baseline === undefined;
        const owed = owedParts(baseline);
        const sources = await this.readSources(context, reads);
        const now = this.shown(this.options.nowMs());
        const tasks = this.tasks(context, sources, baseline, owed);
        const fullLedgerBudgetTokens = full || owed.has('ledger')
            ? await this.resolveFullLedgerBudget(context.sessionId)
            : undefined;
        const ledger = this.ledger(baseline, owed, reads, fullLedgerBudgetTokens);
        const spaceReadStartedAt = performance.now();
        const contexts = this.contexts(sources.spaceList, baseline, reads);
        const spaceReadMs = Math.round(performance.now() - spaceReadStartedAt);
        const parts = {
            full,
            owed,
            tasks,
            ledger,
            contexts,
            ui: this.ui(baseline, sources, now, reads),
            precheck: this.precheck(context, reads),
            overview: await this.overview(sources, full || owed.has('overview'), now, reads),
            userLanguageLine: userMessageLanguageLine(context.userText),
        };
        const mode = full ? 'full' : 'delta';
        return {
            content: [
                renderWakeLine(context.wakeReasons),
                mcodeStateBlock(mode, bodyLines(parts, { ...sources, previousStart: this.shownPreviousStart(sources) }, now, reads)),
            ].join('\n'),
            mode,
            updates: blockUpdates(parts, reads.skip),
            ...partCounts(parts),
            ...viewFacts(sources.view, sources.deleted.isDeletedTask),
            spaceReadMs,
            ...precheckTrace(parts.precheck),
            owed,
            skipped: reads.skipped(),
        };
    }
    /** A time as the model sees it (`shownTime`); stored timestamps are compared unchanged. */
    shown(ms) {
        return this.options.shownTime?.(ms) ?? ms;
    }
    shownPreviousStart(sources) {
        return sources.previousStart === undefined ? undefined : this.shown(sources.previousStart);
    }
    async readSources(context, reads) {
        const [view, previous, spaces] = await Promise.all([
            reads.read('task_view', () => this.options.view.read()),
            reads.read('previous_turn_start', () => this.options.previousTurnStartedAt(context.sessionId, context.turnId)),
            reads.read('space_list', () => this.options.worklines.list()),
        ]);
        const spaceList = spaces.ok ? spaces.value : [];
        const deleted = createSnapshotDeletedFilter(view.ok ? view.value.tasks : undefined, this.options.worklines);
        return {
            view,
            previousStart: previous.ok ? previous.value : undefined,
            spaces,
            spaceList,
            names: new Map(spaceList.map((item) => [item.id, item.name])),
            deleted,
        };
    }
    /** The task section; undefined when the task view could not be read. */
    tasks(context, sources, baseline, owed) {
        if (!sources.view.ok)
            return undefined;
        const view = sources.view.value;
        const explained = explainedTasks(context.origin);
        const isDeletedTask = sources.deleted.isDeletedTask;
        return renderTaskDelta({
            tasks: view.tasks,
            // Tasks a full block could not list are listed as a full block would (spec 7.2).
            baseline: owed.has('tasks') ? undefined : baseline,
            sessionId: context.sessionId,
            explained: explained.ids,
            ...(explained.states.size > 0 ? { explainedStates: explained.states } : {}),
            ...(view.partial ? { partial: true } : {}),
            ...(sources.previousStart === undefined
                ? {}
                : { previousTurnStartedAt: sources.previousStart }),
            ...(isDeletedTask ? { isDeletedSpaceTask: isDeletedTask } : {}),
            render: (task, label) => renderTask(task, label, sources.names),
        });
    }
    /** The user's context.md edits; Bunny's own writes are absorbed when made (spec 9.2). */
    contexts(spaces, baseline, reads) {
        const readContext = this.options.worklines.readContext;
        if (!readContext)
            return { lines: [], updates: new Map() };
        const delta = renderContextDelta({ spaces, read: (id) => readContext(id), baseline, safe });
        if (delta.unreadable.length > 0) {
            const named = delta.unreadable.map((item) => `${safe(item.name)}（${safe(item.id)}）`);
            reads.leave('space_context', named.length, named.join('、'));
        }
        return delta;
    }
    async resolveFullLedgerBudget(sessionId) {
        try {
            const resolved = await this.options.resolveFullLedgerBudgetTokens?.(sessionId);
            return typeof resolved === 'number' && Number.isFinite(resolved) && resolved > 0
                ? resolved
                : undefined;
        }
        catch {
            return undefined;
        }
    }
    /** The ledger's lines and baseline entries; undefined when it could not be read. */
    ledger(baseline, owed, reads, fullBudgetTokens) {
        const render = this.options.ledger;
        if (!render)
            return { lines: [], updates: new Map() };
        // A ledger a full block could not carry is carried whole (spec 7.2).
        const delivered = baseline && !owed.has('ledger') ? ledgerDelivered(baseline) : undefined;
        const result = reads.readSync('ledger', () => render(delivered, delivered === undefined && fullBudgetTokens !== undefined ? { fullBudgetTokens } : undefined));
        if (!result.ok)
            return undefined;
        const updates = new Map();
        for (const [id, key] of result.value.delivered)
            updates.set(`${LEDGER_KEY}${id}`, key);
        return { lines: result.value.lines, updates };
    }
    /** Full state, or only a change of the space the panel shows (spec 9.2). */
    ui(baseline, sources, now, reads) {
        const read = reads.readSync('ui_view', () => this.options.viewState?.());
        if (!read.ok)
            return { lines: reads.lines('ui_view'), updates: new Map() };
        const rawView = read.value;
        const view = rawView?.spaceId && sources.deleted.isDeletedSpace?.(rawView.spaceId) === true
            ? { panelOpen: rawView.panelOpen, reportedAtMs: rawView.reportedAtMs }
            : rawView;
        const space = view?.panelOpen ? (view.spaceId ?? 'all') : 'closed';
        const changed = baseline === undefined || baseline.get(UI_SPACE_KEY) !== space;
        return {
            lines: changed
                ? [
                    renderView(view && { ...view, reportedAtMs: this.shown(view.reportedAtMs) }, sources.names, now),
                ]
                : [],
            updates: new Map([[UI_SPACE_KEY, space]]),
        };
    }
    /** Pointers help, but a failed lookup never holds up the Turn. */
    precheck(context, reads) {
        const precheck = this.options.precheck;
        if (!precheck || !context.userText.trim())
            return undefined;
        const read = reads.readQuietly('recall_precheck', () => precheck({
            sessionId: context.sessionId,
            userText: context.userText,
            frontContextMessageIds: context.frontContextMessageIds,
            ...(context.currentMessageIds ? { currentMessageIds: context.currentMessageIds } : {}),
        }));
        return read.ok ? read.value : undefined;
    }
    /**
     * Spaces and recent projects: the parts only a full block repeats, and a
     * later block carries while they are owed; undefined otherwise.
     */
    async overview(sources, due, now, reads) {
        if (!due)
            return undefined;
        const { spaces, view } = sources;
        const sessions = await reads.read('overview', () => this.options.sessions.list({ includeSessionKinds: ['conversation'], limit: RECENT_SCAN }));
        if (!sessions.ok)
            return { lines: reads.lines('overview'), complete: false };
        const recent = recentProjects(sessions.value, this.options.bunnyDir).slice(0, 8);
        return {
            lines: [
                ...(spaces.ok ? spaceLines(spaces.value, view.ok ? view.value.tasks : undefined) : []),
                STATE_SECTIONS.projects,
                ...(recent.length
                    ? recent.map((item) => recentProjectLine(safe(path.basename(item.dir)), safe(item.dir), now - this.shown(item.at)))
                    : [resolveStateNone()]),
            ],
            complete: spaces.ok,
        };
    }
}
/** The overview's spaces, with their open tasks when the task view was read. */
function spaceLines(spaces, tasks) {
    return [
        STATE_SECTIONS.spaces,
        ...(spaces.length
            ? spaces.map((item) => spaceOverviewLine({
                name: safe(item.name),
                id: safe(item.id),
                goal: item.goal ? safe(item.goal) : '',
                projects: (item.projects ?? []).map((project) => safe(path.basename(project))),
                ...(tasks
                    ? {
                        openTasks: tasks.filter((task) => task.worklineId === item.id &&
                            !task.assignment?.completion &&
                            task.state !== 'stopped').length,
                    }
                    : {}),
            }))
            : [resolveStateNone()]),
    ];
}
// Newest conversations scanned for 近期项目: a project idle for 500 conversations is not recent.
const RECENT_SCAN = 500;
/** The state lines of a block, in the order Bunny reads them (spec 9.2). */
function bodyLines(parts, sources, now, reads) {
    const allTasks = parts.full || parts.owed.has('tasks');
    return [
        stateTimeLine(now, sources.previousStart),
        ...(parts.userLanguageLine ? [parts.userLanguageLine] : []),
        ...reads.lines('previous_turn_start'),
        ...parts.ui.lines,
        ...reads.lines('space_list'),
        ...(parts.overview?.lines ?? []),
        ...(parts.tasks
            ? section(STATE_SECTIONS.tasks, parts.tasks.lines, allTasks)
            : reads.lines('task_view')),
        ...(parts.ledger
            ? section(STATE_SECTIONS.ledger, parts.ledger.lines, false)
            : reads.lines('ledger')),
        ...section(STATE_SECTIONS.contexts, parts.contexts.lines, false),
        ...reads.lines('space_context'),
        ...closingLines(parts.precheck, reads, sources.view.ok && sources.view.value.stale),
    ];
}
/** What the block delivers once it and the user message are in history. */
function blockUpdates(parts, skip) {
    return new Map([
        ...(parts.tasks?.updates ?? []),
        ...(parts.ledger?.updates ?? []),
        ...parts.contexts.updates,
        ...parts.ui.updates,
        ...owedUpdates(parts, skip),
    ]);
}
/** Parts a block was due to carry whole: owed while unread, cleared once carried (spec 7.2). */
function owedUpdates(parts, skip) {
    const updates = new Map();
    const settle = (part, due, delivered) => settleOwed(updates, part, { due, delivered, owed: parts.owed.has(part), skip });
    settle('tasks', parts.full || parts.owed.has('tasks'), parts.tasks !== undefined);
    settle('ledger', parts.full || parts.owed.has('ledger'), parts.ledger !== undefined);
    settle('overview', parts.overview !== undefined, parts.overview?.complete === true);
    return updates;
}
function partCounts(parts) {
    return {
        shownTaskCount: parts.tasks?.listed ?? 0,
        undeliveredTaskCount: parts.tasks?.undelivered ?? 0,
        ledgerLineCount: parts.ledger?.lines.length ?? 0,
        spaceLineCount: parts.contexts.lines.length,
    };
}
/** What the block says about the task view; a view that could not be read says nothing. */
function viewFacts(view, isDeletedSpaceTask) {
    if (!view.ok)
        return { openTaskCount: 0, stale: false, asOfMs: 0 };
    return {
        openTaskCount: view.value.tasks.filter((item) => !item.assignment?.completion &&
            item.state !== 'stopped' &&
            isDeletedSpaceTask?.(item.session.sessionId) !== true).length,
        stale: view.value.stale,
        asOfMs: view.value.asOfMs,
    };
}
function section(title, lines, always) {
    if (!lines.length)
        return always ? [title, resolveStateNone()] : [];
    return [title, ...lines];
}
function closingLines(precheck, reads, stale) {
    return [
        ...(precheck?.text ? [precheck.text] : []),
        ...reads.lines('recall_precheck'),
        ...(stale ? [resolveStaleStateLine()] : []),
    ];
}
function precheckTrace(precheck) {
    return precheck?.trace === undefined ? {} : { precheck: precheck.trace };
}
function ledgerDelivered(baseline) {
    const delivered = new Map();
    for (const [key, value] of baseline)
        if (key.startsWith(LEDGER_KEY))
            delivered.set(key.slice(LEDGER_KEY.length), value);
    return delivered;
}
/** Tasks the Turn's own event message describes: a report's items and their reported states. */
function explainedTasks(origin) {
    const ids = new Set();
    const states = new Map();
    const items = field(field(origin, 'assignmentReport'), 'items');
    for (const item of Array.isArray(items) ? items : []) {
        const id = field(item, 'sessionId');
        if (typeof id !== 'string' || !id)
            continue;
        ids.add(id);
        const state = field(item, 'state');
        if (state === 'completed' || state === 'failed' || state === 'stopped')
            states.set(id, state);
    }
    return { ids, states };
}
function field(value, key) {
    return value && typeof value === 'object' ? Reflect.get(value, key) : undefined;
}
function renderView(view, names, now) {
    return panelViewLine(view && {
        reportedAtMs: view.reportedAtMs,
        panelOpen: view.panelOpen,
        ...(view.spaceId ? { spaceName: safe(names.get(view.spaceId) ?? view.spaceId) } : {}),
    }, now);
}
function safe(value) {
    return escapeAssignmentData(value).replace(/[\r\n]+/g, ' ');
}
export function renderTaskSnapshot(view, spaceNames, worklines) {
    const { isDeletedTask } = createSnapshotDeletedFilter(view.tasks, worklines);
    const tasks = renderTaskDelta({
        tasks: view.tasks,
        baseline: undefined,
        sessionId: '',
        explained: new Set(),
        ...(isDeletedTask ? { isDeletedSpaceTask: isDeletedTask } : {}),
        render: (task, label) => renderTask(task, label, spaceNames),
    });
    return [...tasks.lines, ...(view.stale ? [resolveStaleStateLine()] : [])];
}
function memoizePredicate(fn) {
    if (!fn)
        return undefined;
    const cache = new Map();
    return (id) => {
        const hit = cache.get(id);
        if (hit !== undefined)
            return hit;
        const val = fn(id) === true;
        cache.set(id, val);
        return val;
    };
}
function buildWorklineBySessionMap(tasks, enabled) {
    if (!enabled || !tasks)
        return undefined;
    return new Map(tasks
        .filter((task) => Boolean(task?.session?.sessionId && task.worklineId))
        .map((task) => [task.session.sessionId, task.worklineId]));
}
function createSnapshotDeletedFilter(tasks, worklines) {
    if (!worklines)
        return {};
    const deletedSpaces = worklines.deletedSpaceIds?.();
    const deletedTasks = worklines.deletedSpaceTaskIds?.(deletedSpaces);
    const fallbackSpace = deletedSpaces ? undefined : memoizePredicate(worklines.isDeletedSpace);
    const fallbackTask = deletedTasks ? undefined : memoizePredicate(worklines.isDeletedSpaceTask);
    const isDeletedSpace = deletedSpaces
        ? (spaceId) => deletedSpaces.has(spaceId)
        : fallbackSpace;
    if (!deletedTasks && !fallbackTask && !isDeletedSpace) {
        return isDeletedSpace ? { isDeletedSpace } : {};
    }
    const worklineBySessionId = buildWorklineBySessionMap(tasks, Boolean(isDeletedSpace));
    const isDeletedTask = (sessionId) => {
        if (deletedTasks?.has(sessionId) === true || fallbackTask?.(sessionId) === true)
            return true;
        const worklineId = worklineBySessionId?.get(sessionId);
        return Boolean(worklineId && isDeletedSpace?.(worklineId) === true);
    };
    return { ...(isDeletedSpace ? { isDeletedSpace } : {}), isDeletedTask };
}
function renderTask(item, label, names) {
    const detail = taskDetail(item);
    return taskRow(label, [
        item.session.title ?? '',
        names.get(item.worklineId ?? ''),
        item.projectName,
        item.session.sessionId,
        detail,
    ]
        .filter((part) => Boolean(part))
        .map(safe));
}
/** The row's trailing detail: a take-over, then a stop (the user's or another), then live facts. */
function taskDetail(item) {
    const completion = item.assignment?.completion;
    if (completion?.successorSessionId)
        return taskTakenOverDetail(completion.successorSessionId);
    if (item.state === 'stopped' && stoppedByUser(item.session))
        return resolveTaskStoppedByUserDetail();
    if (item.state === 'stopped' || completion?.state === 'cancelled')
        return resolveTaskStoppedDetail();
    return (item.waitingDetail ||
        (item.errorMessage && taskErrorReason(item.errorMessage)) ||
        item.stallReason ||
        completion?.summary);
}
function recentProjects(sessions, bunnyDir) {
    const projects = new Map();
    const root = bunnyDir ? path.resolve(bunnyDir) : undefined;
    for (const item of sessions) {
        if (!isProjectConversation(item))
            continue;
        const dir = item.runLocation?.parentRepoDir ?? item.workspaceDir;
        if (root && isInside(path.resolve(dir), root))
            continue;
        projects.set(dir, Math.max(projects.get(dir) ?? 0, item.updatedAtMs));
    }
    return [...projects].map(([dir, at]) => ({ dir, at })).sort((a, b) => b.at - a.at);
}
function isProjectConversation(item) {
    return (!item.isDefaultWorkspace &&
        item.agentName !== BUNNY_AGENT_NAME &&
        item.sessionKind === 'conversation');
}
function isInside(dir, root) {
    return dir === root || dir.startsWith(root + path.sep);
}
//# sourceMappingURL=snapshot.service.js.map