import { createDefaultTokenEstimator } from '@mavis/context-manager';
import { escapeAssignmentData, FULL_REPLY_TOKENS, PREVIEW_EDGE_TOKENS, REPORT_REPLY_TOKENS, REPORT_TEXT_ONLY_REPLY_TOKENS, renderTaskReport as renderTaskReportText, replyOmissionLine, replyPreviewNote, } from '../../coordinator-text/index.js';
import { settleInBackground } from '../../../infra/async/settle.js';
import { taskErrorReason } from '../state/task-error-reason.js';
import { criterionText } from '../review-checks/done-checks.js';
import { reviewedReply, WITHHELD_SUMMARY, writableSummary } from './task-text.js';
/**
 * Reviews everything a report will write from a round's reply, so writing the report needs no
 * review of its own. The report service runs this beside its one serial chain: a review is a
 * gateway call, and on the chain it would hold every other task's report behind it.
 *
 * The reply is reviewed as a report. Its first sentence is stored in two fields: the report
 * summary of the review Bunny opens, and the conclusion of the user's round that closes the task.
 * Each field has its own scene, and the task repository checks each write under its own gate, so
 * the sentence is judged here under both. A refusal under either one withholds the sentence, and
 * neither write on the chain needs a new review or can refuse it there.
 *
 * Both reviews only judge: a refused reply or sentence is replaced whole, so nothing would use
 * where inside it the refusal lies.
 */
export async function reviewedReport(gates, reply, sessionId, options) {
    const completed = typeof options === 'boolean' ? options : options.completed;
    const targetSessionId = typeof options === 'boolean' ? undefined : options.targetSessionId;
    if (Boolean(targetSessionId) && (await gates?.isByokSession?.(targetSessionId)) === true) {
        if (!completed)
            return { text: reply, summary: '' };
        const sentence = firstSentence(reply);
        return {
            text: reply,
            summary: await writableSummary(gates?.summary, sentence),
        };
    }
    const text = await reviewedReply(gates?.report, reply, sessionId);
    if (!completed)
        return { text, summary: '' };
    const sentence = firstSentence(text);
    const kept = await Promise.all([
        writableSummary(gates?.report, sentence),
        writableSummary(gates?.summary, sentence),
    ]);
    return {
        text,
        summary: kept.every((summary) => summary === sentence) ? sentence : WITHHELD_SUMMARY,
    };
}
/**
 * Write reviews the report service runs beside its serial chain: a review is a gateway call of up
 * to seconds, and on the chain one slow or refused reply would hold every other task's report,
 * flush and verdict behind it. A job hands what it found back to the chain itself.
 *
 * Reviews run at once, but each task hands its results over in the order its rounds ended: a
 * slow review of an earlier round must not land after, and so replace, a later round's report.
 * A reply two paths can reach at once is reviewed once, through {@link inOrderOnce}.
 */
export class OffChainReviews {
    logger;
    running = new Map();
    /** Each task's latest handover, which the task's next one waits for. */
    latest = new Map();
    /** The review each key runs now, which every caller naming that key waits for instead. */
    reviewing = new Map();
    next = 0;
    constructor(logger) {
        this.logger = logger;
    }
    /** Runs a job that hands nothing over, so it waits for no other. */
    run(job) {
        this.inOrder(`job:${String(this.next)}`, job, () => undefined);
    }
    /** Runs `review` now, then hands its result to `apply` after the task's earlier results. */
    inOrder(task, review, apply) {
        this.list(task, this.handOver(this.latest.get(task), this.guarded(review), apply));
    }
    /**
     * {@link inOrder} for a reply two paths can reach at once: while one review of its key runs, no
     * other starts, and each caller hands that one result over in its own order. A caller is never
     * left without its handover: a review that answered nothing decided nothing for a caller that
     * joined it, so that caller reviews the reply itself.
     */
    inOrderOnce(shared) {
        const { key, task, review } = shared;
        this.list(task, this.handOver(this.latest.get(task), this.once(key, review), shared.apply, shared.after));
    }
    /** Registers this caller's handover, which its task's next one waits for. */
    list(task, handover) {
        const id = this.next++;
        this.latest.set(task, handover);
        this.running.set(id, this.unlist(task, id, handover));
    }
    /** The review of `key` running now, or this caller's own; one reply is reviewed once at a time. */
    async once(key, review) {
        const running = this.reviewing.get(key);
        if (!running)
            return this.start(key, review);
        const joined = await running;
        return joined === undefined ? this.start(key, review) : joined;
    }
    /** Starts the review of `key`, which every caller naming it waits for until it answers. */
    start(key, review) {
        const started = this.guarded(review);
        this.reviewing.set(key, started);
        settleInBackground(this.forget(key, started));
        return started;
    }
    /** The key ends with the review that named it, so a later one for it starts fresh. */
    async forget(key, started) {
        await started;
        if (this.reviewing.get(key) === started)
            this.reviewing.delete(key);
    }
    async guarded(review) {
        // Yield first, so the job is listed before it can end and unlist itself.
        await Promise.resolve();
        try {
            return await review();
        }
        catch (error) {
            this.warn(error);
            return undefined;
        }
    }
    async handOver(earlier, reviewing, apply, after) {
        const reviewed = await reviewing;
        await earlier;
        try {
            if (reviewed !== undefined)
                apply(reviewed);
        }
        catch (error) {
            this.warn(error);
        }
        finally {
            try {
                after?.();
            }
            catch (error) {
                this.warn(error);
            }
        }
    }
    async unlist(task, id, handover) {
        await handover;
        this.running.delete(id);
        if (this.latest.get(task) === handover)
            this.latest.delete(task);
    }
    warn(error) {
        this.logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'Assignment reply review failed');
    }
    /** Resolves once every job started so far has ended, whatever its outcome. */
    async settled() {
        await Promise.allSettled([...this.running.values()]);
    }
}
/** Renders one task's report, every value from the task escaped as data. */
export function renderTaskReport(parts) {
    const report = renderTaskReportBody(parts);
    return parts.reviewChecks
        ? { ...report, content: `${report.content}\n${parts.reviewChecks}` }
        : report;
}
function renderTaskReportBody({ item, assignment, text, spaceName, assets }) {
    const safe = escapeAssignmentData;
    const userWords = assignment.userWords?.trim();
    return renderTaskReportText({
        title: safe(item.title),
        ...(spaceName ? { spaceName: safe(spaceName) } : {}),
        projectName: safe(item.projectName),
        sessionId: safe(item.sessionId),
        initiator: item.initiator,
        markedCompleteByUser: assignment.completion?.reason === 'user_marked',
        ...(item.state === 'failed' ? { error: safe(taskErrorReason(item.detail ?? '')) } : {}),
        ...(item.state === 'stopped'
            ? { stopped: item.stoppedByUser ? 'user' : 'other' }
            : {}),
        ...(userWords ? { userWords: safe(userWords) } : {}),
        criteria: (assignment.doneWhen ?? []).map((criterion) => safe(criterionText(criterion))),
        finalReply: reportReply(text, item.sessionId, assets.length === 0 ? REPORT_TEXT_ONLY_REPLY_TOKENS : REPORT_REPLY_TOKENS).map(safe),
        ...reportFiles(assets, assignment.executorRuntimeId),
    });
}
/**
 * The round's files, grouped by the role the task declared once any of them carries one; the
 * rest are listed as unlabeled. A round that declared no role keeps the single list.
 */
function reportFiles(assets, runtimeId) {
    const paths = (role) => assets
        .filter((asset) => asset.role === role)
        .map(({ path }) => escapeAssignmentData(runtimeId?.startsWith('ssh-project:') && path.startsWith('/')
        ? `${runtimeId}:${path}`
        : path));
    if (!assets.some((asset) => asset.role))
        return { files: paths() };
    return { deliverables: paths('deliverable'), evidence: paths('evidence'), files: paths() };
}
function firstSentence(text) {
    return text.trim().match(/^[^。！？.!?\n]+[。！？.!?]?/u)?.[0] ?? '';
}
/**
 * The final reply as a task report carries it: whole when short, else its opening paragraph
 * and a note that says where the full text is and how to read it. The same cut as
 * {@link finalReply}, with a lower limit and the head only: a report is read on every Turn
 * after it, while the full text is read once, by the review that needs it.
 * @internal Exported only for focused tests.
 */
export function reportReply(text, sessionId, maxTokens = REPORT_REPLY_TOKENS) {
    const estimator = createDefaultTokenEstimator();
    const tokens = estimator.estimateTextTokens(text);
    if (tokens <= maxTokens)
        return [text];
    const opening = text.trim().split(/\n[ \t]*\n/u, 1)[0] ?? '';
    return [
        fitTokens(opening, REPORT_REPLY_TOKENS, 'head'),
        replyPreviewNote(tokens, sessionId, 'opening'),
    ];
}
/**
 * The final reply as a review task sees it: whole up to 4k tokens, else a
 * head and tail preview that says where the full text is and how to read it.
 */
export function finalReply(text, sessionId) {
    const estimator = createDefaultTokenEstimator();
    const tokens = estimator.estimateTextTokens(text);
    if (tokens <= FULL_REPLY_TOKENS)
        return [text];
    const head = fitTokens(text, PREVIEW_EDGE_TOKENS, 'head');
    const tail = fitTokens(text.slice(head.length), PREVIEW_EDGE_TOKENS, 'tail');
    return [
        head,
        replyOmissionLine(tokens - estimator.estimateTextTokens(head + tail)),
        tail,
        replyPreviewNote(tokens, sessionId),
    ];
}
/** The longest head or tail of `text` within `limit` estimated tokens. */
function fitTokens(text, limit, end) {
    const estimator = createDefaultTokenEstimator();
    const piece = (length) => end === 'head' ? text.slice(0, length) : text.slice(text.length - length);
    let low = 0;
    let high = text.length;
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (estimator.estimateTextTokens(piece(middle)) <= limit)
            low = middle;
        else
            high = middle - 1;
    }
    // Never split a surrogate pair at the cut.
    const cut = end === 'head' ? low : text.length - low;
    if (cut > 0 && cut < text.length && /[\uDC00-\uDFFF]/.test(text.charAt(cut)))
        low -= 1;
    return piece(low);
}
//# sourceMappingURL=report-reply.js.map