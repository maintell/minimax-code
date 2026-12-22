/**
 * Where the review checks meet the report path: the `<review-checks>` block a completed round's
 * report carries. It only informs Bunny's review; nothing here refuses or holds a conclusion.
 *
 * Off unless the host passes `reviewChecks` answering true, so a host that never opted in
 * reports exactly as before.
 */
import { isHttpUrl } from '@mavis/shared/asset-markup';
import { isRemoteAssignment, } from '../../session-system/index.js';
import { deliverableReader, deliverableSize } from '../remote/task-files.js';
import { buildReviewPlan, renderReviewChecks } from './review-plan.js';
/** The plan for one round's deliveries, its checks run on every round's; undefined when off. */
async function reviewPlanFor(options, task, assignment, turnId) {
    if (options.reviewChecks?.() !== true)
        return undefined;
    const [round, all] = await Promise.all([
        options.assets(task.sessionId, turnId),
        options.assets(task.sessionId),
    ]);
    const read = (options.reader ?? deliverableReader)(task.workspaceDir);
    // An injected reader without a size seam sizes files by their text.
    const size = options.size ?? (options.reader ? undefined : deliverableSize);
    const localPaths = (assets) => assets.map((asset) => asset.path).filter((path) => !isHttpUrl(path));
    return buildReviewPlan({
        criteria: assignment.doneWhen ?? [],
        files: localPaths(round),
        delivered: localPaths(all),
        read,
        ...(size ? { size: size(task.workspaceDir) } : {}),
    });
}
/** What a report shows of a round's deliveries: its files, then the review checks' block. */
export async function reportDeliveries(options, task, assignment, round) {
    const assets = await options.assets(task.sessionId, round.turnId);
    return { assets, ...(await reviewChecksPart(options, task, assignment, round)) };
}
/**
 * The part of a report the review checks add: `{ reviewChecks }` for a round the task completed
 * on Bunny's behalf, `{}` otherwise — with the switch off, for a round the user started, for a
 * round with neither files nor checks, or when the plan cannot be built.
 */
async function reviewChecksPart(options, task, assignment, round) {
    // The machine checks use the local filesystem. The SSH report still lists its deliveries.
    if (round.state !== 'completed' || round.initiator === 'user' || isRemoteAssignment(assignment))
        return {};
    try {
        const plan = await reviewPlanFor(options, task, assignment, round.turnId);
        if (!plan || (!plan.files.length && !plan.checks.length))
            return {};
        return { reviewChecks: renderReviewChecks(plan) };
    }
    catch {
        // A plan that cannot be built leaves the report as it was.
        return {};
    }
}
//# sourceMappingURL=review-block.js.map