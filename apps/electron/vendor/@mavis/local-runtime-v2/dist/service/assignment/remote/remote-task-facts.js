import { RUNTIME_FEATURE_ASSIGNMENT_TASK_QUESTIONS } from '@mavis/shared/desktop-runtime';
import { isRemoteAssignment, } from '../../session-system/index.js';
import { PEER_RUNTIME_ERROR_CODES, PeerRuntimeError, } from '../../peer-runtime/index.js';
import { taskArtifactsByKey, USER_TYPED_SOURCES, } from '../contracts.js';
import { deliveredFiles, readTurnMessages } from './turn-history.js';
const REMOTE_VIEW_REFRESH_MS = 15_000;
const PENDING_SNAPSHOT_TIMEOUT_MS = 3_000;
// 启动恢复可能在用户作答后才补发请求。仅保留最近的关闭记录，限制每个任务的缓存大小。
const CLOSED_REQUEST_LIMIT = 512;
const VALID_STATES = new Set([
    'queued',
    'running',
    'waiting_approval',
    'waiting_answer',
    'completed',
    'failed',
    'stopped',
    'review_failed',
]);
export class RemoteTaskFacts {
    options;
    nowMs;
    refreshIntervalMs;
    lastFetch = new Map();
    refreshes = new Map();
    views = new Map();
    userStartedTurns = new Set();
    runtimeMeta = new Map();
    identityChangedSessions = new Set();
    constructor(options) {
        this.options = options;
        this.nowMs = options.nowMs ?? (() => Date.now());
        this.refreshIntervalMs = options.refreshIntervalMs ?? REMOTE_VIEW_REFRESH_MS;
    }
    rememberRuntime(info) {
        this.runtimeMeta.set(info.runtimeId, info);
    }
    getRuntimeMeta(runtimeId) {
        return this.runtimeMeta.get(runtimeId);
    }
    isIdentityChanged(sessionId, assignment) {
        return this.identityChangedSessions.has(sessionId) || this.readCachedView(sessionId, assignment)?.identityChanged === true;
    }
    async markIdentityChanged(sessionId) {
        this.identityChangedSessions.add(sessionId);
        await this.loadCachedView(sessionId);
        const current = this.views.get(sessionId);
        const next = {
            ...(current ?? fallbackView(sessionId)),
            identityChanged: true,
            waitingDetail: '开发机已更换',
        };
        this.views.set(sessionId, next);
        await this.persistView(sessionId, next);
    }
    async applyExecutionView(sessionId, view, extra) {
        // 快照通过 canApplySnapshot 后，有缓存时不能再让出执行权，避免覆盖刚到的事件。
        if (!this.views.has(sessionId))
            await this.loadCachedView(sessionId);
        const previous = this.views.get(sessionId);
        // 首派回执只确认执行位置。等待 HTTP 期间，执行端可能已经发布开始、等待或结束事件。
        if (extra?.authoritative === false && hasExecutionFacts(previous)) {
            const merged = {
                ...previous,
                workspaceDir: view.workspaceDir,
                ...dispatchInfo(extra, previous),
            };
            this.views.set(sessionId, merged);
            await this.persistView(sessionId, merged);
            return merged;
        }
        const snapshot = normalizeExecutionView(view, previous, extra);
        const runtime = extra?.runtimeId ? this.runtimeMeta.get(extra.runtimeId) : undefined;
        const normalized = runtime?.features.includes(RUNTIME_FEATURE_ASSIGNMENT_TASK_QUESTIONS)
            ? snapshot
            : retainQuestionEvents(snapshot, previous);
        this.views.set(sessionId, normalized);
        if (extra?.authoritative !== false) {
            this.lastFetch.set(sessionId, { at: this.nowMs() });
        }
        await this.persistView(sessionId, normalized);
        return normalized;
    }
    async saveInteraction(sessionId, next) {
        // Old executors cannot reconstruct child questions after the peer acknowledges the event.
        await this.options.tasks.updateRemoteState?.(sessionId, { executorViewJson: JSON.stringify(next) });
        this.views.set(sessionId, next);
    }
    async applyNeedsUser(sessionId, kind, summary, request = { id: '', atMs: 0 }) {
        await this.loadCachedView(sessionId);
        const base = this.views.get(sessionId) ?? fallbackView(sessionId);
        const question = kind === 'questionnaire';
        const events = question ? base.questionEvents : base.permissionEvents;
        if (wasHandled(base, kind, request.id, events))
            return;
        const next = {
            ...base,
            pendingPermissionCount: kind === 'permission'
                ? Math.max(1, base.pendingPermissionCount + 1)
                : base.pendingPermissionCount,
            ...(question
                ? {
                    pendingQuestionCount: Math.max(1, base.pendingQuestionCount + 1),
                    questionEvents: [...(base.questionEvents ?? []), request],
                }
                : { permissionEvents: [...(base.permissionEvents ?? []), request] }),
            // 旧端问卷事件缺少 responseMode 和 owner 状态，不能据此释放主任务运行槽。
            state: kind === 'permission' ? 'waiting_approval' : base.state,
            ...(summary ? { waitingDetail: summary } : {}),
        };
        await this.saveInteraction(sessionId, next);
    }
    async clearNeedsUser(sessionId, kind, requestId = '') {
        await this.loadCachedView(sessionId);
        const base = this.views.get(sessionId) ?? fallbackView(sessionId);
        const key = requestId && `${kind}:${requestId}`;
        if (key && base.clearedRequests?.includes(key))
            return;
        const next = {
            ...base,
            ...clearedInteraction(base, kind, requestId),
            clearedRequests: key
                ? [...(base.clearedRequests ?? []), key].slice(-CLOSED_REQUEST_LIMIT)
                : base.clearedRequests,
        };
        await this.saveInteraction(sessionId, next);
    }
    async recordTurnStart(sessionId, publishedAt, acceptedAt, { turnId, startedByUser } = {}) {
        await this.loadCachedView(sessionId);
        const base = this.views.get(sessionId) ?? fallbackView(sessionId);
        if (publishedAt < Math.max(base.turnStartedAt ?? 0, base.turnEndedAt ?? 0))
            return false;
        const admission = validAdmission(acceptedAt, publishedAt);
        const decision = checkTurnStart(base, admission, turnId);
        if (decision !== true)
            return decision;
        const next = {
            ...base,
            sessionStatus: 'started',
            ...(startedByUser && turnId ? { userStartedTurnId: turnId } : {}),
            ...startedTurnState(base, publishedAt, admission, turnId || undefined),
        };
        this.views.set(sessionId, next);
        this.lastFetch.delete(sessionId);
        await this.persistView(sessionId, next);
        return true;
    }
    async recordTurnOutcome(input) {
        const userTurn = input.startedByUser && input.turnId;
        if (userTurn)
            this.userStartedTurns.add(turnKey(input.sessionId, userTurn));
        await this.loadCachedView(input.sessionId);
        const base = this.views.get(input.sessionId) ?? fallbackView(input.sessionId);
        const unconfirmed = input.pendingReopen || needsTurnSnapshot(base, input.turnId, input.endedAt);
        const outcome = unconfirmed
            ? {}
            : turnOutcomeStatus(base, input.state, input.turnId, input.endedAt);
        const next = {
            ...base,
            ...(userTurn ? { userStartedTurnId: userTurn } : {}),
            ...mergeTurnDelivery(base, input),
            ...outcome,
        };
        this.views.set(input.sessionId, next);
        if (input.state)
            this.lastFetch.delete(input.sessionId);
        // Persist the delivered paths before the puller acknowledges the remote event.
        await this.options.tasks.updateRemoteState?.(input.sessionId, {
            executorViewJson: JSON.stringify(next),
        });
        if (unconfirmed)
            return 'unconfirmed';
        return outcome.state === undefined ? 'stale' : 'ended';
    }
    async markSessionGone(sessionId, reason) {
        await this.loadCachedView(sessionId);
        const base = this.views.get(sessionId) ?? fallbackView(sessionId);
        const next = {
            ...base,
            archived: true,
            questionEvents: undefined,
            permissionEvents: undefined,
            sessionStatus: reason === 'deleted' ? 'missing' : 'idle',
            state: 'stopped',
        };
        this.views.set(sessionId, next);
        await this.persistView(sessionId, next);
    }
    /** Builds a synthetic SessionRecord view for a remote task so existing read paths work unchanged. */
    async getSessionView(sessionId, known) {
        const assignment = known ?? (await this.options.tasks.get(sessionId));
        if (!isRemoteAssignment(assignment))
            return undefined;
        const view = this.readCachedView(sessionId, assignment);
        return toSyntheticSessionRecord(sessionId, assignment, view);
    }
    cachedSlotState(sessionId, assignment) {
        const view = this.readCachedView(sessionId, assignment);
        return view?.archived ? 'stopped' : resolveRemoteState(view, assignment);
    }
    async status(session, known) {
        const assignment = known ?? (await this.options.tasks.get(session.sessionId));
        let view = this.readCachedView(session.sessionId, assignment);
        if (assignment &&
            isRemoteAssignment(assignment) &&
            !this.identityChangedSessions.has(session.sessionId) &&
            !assignment.completion &&
            this.shouldRefresh(session.sessionId)) {
            view = await this.refreshRemoteView(session.sessionId, assignment, view);
        }
        const pendingRefresh = this.refreshes.get(session.sessionId);
        if (pendingRefresh)
            view = await pendingRefresh;
        const last = this.lastFetch.get(session.sessionId);
        return toStatusFacts(last?.offline && last.base === view ? last.offline : view, assignment);
    }
    async lastTurn(sessionId) {
        const assignment = await this.options.tasks.get(sessionId);
        const view = this.readCachedView(sessionId, assignment);
        if (!view || view.sessionStatus === 'started')
            return undefined;
        if (view.lastCompletedTurn) {
            const { turnId, state } = view.lastCompletedTurn;
            return { turnId, state };
        }
        if (view.turnEndedAt === undefined)
            return undefined;
        const state = toTerminalTurnState(view.state);
        return { turnId: `remote-${view.turnEndedAt}`, state };
    }
    async messages(sessionId, turnId) {
        const assignment = await this.options.tasks.get(sessionId);
        if (!assignment?.executorRuntimeId || !isRemoteAssignment(assignment))
            return [];
        if (this.isIdentityChanged(sessionId, assignment))
            return [];
        try {
            const client = await this.options.registry.client(assignment.executorRuntimeId);
            const history = await readTurnMessages(client, sessionId, turnId);
            return history.map((message) => ({ ...message }));
        }
        catch (error) {
            this.options.logger?.warn({ sessionId, error: error instanceof Error ? error.message : String(error) }, 'Remote task messages fetch failed');
            // 读取失败不能提交空报告，否则游标推进后该轮正文将永久丢失。
            throw error;
        }
    }
    async recoverGapTurn(view) {
        const { sessionId } = view;
        const cached = this.views.get(sessionId);
        if (!cached)
            return undefined;
        if (cached.lastCompletedTurn)
            return cached.lastCompletedTurn.turnId;
        const endedAt = view.turnEndedAt ?? view.turnStartedAt;
        if (endedAt === undefined)
            return undefined;
        const runtimeId = (await this.options.tasks.get(sessionId))?.executorRuntimeId;
        if (!runtimeId || this.identityChangedSessions.has(sessionId))
            return undefined;
        const client = await this.options.registry.client(runtimeId);
        const messages = await readTurnMessages(client, sessionId, view);
        const turnId = messages[0]?.turnId;
        if (!turnId || this.views.get(sessionId) !== cached)
            return undefined;
        const assets = messages.flatMap(deliveredFiles);
        const startedByUser = isUserTurn(cached, turnId, messages);
        await this.recordTurnOutcome({
            sessionId,
            turnId,
            state: view.state,
            startedByUser,
            endedAt: Number(endedAt),
            assets: assets.map((asset) => asset.path),
            assetRoles: assets,
        });
        return turnId;
    }
    async startedByUser(sessionId, turnId) {
        await this.loadCachedView(sessionId);
        return this.views.get(sessionId)?.userStartedTurnId === turnId ||
            this.userStartedTurns.has(turnKey(sessionId, turnId));
    }
    async hasRunningBackgroundTask(sessionId) {
        return this.views.get(sessionId)?.runningBackgroundTask === true;
    }
    async assets(sessionId, turnId, known) {
        const assignment = known ?? (await this.options.tasks.get(sessionId));
        const view = this.readCachedView(sessionId, assignment);
        const scope = {
            workspaceDir: view?.workspaceDir,
            executorRuntimeId: assignment?.executorRuntimeId,
        };
        if (turnId) {
            return assetsWithRoles(assetsForTurn(view?.assetPathsByTurnId, turnId), assetsForTurn(view?.assetRolesByTurnId, turnId), scope);
        }
        const paths = new Set([
            ...(view?.deliveredAssetPaths ?? []),
            ...(assignment?.completion?.artifacts ?? []),
        ]);
        return assetsWithRoles([...paths], view?.assetRoles ?? [], scope);
    }
    readCachedView(sessionId, assignment) {
        const inMemory = this.views.get(sessionId);
        if (inMemory)
            return inMemory;
        if (!assignment?.executorViewJson)
            return undefined;
        try {
            const parsed = readStoredView(assignment.executorViewJson);
            if (!parsed)
                return undefined;
            this.views.set(sessionId, parsed);
            if (parsed.identityChanged)
                this.identityChangedSessions.add(sessionId);
            return parsed;
        }
        catch {
            return undefined;
        }
    }
    async loadCachedView(sessionId) {
        if (!this.views.has(sessionId)) {
            this.readCachedView(sessionId, await this.options.tasks.get(sessionId));
        }
    }
    shouldRefresh(sessionId) {
        const last = this.lastFetch.get(sessionId);
        return last === undefined || this.nowMs() - last.at >= this.refreshIntervalMs;
    }
    canApplySnapshot(view, base) {
        return (this.views.get(view.sessionId) === base &&
            !this.identityChangedSessions.has(view.sessionId) &&
            !snapshotIsOlder(view, base));
    }
    async reconcileNeedsUserBatch(client, executorId, sessionIds, runtimeId) {
        const confirmed = new Set();
        const previous = new Map(sessionIds.map((id) => [id, this.views.get(id)]));
        // Do not wait for pre-event polls: their captured views are obsolete. A single bounded
        // batch calibrates the whole page, and late responses cannot mutate the cache.
        let timer;
        const batch = (async () => {
            try {
                const response = await Promise.race([
                    client.getAssignmentExecution({ sessionIds: [...sessionIds] }),
                    new Promise((_, reject) => {
                        timer = setTimeout(() => reject(new Error('Pending request snapshot timed out')), PENDING_SNAPSHOT_TIMEOUT_MS);
                    }),
                ]);
                const views = new Map(response.executions.map((view) => [view.sessionId, view]));
                for (const sessionId of sessionIds) {
                    if (response.executorId && response.executorId !== executorId) {
                        await this.markIdentityChanged(sessionId);
                        continue;
                    }
                    const base = previous.get(sessionId);
                    const view = views.get(sessionId);
                    if (view && this.canApplySnapshot(view, base)) {
                        await this.applyExecutionView(sessionId, view, { runtimeId });
                        confirmed.add(sessionId);
                    }
                }
            }
            catch (error) {
                this.options.logger?.warn({ error }, 'Remote pending request snapshot failed; retaining event state');
            }
            finally {
                clearTimeout(timer);
                for (const sessionId of sessionIds)
                    this.lastFetch.set(sessionId, { at: this.nowMs() });
            }
        })();
        const refreshes = sessionIds.map((sessionId) => {
            const refresh = (async () => {
                await batch;
                return this.views.get(sessionId);
            })();
            this.refreshes.set(sessionId, refresh);
            return { sessionId, refresh };
        });
        try {
            await batch;
            return confirmed;
        }
        finally {
            for (const { sessionId, refresh } of refreshes) {
                if (this.refreshes.get(sessionId) === refresh)
                    this.refreshes.delete(sessionId);
            }
        }
    }
    async refreshRemoteView(sessionId, assignment, fallback) {
        const existing = this.refreshes.get(sessionId);
        if (existing)
            return existing;
        const refresh = this.fetchRemoteView(sessionId, assignment, fallback);
        this.refreshes.set(sessionId, refresh);
        try {
            return await refresh;
        }
        finally {
            if (this.refreshes.get(sessionId) === refresh)
                this.refreshes.delete(sessionId);
        }
    }
    async fetchRemoteView(sessionId, assignment, fallback) {
        const runtimeId = assignment.executorRuntimeId;
        try {
            const client = await this.options.registry.client(runtimeId);
            const resp = await client.getAssignmentExecution({ sessionIds: [sessionId] });
            if (assignment.executorId && resp.executorId && resp.executorId !== assignment.executorId) {
                await this.markIdentityChanged(sessionId);
                return this.views.get(sessionId);
            }
            // Events or a newer snapshot received during this RPC take precedence.
            const match = resp.executions.find((item) => item.sessionId === sessionId);
            if (match && this.canApplySnapshot(match, fallback)) {
                return await this.applyExecutionView(sessionId, match, { runtimeId });
            }
            if (!match)
                this.lastFetch.set(sessionId, { at: this.nowMs() });
            return this.views.get(sessionId);
        }
        catch (error) {
            if (this.views.get(sessionId) !== fallback)
                return this.views.get(sessionId);
            const offline = buildOfflineFallbackView(sessionId, fallback, error);
            this.lastFetch.set(sessionId, { at: this.nowMs(), ...(fallback ? { base: fallback } : {}), offline });
            return offline;
        }
    }
    async persistView(sessionId, view) {
        try {
            await this.options.tasks.updateRemoteState?.(sessionId, {
                executorViewJson: JSON.stringify(view),
            });
        }
        catch {
            // Best-effort cache write; in-memory view remains authoritative.
        }
    }
}
export function routeAssignmentFacts(deps) {
    const isRemote = async (sessionId) => {
        const task = await deps.tasks.get(sessionId);
        return isRemoteAssignment(task) ? task : undefined;
    };
    return {
        ...deps.local,
        async hasUndeliveredBackgroundTask(sessionId) {
            if (await isRemote(sessionId))
                return false;
            return deps.local.hasUndeliveredBackgroundTask?.(sessionId) ?? false;
        },
        async status(session) {
            const remoteTask = await isRemote(session.sessionId);
            if (remoteTask)
                return deps.remote.status(session, remoteTask);
            return deps.local.status(session);
        },
        async hasPendingQuestion(session) {
            if (await isRemote(session.sessionId))
                return false;
            return deps.local.hasPendingQuestion?.(session) ?? false;
        },
        async latestTurn(sessionId) {
            if (await isRemote(sessionId))
                return undefined;
            return deps.local.latestTurn?.(sessionId);
        },
        async lastTurn(sessionId) {
            if (await isRemote(sessionId))
                return deps.remote.lastTurn(sessionId);
            return deps.local.lastTurn(sessionId);
        },
        async messages(sessionId, turnId) {
            if (await isRemote(sessionId))
                return deps.remote.messages(sessionId, turnId);
            return deps.local.messages(sessionId, turnId);
        },
        async startedByUser(sessionId, turnId) {
            if (await isRemote(sessionId))
                return deps.remote.startedByUser(sessionId, turnId);
            return deps.local.startedByUser ? deps.local.startedByUser(sessionId, turnId) : false;
        },
        async hasRunningBackgroundTask(sessionId) {
            if (await isRemote(sessionId))
                return deps.remote.hasRunningBackgroundTask(sessionId);
            return deps.local.hasRunningBackgroundTask
                ? deps.local.hasRunningBackgroundTask(sessionId)
                : false;
        },
    };
}
/** Routes delivered assets lookup by task execution location (plan §6 P2 #9). */
export function routeAssignmentAssets(deps) {
    return async (sessionId, turnId) => {
        const task = await deps.tasks.get(sessionId);
        if (isRemoteAssignment(task))
            return deps.remote.assets(sessionId, turnId, task);
        return deps.local(sessionId, turnId);
    };
}
function assetsForTurn(items, turnId) {
    return items && Object.hasOwn(items, turnId) ? (items[turnId] ?? []) : [];
}
function assetsWithRoles(paths, roles, scope) {
    const indexed = taskArtifactsByKey(roles, scope);
    const delivered = taskArtifactsByKey(paths.map((path) => ({ path })), scope);
    return [...delivered].map(([key, asset]) => {
        const role = indexed.get(key)?.role;
        return role ? { path: asset.path, role } : asset;
    });
}
function mergeTurnDelivery(base, delivery) {
    if (!delivery.assets)
        return {};
    const roles = new Map((base.assetRoles ?? []).map((asset) => [asset.path, asset]));
    const incomingRoles = delivery.assetRoles ?? [];
    for (const asset of incomingRoles.filter((entry) => entry.role)) {
        // 展示顺序保存在 deliveredAssetPaths；角色列表保留声明顺序，供工作区就绪后合并别名。
        roles.delete(asset.path);
        roles.set(asset.path, asset);
    }
    return {
        deliveredAssetPaths: [...new Set([...(base.deliveredAssetPaths ?? []), ...delivery.assets])],
        assetRoles: [...roles.values()],
        ...(delivery.turnId
            ? {
                assetPathsByTurnId: { ...base.assetPathsByTurnId, [delivery.turnId]: delivery.assets },
                assetRolesByTurnId: {
                    ...base.assetRolesByTurnId,
                    [delivery.turnId]: incomingRoles,
                },
            }
            : {}),
    };
}
function turnOutcomeStatus(previous, state, turnId, endedAt) {
    if (previous.activeTurnId && turnId && previous.activeTurnId !== turnId)
        return {};
    if (!state || isEarlierOutcome(previous, endedAt))
        return {};
    const terminal = state === 'completed' || state === 'failed' || state === 'stopped';
    return {
        state,
        ...(terminal
            ? {
                sessionStatus: 'idle',
                activeTurnId: undefined,
                unconfirmedTurnStartAt: undefined,
                turnEndedAt: endedAt,
                lastCompletedTurn: turnId ? { turnId, state, endedAt } : undefined,
            }
            : {}),
        pendingPermissionCount: 0,
        pendingQuestionCount: 0,
        questionEvents: undefined,
        permissionEvents: undefined,
    };
}
function isUserTurn(view, turnId, messages) {
    return view.userStartedTurnId === turnId || messages.some((msg) => msg.role === 'user' && USER_TYPED_SOURCES.has(msg.source ?? ''));
}
function turnKey(sessionId, turnId) {
    return `${sessionId}:${turnId}`;
}
function fallbackView(sessionId) {
    return {
        sessionId,
        sessionStatus: 'idle',
        archived: false,
        title: '',
        workspaceDir: '',
        state: 'running',
        pendingPermissionCount: 0,
        pendingQuestionCount: 0,
        runningBackgroundTask: false,
        closed: false,
    };
}
function buildOfflineFallbackView(sessionId, previous, error) {
    const base = previous ?? fallbackView(sessionId);
    const detail = error instanceof PeerRuntimeError && error.code === PEER_RUNTIME_ERROR_CODES.OUTDATED
        ? '开发机上的 MCode 升级后可用'
        : '开发机未连接';
    return { ...base, waitingDetail: detail };
}
function pendingState(permissions, questions, state) {
    if (permissions > 0)
        return 'waiting_approval';
    return questions > 0 && state === 'waiting_answer' ? 'waiting_answer' : 'running';
}
function checkTurnStart(base, admission, turnId) {
    if (beforeKnownAdmission(admission, base))
        return false;
    if (turnId && turnId === base.lastCompletedTurn?.turnId)
        return false;
    if (base.turnEndedAt === undefined)
        return true;
    if (admission !== undefined)
        return admission > base.turnEndedAt;
    // 轮询到的终态没有轮次 ID。先保留终态，等当页快照确认后再通知队列重开。
    return turnId && base.lastCompletedTurn?.turnId ? true : { previousEnd: base.turnEndedAt };
}
function needsTurnSnapshot(base, turnId, endedAt) {
    return (base.unconfirmedTurnStartAt !== undefined &&
        endedAt < base.unconfirmedTurnStartAt &&
        !(turnId && base.activeTurnId) &&
        !isEarlierOutcome(base, endedAt));
}
function uncertainStart(base, admission, turnId) {
    return (admission === undefined &&
        base.turnEndedAt === undefined &&
        !(turnId && turnId === base.activeTurnId));
}
function startedTurnState(base, publishedAt, admission, turnId) {
    const changed = base.turnEndedAt !== undefined || isLaterTurn(base, admission, turnId);
    const previousStart = changed ? undefined : base.turnStartedAt;
    return {
        ...startInteractionState(base, changed, admission),
        activeTurnId: turnId,
        unconfirmedTurnStartAt: uncertainStart(base, admission, turnId) ? publishedAt : undefined,
        previousTurnEndedAt: base.turnEndedAt ?? base.previousTurnEndedAt,
        turnStartedAt: admission ?? previousStart ?? publishedAt,
        turnAcceptedAtFloor: admission ?? base.turnAcceptedAtFloor,
        turnEndedAt: undefined,
        lastCompletedTurn: undefined,
    };
}
function validAdmission(value, publishedAt) {
    return value !== undefined && Number.isSafeInteger(value) && value > 0 && value <= publishedAt
        ? value
        : undefined;
}
function beforeKnownAdmission(start, current) {
    return start !== undefined && start > 0 && start < (current.turnAcceptedAtFloor ?? 0);
}
function isEarlierOutcome(current, end) {
    return (end < Math.max(current.turnAcceptedAtFloor ?? 0, current.turnEndedAt ?? 0) ||
        (current.previousTurnEndedAt !== undefined && end <= current.previousTurnEndedAt));
}
function snapshotIsOlder(view, current) {
    if (!current)
        return false;
    const start = Number(view.turnStartedAt ?? 0);
    if (beforeKnownAdmission(start, current))
        return true;
    // A round that ended before the current start cannot replace it. Nor can an active
    // snapshot from before the last terminal event reopen a completed task.
    const end = Number(view.turnEndedAt ?? 0);
    if (end > 0)
        return isEarlierOutcome(current, end);
    return start > 0 && start < Math.max(current.turnEndedAt ?? 0, current.previousTurnEndedAt ?? 0);
}
function readStoredView(json) {
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object')
        return undefined;
    const { questionEventIds, ...view } = parsed;
    // 旧缓存只有 ID。可保留到同轮校准，但无法证明它来自后续轮次。
    if (!view.questionEvents && Array.isArray(questionEventIds)) {
        return { ...view, questionEvents: questionEventIds.map((id) => ({ id, atMs: 0 })) };
    }
    return view;
}
function hasExecutionFacts(view) {
    if (!view)
        return false;
    return Boolean(view.sessionStatus !== 'idle' ||
        view.turnEndedAt !== undefined ||
        view.archived ||
        view.closed ||
        view.identityChanged ||
        view.pendingQuestionCount > 0 ||
        view.pendingPermissionCount > 0 ||
        view.clearedRequests?.length);
}
function wasHandled(base, kind, requestId, events) {
    return (requestId &&
        (base.clearedRequests?.includes(`${kind}:${requestId}`) ||
            events?.some(({ id }) => id === requestId)));
}
function clearedInteraction(base, kind, requestId) {
    const permission = kind === 'permission';
    const permissionEvents = permission
        ? removeQuestionEvent(base.permissionEvents, requestId)
        : base.permissionEvents;
    const questionEvents = permission
        ? base.questionEvents
        : removeQuestionEvent(base.questionEvents, requestId);
    const pendingPermissionCount = permission
        ? Math.max(permissionEvents?.length ?? 0, base.pendingPermissionCount - 1)
        : base.pendingPermissionCount;
    const pendingQuestionCount = permission
        ? base.pendingQuestionCount
        : Math.max(questionEvents?.length ?? 0, base.pendingQuestionCount - 1);
    const state = base.turnEndedAt === undefined
        ? pendingState(pendingPermissionCount, pendingQuestionCount, base.state)
        : base.state;
    return {
        permissionEvents,
        questionEvents,
        pendingPermissionCount,
        pendingQuestionCount,
        state,
        waitingDetail: state === base.state ? base.waitingDetail : undefined,
    };
}
function removeQuestionEvent(events, requestId) {
    if (!events)
        return undefined;
    const index = events.findIndex(({ id }) => id === requestId);
    return events.filter((_, i) => i !== index);
}
function interactionsSince(base, nextStart) {
    // 读取主轮次信息可能慢于子问卷入队。按执行端时间划分，不能按入队顺序清空。
    const questionEvents = base.questionEvents?.filter(({ atMs }) => atMs >= nextStart);
    const permissionEvents = base.permissionEvents?.filter(({ atMs }) => atMs >= nextStart);
    const pendingPermissionCount = permissionEvents?.length ?? 0;
    return {
        state: pendingPermissionCount ? 'waiting_approval' : 'running',
        pendingInteractionSplit: false,
        permissionEvents,
        pendingPermissionCount,
        pendingQuestionCount: questionEvents?.length ?? 0,
        questionEvents,
        waitingDetail: undefined,
    };
}
function startInteractionState(base, changed, nextStart) {
    if (changed && nextStart !== undefined) {
        return interactionsSince(base, nextStart);
    }
    const state = pendingState(base.pendingPermissionCount, base.pendingQuestionCount, base.state);
    return {
        state,
        pendingInteractionSplit: nextStart === undefined && (changed || base.pendingInteractionSplit),
        waitingDetail: state === base.state ? base.waitingDetail : undefined,
    };
}
function isLaterTurn(previous, startedAt, turnId) {
    // 旧端补充输入也会发开始事件。发布时间不能证明换轮，需比对轮次 ID 或入库时间。
    if (turnId && previous.activeTurnId && turnId !== previous.activeTurnId)
        return true;
    const previousStart = previous.turnAcceptedAtFloor ?? previous.turnStartedAt;
    return previousStart !== undefined && (startedAt ?? 0) > previousStart;
}
function retainQuestionEvents(snapshot, previous) {
    if (!previous?.questionEvents?.length || snapshot.closed || snapshot.archived)
        return snapshot;
    if (!['running', 'waiting_answer', 'waiting_approval'].includes(snapshot.state))
        return snapshot;
    // 子 Agent 的轮次 ID 与主任务不同。按执行端事件时间切分，保留新轮已收到的问卷。
    const start = snapshot.turnStartedAt;
    const events = start !== undefined && (previous.pendingInteractionSplit || isLaterTurn(previous, start))
        ? previous.questionEvents.filter(({ atMs }) => atMs >= start)
        : previous.questionEvents;
    if (!events.length)
        return snapshot;
    // Old hosts can see a parent's question in both sources and a child's in events alone.
    // The outstanding event IDs are a lower bound, not a delta to add to the root count.
    // 未回答的异步问卷也计数；是否阻塞由执行端主任务状态决定。
    return {
        ...snapshot,
        questionEvents: events,
        pendingQuestionCount: Math.max(snapshot.pendingQuestionCount, events.length),
    };
}
function dispatchInfo(next, previous) {
    return {
        host: next?.host ?? previous?.host,
        agentName: next?.agentName ?? previous?.agentName,
        projectName: next?.projectName ?? previous?.projectName,
        projectDir: next?.projectDir ?? previous?.projectDir,
        runLocation: next?.runLocation ?? previous?.runLocation,
    };
}
function normalizeExecutionView(view, existing, extra) {
    const completedTurn = latestCompletedTurn(view, existing?.lastCompletedTurn);
    return {
        sessionId: view.sessionId,
        ...dispatchInfo(extra, existing),
        userStartedTurnId: existing?.userStartedTurnId,
        sessionStatus: view.sessionStatus,
        archived: view.archived,
        title: view.title,
        workspaceDir: view.workspaceDir,
        state: view.state,
        pendingPermissionCount: view.pendingPermissionCount,
        pendingQuestionCount: view.pendingQuestionCount,
        runningBackgroundTask: view.runningBackgroundTask,
        closed: view.closed,
        clearedRequests: existing?.clearedRequests,
        ...optionalViewExtras(view),
        ...snapshotTurnIdentity(view, existing),
        ...(existing?.deliveredAssetPaths ? { deliveredAssetPaths: existing.deliveredAssetPaths } : {}),
        assetPathsByTurnId: existing?.assetPathsByTurnId,
        assetRoles: existing?.assetRoles,
        assetRolesByTurnId: existing?.assetRolesByTurnId,
        ...(completedTurn ? { lastCompletedTurn: completedTurn } : {}),
    };
}
function snapshotTurnIdentity(view, existing) {
    if (!existing || view.turnEndedAt !== undefined)
        return {};
    // 快照没有轮次 ID。只有已确认换轮才丢弃从开始事件得到的身份。
    return {
        activeTurnId: isLaterTurn(existing, Number(view.turnStartedAt)) &&
            Number(view.turnStartedAt) > (existing.unconfirmedTurnStartAt ?? 0)
            ? undefined
            : existing.activeTurnId,
        previousTurnEndedAt: existing.turnEndedAt ?? existing.previousTurnEndedAt,
        pendingInteractionSplit: view.turnStartedAt === undefined && existing.pendingInteractionSplit,
        // 缺少开始时间的旧端快照仍不能消除轮次歧义。
        unconfirmedTurnStartAt: view.turnStartedAt === undefined ? existing.unconfirmedTurnStartAt : undefined,
        ...(view.turnStartedAt === undefined
            ? { turnAcceptedAtFloor: existing.turnAcceptedAtFloor }
            : {}),
    };
}
function latestCompletedTurn(view, completed) {
    if (!completed || view.turnEndedAt === undefined)
        return undefined;
    // Both times come from the executor. The start of a later turn invalidates the old ID.
    const startedAt = view.turnStartedAt === undefined ? undefined : Number(view.turnStartedAt);
    const sameRound = startedAt === undefined
        ? Number(view.turnEndedAt) === completed.endedAt
        : startedAt <= completed.endedAt;
    return sameRound ? completed : undefined;
}
function optionalViewExtras(view) {
    return {
        ...(view.waitingDetail ? { waitingDetail: view.waitingDetail } : {}),
        ...(view.turnStartedAt !== undefined
            ? {
                turnStartedAt: Number(view.turnStartedAt),
                turnAcceptedAtFloor: Number(view.turnStartedAt),
            }
            : {}),
        ...(view.turnEndedAt !== undefined ? { turnEndedAt: Number(view.turnEndedAt) } : {}),
        ...(view.error ? { error: view.error } : {}),
        ...(view.gitBranch ? { gitBranch: view.gitBranch } : {}),
        ...(view.gitAheadCount !== undefined ? { gitAheadCount: Number(view.gitAheadCount) } : {}),
        ...(view.gitDirtyCount !== undefined ? { gitDirtyCount: Number(view.gitDirtyCount) } : {}),
    };
}
function toTerminalTurnState(state) {
    if (state === 'failed')
        return 'failed';
    if (state === 'stopped')
        return 'stopped';
    return 'completed';
}
function toSyntheticSessionRecord(sessionId, assignment, view) {
    const status = normalizeSessionStatus(view?.sessionStatus);
    const record = {
        sessionId,
        agentName: view?.agentName ?? 'mavis',
        runtime: 'pi-agent',
        workspaceDir: view?.workspaceDir ?? '',
        title: view?.title ?? assignment.goal ?? '',
        sessionKind: 'conversation',
        sessionType: 'branch',
        parentSessionId: null,
        archived: view?.archived === true,
        status,
        isDefaultWorkspace: false,
        ...(view?.runLocation === 'new-worktree' || view?.runLocation === 'existing-worktree'
            ? {
                runLocation: {
                    mode: view.runLocation,
                    parentRepoDir: view.projectDir ?? view.workspaceDir,
                    resolvedDir: view.workspaceDir,
                    createdAt: assignment.assignedAt,
                },
            }
            : {}),
        createdAtMs: assignment.assignedAt,
        updatedAtMs: view?.turnEndedAt ?? view?.turnStartedAt ?? assignment.assignedAt,
    };
    return record;
}
function normalizeSessionStatus(raw) {
    if (raw === 'started' ||
        raw === 'idle' ||
        raw === 'error' ||
        raw === 'aborted' ||
        raw === 'interrupted') {
        return raw;
    }
    return 'idle';
}
function toStatusFacts(view, assignment) {
    const state = resolveRemoteState(view, assignment);
    const waitingDetail = resolveWaitingDetail(view, assignment);
    return {
        state,
        pendingPermissionCount: view?.pendingPermissionCount ?? 0,
        pendingQuestionCount: view?.pendingQuestionCount ?? 0,
        ...(waitingDetail ? { waitingDetail } : {}),
        ...(view?.turnStartedAt !== undefined ? { turnStartedAt: view.turnStartedAt } : {}),
        ...(view?.turnEndedAt !== undefined ? { turnEndedAt: view.turnEndedAt } : {}),
        ...(view?.error ? { errorMessage: view.error } : {}),
    };
}
function resolveRemoteState(view, assignment) {
    if (assignment?.dispatchState === 'dispatch_failed')
        return 'failed';
    if (assignment?.dispatchState === 'queued')
        return 'queued';
    if (assignment?.dispatchState === 'dispatching')
        return 'running';
    if (view && VALID_STATES.has(view.state))
        return view.state;
    return 'running';
}
function resolveWaitingDetail(view, assignment) {
    if (view?.identityChanged)
        return '开发机已更换';
    if (assignment?.dispatchState === 'dispatching')
        return '派单确认中';
    if (view?.waitingDetail)
        return view.waitingDetail;
    return undefined;
}
//# sourceMappingURL=remote-task-facts.js.map