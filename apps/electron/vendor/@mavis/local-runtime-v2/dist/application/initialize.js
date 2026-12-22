import { SideChatApplication, } from './session/sidechat-application.js';
import { ProjectApplication, } from './project/project-application.js';
import { QueueApplication } from './queue/queue-application.js';
import { SessionContentApplication } from './session/content-application.js';
import { SessionDiffApplication } from './session/diff-application.js';
import { SessionLifecycleApplication, } from './session/lifecycle-application.js';
import { SessionQueryApplication } from './session/query-application.js';
import { SessionHandoffApplication } from './session/handoff-application.js';
import { SessionRootApplication, SessionRootEventProjector, } from './session/root-application.js';
import { PinApplication } from './session/pin-application.js';
import { sessionAssignmentLookup } from './session/wire.js';
import { SessionConversationMutationApplication, } from './session/conversation-mutation-application.js';
/** What archiving a Session runs around its commit: Goal pause and Plugin SessionEnd. */
function sessionEndOptions(options) {
    return {
        ...(options.runPluginHookSessionEndFence
            ? { runPluginHookSessionEndFence: options.runPluginHookSessionEndFence }
            : {}),
        ...(options.preparePluginHookSessionEnd
            ? { preparePluginHookSessionEnd: options.preparePluginHookSessionEnd }
            : {}),
        ...(options.endPluginHookSession ? { endPluginHookSession: options.endPluginHookSession } : {}),
        ...(options.pauseActiveGoalForArchive
            ? { pauseActiveGoalForArchive: options.pauseActiveGoalForArchive }
            : {}),
        ...(options.stopArchivedSessionBackgroundTasks
            ? { stopArchivedSessionBackgroundTasks: options.stopArchivedSessionBackgroundTasks }
            : {}),
    };
}
/** Constructs named feature applications without adding an aggregate forwarding facade. */
export const initializeApplications = (options) => {
    const sideChat = new SideChatApplication({
        sessions: options.sessionSystem.repositories.sessions,
        messages: options.sessionSystem.repositories.messages,
        queue: options.sessionSystem.repositories.queue,
        sideChats: options.sessionSystem.sideChats,
        prepareHistory: options.turn.prepareSideChat,
        registration: options.attachmentRegistration,
        dispatch: (sessionId) => options.turn.dispatchQueue(sessionId),
        publish: options.publishGlobalEvent,
        publishQueueFacts: (facts) => options.sessionSystem.queue.facts.handle(facts),
        ...(options.workspaceIndexing.captureEvalTurn
            ? {
                captureEvalSessionCreated: (sessionId) => options.workspaceIndexing.captureEvalTurn?.(sessionId, { trigger: 'session_created' }),
            }
            : {}),
        ...(options.sideChatAdvisor ? { advisor: options.sideChatAdvisor } : {}),
    });
    const root = new SessionRootApplication({
        invariant: options.sessionSystem.root.invariant,
        resolveAgentWriteTarget: options.resolveAgentWriteTarget,
        requireExactAgentKey: options.requireExactAgentKey,
        turn: options.turn,
        archiveTitle: options.sessionSystem.root.archiveTitle,
        facts: new SessionRootEventProjector({ publish: options.publishGlobalEvent }),
        ...(options.onRootBestEffortFailure
            ? { onBestEffortFailure: options.onRootBestEffortFailure }
            : {}),
    });
    const deletion = options.sessionSystem.session.deletion.create();
    // Optional cleanup: a failure keeps the files for the age-based retention pass instead of
    // blocking the user's deletion.
    const purgeBackgroundTasks = async (sessionId) => {
        try {
            await options.purgeSessionBackgroundTasks?.(sessionId);
        }
        catch {
            // Retention deletes the remaining finished tasks after their retention period.
        }
    };
    const createSideSession = options.conversationMutationWorkflow?.createSideSession;
    const deleteOwnedSession = (sessionId) => options.workspaceIndexing.deleteSession(sessionId, async () => {
        await deletion.deleteSession(sessionId);
    });
    // Task children (sub-agents, background tasks, reviews) only exist for their parent. Session
    // deletion would otherwise reparent them to the parent's parent, which turns a deleted root
    // task's children into top-level tasks that reappear in the sidebar.
    const listTaskChildSessionIds = async (sessionId) => (await options.sessionSystem.repositories.sessions.listChildren(sessionId))
        .filter((child) => child.sessionKind === 'task' && child.sessionId !== sessionId)
        .map((child) => child.sessionId);
    const assertSessionDeletionAllowed = options.assertSessionDeletionAllowed;
    // Checked before any destructive step, so a protected task child (such as a scheduled task's
    // fixed target) keeps both itself and its parent.
    const assertTaskChildrenDeletable = async (sessionId) => {
        if (!assertSessionDeletionAllowed)
            return;
        for (const childId of await listTaskChildSessionIds(sessionId)) {
            await assertSessionDeletionAllowed(childId);
            await assertTaskChildrenDeletable(childId);
        }
    };
    const deleteTaskChildren = async (sessionId) => {
        // Listed again until none is left: a child created outside the parent's Turn (a plugin spawn)
        // while earlier children were being deleted is removed too instead of being reparented.
        const attempted = new Set();
        for (;;) {
            const pending = (await listTaskChildSessionIds(sessionId)).filter((id) => !attempted.has(id));
            if (pending.length === 0)
                return;
            for (const childId of pending) {
                attempted.add(childId);
                await assertSessionDeletionAllowed?.(childId);
                await deleteSession(childId);
            }
        }
    };
    const deleteSession = (sessionId) => options.turn.sessionDeletion(sessionId, async () => {
        for (const sideId of options.sessionSystem.sideChats.activeSessionIds(sessionId)) {
            await deleteSession(sideId);
        }
        // Inside the parent's fence: its Turn is quiesced and can no longer start children.
        await deleteTaskChildren(sessionId);
        if (options.memory) {
            await options.memory.deleteSession({
                sessionId,
                requestedAtMs: (options.nowMs ?? Date.now)(),
                deleteOwnedSession: () => deleteOwnedSession(sessionId),
            });
        }
        else {
            await deleteOwnedSession(sessionId);
        }
        await purgeBackgroundTasks(sessionId);
    });
    const assignments = sessionAssignmentLookup(options.sessionSystem.repositories.assignmentTasks, options.externalTaskMarks);
    const lifecycle = new SessionLifecycleApplication({
        lifecycle: options.sessionSystem.session.lifecycle,
        ...(createSideSession
            ? {
                sideFork: {
                    create: (input) => createSideSession(input),
                },
            }
            : {}),
        resolveAgentWriteTarget: options.resolveAgentWriteTarget,
        ...sessionEndOptions(options),
        deletion: {
            deleteSession: async (sessionId) => {
                await assertTaskChildrenDeletable(sessionId);
                await deleteSession(sessionId);
            },
        },
        ...(options.assertSessionDeletionAllowed
            ? { assertSessionDeletionAllowed: options.assertSessionDeletionAllowed }
            : {}),
        projectMove: options.sessionProjectMove,
        ...(options.metrics ? { metrics: options.metrics } : {}),
        assignments,
    });
    const query = new SessionQueryApplication({
        backgroundTaskWait: options.backgroundTaskWait,
        cloudReader: options.cloudSessionReader,
        service: options.sessionSystem.session.query,
        sideChats: options.sessionSystem.sideChats,
        assignments,
    });
    const content = new SessionContentApplication({
        cloudReader: options.cloudSessionReader,
        messages: options.sessionSystem.messages.query,
        sources: options.sessionSystem.messages.sources,
        maintenance: options.sessionSystem.session.maintenance,
        staleCompactionRepair: options.sessionSystem.messages.staleCompactionRepair,
        files: options.sessionSystem.files,
        artifactCatalog: options.sessionSystem.artifactCatalog,
        mediaIdentity: options.sessionSystem.mediaIdentity,
        inputSummaries: options.sessionSystem.messages.inputSummaries,
        usage: options.sessionSystem.usage,
        peekContext: options.sessionSystem.messages.peekContext,
        queryCollapse: options.sessionSystem.queryCollapse,
        conversationActions: options.sessionSystem.messages.conversationActions,
        conversationMutation: options.conversationMutationPort,
        forkOriginSessions: options.sessionSystem.repositories.sessions,
        sessionAgentDefinitions: options.sessionSystem.repositories.sessions,
    });
    const diff = new SessionDiffApplication({
        service: options.sessionSystem.diff,
        capability: options.compatibility.diff.capability,
    });
    const handoff = new SessionHandoffApplication({
        sessions: options.sessionSystem.repositories.sessions,
        messages: options.sessionSystem.repositories.messages,
        handoff: options.sessionHandoff,
        maintenance: options.sessionSystem.session.maintenance,
    });
    const queue = new QueueApplication({
        queue: options.sessionSystem.queue.committed,
        attachmentRegistration: options.attachmentRegistration,
    });
    const project = new ProjectApplication({
        publishGlobalEvent: options.publishGlobalEvent,
        sidebar: options.sessionSystem.sidebar,
        sidebarBindings: options.compatibility.channelBindings,
        sidebarAgents: options.sidebarAgents,
        sidebarPins: options.pinService,
        ...(options.sidebarCronTargets ? { sidebarCronTargets: options.sidebarCronTargets } : {}),
        sidebarChildren: (ids) => options.sessionSystem.repositories.sessions.listChildrenMany(ids, {
            archived: false,
            includeHidden: false,
            excludeInternalTreeSessions: true,
        }),
        service: options.sessionSystem.project,
        pinService: options.pinService,
        sessionArchive: lifecycle,
        assignments,
    });
    const conversationMutation = new SessionConversationMutationApplication(options.conversationMutationPort, options.conversationMutationWorkflow);
    const pin = new PinApplication({
        service: options.pinService,
        publishGlobalEvent: options.publishGlobalEvent,
        assignments,
    });
    return {
        backgroundTask: options.backgroundTask,
        pin,
        session: { query, content, lifecycle, root, diff, conversationMutation, handoff, sideChat },
        queue,
        project,
    };
};
//# sourceMappingURL=initialize.js.map