export function isRemoteAssignment(assignment) {
    return Boolean(assignment?.executorRuntimeId && assignment.executorRuntimeId !== 'local');
}
export const ASSIGNMENT_SEND_REASONS = [
    'rework',
    'supplement',
    'decision',
];
/** The task runs in a project directory, or in its space's own directory. */
export const ASSIGNMENT_EXEC_LOCATIONS = ['project', 'space'];
/**
 * What woke the assigner's Turn that dispatched the task: the user's own input, a cron run, a
 * task report Bunny followed up on, anything else, or a Turn no longer known.
 */
export const ASSIGNMENT_DISPATCH_TRIGGERS = [
    'user',
    'cron',
    'task_report',
    'other',
    'unknown',
];
//# sourceMappingURL=contract.js.map