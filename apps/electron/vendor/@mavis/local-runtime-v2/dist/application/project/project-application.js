import { SidebarQueryError, ProjectServiceError, projectSessionFilter, } from '../../service/session-system/index.js';
import { AppError } from '../errors.js';
import { publishBestEffort } from '../events.js';
import { readSessionAssignments, toSessionInfoView, toSessionTreeChildView, } from '../session/wire.js';
import { toProjectDetail, toProjectReference } from './wire.js';
export class ProjectApplication {
    options;
    constructor(options) {
        this.options = options;
    }
    async querySidebarProjects(_context, req) {
        return this.invoke(async () => {
            const { sidebar, bindingIds, cronTargetIds } = await this.sidebarContext();
            const scope = await this.sidebarScope(req.scope);
            const page = sidebar.projects({ ...req, scope, bindingIds, cronTargetIds });
            const children = await this.options.sidebarChildren?.(page.groups.flatMap((g) => [...g.entries, ...(g.activeEntry ? [g.activeEntry] : [])].map((e) => e.session.sessionId)));
            const assignments = await readSessionAssignments(this.options.assignments, page.groups.flatMap((g) => [...g.entries, ...(g.activeEntry ? [g.activeEntry] : [])].map((e) => e.session)));
            return {
                ...page,
                groups: page.groups.map((group) => ({
                    ...group,
                    project: toProjectDetail(group.project, group.matchedCount),
                    entries: group.entries.map((value) => this.sidebarEntry(value, children, assignments)),
                    activeEntry: group.activeEntry
                        ? this.sidebarEntry(group.activeEntry, children, assignments)
                        : undefined,
                })),
            };
        });
    }
    async querySidebarProjectSessions(_context, req) {
        return this.invoke(async () => {
            const { sidebar, bindingIds, cronTargetIds } = await this.sidebarContext();
            if (!req.context && req.cursor)
                throw new SidebarQueryError('SIDEBAR_QUERY_CONTEXT_MISMATCH', 'Context required');
            const scope = await this.sidebarScope(req.scope, req.projectId);
            if (req.allProjects && req.projectId !== undefined)
                throw new SidebarQueryError('SIDEBAR_INVALID_FILTER', 'Do not combine allProjects and projectId');
            const page = sidebar.sessions(req.allProjects ? undefined : (req.projectId ?? 0), {
                ...req,
                scope,
                bindingIds,
                cronTargetIds,
            });
            const children = await this.options.sidebarChildren?.(page.entries.map((e) => e.session.sessionId));
            const assignments = await readSessionAssignments(this.options.assignments, page.entries.map((e) => e.session));
            return {
                ...page,
                entries: page.entries.map((value) => this.sidebarEntry(value, children, assignments)),
            };
        });
    }
    async querySidebarAgents(_context, req) {
        return this.invoke(async () => {
            const { sidebar, bindingIds, cronTargetIds } = await this.sidebarContext();
            if (!this.options.sidebarAgents)
                throw new AppError(501, 'NOT_IMPLEMENTED', 'Sidebar agent roster is unavailable');
            // Configuration only supplies display names. Deleted/unconfigured Agents
            // remain selectable while eligible historical conversations reference them.
            const roster = await this.options.sidebarAgents.list();
            const { names, ...page } = sidebar.agents({ ...req, bindingIds, cronTargetIds }, roster.map((agent) => agent.name));
            const byName = new Map(roster.map((agent) => [agent.name, agent]));
            const agents = names.map((name) => ({
                name,
                displayName: byName.get(name)?.displayName || name,
            }));
            return { ...page, agents };
        });
    }
    async getSidebarSession(_context, req) {
        return this.invoke(async () => {
            const { sidebar, bindingIds, cronTargetIds } = await this.sidebarContext();
            const value = sidebar.get(req.sessionId ?? '', bindingIds, cronTargetIds);
            const children = await this.options.sidebarChildren?.([value.session.sessionId]);
            const assignments = await readSessionAssignments(this.options.assignments, [value.session]);
            return { entry: this.sidebarEntry(value, children, assignments) };
        });
    }
    async sidebarScope(scope, selectedProjectId) {
        if (!this.options.sidebarPins)
            throw new AppError(501, 'NOT_IMPLEMENTED', 'Sidebar pin facts are unavailable');
        const pins = await this.options.sidebarPins.getOrder();
        return {
            ...scope,
            excludedSessionIds: [
                ...(scope?.excludedSessionIds ?? []),
                ...pins.flatMap((item) => (item.ref.type === 'session' ? [item.ref.id] : [])),
            ],
            excludedProjectIds: [
                ...(scope?.excludedProjectIds ?? []),
                ...pins.flatMap((item) => item.ref.type === 'project' &&
                    item.project &&
                    item.project.projectId !== selectedProjectId
                    ? [item.project.projectId]
                    : []),
            ],
        };
    }
    async sidebarContext() {
        if (!this.options.sidebar || !this.options.sidebarBindings || !this.options.sidebarCronTargets)
            throw new AppError(501, 'NOT_IMPLEMENTED', 'Sidebar queries are unavailable');
        return {
            sidebar: this.options.sidebar,
            bindingIds: await this.options.sidebarBindings.listSessionIds(),
            cronTargetIds: this.options.sidebarCronTargets(),
        };
    }
    sidebarEntry(value, children, assignments) {
        return {
            session: toSessionInfoView(value.session, undefined, assignments?.get(value.session.sessionId)),
            types: value.types,
            done: value.done,
            childSessions: (children?.get(value.session.sessionId) ?? []).map(toSessionTreeChildView),
        };
    }
    async listProjects(_context, req) {
        const page = await this.invoke(() => this.options.service.list({
            agentName: req.agentName,
            sessionFilter: projectSessionFilter(req),
            includeHiddenProjects: req.includeHidden,
            limit: req.limit,
            cursor: req.cursor,
            sessionLimit: req.sessionLimit,
        }));
        const assignments = await readSessionAssignments(this.options.assignments, page.projects.flatMap((group) => group.sessions));
        return {
            projects: page.projects.map((group) => toProjectSessionGroup(group, assignments)),
            hasMore: page.hasMore,
            ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        };
    }
    async listProjectSessions(_context, req) {
        const page = await this.invoke(() => this.options.service.listSessions(toProjectReference(req), {
            agentName: req.agentName,
            filter: projectSessionFilter(req),
            limit: req.limit,
            cursor: req.cursor,
        }));
        const assignments = await readSessionAssignments(this.options.assignments, page.sessions);
        return {
            sessions: toProjectSessionPage(page, assignments),
            hasMore: page.hasMore,
            ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        };
    }
    async createProject(_context, req) {
        const project = await this.invoke(() => this.options.service.create({
            displayName: req.displayName,
            ...(req.workspaceDir !== undefined ? { workspaceDir: req.workspaceDir } : {}),
            ...(req.workspaceRoots !== undefined ? { workspaceRoots: req.workspaceRoots } : {}),
            ...(req.extraDataJson !== undefined ? { extraDataJson: req.extraDataJson } : {}),
        }));
        this.publishMetadataUpdated(project);
        return mutationResponse(project);
    }
    async updateProject(_context, req) {
        const { displayName, extraDataJson, workspaceRoots } = projectUpdateFields(req);
        const project = await this.invoke(() => this.options.service.updateMetadata(toProjectReference(req.project), {
            ...(displayName !== undefined ? { displayName } : {}),
            ...(extraDataJson !== undefined ? { extraDataJson } : {}),
            ...(workspaceRoots !== undefined ? { workspaceRoots } : {}),
        }));
        // Both events project the committed row only; publishing is best-effort.
        const metadataKeys = extraDataJson === undefined ? new Set() : metadataPatchKeys(extraDataJson);
        if (metadataKeys.has('projectIcon')) {
            publishBestEffort(this.options.publishGlobalEvent, {
                type: 'project.icon_updated',
                payload: {
                    ...projectEventIdentity(project),
                    extraDataJson: toProjectDetail(project, project.sessionCount).extraDataJson ?? '{}',
                    updatedAt: project.updatedAtMs,
                },
            });
        }
        if (displayName !== undefined ||
            workspaceRoots !== undefined ||
            metadataKeys.has('boundMiniApp')) {
            this.publishMetadataUpdated(project);
        }
        return mutationResponse(project);
    }
    publishMetadataUpdated(project) {
        const detail = toProjectDetail(project, project.sessionCount);
        publishBestEffort(this.options.publishGlobalEvent, {
            type: 'project.metadata_updated',
            payload: {
                ...projectEventIdentity(project),
                projectKey: detail.key,
                displayName: project.displayName,
                extraDataJson: detail.extraDataJson ?? '{}',
                ...(detail.workspaceRoots ? { workspaceRoots: detail.workspaceRoots } : {}),
                updatedAt: project.updatedAtMs,
            },
        });
    }
    async setProjectPinned(_context, req) {
        const project = await this.invoke(() => this.options.pinService.pinProject(toProjectReference(req.project), req.pinned));
        return mutationResponse(project);
    }
    async setProjectHidden(_context, req) {
        const project = await this.invoke(() => this.options.service.setHidden(toProjectReference(req.project), req.hidden));
        return mutationResponse(project);
    }
    async moveSidebarProject(_context, req) {
        const project = await this.invoke(() => this.options.service.moveInSidebar(toProjectReference(req.project), req.after ? toProjectReference(req.after) : undefined));
        return mutationResponse(project);
    }
    async putProjectsOrder(context, req) {
        await this.invoke(() => this.options.pinService.putProjectsOrder((req.projects ?? []).map(toProjectReference)));
        return this.listProjects(context, { includeHidden: true });
    }
    async archiveProjectSessions(_context, req) {
        const archived = await this.invoke(async () => {
            const project = await this.options.service.resolve(toProjectReference(req.project), true);
            const sessionIds = await this.options.service.listRootSessionIds(project.projectId, {
                agentName: req.agentName,
                filter: projectSessionFilter(req),
            });
            return archiveSessionsBestEffort(sessionIds, this.options.sessionArchive);
        });
        return {
            archivedCount: archived.archivedSessionIds.length,
            archivedSessionIds: archived.archivedSessionIds,
            failedSessionIds: archived.failedSessionIds,
        };
    }
    async listRecentProjects(_context, req) {
        const projects = await this.invoke(() => this.options.service.listRecent(req.limit));
        return {
            projects: projects.map((project) => toProjectDetail(project, project.sessionCount)),
        };
    }
    async touchRecentProject(_context, req) {
        const project = await this.invoke(() => this.options.service.touchRecent(toProjectReference(req.project)));
        return mutationResponse(project);
    }
    async invoke(operation) {
        try {
            return await operation();
        }
        catch (error) {
            if (error instanceof SidebarQueryError)
                throw new AppError(error.status, error.key, error.message);
            if (error instanceof ProjectServiceError) {
                const mapping = projectFailureMapping(error.reason);
                throw new AppError(mapping.status, mapping.key, error.message);
            }
            throw error;
        }
    }
}
async function archiveSessionsBestEffort(sessionIds, sessions) {
    const archivedSessionIds = [];
    const failedSessionIds = [];
    for (const sessionId of sessionIds) {
        try {
            await sessions.archiveSessionById(sessionId);
            archivedSessionIds.push(sessionId);
        }
        catch {
            failedSessionIds.push(sessionId);
        }
    }
    return { archivedSessionIds, failedSessionIds };
}
function toProjectSessionGroup(group, assignments) {
    return {
        project: toProjectDetail(group.project, group.sessionCount),
        sessions: group.sessions.map((session) => ({
            session: toSessionInfoView(session, undefined, assignments.get(session.sessionId)),
            childSessions: (group.childrenByParent.get(session.sessionId) ?? []).map(toSessionTreeChildView),
        })),
        hasMoreSessions: group.hasMoreSessions,
        ...(group.nextSessionCursor ? { nextSessionCursor: group.nextSessionCursor } : {}),
    };
}
function toProjectSessionPage(page, assignments) {
    return page.sessions.map((session) => ({
        session: toSessionInfoView(session, undefined, assignments.get(session.sessionId)),
        childSessions: (page.childrenByParent.get(session.sessionId) ?? []).map(toSessionTreeChildView),
    }));
}
function projectEventIdentity(project) {
    return {
        projectId: project.projectId,
        ...(project.workspaceDir ? { workspaceDir: project.workspaceDir } : {}),
    };
}
function projectUpdateFields(req) {
    if (req.archived !== undefined) {
        throw new AppError(400, 'UNSUPPORTED_PROJECT_UPDATE', 'Only project name, icon, folder and bound Mini App updates are supported');
    }
    const fields = {
        ...(typeof req.displayName === 'string' ? { displayName: req.displayName } : {}),
        ...(typeof req.extraDataJson === 'string' ? { extraDataJson: req.extraDataJson } : {}),
        ...(Array.isArray(req.workspaceRoots) ? { workspaceRoots: req.workspaceRoots } : {}),
    };
    if (Object.keys(fields).length === 0) {
        throw new AppError(400, 'PROJECT_UPDATE_REQUIRED', 'Project name, icon, folders or bound Mini App are required');
    }
    return fields;
}
/** The Service refuses any other patch before this runs, so the keys are committed ones. */
function metadataPatchKeys(extraDataJson) {
    return new Set(Object.keys(JSON.parse(extraDataJson)));
}
function mutationResponse(project) {
    return { success: true, project: toProjectDetail(project, project.sessionCount) };
}
const PROJECT_FAILURE_MAPPINGS = {
    'invalid-project-icon': { status: 400, key: 'INVALID_PROJECT_ICON' },
    'invalid-project-miniapp': { status: 400, key: 'INVALID_PROJECT_MINIAPP' },
    'invalid-project-name': { status: 400, key: 'INVALID_PROJECT_NAME' },
    'default-project-name': { status: 400, key: 'DEFAULT_PROJECT_NAME_IMMUTABLE' },
    'default-project-miniapp': { status: 400, key: 'DEFAULT_PROJECT_MINIAPP_FORBIDDEN' },
    'default-project-hidden': { status: 400, key: 'DEFAULT_PROJECT_HIDE_FORBIDDEN' },
    'invalid-project-id': { status: 400, key: 'INVALID_PROJECT_ID' },
    'project-required': { status: 400, key: 'PROJECT_REQUIRED' },
    'invalid-workspace-dir': { status: 400, key: 'INVALID_WORKSPACE_DIR' },
    'invalid-workspace-roots': { status: 400, key: 'INVALID_WORKSPACE_ROOTS' },
    'forbidden-workspace-root': { status: 400, key: 'FORBIDDEN_WORKSPACE_ROOT' },
    'overlapping-workspace-roots': { status: 400, key: 'OVERLAPPING_WORKSPACE_ROOTS' },
    'project-conflict': { status: 409, key: 'PROJECT_CONFLICT' },
    'project-not-found': { status: 404, key: 'PROJECT_NOT_FOUND' },
    'duplicate-project': { status: 400, key: 'DUPLICATE_PROJECT' },
    'invalid-project-move': { status: 400, key: 'INVALID_PROJECT_MOVE' },
    'invalid-project-row': { status: 500, key: 'INVALID_PROJECT_ROW' },
    'session-cursor-missing': { status: 500, key: 'PROJECT_SESSION_CURSOR_MISSING' },
};
function projectFailureMapping(reason) {
    return PROJECT_FAILURE_MAPPINGS[reason];
}
//# sourceMappingURL=project-application.js.map