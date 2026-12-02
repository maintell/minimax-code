/** Domain merge request data onto the DesktopService wire; ids the runtime writes with stay behind. */
import { CodeHostCliState, CodeHostPlatform, MergeRequestBlocker, MergeRequestCandidateReason, MergeRequestCheckStatus, MergeRequestCleanupBlocker, MergeRequestFileChangeKind, MergeRequestLinkSource, MergeRequestMergeMethod, MergeRequestReviewState, MergeRequestState, MergeRequestStatus, } from '@mavis/thrift-gen/generated/desktop-service/types';
const PLATFORMS = { gitlab: CodeHostPlatform.GITLAB, github: CodeHostPlatform.GITHUB };
const LINK_SOURCES = {
    current_branch: MergeRequestLinkSource.CURRENT_BRANCH,
    branch: MergeRequestLinkSource.BRANCH,
    created: MergeRequestLinkSource.CREATED,
    manual: MergeRequestLinkSource.MANUAL,
    // Not linked: a merge request the client asked for by ref, such as one opened from a link.
    viewed: MergeRequestLinkSource.MERGE_REQUEST_LINK_SOURCE_UNSPECIFIED,
};
const STATES = {
    open: MergeRequestState.OPEN,
    merged: MergeRequestState.MERGED,
    closed: MergeRequestState.CLOSED,
};
export const STATUSES = {
    unknown: MergeRequestStatus.MERGE_REQUEST_STATUS_UNSPECIFIED,
    ready_to_merge: MergeRequestStatus.READY_TO_MERGE,
    pipeline_failed: MergeRequestStatus.PIPELINE_FAILED,
    conflict: MergeRequestStatus.CONFLICT,
    changes_requested: MergeRequestStatus.CHANGES_REQUESTED,
    unresolved_discussions: MergeRequestStatus.UNRESOLVED_DISCUSSIONS,
    pipeline_running: MergeRequestStatus.PIPELINE_RUNNING,
    waiting_for_approval: MergeRequestStatus.WAITING_FOR_APPROVAL,
    draft: MergeRequestStatus.DRAFT,
    blocked: MergeRequestStatus.BLOCKED,
    merged: MergeRequestStatus.MERGED,
    closed: MergeRequestStatus.CLOSED,
};
export const BLOCKERS = {
    draft: MergeRequestBlocker.DRAFT,
    pipeline_failed: MergeRequestBlocker.PIPELINE_FAILED,
    pipeline_running: MergeRequestBlocker.PIPELINE_RUNNING,
    discussions_unresolved: MergeRequestBlocker.DISCUSSIONS_UNRESOLVED,
    approval_required: MergeRequestBlocker.APPROVAL_REQUIRED,
    changes_requested: MergeRequestBlocker.CHANGES_REQUESTED,
    conflict: MergeRequestBlocker.CONFLICT,
    need_rebase: MergeRequestBlocker.NEED_REBASE,
    checking: MergeRequestBlocker.CHECKING,
    other: MergeRequestBlocker.OTHER,
};
const CHECKS = {
    unknown: MergeRequestCheckStatus.MERGE_REQUEST_CHECK_STATUS_UNSPECIFIED,
    pending: MergeRequestCheckStatus.PENDING,
    running: MergeRequestCheckStatus.RUNNING,
    success: MergeRequestCheckStatus.SUCCESS,
    failed: MergeRequestCheckStatus.FAILED,
    canceled: MergeRequestCheckStatus.CANCELED,
    skipped: MergeRequestCheckStatus.SKIPPED,
    manual: MergeRequestCheckStatus.MANUAL,
};
const CLI_STATES = {
    ready: CodeHostCliState.READY,
    not_installed: CodeHostCliState.NOT_INSTALLED,
    not_authenticated: CodeHostCliState.NOT_AUTHENTICATED,
    unavailable: CodeHostCliState.UNAVAILABLE,
};
const REVIEW_STATES = {
    requested: MergeRequestReviewState.REQUESTED,
    approved: MergeRequestReviewState.APPROVED,
    changes_requested: MergeRequestReviewState.CHANGES_REQUESTED,
    commented: MergeRequestReviewState.COMMENTED,
};
export const MERGE_METHODS = {
    merge: MergeRequestMergeMethod.MERGE,
    squash: MergeRequestMergeMethod.SQUASH,
    rebase: MergeRequestMergeMethod.REBASE,
    fast_forward: MergeRequestMergeMethod.FAST_FORWARD,
};
const FILE_CHANGE_KINDS = {
    added: MergeRequestFileChangeKind.ADDED,
    modified: MergeRequestFileChangeKind.MODIFIED,
    deleted: MergeRequestFileChangeKind.DELETED,
    renamed: MergeRequestFileChangeKind.RENAMED,
};
const CLEANUP_BLOCKERS = {
    uncommitted_changes: MergeRequestCleanupBlocker.UNCOMMITTED_CHANGES,
    unpushed_commits: MergeRequestCleanupBlocker.UNPUSHED_COMMITS,
    other_sessions: MergeRequestCleanupBlocker.OTHER_SESSIONS,
    session_running: MergeRequestCleanupBlocker.SESSION_RUNNING,
    main_checkout: MergeRequestCleanupBlocker.MAIN_CHECKOUT,
    branch_not_checked_out: MergeRequestCleanupBlocker.BRANCH_NOT_CHECKED_OUT,
    other: MergeRequestCleanupBlocker.OTHER,
};
const CANDIDATE_REASONS = {
    exact: MergeRequestCandidateReason.EXACT,
    mine_in_repository: MergeRequestCandidateReason.MINE_IN_REPOSITORY,
    mine: MergeRequestCandidateReason.MINE,
    review_requested: MergeRequestCandidateReason.REVIEW_REQUESTED,
    in_repository: MergeRequestCandidateReason.IN_REPOSITORY,
    search: MergeRequestCandidateReason.SEARCH,
};
export function toWireRef(ref) {
    return {
        platform: PLATFORMS[ref.platform],
        host: ref.host,
        projectPath: ref.projectPath,
        number: ref.number,
    };
}
export function toWireRepo(repo) {
    return {
        platform: PLATFORMS[repo.platform],
        host: repo.host,
        projectPath: repo.projectPath,
        ...(repo.branch ? { branch: repo.branch } : {}),
        ...(repo.defaultBranch ? { defaultBranch: repo.defaultBranch } : {}),
        // "" is the repository root, not an unknown place.
        ...(repo.pathPrefix !== undefined ? { pathPrefix: repo.pathPrefix } : {}),
    };
}
export function toWireHost(host) {
    return {
        host: host.host,
        platform: PLATFORMS[host.platform],
        cli: host.cli,
        cliState: CLI_STATES[host.cliState],
        loginCommand: host.loginCommand,
        ...(host.cliVersion ? { cliVersion: host.cliVersion } : {}),
        ...(host.accountLogin ? { accountLogin: host.accountLogin } : {}),
        ...(host.message ? { message: host.message } : {}),
        ...(host.rateLimitedUntilMs !== undefined
            ? { rateLimitedUntilMs: host.rateLimitedUntilMs }
            : {}),
        ...(host.checkedAtMs !== undefined ? { checkedAtMs: host.checkedAtMs } : {}),
        requestsThisHour: host.requestsThisHour,
        requestBudgetPerHour: host.requestBudgetPerHour,
    };
}
export function toWireView(view) {
    return {
        ref: toWireRef(view.ref),
        webUrl: view.webUrl,
        linkSource: LINK_SOURCES[view.linkSource],
        removable: view.removable,
        status: STATUSES[view.status],
        ...(view.linkedAtMs !== undefined ? { linkedAtMs: view.linkedAtMs } : {}),
        ...(view.fetchedAtMs !== undefined ? { fetchedAtMs: view.fetchedAtMs } : {}),
        ...(view.error ? { error: toWireError(view.error) } : {}),
        ...(view.snapshot ? toWireSnapshot(view.snapshot) : {}),
    };
}
function toWireError(error) {
    return { code: error.code, ...(error.message ? { message: error.message } : {}) };
}
/**
 * Platform data of a card; absent until the merge request was fetched once.
 * Platform ids used for writes stay inside the runtime.
 */
function toWireSnapshot(snapshot) {
    return {
        title: snapshot.title,
        state: STATES[snapshot.state],
        draft: snapshot.draft,
        ...(snapshot.sourceBranch ? { sourceBranch: snapshot.sourceBranch } : {}),
        ...(snapshot.targetBranch ? { targetBranch: snapshot.targetBranch } : {}),
        ...(snapshot.headSha ? { headSha: snapshot.headSha } : {}),
        ...(snapshot.authorLogin ? { authorLogin: snapshot.authorLogin } : {}),
        ...(snapshot.authorName ? { authorName: snapshot.authorName } : {}),
        ...(snapshot.createdAtMs !== undefined ? { createdAtMs: snapshot.createdAtMs } : {}),
        ...(snapshot.updatedAtMs !== undefined ? { updatedAtMs: snapshot.updatedAtMs } : {}),
        ...(snapshot.pipeline ? { pipeline: toWirePipeline(snapshot.pipeline) } : {}),
        review: { ...snapshot.review },
        mergeability: toWireMergeability(snapshot),
        ...toWireSize(snapshot),
        ...toWireDetails(snapshot),
    };
}
/** How big the change is, whether it needs a rebase, and what the account may do with it. */
function toWireSize(snapshot) {
    return {
        ...(snapshot.diffStats ? { diffStats: { ...snapshot.diffStats } } : {}),
        ...(snapshot.behindTarget !== undefined ? { behindTarget: snapshot.behindTarget } : {}),
        ...(snapshot.permissions ? { permissions: { ...snapshot.permissions } } : {}),
        ...(snapshot.autoMerge ? { autoMerge: toWireAutoMerge(snapshot.autoMerge) } : {}),
        ...(snapshot.viewerApproved !== undefined ? { viewerApproved: snapshot.viewerApproved } : {}),
    };
}
function toWireAutoMerge(autoMerge) {
    return {
        enabled: autoMerge.enabled,
        ...(autoMerge.enabledByLogin ? { enabledByLogin: autoMerge.enabledByLogin } : {}),
        ...(autoMerge.enabledAtMs !== undefined ? { enabledAtMs: autoMerge.enabledAtMs } : {}),
        ...(autoMerge.method ? { method: MERGE_METHODS[autoMerge.method] } : {}),
        ...(autoMerge.pausedForNewCommits !== undefined
            ? { pausedForNewCommits: autoMerge.pausedForNewCommits }
            : {}),
    };
}
export function toWirePendingComment(comment) {
    return { ...comment };
}
/** Jobs, threads, description, reviewers and commits: only on cards the client expanded. */
function toWireDetails(snapshot) {
    return {
        ...(snapshot.jobs ? { jobs: snapshot.jobs.map(toWireJob) } : {}),
        ...(snapshot.discussions ? { discussions: snapshot.discussions.map(toWireDiscussion) } : {}),
        ...(snapshot.description !== undefined ? { description: snapshot.description } : {}),
        ...(snapshot.descriptionHtml !== undefined
            ? { descriptionHtml: snapshot.descriptionHtml }
            : {}),
        ...(snapshot.reviewers
            ? {
                reviewers: snapshot.reviewers.map((reviewer) => ({
                    login: reviewer.login,
                    ...(reviewer.name ? { name: reviewer.name } : {}),
                    state: REVIEW_STATES[reviewer.state],
                })),
            }
            : {}),
        ...(snapshot.commits ? { commits: snapshot.commits.map(toWireCommit) } : {}),
        ...(snapshot.pendingComments
            ? { pendingComments: snapshot.pendingComments.map(toWirePendingComment) }
            : {}),
    };
}
function toWirePipeline(pipeline) {
    return {
        status: CHECKS[pipeline.status],
        ...(pipeline.webUrl ? { webUrl: pipeline.webUrl } : {}),
        ...(pipeline.failedCount !== undefined ? { failedCount: pipeline.failedCount } : {}),
        ...(pipeline.runningCount !== undefined ? { runningCount: pipeline.runningCount } : {}),
        ...(pipeline.passedCount !== undefined ? { passedCount: pipeline.passedCount } : {}),
        ...(pipeline.failedJobs ? { failedJobs: pipeline.failedJobs.map(toWireJob) } : {}),
    };
}
function toWireMergeability(snapshot) {
    return {
        blockers: snapshot.blockers.map((blocker) => BLOCKERS[blocker]),
        hasConflicts: snapshot.hasConflicts,
        mergeable: snapshot.mergeable,
        ...(snapshot.platformStatus ? { platformStatus: snapshot.platformStatus } : {}),
    };
}
function toWireJob(job) {
    return {
        id: job.id,
        name: job.name,
        status: CHECKS[job.status],
        logAvailable: job.logAvailable,
        ...(job.groupName ? { groupName: job.groupName } : {}),
        ...(job.webUrl ? { webUrl: job.webUrl } : {}),
        ...(job.allowFailure !== undefined ? { allowFailure: job.allowFailure } : {}),
        ...(job.startedAtMs !== undefined ? { startedAtMs: job.startedAtMs } : {}),
        ...(job.finishedAtMs !== undefined ? { finishedAtMs: job.finishedAtMs } : {}),
    };
}
export function toWireDiscussion(discussion) {
    return {
        id: discussion.id,
        resolved: discussion.resolved,
        resolvable: discussion.resolvable,
        notes: discussion.notes.map((note) => ({ ...note })),
        ...(discussion.path ? { path: discussion.path } : {}),
        ...(discussion.newLine !== undefined ? { newLine: discussion.newLine } : {}),
        ...(discussion.oldLine !== undefined ? { oldLine: discussion.oldLine } : {}),
        ...(discussion.diffHunk ? { diffHunk: discussion.diffHunk } : {}),
        ...(discussion.outdated !== undefined ? { outdated: discussion.outdated } : {}),
        ...(discussion.webUrl ? { webUrl: discussion.webUrl } : {}),
        ...(discussion.canReply !== undefined ? { canReply: discussion.canReply } : {}),
        ...(discussion.canResolve !== undefined ? { canResolve: discussion.canResolve } : {}),
    };
}
export function toWireCommit(commit) {
    return { ...commit };
}
export function toWireFileChange(file) {
    return {
        path: file.path,
        kind: FILE_CHANGE_KINDS[file.kind],
        ...(file.oldPath ? { oldPath: file.oldPath } : {}),
        ...(file.additions !== undefined ? { additions: file.additions } : {}),
        ...(file.deletions !== undefined ? { deletions: file.deletions } : {}),
        ...(file.patch !== undefined ? { patch: file.patch } : {}),
        ...(file.binary !== undefined ? { binary: file.binary } : {}),
        ...(file.tooLarge !== undefined ? { tooLarge: file.tooLarge } : {}),
    };
}
function toWireCleanupIssue(issue) {
    return {
        blocker: CLEANUP_BLOCKERS[issue.blocker],
        ...(issue.count !== undefined ? { count: issue.count } : {}),
        ...(issue.message ? { message: issue.message } : {}),
    };
}
export function toWireCleanupPlan(plan) {
    return {
        available: plan.available,
        ...(plan.worktreePath ? { worktreePath: plan.worktreePath } : {}),
        ...(plan.branch ? { branch: plan.branch } : {}),
        issues: plan.issues.map(toWireCleanupIssue),
        ...(plan.sizeBytes !== undefined ? { sizeBytes: plan.sizeBytes } : {}),
    };
}
export function toWireCleanupResult(result) {
    return {
        worktreeRemoved: result.worktreeRemoved,
        branchDeleted: result.branchDeleted,
        ...(result.issues && result.issues.length > 0
            ? { issues: result.issues.map(toWireCleanupIssue) }
            : {}),
    };
}
export function toWireCandidate(candidate) {
    return {
        ref: toWireRef(candidate.ref),
        webUrl: candidate.webUrl,
        reason: CANDIDATE_REASONS[candidate.reason],
        ...(candidate.title ? { title: candidate.title } : {}),
        ...(candidate.state ? { state: STATES[candidate.state] } : {}),
        ...(candidate.draft !== undefined ? { draft: candidate.draft } : {}),
        ...(candidate.authorLogin ? { authorLogin: candidate.authorLogin } : {}),
        ...(candidate.sourceBranch ? { sourceBranch: candidate.sourceBranch } : {}),
        ...(candidate.targetBranch ? { targetBranch: candidate.targetBranch } : {}),
        ...(candidate.updatedAtMs !== undefined ? { updatedAtMs: candidate.updatedAtMs } : {}),
        ...(candidate.linked ? { linked: true } : {}),
    };
}
//# sourceMappingURL=merge-request-mappers.js.map