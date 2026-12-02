/** What the Runtime and the desktop agree on for task suggestion cards. */
/**
 * The tool a card is saved through. Its name is written into session history, so a rename must
 * keep reading the old name there; the tests keep the literal to catch one.
 */
export const TASK_SUGGESTION_TOOL_NAME = 'suggest_task';
/**
 * Field limits of a saved task suggestion card. The Runtime checks every save and edit against
 * them, and the card details stop each input at them, so an edit the details take is one the
 * Runtime saves.
 */
export const TASK_SUGGESTION_LIMITS = {
    title: 80,
    summary: 240,
    /**
     * An edited card keeps its whole task description here: the objective, constraints and expected
     * result the model wrote (20 000 together at most) joined under the details' headings, with
     * room for what the user adds.
     */
    objective: 24_000,
    evidence: 8_000,
    constraints: 8_000,
    expectedResult: 4_000,
    /**
     * All missing inputs together, one per line: the 20 entries of 1 000 characters the model may
     * write (20 019 with their line breaks), with room for what the user adds.
     */
    missingInputs: 24_000,
};
//# sourceMappingURL=task-suggestions.js.map