import path from 'node:path';
import { resolveAssignmentTaskSession } from '../boundary/index.js';
import { validateCreateInput } from '../task-input.js';
import { coded } from '../state/assignment-refusals.js';
import { createBunnyAssignmentPurpose } from '@mavis/shared/bunny-assignment-purpose';
import { assignmentSpaceNotFound, assignmentSpaceRequired } from '../../coordinator-text/index.js';
import {} from '../../session-system/index.js';
import { releaseExecutionLocation, enterTaskSubPath, resolveTaskExecutionLocation, collectRegisteredProjectDirs, defaultProjectOf, executionLocationLabel, listWorkspaceProjects, projectDirectoryOf, resolveRegisteredProjectTarget, } from './execution-location.js';
export class AssignmentWorkspace {
    options;
    constructor(options) {
        this.options = options;
    }
    projects() {
        return listWorkspaceProjects(this.options.projects);
    }
    async candidateProjectDirs() {
        return [...(await collectRegisteredProjectDirs(this.options)).keys()];
    }
    project(project) {
        return resolveRegisteredProjectTarget(this.options, project);
    }
    /** Creates the task conversation; the caller cleans up on failure. */
    async recordSession(input, sessionId, location, model) {
        const { project, workspaceDir, runLocation } = location;
        return this.options.records.createSession({
            sessionId,
            agentName: await this.options.agents.taskAgent(input.agent),
            workspaceDir,
            // The space directory is allocated here, not by the caller: keep its identity.
            isDefaultWorkspace: !project,
            preserveDefaultWorkspaceIdentity: true,
            // The task may run in a directory inside the Project: record the Project itself so
            // that directory is never registered as a Project of its own.
            ...(project ? { projectWorkspaceDir: project.projectRoot ?? project.projectDir } : {}),
            ...(runLocation ? { runLocation, appMode: 'coding' } : {}),
            title: input.title,
            sessionKind: 'conversation',
            parentSessionId: null,
            // The task graph owns the assigner link; a Session-only reader (the TUI's
            // delegation view) has no other way back to the coordinator that owns this
            // task, so the dispatch records it on the Session record too.
            purpose: createBunnyAssignmentPurpose(input.callerSessionId),
            visibility: project ? 'visible' : 'hidden',
            ...(model ? { model } : {}),
        });
    }
    /**
     * Every task names its space (id or exact name), which must exist; a successor that names none
     * keeps its original's. The space the user has open never decides it (R3.6).
     */
    async routeSpace(named) {
        const spaces = await this.options.worklines.list();
        const wanted = named?.trim();
        if (!wanted)
            throw Object.assign(new Error(assignmentSpaceRequired(spaces)), {
                code: 'ASSIGNMENT_SPACE_REQUIRED',
            });
        const match = spaces.find((item) => item.id === wanted) ?? spaces.find((item) => item.name === wanted);
        if (!match)
            throw Object.assign(new Error(assignmentSpaceNotFound(wanted, spaces)), {
                code: 'ASSIGNMENT_INVALID_SPACE',
            });
        return match.id;
    }
    /**
     * Where a new task runs. A task that names a project works in the project and leaves
     * `artifacts/<sid8>-<slug>.link.json` pointing at it; a task that names none works in the
     * directory this Runtime was started in, and only a Runtime without a working directory of
     * its own falls back to `artifacts/<sid8>-<slug>/` of its space. The claim lists what this
     * call created, for a failed create to give back.
     */
    async executionLocation(input, spaceId, sessionId) {
        return resolveTaskExecutionLocation({
            input,
            spaceDir: this.options.worklines.directory(spaceId),
            sessionId,
            project: await this.executionProject(input.project),
            nowMs: this.options.nowMs,
        });
    }
    executionProject(reference) {
        const normalized = reference?.trim();
        if (normalized === 'default')
            return Promise.resolve(undefined);
        return normalized === undefined ? this.defaultProject() : this.project(normalized);
    }
    defaultProject() {
        return defaultProjectOf(this.options.workingDirectory?.(), this.options.internalDirectories?.());
    }
    /**
     * A worktree is made at the repository root; a task asked to run in a directory
     * inside the repository then starts at the same directory inside its worktree.
     * The project and the worktree stay recorded under the repository root. The
     * worktree checks out HEAD, so a directory that exists only in uncommitted work
     * is absent there: the task then starts at the worktree root and is told why.
     */
    async enterSubPath(session, subPath) {
        return enterTaskSubPath(this.options.sessions, session, subPath);
    }
    async cleanupFailedCreate(sessionId, claim) {
        try {
            if (sessionId)
                await this.options.conversation.lifecycle.deleteSession(sessionId);
        }
        finally {
            await releaseExecutionLocation(claim, this.options.logger);
        }
    }
    async replay(input) {
        validateCreateInput(input); // a malformed retry is refused, not replayed
        if (!input.requestId)
            return undefined;
        const [task] = await this.options.tasks.list({
            request: { assignerSessionId: input.callerSessionId, requestId: input.requestId },
        });
        if (task?.assignment.dispatchState === 'dispatch_failed') {
            throw coded('SSH 任务此前派发失败，请使用新的请求 ID 重新派发。', 'ASSIGNMENT_DISPATCH_FAILED');
        }
        const session = task && (await resolveAssignmentTaskSession(this.options, task.sessionId, task.assignment));
        return session ? this.accepted(session, task.assignment, true) : undefined;
    }
    async accepted(session, assignment, reused) {
        const id = this.options.worklines.sessionSpace(session.sessionId);
        const space = id && (await this.options.worklines.list()).find((item) => item.id === id);
        const label = executionLocationLabel(session);
        const projectDir = projectDirectoryOf(session);
        return {
            // A task whose space was deleted since it was dispatched belongs to none.
            ...(id ? { space: { id, name: space ? space.name : id } } : {}),
            executionLocation: { directory: session.workspaceDir, label },
            sessionId: session.sessionId,
            title: session.title ?? '',
            projectDir,
            projectName: session.isDefaultWorkspace
                ? 'default'
                : path.basename(projectDirectoryOf(session)),
            worklineId: this.options.worklines.sessionSpace(session.sessionId),
            ...(assignment.pendingStart ? { queued: true } : {}),
            agentName: session.agentName,
            status: 'accepted',
            reused,
            reportBack: assignment.reportBack === true,
            ...this.remoteExecutionLocation(session, assignment, projectDir),
        };
    }
    remoteExecutionLocation(session, assignment, projectDir) {
        const runtimeId = assignment.executorRuntimeId;
        if (!runtimeId || runtimeId === 'local')
            return {};
        const runtime = this.options.remote?.facts.getRuntimeMeta(runtimeId);
        return {
            run_location: {
                runtime_id: runtimeId,
                host: runtime?.host ?? runtimeId,
                project_dir: projectDir,
                workspace_dir: session.workspaceDir,
            },
        };
    }
}
//# sourceMappingURL=assignment-workspace.js.map