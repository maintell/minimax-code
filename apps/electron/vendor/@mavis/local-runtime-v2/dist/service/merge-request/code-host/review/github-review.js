/**
 * GitHub review writes: auto-merge, editing and deleting notes, comments on a
 * line of the changes, and the account's pending review with its outcome.
 *
 * A note's kind decides its API, and the thread it is in tells the kind:
 * "comment:<id>" is a conversation comment, "review:<id>" a review summary, and
 * a review thread's node id holds review comments. Posted notes carry their
 * database id, which the REST endpoints take; a pending comment carries node
 * ids (see pendingCommentId), which the GraphQL mutations take.
 */
import { asNumber, asRecord, asString, callApi, definedFields, jsonBody, mutationPayload, nodesOf, relabelFailure, runGraphql, } from '../adapter.js';
import { CodeHostRequestError } from '../cli-runner.js';
import { GITHUB_THREAD_FIELDS, gitHubConversationComment, gitHubDatabaseId, gitHubDiscussionKind, gitHubMergeDocument, gitHubPendingComments, gitHubPullRequestPath, gitHubRestNote, gitHubReviewSummary, gitHubThread, readGitHubPullRequest, readGitHubThread, readGitHubThreadNode, runGitHubMergeMutation, splitPendingCommentId, } from '../github-actions.js';
const REVIEW_EVENTS = {
    approve: 'APPROVE',
    comment: 'COMMENT',
    request_changes: 'REQUEST_CHANGES',
};
/** A new comment's thread is among the newest; GitHub lists threads oldest first. */
const RECENT_THREADS = 20;
const NUMERIC_ID = /^\d+$/u;
/** The commit it was started on is the one submitting it approves. */
const PENDING_REVIEW = 'reviews(states: [PENDING], first: 1) { nodes { id commit { oid } comments(first: 1) { totalCount } } }';
const WRITE_REFUSALS = [
    { statuses: [422], pattern: /pending review/iu, kind: 'invalid' },
    { statuses: [403], kind: 'forbidden' },
];
export function gitHubReviewActions(nowMs) {
    const context = (call) => ({ call, nowMs });
    return {
        cancelAutoMerge: (ref, call) => cancelAutoMerge(ref, context(call)),
        updateNote: (ref, edit, call) => updateNote(ref, edit, context(call)),
        deleteNote: (ref, target, call) => deleteNote(ref, target, context(call)),
        addDiffComment: (ref, input, call) => addDiffComment(ref, input, context(call)),
        submitReview: (ref, input, call) => submitReview(ref, input, context(call)),
        discardReview: (ref, call) => discardReview(ref, context(call)),
        revokeApproval: () => Promise.reject(new CodeHostRequestError('unsupported', 'GitHub has no way to take back an approval; a maintainer can dismiss the review on GitHub')),
    };
}
function graphql(ref, document, context) {
    return runGraphql(context.call, ref.host, document, context.nowMs());
}
/** A mutation's payload; GitHub's refusals as asked (UNPROCESSABLE) are not worth a retry. */
async function mutate(ref, document, field, context) {
    return mutationPayload(await graphql(ref, document, context), field, 'invalid');
}
// ---- Auto-merge ----
/**
 * Turns auto-merge on for the confirmed head: GitHub refuses it once the head
 * moved, and decides itself what a later push does to it. Whether the head
 * branch goes after that merge is the repository's "Automatically delete head
 * branches" setting, which the request cannot change.
 */
export async function enableGitHubAutoMerge(ref, input, context) {
    if (input.deleteSourceBranch !== undefined)
        throw new CodeHostRequestError('unsupported', 'After an automatic merge GitHub deletes the head branch by the repository setting "Automatically delete head branches"');
    const pullRequest = await readGitHubPullRequest(ref, 'id headRefOid', context);
    const id = asString(pullRequest['id']);
    if (!id)
        throw new CodeHostRequestError('not_found', 'GitHub has no such pull request');
    if (asString(pullRequest['headRefOid']) !== input.expectedHeadSha)
        throw new CodeHostRequestError('head_changed', 'New commits arrived after the merge was confirmed');
    await runGitHubMergeMutation(ref, gitHubMergeDocument(id, input, 'enablePullRequestAutoMerge'), context);
}
async function cancelAutoMerge(ref, context) {
    const pullRequest = await readGitHubPullRequest(ref, 'id autoMergeRequest { enabledAt }', context);
    const id = asString(pullRequest['id']);
    if (!id)
        throw new CodeHostRequestError('not_found', 'GitHub has no such pull request');
    // Already off: the state the user asked for.
    if (!asRecord(pullRequest['autoMergeRequest']))
        return;
    await mutate(ref, {
        query: 'mutation($id: ID!) { disablePullRequestAutoMerge(input: {pullRequestId: $id}) { pullRequest { id } } }',
        variables: { id },
    }, 'disablePullRequestAutoMerge', context);
}
/** Which API a posted note goes through, from the thread the client named. */
function noteKind(target) {
    const thread = target.discussionId;
    if (!thread)
        throw new CodeHostRequestError('invalid', 'GitHub needs the thread of the note to change it');
    if (!NUMERIC_ID.test(target.noteId))
        throw new CodeHostRequestError('not_found', 'GitHub has no such comment');
    const kind = gitHubDiscussionKind(thread);
    return { kind: kind === 'thread' ? 'review_comment' : kind, id: target.noteId };
}
function pendingIds(noteId) {
    const ids = splitPendingCommentId(noteId);
    if (!ids)
        throw new CodeHostRequestError('not_found', 'GitHub has no such pending comment');
    return ids;
}
async function updateNote(ref, edit, context) {
    if (edit.pending)
        return updatePendingComment(ref, edit, context);
    const { kind, id } = noteKind(edit);
    if (kind === 'comment') {
        const response = await write(context.call, {
            host: ref.host,
            method: 'PATCH',
            path: `repos/${ref.projectPath}/issues/comments/${id}`,
            fields: { body: edit.body },
        });
        const discussion = gitHubConversationComment(gitHubRestNote(asRecord(jsonBody(response)) ?? {}, 'comment'));
        return discussion ? { discussion } : {};
    }
    if (kind === 'review') {
        const response = await write(context.call, {
            host: ref.host,
            method: 'PUT',
            path: `${gitHubPullRequestPath(ref)}/reviews/${id}`,
            fields: { body: edit.body },
        });
        const discussion = gitHubReviewSummary(gitHubRestNote(asRecord(jsonBody(response)) ?? {}, 'review'));
        return discussion ? { discussion } : {};
    }
    await write(context.call, {
        host: ref.host,
        method: 'PATCH',
        path: `repos/${ref.projectPath}/pulls/comments/${id}`,
        fields: { body: edit.body },
    });
    return threadAfterChange(ref, edit.discussionId ?? '', context);
}
async function updatePendingComment(ref, edit, context) {
    const { threadId, commentId } = pendingIds(edit.noteId);
    await mutate(ref, {
        query: 'mutation($id: ID!, $body: String!) { updatePullRequestReviewComment(input: ' +
            '{pullRequestReviewCommentId: $id, body: $body}) { pullRequestReviewComment { id } } }',
        variables: { id: commentId, body: edit.body },
    }, 'updatePullRequestReviewComment', context);
    // The comment alone does not say which side of the diff it is on; its thread does.
    const pendingComment = (await readPendingThread(ref, threadId, context)).find((comment) => comment.id === edit.noteId);
    return pendingComment ? { pendingComment } : {};
}
async function readPendingThread(ref, threadId, context) {
    try {
        return gitHubPendingComments(await readGitHubThreadNode(ref, threadId, context));
    }
    catch {
        // The edit went through; the next read shows it.
        return [];
    }
}
async function deleteNote(ref, target, context) {
    if (target.pending) {
        await mutate(ref, {
            query: 'mutation($id: ID!) { deletePullRequestReviewComment(input: {id: $id}) { clientMutationId } }',
            variables: { id: pendingIds(target.noteId).commentId },
        }, 'deletePullRequestReviewComment', context);
        return {};
    }
    const { kind, id } = noteKind(target);
    if (kind === 'review')
        throw new CodeHostRequestError('unsupported', 'GitHub keeps a submitted review; edit its summary instead of deleting it');
    const path = kind === 'comment'
        ? `repos/${ref.projectPath}/issues/comments/${id}`
        : `repos/${ref.projectPath}/pulls/comments/${id}`;
    await write(context.call, { host: ref.host, method: 'DELETE', path });
    return kind === 'comment' ? {} : threadAfterChange(ref, target.discussionId ?? '', context);
}
/** The thread read back; gone after its last comment went, or unreadable, it is left out. */
async function threadAfterChange(ref, threadId, context) {
    try {
        return { discussion: await readGitHubThread(ref, threadId, context) };
    }
    catch {
        return {};
    }
}
async function readReviewState(ref, context) {
    const node = await readGitHubPullRequest(ref, `id headRefOid viewerDidAuthor ${PENDING_REVIEW}`, context);
    const pullRequestId = asString(node['id']);
    if (!pullRequestId)
        throw new CodeHostRequestError('not_found', 'GitHub has no such pull request');
    const pending = nodesOf(node['reviews'])[0];
    return {
        pullRequestId,
        viewerDidAuthor: node['viewerDidAuthor'] === true,
        pendingCount: asNumber(asRecord(pending?.['comments'])?.['totalCount']) ?? 0,
        ...definedFields({
            headSha: asString(node['headRefOid']),
            pendingReviewId: asString(pending?.['id']),
            pendingReviewSha: asString(asRecord(pending?.['commit'])?.['oid']),
        }),
    };
}
/** GitHub places a comment by the new path, on the right side for new lines and the left for removed ones. */
function placement(input) {
    if (input.newLine !== undefined)
        return { line: input.newLine, side: 'RIGHT' };
    if (input.oldLine !== undefined)
        return { line: input.oldLine, side: 'LEFT' };
    throw new CodeHostRequestError('invalid', 'Name the line of the comment');
}
async function addDiffComment(ref, input, context) {
    const at = placement(input);
    const state = await readReviewState(ref, context);
    if (state.headSha !== input.headSha)
        throw new CodeHostRequestError('head_changed', 'New commits arrived after the changes were read; comment on the new version');
    if (input.pending)
        return addPendingComment(ref, { input, at, state }, context);
    // A comment posted now is a one-comment review; GitHub refuses it while the
    // account's own review is pending, in words that say so.
    const response = await write(context.call, {
        host: ref.host,
        method: 'POST',
        path: `${gitHubPullRequestPath(ref)}/comments`,
        fields: {
            body: input.body,
            commit_id: input.headSha,
            path: input.path,
            line: at.line,
            side: at.side,
        },
    });
    // The REST answer names the database id `id`.
    const createdId = gitHubDatabaseId({ databaseId: asRecord(jsonBody(response))?.['id'] });
    return createdId ? newThread(ref, createdId, context) : {};
}
/** The thread the new comment opened; the REST answer holds the comment alone. */
async function newThread(ref, commentId, context) {
    try {
        const node = await readGitHubPullRequest(ref, `reviewThreads(last: ${String(RECENT_THREADS)}) { nodes { ${GITHUB_THREAD_FIELDS} } }`, context);
        const thread = nodesOf(node['reviewThreads']).find((candidate) => {
            const first = nodesOf(candidate['comments'])[0];
            return first !== undefined && gitHubDatabaseId(first) === commentId;
        });
        const discussion = thread ? gitHubThread(thread) : undefined;
        return discussion ? { discussion } : {};
    }
    catch {
        // The comment is posted; the next read shows its thread.
        return {};
    }
}
async function addPendingComment(ref, comment, context) {
    const { input, state } = comment;
    // A pending review started on an older commit takes the comment too: GitHub places the
    // thread on the head, not on the review's commit (checked on github.com, 2026-11). Only
    // approving through it lands on that commit, which checkApproval refuses.
    if (state.pendingReviewId)
        return addReviewThread(ref, state.pendingReviewId, comment, context);
    const reviewId = await startReview(ref, state, input.headSha, context);
    try {
        return await addReviewThread(ref, reviewId, comment, context);
    }
    catch (error) {
        await deleteIfStillEmpty(ref, reviewId, context);
        throw error;
    }
}
/**
 * Deletes the review a comment that failed started, while it is still empty: an empty pending
 * review refuses every single comment after it (422 "one pending review per pull request",
 * github.com 2026-11), and the panel shows none to discard. A comment another line added to it
 * meanwhile keeps it.
 */
async function deleteIfStillEmpty(ref, reviewId, context) {
    try {
        const state = await readReviewState(ref, context);
        if (state.pendingReviewId === reviewId && state.pendingCount === 0)
            await deleteReview(ref, reviewId, context);
    }
    catch {
        // The comment's own failure is what the user is told.
    }
}
async function addReviewThread(ref, reviewId, comment, context) {
    const { input, at } = comment;
    const payload = await mutate(ref, {
        query: 'mutation($review: ID!, $path: String!, $line: Int!, $side: DiffSide!, $body: String!) { ' +
            'addPullRequestReviewThread(input: {pullRequestReviewId: $review, path: $path, line: $line, ' +
            `side: $side, body: $body}) { thread { ${GITHUB_THREAD_FIELDS} } } }`,
        variables: {
            review: reviewId,
            path: input.path,
            line: at.line,
            side: at.side,
            body: input.body,
        },
    }, 'addPullRequestReviewThread', context);
    const thread = asRecord(payload['thread']);
    // A line outside the changes gets no thread and no error (github.com, 2026-11).
    if (!thread)
        throw new CodeHostRequestError('invalid', 'GitHub added no comment; the line may be outside the changes it shows');
    const [pendingComment] = gitHubPendingComments(thread);
    return pendingComment ? { pendingComment } : {};
}
/** A pending review on the head the comments were written on, with no outcome yet. */
async function startReview(ref, state, headSha, context) {
    const payload = await mutate(ref, {
        query: 'mutation($id: ID!, $head: GitObjectID!) { addPullRequestReview(input: ' +
            '{pullRequestId: $id, commitOID: $head}) { pullRequestReview { id } } }',
        variables: { id: state.pullRequestId, head: headSha },
    }, 'addPullRequestReview', context);
    const id = asString(asRecord(payload['pullRequestReview'])?.['id']);
    if (!id)
        throw new CodeHostRequestError('upstream', 'GitHub started no review');
    return id;
}
// ---- The account's review ----
/**
 * Submits the pending review, or a new one at the reviewed head. GitHub keeps
 * authors from approving or asking for changes on their own pull request; that
 * is told before any write.
 */
async function submitReview(ref, input, context) {
    const state = await readReviewState(ref, context);
    const body = input.body?.trim() ? input.body : undefined;
    checkReview(state, input, body);
    const event = REVIEW_EVENTS[input.event];
    if (state.pendingReviewId) {
        await mutate(ref, {
            query: `mutation($review: ID!, $event: PullRequestReviewEvent!${body ? ', $body: String!' : ''}) { ` +
                `submitPullRequestReview(input: {pullRequestReviewId: $review, event: $event${body ? ', body: $body' : ''}}) { ` +
                'pullRequestReview { id } } }',
            variables: { review: state.pendingReviewId, event, ...(body ? { body } : {}) },
        }, 'submitPullRequestReview', context);
        return;
    }
    await mutate(ref, {
        query: `mutation($id: ID!, $head: GitObjectID!, $event: PullRequestReviewEvent!${body ? ', $body: String!' : ''}) { ` +
            `addPullRequestReview(input: {pullRequestId: $id, commitOID: $head, event: $event${body ? ', body: $body' : ''}}) { ` +
            'pullRequestReview { id } } }',
        variables: {
            id: state.pullRequestId,
            head: input.expectedHeadSha,
            event,
            ...(body ? { body } : {}),
        },
    }, 'addPullRequestReview', context);
}
/** What GitHub would refuse, told before any write. */
function checkReview(state, input, body) {
    if (state.viewerDidAuthor && input.event === 'request_changes')
        throw new CodeHostRequestError('unsupported', 'GitHub does not let authors ask for changes on their own pull request');
    if (input.event === 'approve')
        checkApproval(state, input.expectedHeadSha);
    // GitHub refuses a comment or a request for changes with neither a summary nor comments.
    if ((input.event === 'comment' || input.event === 'request_changes') &&
        state.pendingCount === 0 &&
        !body)
        throw new CodeHostRequestError('invalid', 'Add comments or a summary before submitting');
}
/** An approval is of the head the user confirmed, by someone other than the author. */
function checkApproval(state, expectedHeadSha) {
    if (state.viewerDidAuthor)
        throw new CodeHostRequestError('forbidden', 'GitHub does not let authors approve their own pull request');
    if (state.headSha !== expectedHeadSha)
        throw new CodeHostRequestError('head_changed', 'New commits arrived after the review started');
    // Submitting takes no commit: the pending review approves the one it was started on. Reading
    // the panel again would not move it, so this is not a moved head the user can confirm past.
    if (state.pendingReviewSha !== undefined && state.pendingReviewSha !== expectedHeadSha)
        throw new CodeHostRequestError('invalid', 'Your pending review was started on an older commit, so GitHub would approve that one. Submit it as a comment or discard it, then approve');
}
async function discardReview(ref, context) {
    const state = await readReviewState(ref, context);
    if (state.pendingReviewId)
        await deleteReview(ref, state.pendingReviewId, context);
}
async function deleteReview(ref, reviewId, context) {
    await mutate(ref, {
        query: 'mutation($id: ID!) { deletePullRequestReview(input: {pullRequestReviewId: $id}) { pullRequestReview { id } } }',
        variables: { id: reviewId },
    }, 'deletePullRequestReview', context);
}
async function write(call, request) {
    try {
        return await callApi(call, request);
    }
    catch (error) {
        throw relabelFailure(error, WRITE_REFUSALS);
    }
}
//# sourceMappingURL=github-review.js.map