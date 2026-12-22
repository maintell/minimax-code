import { CodeHostPlatform, GitHubStarState, MergeRequestMergeMethod, MergeRequestReviewEvent, MergeRequestStateEvent, } from '@mavis/thrift-gen/generated/desktop-service/types';
import { MergeRequestError, } from '../../service/merge-request/index.js';
import { AppError } from '../errors.js';
import { MergeRequestControllerBase } from '../generated/merge-request-controller-base.gen.js';
import { BLOCKERS, MERGE_METHODS, STATUSES, toWireCandidate, toWireCleanupPlan, toWireCleanupResult, toWireCommit, toWireDiscussion, toWireFileChange, toWireHost, toWirePendingComment, toWireRef, toWireRepo, toWireView, } from './merge-request-mappers.js';
const PLATFORM_NAMES = new Map([
    [CodeHostPlatform.GITLAB, 'gitlab'],
    [CodeHostPlatform.GITHUB, 'github'],
]);
const GITHUB_STAR_STATES = {
    starred: GitHubStarState.STARRED,
    not_starred: GitHubStarState.NOT_STARRED,
    unknown: GitHubStarState.UNKNOWN,
};
const MERGE_METHOD_NAMES = new Map(Object.entries(MERGE_METHODS).map(([name, value]) => [value, name]));
const STATE_EVENT_NAMES = new Map([
    [MergeRequestStateEvent.CLOSE, 'close'],
    [MergeRequestStateEvent.REOPEN, 'reopen'],
]);
const REVIEW_EVENT_NAMES = new Map([
    [MergeRequestReviewEvent.APPROVE, 'approve'],
    [MergeRequestReviewEvent.COMMENT, 'comment'],
    [MergeRequestReviewEvent.REQUEST_CHANGES, 'request_changes'],
]);
const ERROR_STATUS = {
    MERGE_REQUEST_SESSION_NOT_FOUND: 404,
    MERGE_REQUEST_URL_INVALID: 400,
    MERGE_REQUEST_NOT_LINKED: 404,
    MERGE_REQUEST_LINK_NOT_REMOVABLE: 409,
    MERGE_REQUEST_JOB_NOT_FOUND: 404,
    MERGE_REQUEST_NOT_FOUND: 404,
    MERGE_REQUEST_CLI_UNAVAILABLE: 424,
    MERGE_REQUEST_RATE_LIMITED: 429,
    MERGE_REQUEST_UPSTREAM_FAILED: 502,
    MERGE_REQUEST_REQUEST_INVALID: 400,
    MERGE_REQUEST_FORBIDDEN: 403,
    MERGE_REQUEST_HEAD_CHANGED: 409,
    MERGE_REQUEST_NOT_MERGEABLE: 409,
    MERGE_REQUEST_CANNOT_RETRY: 409,
    MERGE_REQUEST_CLEANUP_BLOCKED: 409,
    MERGE_REQUEST_ALREADY_EXISTS: 409,
    MERGE_REQUEST_PUSH_FAILED: 502,
    // Well-formed but beyond what this platform or its version can do: a 4xx like
    // REQUEST_INVALID, kept apart from it so a client can tell "fix the input" from
    // "not here". 405/501 would describe the route, which exists.
    MERGE_REQUEST_UNSUPPORTED: 422,
};
const RETRYABLE = new Set([
    'MERGE_REQUEST_RATE_LIMITED',
    'MERGE_REQUEST_UPSTREAM_FAILED',
]);
/**
 * The longest text any platform takes: GitLab caps a description at 1 MB
 * (1,048,576 characters). A lower cap, such as GitHub's 65,536 characters for a
 * body, is the platform's to refuse in its own words.
 */
const MAX_TEXT_CHARS = 1_048_576;
/** Search boxes: a link is the longest thing anyone types there. */
const MAX_QUERY_LENGTH = 2_048;
const MAX_LIST_ITEMS = 100;
export class MergeRequestController extends MergeRequestControllerBase {
    service;
    actions;
    constructor(service, actions) {
        super();
        this.service = service;
        this.actions = actions;
    }
    async listSessionMergeRequests(_ctx, req) {
        const result = await invoke(() => this.service.listSession(requireText(req.sessionId, 'sessionId'), {
            ...(req.detailRefs ? { detailRefs: req.detailRefs.map(fromWireRef) } : {}),
            ...(req.forceRefresh ? { forceRefresh: true } : {}),
        }));
        return {
            mergeRequests: result.mergeRequests.map(toWireView),
            hosts: result.hosts.map(toWireHost),
            ...(result.repo ? { repo: toWireRepo(result.repo) } : {}),
            pollAfterMs: result.pollAfterMs,
            ...(result.refreshing ? { refreshing: true } : {}),
        };
    }
    async batchGetSessionMergeRequestBadges(_ctx, req) {
        if (!Array.isArray(req.sessionIds)) {
            throw new AppError(400, 'MERGE_REQUEST_REQUEST_INVALID', 'sessionIds must be a list');
        }
        const result = await invoke(() => this.service.badges(req.sessionIds.filter(isText)));
        return {
            badges: result.badges.map((badge) => ({
                sessionId: badge.sessionId,
                status: STATUSES[badge.status],
                items: badge.items.map((item) => ({
                    ref: toWireRef(item.ref),
                    status: STATUSES[item.status],
                    webUrl: item.webUrl,
                    ...(item.title ? { title: item.title } : {}),
                })),
            })),
            pollAfterMs: result.pollAfterMs,
        };
    }
    async getMergeRequestJobLog(_ctx, req) {
        const log = await invoke(() => this.service.jobLog(requireText(req.sessionId, 'sessionId'), fromWireRef(req.ref), requireText(req.jobId, 'jobId'), req.full === true ? { full: true } : {}));
        return {
            text: log.text,
            truncated: log.truncated,
            ...(log.webUrl ? { webUrl: log.webUrl } : {}),
        };
    }
    async linkSessionMergeRequest(_ctx, req) {
        const view = await invoke(() => this.service.link(requireText(req.sessionId, 'sessionId'), requireText(req.url, 'url')));
        return { mergeRequest: toWireView(view) };
    }
    async unlinkSessionMergeRequest(_ctx, req) {
        await invoke(() => this.service.unlink(requireText(req.sessionId, 'sessionId'), fromWireRef(req.ref)));
        return {};
    }
    async getCodeHostingStatus(_ctx, req) {
        const hosts = await invoke(() => this.service.hostingStatus(req.refresh === true));
        return { hosts: hosts.map(toWireHost) };
    }
    async getMergeRequestChanges(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const changes = await invoke(() => this.actions.changes(sessionId, ref));
        return {
            files: changes.files.map(toWireFileChange),
            truncated: changes.truncated,
            ...(changes.headSha ? { headSha: changes.headSha } : {}),
        };
    }
    async getMergeRequestFileContent(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const headSha = requireText(req.headSha, 'headSha').trim();
        const path = requireText(req.path, 'path');
        const file = await invoke(() => this.actions.fileContent(sessionId, ref, headSha, path));
        return {
            ...(file.content !== undefined ? { content: file.content } : {}),
            tooLarge: file.tooLarge,
            binary: file.binary,
        };
    }
    async getMergeRequestMergeOptions(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const options = await invoke(() => this.actions.mergeOptions(sessionId, ref));
        return {
            headSha: options.headSha,
            methods: options.methods.map((method) => MERGE_METHODS[method]),
            defaultMethod: MERGE_METHODS[options.defaultMethod],
            methodLocked: options.methodLocked,
            deleteSourceBranch: options.deleteSourceBranch,
            deleteSourceBranchLocked: options.deleteSourceBranchLocked,
            mergeQueue: options.mergeQueue,
            cleanup: toWireCleanupPlan(options.cleanup),
            blockers: options.blockers.map((blocker) => BLOCKERS[blocker]),
            ...(options.autoMergeAvailable !== undefined
                ? { autoMergeAvailable: options.autoMergeAvailable }
                : {}),
        };
    }
    async mergeMergeRequest(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const expectedHeadSha = requireText(req.expectedHeadSha, 'expectedHeadSha').trim();
        const method = fromWireMergeMethod(req.method);
        const deleteSourceBranch = optionalBoolean(req.deleteSourceBranch, 'deleteSourceBranch');
        const cleanupWorktree = optionalBoolean(req.cleanupWorktree, 'cleanupWorktree');
        const autoMerge = optionalBoolean(req.autoMerge, 'autoMerge') === true;
        const result = await invoke(() => this.actions.merge(sessionId, ref, {
            expectedHeadSha,
            ...(method ? { method } : {}),
            ...(deleteSourceBranch !== undefined ? { deleteSourceBranch } : {}),
            // The merge happens later, so there is no worktree to remove yet.
            ...(cleanupWorktree && !autoMerge ? { cleanupWorktree } : {}),
            ...(autoMerge ? { autoMerge } : {}),
        }));
        return {
            mergeRequest: toWireView(result.view),
            queued: result.queued,
            ...(result.cleanup ? { cleanup: toWireCleanupResult(result.cleanup) } : {}),
            ...(result.autoMergeEnabled ? { autoMergeEnabled: true } : {}),
        };
    }
    async getMergeRequestCleanupPlan(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const plan = await invoke(() => this.actions.cleanupPlan(sessionId, ref));
        return { plan: toWireCleanupPlan(plan) };
    }
    async cleanupMergeRequestWorktree(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const cleanup = await invoke(() => this.actions.cleanup(sessionId, ref));
        return { cleanup: toWireCleanupResult(cleanup) };
    }
    async retryMergeRequestPipeline(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const jobIds = textList(req.jobIds, 'jobIds') ?? [];
        const view = await invoke(() => this.actions.retry(sessionId, ref, jobIds));
        return { mergeRequest: toWireView(view) };
    }
    async replyMergeRequestDiscussion(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const discussionId = requireText(req.discussionId, 'discussionId');
        const body = requireBody(req.body, 'body');
        const discussion = await invoke(() => this.actions.reply(sessionId, ref, discussionId, body));
        return { discussion: toWireDiscussion(discussion) };
    }
    async resolveMergeRequestDiscussion(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const discussionId = requireText(req.discussionId, 'discussionId');
        const resolved = optionalBoolean(req.resolved, 'resolved');
        if (resolved === undefined) {
            throw new AppError(400, 'MERGE_REQUEST_REQUEST_INVALID', 'resolved is required');
        }
        const discussion = await invoke(() => this.actions.resolve(sessionId, ref, discussionId, resolved));
        return { discussion: toWireDiscussion(discussion) };
    }
    async addMergeRequestComment(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const body = requireBody(req.body, 'body');
        const discussion = await invoke(() => this.actions.comment(sessionId, ref, body));
        return { discussion: toWireDiscussion(discussion) };
    }
    async updateMergeRequest(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const change = toMergeRequestUpdate(req);
        const view = await invoke(() => this.actions.update(sessionId, ref, change));
        return { mergeRequest: toWireView(view) };
    }
    async searchMergeRequestReviewers(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const query = optionalQuery(req.query);
        const users = await invoke(() => this.actions.searchReviewers(sessionId, ref, query));
        return {
            users: users.map((user) => ({
                login: user.login,
                ...(user.name ? { name: user.name } : {}),
            })),
        };
    }
    async getMergeRequestCreateDefaults(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const defaults = await invoke(() => this.actions.createDefaults(sessionId));
        return {
            repo: toWireRepo(defaults.repo),
            targetBranch: defaults.targetBranch,
            title: defaults.title,
            ...(defaults.description ? { description: defaults.description } : {}),
            draft: defaults.draft,
            ...(defaults.squash !== undefined ? { squash: defaults.squash } : {}),
            ...(defaults.deleteSourceBranch !== undefined
                ? { deleteSourceBranch: defaults.deleteSourceBranch }
                : {}),
            needsPush: defaults.needsPush,
            ...(defaults.commits ? { commits: defaults.commits.map(toWireCommit) } : {}),
        };
    }
    async createMergeRequest(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const targetBranch = requireText(req.targetBranch, 'targetBranch').trim();
        const title = requireBody(req.title, 'title').trim();
        const description = optionalLimitedText(req.description, 'description');
        const draft = optionalBoolean(req.draft, 'draft');
        const squash = optionalBoolean(req.squash, 'squash');
        const deleteSourceBranch = optionalBoolean(req.deleteSourceBranch, 'deleteSourceBranch');
        const view = await invoke(() => this.actions.create(sessionId, {
            targetBranch,
            title,
            ...(description ? { description } : {}),
            ...(draft !== undefined ? { draft } : {}),
            ...(squash !== undefined ? { squash } : {}),
            ...(deleteSourceBranch !== undefined ? { deleteSourceBranch } : {}),
        }));
        return { mergeRequest: toWireView(view) };
    }
    async searchMergeRequestLinkCandidates(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const query = optionalQuery(req.query);
        const candidates = await invoke(() => this.actions.linkCandidates(sessionId, query));
        return { candidates: candidates.map(toWireCandidate) };
    }
    async cancelMergeRequestAutoMerge(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const view = await invoke(() => this.actions.cancelAutoMerge(sessionId, ref));
        return { mergeRequest: toWireView(view) };
    }
    async updateMergeRequestNote(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const target = toNoteTarget(req);
        const body = requireBody(req.body, 'body');
        const result = await invoke(() => this.actions.updateNote(sessionId, ref, { ...target, body }));
        return toWireNoteResult(result);
    }
    async deleteMergeRequestNote(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const target = toNoteTarget(req);
        const result = await invoke(() => this.actions.deleteNote(sessionId, ref, target));
        return result.discussion ? { discussion: toWireDiscussion(result.discussion) } : {};
    }
    async addMergeRequestDiffComment(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const input = toDiffComment(req);
        const result = await invoke(() => this.actions.addDiffComment(sessionId, ref, input));
        return toWireNoteResult(result);
    }
    async submitMergeRequestReview(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const event = fromWireReviewEvent(req.event);
        const expectedHeadSha = requireText(req.expectedHeadSha, 'expectedHeadSha').trim();
        const body = optionalLimitedText(req.body, 'body');
        const view = await invoke(() => this.actions.submitReview(sessionId, ref, {
            event,
            expectedHeadSha,
            ...(body !== undefined ? { body } : {}),
        }));
        return { mergeRequest: toWireView(view) };
    }
    async discardMergeRequestReview(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const view = await invoke(() => this.actions.discardReview(sessionId, ref));
        return { mergeRequest: toWireView(view) };
    }
    async revokeMergeRequestApproval(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const view = await invoke(() => this.actions.revokeApproval(sessionId, ref));
        return { mergeRequest: toWireView(view) };
    }
    async getGitHubStar(_ctx, _req) {
        const star = await this.actions.gitHubStar();
        return { state: GITHUB_STAR_STATES[star.state], repositoryUrl: star.repositoryUrl };
    }
    async addGitHubStar(_ctx, _req) {
        await invoke(() => this.actions.addGitHubStar());
        return {};
    }
    async getMergeRequestUpload(_ctx, req) {
        const sessionId = requireText(req.sessionId, 'sessionId');
        const ref = fromWireRef(req.ref);
        const url = requireText(req.url, 'url').trim();
        if (url.length > MAX_QUERY_LENGTH)
            throw invalid('url is too long');
        return invoke(() => this.actions.upload(sessionId, ref, url));
    }
}
async function invoke(run) {
    try {
        return await run();
    }
    catch (error) {
        if (error instanceof MergeRequestError) {
            throw new AppError(ERROR_STATUS[error.code], error.code, error.message, RETRYABLE.has(error.code));
        }
        throw error;
    }
}
function invalid(message) {
    return new AppError(400, 'MERGE_REQUEST_REQUEST_INVALID', message);
}
function requireText(value, field) {
    if (!isText(value))
        throw invalid(`${field} is required`);
    return value;
}
function isText(value) {
    return typeof value === 'string' && value.trim().length > 0;
}
/** Text the user wrote that must not be blank, such as a comment or a title. */
function requireBody(value, field) {
    return limited(requireText(value, field), field);
}
/** Text that may be empty, such as a description being cleared. */
function optionalLimitedText(value, field) {
    if (value === undefined || value === null)
        return undefined;
    if (typeof value !== 'string')
        throw invalid(`${field} must be text`);
    return limited(value, field);
}
function limited(value, field) {
    if (value.length > MAX_TEXT_CHARS) {
        throw invalid(`${field} is longer than 1,048,576 characters`);
    }
    return value;
}
function optionalQuery(value) {
    if (value === undefined || value === null)
        return '';
    if (typeof value !== 'string')
        throw invalid('query must be text');
    if (value.length > MAX_QUERY_LENGTH)
        throw invalid('query is too long');
    return value.trim();
}
function optionalBoolean(value, field) {
    if (value === undefined || value === null)
        return undefined;
    if (typeof value !== 'boolean')
        throw invalid(`${field} must be true or false`);
    return value;
}
/** A list of ids or logins; an absent or empty list is undefined. */
function textList(value, field) {
    if (value === undefined || value === null)
        return undefined;
    if (!Array.isArray(value) || value.length > MAX_LIST_ITEMS || !value.every(isText)) {
        throw invalid(`${field} must be a list of at most ${String(MAX_LIST_ITEMS)} non-blank values`);
    }
    const items = value.map((item) => item.trim());
    return items.length > 0 ? items : undefined;
}
function fromWireMergeMethod(value) {
    if (value === undefined || value === null)
        return undefined;
    if (value === MergeRequestMergeMethod.MERGE_REQUEST_MERGE_METHOD_UNSPECIFIED)
        return undefined;
    const method = typeof value === 'number' ? MERGE_METHOD_NAMES.get(value) : undefined;
    if (!method)
        throw invalid('method is not a merge method');
    return method;
}
function fromWireStateEvent(value) {
    if (value === undefined || value === null)
        return undefined;
    if (value === MergeRequestStateEvent.MERGE_REQUEST_STATE_EVENT_UNSPECIFIED)
        return undefined;
    const event = typeof value === 'number' ? STATE_EVENT_NAMES.get(value) : undefined;
    if (!event)
        throw invalid('stateEvent is not close or reopen');
    return event;
}
/** The fields of an update that are set; at least one has to be. */
function toMergeRequestUpdate(req) {
    const change = setFields({
        draft: optionalBoolean(req.draft, 'draft'),
        stateEvent: fromWireStateEvent(req.stateEvent),
        title: req.title === undefined || req.title === null
            ? undefined
            : requireBody(req.title, 'title').trim(),
        description: optionalLimitedText(req.description, 'description'),
        addReviewers: textList(req.addReviewers, 'addReviewers'),
        removeReviewers: textList(req.removeReviewers, 'removeReviewers'),
        rerequestReviewers: textList(req.rerequestReviewers, 'rerequestReviewers'),
    });
    if (Object.keys(change).length === 0)
        throw invalid('Set at least one field to change');
    return change;
}
/** The fields that have a value; an absent one stays absent instead of becoming undefined. */
function setFields(fields) {
    return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}
/** Text that may be absent; blank counts as absent. */
function optionalText(value, field) {
    if (value === undefined || value === null)
        return undefined;
    if (typeof value !== 'string')
        throw invalid(`${field} must be text`);
    return value.trim() ? value : undefined;
}
function optionalLine(value, field) {
    if (value === undefined || value === null)
        return undefined;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
        throw invalid(`${field} must be a positive line number`);
    return value;
}
function toNoteTarget(req) {
    const discussionId = optionalText(req.discussionId, 'discussionId')?.trim();
    return {
        noteId: requireText(req.noteId, 'noteId').trim(),
        ...(discussionId ? { discussionId } : {}),
        ...(optionalBoolean(req.pending, 'pending') ? { pending: true } : {}),
    };
}
/** A line of the new or the old version, or both for an unchanged line. */
function toDiffComment(req) {
    const lines = setFields({
        newLine: optionalLine(req.newLine, 'newLine'),
        oldLine: optionalLine(req.oldLine, 'oldLine'),
    });
    if (lines.newLine === undefined && lines.oldLine === undefined)
        throw invalid('Set newLine or oldLine');
    return {
        headSha: requireText(req.headSha, 'headSha').trim(),
        path: requireText(req.path, 'path'),
        ...setFields({ oldPath: optionalText(req.oldPath, 'oldPath') }),
        ...lines,
        body: requireBody(req.body, 'body'),
        ...(optionalBoolean(req.pending, 'pending') ? { pending: true } : {}),
    };
}
function fromWireReviewEvent(value) {
    const event = typeof value === 'number' ? REVIEW_EVENT_NAMES.get(value) : undefined;
    if (!event)
        throw invalid('event must be APPROVE, COMMENT or REQUEST_CHANGES');
    return event;
}
function toWireNoteResult(result) {
    return {
        ...(result.discussion ? { discussion: toWireDiscussion(result.discussion) } : {}),
        ...(result.pendingComment
            ? { pendingComment: toWirePendingComment(result.pendingComment) }
            : {}),
    };
}
function fromWireRef(ref) {
    const platform = ref ? PLATFORM_NAMES.get(ref.platform) : undefined;
    if (!ref || !platform || !isText(ref.host) || !isText(ref.projectPath)) {
        throw invalid('ref is not a valid merge request reference');
    }
    if (!Number.isSafeInteger(ref.number) || ref.number <= 0) {
        throw invalid('ref.number must be a positive integer');
    }
    return {
        platform,
        host: ref.host.toLowerCase(),
        projectPath: ref.projectPath,
        number: ref.number,
    };
}
//# sourceMappingURL=merge-request.controller.js.map