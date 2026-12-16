/**
 * The one rule for every text a card saves, in the tool contract and when saving: some character
 * that is not whitespace, and no NUL. It matches in linear time: leading whitespace, the first other
 * character, then anything but NUL.
 */
export const SUGGESTION_TEXT_PATTERN = '^\\s*[^\\s\\u0000][^\\u0000]*$';
/**
 * What one suggest_task call may write, within a saved card's limits (`TASK_SUGGESTION_LIMITS` in
 * @mavis/shared/task-suggestions, which the card details share): an edit may grow the description
 * past what the model writes.
 */
export const SUGGESTION_TOOL_LIMITS = {
    objective: 8_000,
    /** Entries of files and of missing inputs, and the length of each. */
    listItems: 20,
    listItemLength: 1_000,
};
/**
 * A refused card action, by its stable code. A refused suggest_task call also says why and what to
 * do next, for the model to act on; the code then ends the message.
 */
export class SuggestionError extends Error {
    code;
    constructor(code, reason) {
        super(reason ? `${reason} (TASK_SUGGESTION_${code})` : `TASK_SUGGESTION_${code}`);
        this.code = code;
        this.name = 'SuggestionError';
    }
}
//# sourceMappingURL=contracts.js.map