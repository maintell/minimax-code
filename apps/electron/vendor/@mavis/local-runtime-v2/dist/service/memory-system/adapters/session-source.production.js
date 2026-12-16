import { prepareCaptureHistory, truncateToTokenBudget } from './capture-history.js';
export function createProductionSessionSystemPort(deps) {
    async function readSnapshot(sessionId, maxInputTokens) {
        const session = await deps.sessions.get(sessionId);
        if (!session)
            return { status: 'not-found' };
        let source;
        try {
            source = await deps.history.read(sessionId);
        }
        catch (error) {
            return isMissingHistory(error) ? { status: 'not-found' } : { status: 'invalid' };
        }
        const prepared = prepareCaptureHistory(source);
        if (prepared.status !== 'found')
            return prepared;
        return {
            status: 'found',
            snapshot: {
                sessionId,
                sessionCreatedAtMs: session.createdAtMs,
                sourceRevision: source.revision,
                sourceUpdatedAtMs: session.updatedAtMs,
                events: truncateToTokenBudget(prepared.events, maxInputTokens),
            },
        };
    }
    return {
        async getSessionContext(sessionId) {
            const session = await deps.sessions.get(sessionId);
            if (!session)
                return { status: 'not-found' };
            const projectId = await deps.projects.getSessionProjectId(sessionId);
            const project = projectId === undefined ? undefined : await deps.projects.getById(projectId);
            const agentName = session.agentName.trim();
            const memoryPolicy = await effectiveMemoryPolicy(session, deps.memoryRecallOff);
            return {
                status: 'found',
                sessionId,
                // 身份缺失只影响标注，作用域恒为全局(§2.2)。
                canonicalAgentName: agentName.length > 0 ? agentName : undefined,
                projectName: projectDisplayName(project),
                workspaceDir: session.workspaceDir || undefined,
                createdAtMs: session.createdAtMs,
                updatedAtMs: session.updatedAtMs,
                rootConversation: isUserConversation(session),
                ...(memoryPolicy ? { memoryPolicy } : {}),
            };
        },
        getSessionHistory(input) {
            return readSnapshot(input.sessionId, input.maxInputTokens);
        },
        async getCurrentRevision(sessionId) {
            try {
                const source = await deps.history.read(sessionId);
                return source.revision;
            }
            catch {
                return 'not-found';
            }
        },
        async listCaptureCandidates(input) {
            const page = await deps.sessions.listPage({
                order: 'oldest-updated',
                parentSessionId: null,
                archived: false,
                includeHidden: false,
                includeSessionKinds: ['conversation'],
                limit: input.limit,
                ...(input.cursor ? { cursor: input.cursor } : {}),
            });
            const now = deps.nowMs();
            const excluded = new Set(input.excludeSessionIds);
            const maxAgeMs = input.maxAgeDays * 86_400_000;
            const eligible = page.sessions.filter((session) => isCaptureSource(session) &&
                // 候选必须早于触发 Turn 的开始时刻，且不是触发会话自身(§2.3)。
                session.createdAtMs < input.createdBeforeMs &&
                !excluded.has(session.sessionId) &&
                // 年龄窗：updatedAtMs 超窗的会话退出候选资格(§2.3)。
                now - session.updatedAtMs <= maxAgeMs &&
                // idle/error 等状态只表示两轮之间，用户随时可能继续；一律按距最后更新的时长判定(§5.10)。
                now - session.updatedAtMs >= input.idleForMs);
            const candidates = [];
            for (const session of eligible) {
                // 只对通过元数据过滤的会话付出一次 History 读取,换取 sourceRevision。
                let source;
                try {
                    source = await deps.history.read(session.sessionId);
                }
                catch {
                    continue;
                }
                if (prepareCaptureHistory(source).status === 'ineligible')
                    continue;
                candidates.push({
                    sessionId: session.sessionId,
                    createdAtMs: session.createdAtMs,
                    updatedAtMs: session.updatedAtMs,
                    sourceRevision: source.revision,
                });
            }
            return {
                candidates,
                ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
            };
        },
    };
}
/**
 * 会话自身的记忆策略；开发版 System Prompt 覆盖关闭记忆时把召回视为关闭（写入不变）。
 * 读覆盖失败时沿用会话原值，不影响 Turn。
 */
async function effectiveMemoryPolicy(session, memoryRecallOff) {
    let off = false;
    try {
        off = (await memoryRecallOff?.(session)) === true;
    }
    catch {
        off = false;
    }
    if (!off)
        return session.memoryPolicy;
    return {
        recallLocked: false,
        ...session.memoryPolicy,
        writeEnabled: session.memoryPolicy?.writeEnabled !== false,
        recallEnabled: false,
    };
}
/**
 * §2.3.1 用户对话身份，供唤醒、召回与笔记使用。
 *
 * 未提升的 SideChat 以 hidden 存储，它仍是用户直接对话的会话；排除它会让 SideChat 缺少记忆工具，
 * 而它从主会话复制来的历史里留有这些工具的调用。
 */
function isUserConversation(session) {
    return (
    // root 仅兼容历史会话；新建用户规划使用 branch。
    (session.sessionType === 'branch' || session.sessionType === 'root') &&
        !session.parentSessionId &&
        session.sessionKind === 'conversation' &&
        (session.visibility !== 'hidden' || session.sideChatOrigin !== undefined) &&
        !session.archived &&
        !session.originCronId);
}
/**
 * §2.3.1 抽取候选：未提升的 SideChat 由主会话的冻结副本与临时讨论组成，不作为记忆来源；
 * 提升为可见后按普通顶层对话处理。
 */
function isCaptureSource(session) {
    return isUserConversation(session) && session.visibility !== 'hidden';
}
/** 项目标注名：workspace 项目取目录 basename；default 项目不标注（§2.2）。 */
function projectDisplayName(project) {
    if (!project || project.projectKind !== 'workspace' || !project.workspaceDir)
        return undefined;
    const normalized = project.workspaceDir.replace(/[\\/]+$/u, '');
    const base = normalized.split(/[\\/]/u).pop();
    return base && base.length > 0 ? base : undefined;
}
function isMissingHistory(error) {
    return error instanceof Error && /session not found|history.*not found/iu.test(error.message);
}
//# sourceMappingURL=session-source.production.js.map