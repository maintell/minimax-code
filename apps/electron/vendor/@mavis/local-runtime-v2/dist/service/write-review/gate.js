import { dialogReviewUnavailable } from '@mavis/shared/local-runtime-safety';
import { SAFETY_SCENE } from '../content-safety/index.js';
import { WriteReviewBlockedError, } from './contracts.js';
import { narrowBlockedSpan, trimSpan } from './narrow.js';
/** Cap on the reviews one write sends at once; a long section list must not flood the gateway. */
const MAX_REVIEWS_IN_FLIGHT = 4;
/** Runs `run` over `items` with at most `limit` pending at once; results keep input order. */
async function boundedMap(items, limit, run) {
    const results = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const index = next;
            next += 1;
            results[index] = await run(items[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}
/**
 * What a verdict means for a durable write.
 *
 * Only a content verdict blocks. A transport failure, a gateway 5xx and an expired token all
 * mean the text was never judged, and treating them as "no" would strand the ledger — the one
 * thing Bunny needs in order to keep working — behind an outage. They fail open and are
 * recorded instead.
 */
function verdictOf(result) {
    if (result.pass)
        return 'allow';
    // The same "no verdict" split dialog review uses, so the two never disagree on a result.
    return dialogReviewUnavailable(result) ? 'unavailable' : 'block';
}
function degradedReason(result) {
    return result.errorKind === 'api_error' || result.errorKind === 'auth_error'
        ? result.errorKind
        : 'local_error';
}
export function createWriteReviewGate(options) {
    const scene = options.scene ?? SAFETY_SCENE.BunnyLedgerText;
    const reviewOnce = async (text) => {
        if (!options.review)
            return undefined;
        try {
            return await options.review.review(text, scene);
        }
        catch (error) {
            // A port that throws is still just an outage; the write must not depend on it.
            options.warn?.(error);
            return undefined;
        }
    };
    /** A text the deadline overtook: let through unjudged, and said so. */
    const lateOutcome = (text) => {
        if (!text.trim())
            return { kind: 'allow' };
        options.onDegraded?.({ reason: 'deadline', scene, length: text.length });
        return { kind: 'allow-degraded', reason: 'deadline' };
    };
    const reportDegraded = (info) => options.onDegraded?.(info);
    const check = async (text, checkOptions = {}, onDegraded = reportDegraded) => {
        // Nothing to judge, and nothing to store that could be replayed into a later prompt.
        if (!text.trim())
            return { kind: 'allow' };
        const result = await reviewOnce(text);
        if (!result) {
            // A port that threw is an outage; no port at all means the host wired no safety.
            const reason = options.review ? 'local_error' : 'no-port';
            onDegraded({ reason, scene, length: text.length });
            return { kind: 'allow-degraded', reason };
        }
        const verdict = verdictOf(result);
        if (verdict === 'allow')
            return { kind: 'allow' };
        if (verdict === 'unavailable') {
            const reason = degradedReason(result);
            onDegraded({ reason, scene, length: text.length });
            return { kind: 'allow-degraded', reason };
        }
        // Blocked. The gateway names no substring, so narrow one out of the same text: the writer
        // is told where to rewrite. The location is only reported, never stored.
        if (checkOptions.locate === false)
            return { kind: 'block', hit: unlocated(text) };
        return { kind: 'block', hit: await locate(text) };
    };
    const probe = async (slice) => {
        if (!slice.trim())
            return false;
        const sliceResult = await reviewOnce(slice);
        if (!sliceResult)
            return undefined;
        const sliceVerdict = verdictOf(sliceResult);
        if (sliceVerdict === 'unavailable')
            return undefined;
        return sliceVerdict === 'block';
    };
    const unlocated = (text) => ({
        fragment: text,
        index: 0,
        length: text.length,
        scene,
        located: false,
    });
    const locate = async (text) => {
        try {
            const span = await narrowBlockedSpan(text, probe, { maxProbes: options.maxProbes });
            const window = span ? trimSpan(text, span) : { fragment: text, index: 0 };
            // A window narrowing could not finish is still a real blocked range, reported as one.
            return {
                fragment: window.fragment,
                index: window.index,
                length: window.fragment.length,
                scene,
                located: span?.exact === true,
            };
        }
        catch (error) {
            // Narrowing is a convenience; a failure inside it must still refuse the write.
            options.warn?.(error);
            return unlocated(text);
        }
    };
    const checkAll = async (texts, checkOptions) => {
        const until = checkOptions?.until;
        if (!until)
            return boundedMap(texts, MAX_REVIEWS_IN_FLIGHT, (text) => check(text, checkOptions));
        // A deadline only judges (see `until`), whatever `locate` the caller passed.
        const judgeOnly = { ...checkOptions, locate: false };
        let returned = false;
        // A text the deadline overtook already counts as `deadline`: it must not report a second
        // degraded reason when its review finally fails.
        const whileOpen = (info) => {
            if (!returned)
                reportDegraded(info);
        };
        const settled = [];
        // Every text is sent, those still queued at the deadline included; the caller only stops
        // waiting. Never rejects, so the part that runs on after the return cannot go unhandled.
        const reviews = boundedMap(texts.map((text, index) => ({ text, index })), MAX_REVIEWS_IN_FLIGHT, async ({ text, index }) => {
            try {
                const outcome = await check(text, judgeOnly, whileOpen);
                if (!returned)
                    settled[index] = outcome;
                else if (outcome.kind === 'block') {
                    options.onLateRefusal?.({ scene, length: text.length });
                    checkOptions?.onLateRefusal?.(index);
                }
            }
            catch (error) {
                options.warn?.(error);
            }
        });
        await Promise.race([reviews, until]);
        returned = true;
        return texts.map((text, index) => settled[index] ?? lateOutcome(text));
    };
    return {
        check,
        checkAll,
        async assertWritable(text, label) {
            const outcome = await check(text);
            if (outcome.kind === 'block')
                throw new WriteReviewBlockedError(label, outcome.hit);
        },
        async assertAllWritable(fields) {
            const outcomes = await checkAll(fields.map((field) => field.text));
            const refused = outcomes.findIndex((outcome) => outcome.kind === 'block');
            const outcome = outcomes[refused];
            const field = fields[refused];
            if (outcome?.kind === 'block' && field)
                throw new WriteReviewBlockedError(field.label, outcome.hit);
        },
    };
}
//# sourceMappingURL=gate.js.map