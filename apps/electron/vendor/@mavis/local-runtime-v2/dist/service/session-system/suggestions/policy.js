import { TASK_SUGGESTION_LIMITS } from '@mavis/shared/task-suggestions';
import { SUGGESTION_TEXT_PATTERN, SuggestionError } from './contracts.js';
export const SUGGESTIONS_PER_TURN = 2;
export const PENDING_SUGGESTIONS_PER_SESSION = 10;
/** What a call over a quota tells the model: neither retrying nor rewording frees a slot. */
export const QUOTA_REASONS = {
    turn: `No card saved: this turn already saved ${SUGGESTIONS_PER_TURN} cards, the most one turn may save. Do not retry in this turn.`,
    pending: `No card saved: this conversation already has ${PENDING_SUGGESTIONS_PER_SESSION} pending cards, the most it may hold. The user frees one by dismissing or starting a card. Do not retry.`,
};
/** The most cards one read returns: a list of a conversation, or the changes a turn start reports. */
export const SUGGESTIONS_PER_READ = 100;
const SUGGESTION_TEXT = new RegExp(SUGGESTION_TEXT_PATTERN);
/**
 * Paths the Runtime resolved itself, the project and each resource: the filesystem bounds them, not
 * what the model writes. Windows long paths reach 32 767 characters.
 */
const RESOLVED_PATH_MAX = 32_767;
function text(value, max) {
    return typeof value === 'string' && value.length <= max && SUGGESTION_TEXT.test(value);
}
/** Only a pending card, at the revision the user read, takes an action. */
export function assertActionable(record, revision) {
    if (record.status !== 'pending')
        throw new SuggestionError('IMMUTABLE');
    if (record.revision !== revision)
        throw new SuggestionError('STALE');
}
/**
 * Missing inputs as stored: one per line, trimmed, without empty lines. The details show them one
 * per line, so a save and an edit of the same text keep the same entries.
 */
export function missingInputLines(lines) {
    return lines
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
}
function textList(value, maxItemLength) {
    return (Array.isArray(value) && value.length <= 20 && value.every((item) => text(item, maxItemLength)));
}
/** One input per line, all together within what the details let the user write. */
function validMissingInputs(value) {
    return (Array.isArray(value) &&
        value.every((item) => text(item, TASK_SUGGESTION_LIMITS.missingInputs)) &&
        value.join('\n').length <= TASK_SUGGESTION_LIMITS.missingInputs);
}
export function validateSuggestionBrief(brief) {
    const fields = [
        [brief.title, TASK_SUGGESTION_LIMITS.title],
        [brief.summary, TASK_SUGGESTION_LIMITS.summary],
        // Holds the whole task description once the user edits it.
        [brief.objective, TASK_SUGGESTION_LIMITS.objective],
        [brief.evidence, TASK_SUGGESTION_LIMITS.evidence],
    ];
    // Empty once an edited description replaced them.
    const parts = [
        [brief.constraints, TASK_SUGGESTION_LIMITS.constraints],
        [brief.expectedResult, TASK_SUGGESTION_LIMITS.expectedResult],
    ];
    if (!fields.every(([value, max]) => text(value, max)) ||
        !parts.every(([value, max]) => value === '' || text(value, max)) ||
        !validMissingInputs(brief.missingInputs) ||
        !textList(brief.dependencies, 256)) {
        throw new SuggestionError('INVALID');
    }
    validateResources(brief.resources);
}
export function validateSuggestionOrigin(origin) {
    if (![
        origin.sessionId,
        origin.turnId,
        origin.callId,
        origin.objectiveKey,
        origin.evidenceVersion,
    ].every((value) => text(value, 512)) ||
        !text(origin.projectKey, RESOLVED_PATH_MAX))
        throw new SuggestionError('INVALID');
}
function validateResources(resources) {
    if (!Array.isArray(resources) ||
        resources.length === 0 ||
        resources.length > 100 ||
        !resources.every((r) => (r.kind === 'workspace' || r.kind === 'external') &&
            (r.access === 'read' || r.access === 'write') &&
            text(r.key, RESOLVED_PATH_MAX))) {
        throw new SuggestionError('INVALID');
    }
}
/**
 * The user's edit of a pending card. The details send the description only when the user changed
 * it; it replaces the objective, constraints and expected result, so the task runs as written.
 */
export function editBrief(brief, edit) {
    const { context, missingInputs } = edit;
    return {
        ...brief,
        ...(edit.title === undefined ? {} : { title: edit.title }),
        ...(edit.summary === undefined ? {} : { summary: edit.summary }),
        ...(edit.evidence === undefined ? {} : { evidence: edit.evidence }),
        ...(missingInputs === undefined ? {} : { missingInputs: missingInputLines(missingInputs) }),
        ...(context === undefined ? {} : { objective: context, constraints: '', expectedResult: '' }),
    };
}
/** A self-contained prompt; no hidden full-history fork or inferred constraints. */
export function suggestionHandoff(record) {
    const b = record.brief;
    return [
        `# ${b.title}`,
        b.summary,
        '## Objective',
        b.objective,
        '## Evidence',
        b.evidence,
        // An edited description already carries them.
        ...(b.constraints ? ['## Constraints', b.constraints] : []),
        ...(b.expectedResult ? ['## Expected result', b.expectedResult] : []),
        // Starting never waits for these; the task asks the user instead of guessing them.
        ...(b.missingInputs.length
            ? [
                '## Missing inputs',
                `${b.missingInputs.join('\n')}\n\nAsk the user for these before work that depends on them; never assume them.`,
            ]
            : []),
        '## Resources',
        b.resources
            .map((resource) => `${resource.kind}: ${resource.key} (${resource.access})`)
            .join('\n'),
        '## Dependencies',
        b.dependencies.join('\n') || 'None',
        '## Source',
        `Session: ${record.origin.sessionId}\nTurn: ${record.origin.turnId}`,
        '## Execution boundary',
        'Recheck the current state and resource access before writing. Stop affected writes if new conflicts are found.',
    ].join('\n\n');
}
//# sourceMappingURL=policy.js.map