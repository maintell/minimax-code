import { WriteReviewBlockedError } from '../../write-review/index.js';
/** How many recently passed texts are kept, and how many characters they may hold together. */
const MAX_REMEMBERED_TEXTS = 32;
const MAX_REMEMBERED_CHARS = 256_000;
/**
 * The one write review every assignment write shares, remembering what it recently let through.
 *
 * The services review a text whole while the caller can still change it (a dispatch's fields in
 * one call, a final reply before it is reported), and the task repository then stores pieces of
 * that same text: a field, the first sentence of the reply. Without the memory every such piece
 * would cost a second review call for words that already passed.
 *
 * A refused text is remembered too, but only as that exact text: the same reply read again (the
 * review task's first message quotes the round it checks) gets the same refusal without a second
 * review call, while any changed or containing text is still reviewed on its own.
 *
 * @internal Exported for focused tests.
 */
export function rememberingWriteReview(gate) {
    return createRememberingReview(gate, boundedList());
}
function createRememberingReview(gate, refused, additionalRefusals = []) {
    const passed = boundedList();
    const exactRefusal = (text) => refused.items.find((entry) => entry.text === text) ??
        additionalRefusals.find((entry) => entry.text === text);
    const remembered = (text) => {
        const known = exactRefusal(text);
        if (known)
            return known.outcome;
        return passed.items.some((item) => item.includes(text)) ? { kind: 'allow' } : undefined;
    };
    const remember = (text, outcome) => {
        if (outcome.kind === 'block')
            refused.add({ text, outcome }, text.length);
        // Only a real pass is remembered. A degraded one (outage, deadline) let the text through
        // unjudged: remembered, it would come back as a plain pass and wave the text and its pieces
        // past review after the service recovers.
        else if (outcome.kind === 'allow')
            passed.add(text, text.length);
        return outcome;
    };
    const check = async (text, options) => remembered(text) ?? remember(text, await gate.check(text, options));
    // Only what is not remembered goes to the gate, through its own batch and concurrency cap.
    const checkAll = async (texts, options) => {
        const known = texts.map(remembered);
        const missing = texts.filter((_, index) => !known[index]);
        const fresh = missing.length ? await gate.checkAll(missing, options) : [];
        let next = 0;
        return texts.map((text, index) => {
            const outcome = known[index];
            if (outcome)
                return outcome;
            const reviewed = fresh[next++];
            return reviewed ? remember(text, reviewed) : { kind: 'allow' };
        });
    };
    return {
        check,
        checkAll,
        hasExactRefusal: (text) => exactRefusal(text) !== undefined,
        async assertWritable(text, label) {
            const outcome = await check(text);
            if (outcome.kind === 'block')
                throw new WriteReviewBlockedError(label, outcome.hit);
        },
        async assertAllWritable(fields) {
            const outcomes = await checkAll(fields.map((field) => field.text));
            const index = outcomes.findIndex((outcome) => outcome.kind === 'block');
            const outcome = outcomes[index];
            const field = fields[index];
            if (outcome?.kind === 'block' && field)
                throw new WriteReviewBlockedError(field.label, outcome.hit);
        },
    };
}
/**
 * Each task field's gate, remembering per gate: a pass under one scene is not another's. Fields
 * that share one gate share its memory too, so they stay one gate a dispatch is reviewed through.
 */
export function rememberingAssignmentReviews(gates) {
    const refusedReports = boundedList();
    const refusedVerdicts = boundedList();
    const wrapped = new Map([
        [gates.report, createRememberingReview(gates.report, refusedReports)],
    ]);
    if (gates.verdict !== gates.report)
        wrapped.set(gates.verdict, createRememberingReview(gates.verdict, refusedVerdicts));
    const of = (gate) => {
        const known = wrapped.get(gate) ?? rememberingWriteReview(gate);
        wrapped.set(gate, known);
        return known;
    };
    const writes = {
        taskTitle: of(gates.taskTitle),
        taskGoal: of(gates.taskGoal),
        doneWhen: of(gates.doneWhen),
        userWords: of(gates.userWords),
        summary: of(gates.summary),
        cancelReason: of(gates.cancelReason),
        report: of(gates.report),
        verdict: of(gates.verdict),
    };
    // Pages have their own pass cache but also see refusals from reports and verdicts.
    const taskRead = {
        ...createRememberingReview(gates.report, refusedReports, refusedVerdicts.items),
        hasRefusedCopy(text, visibleLength = text.length) {
            if (!text || (!refusedReports.items.length && !refusedVerdicts.items.length))
                return false;
            const normalize = (value) => value.replace(/\s+/g, '');
            const output = normalize(text);
            const visible = normalize(text.slice(0, visibleLength)).length;
            const escape = (value) => JSON.stringify(value).slice(1, -1);
            const matches = ({ text: refused }) => [refused, escape(refused), escape(escape(refused))].some((copy) => {
                const needle = normalize(copy);
                const start = needle ? output.indexOf(needle) : -1;
                return start >= 0 && start < visible;
            });
            return refusedReports.items.some(matches) || refusedVerdicts.items.some(matches);
        },
    };
    return { writes, taskRead };
}
/** The most recent entries, within the count and character bounds above. */
function boundedList() {
    const items = [];
    const sizes = [];
    let chars = 0;
    return {
        items,
        add(item, size) {
            if (size > MAX_REMEMBERED_CHARS)
                return;
            items.push(item);
            sizes.push(size);
            chars += size;
            while (items.length > MAX_REMEMBERED_TEXTS || chars > MAX_REMEMBERED_CHARS) {
                items.shift();
                chars -= sizes.shift() ?? 0;
            }
        },
    };
}
//# sourceMappingURL=memo-gate.js.map