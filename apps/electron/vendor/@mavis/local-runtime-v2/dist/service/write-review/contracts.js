/** Thrown instead of writing, so a blocked text leaves no partial row behind. */
export class WriteReviewBlockedError extends Error {
    label;
    code = 'WRITE_REVIEW_BLOCKED';
    constructor(
    /** What was being written, in the caller's words: `working_state add`, `context.md`. */
    label, hit) {
        super(blockedMessage(label, hit));
        this.label = label;
        Object.defineProperty(this, 'hit', { value: hit, enumerable: false, writable: false });
        this.name = 'WriteReviewBlockedError';
    }
}
/**
 * What the caller reads. It never repeats the refused characters, nor any part of them: the
 * message goes back into the model's context (tool result) or onto the settings page, and
 * echoing the text would put it exactly where the review exists to keep it out. The field or
 * section label and its length are reported straight from the single review result.
 */
function blockedMessage(label, hit) {
    return [
        `${label} 未写入：写入前内容审核未通过（长度 ${hit.length}）。`,
        '这条记录没有写入，也没有部分写入。请改写这一处的表述（换用中性、概括的说法）后重试，',
        '不要原样重复被拒的内容。',
    ].join('\n');
}
//# sourceMappingURL=contracts.js.map