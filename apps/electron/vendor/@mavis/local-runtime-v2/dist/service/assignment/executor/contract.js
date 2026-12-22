import { BUNNY_EXTERNAL_ASSIGNMENT_PURPOSE_PREFIX } from '@mavis/shared/bunny-assignment-purpose';
export class AssignmentExecutorError extends Error {
    code;
    status;
    details;
    constructor(code, message, status, details) {
        super(message);
        this.name = 'AssignmentExecutorError';
        this.code = code;
        this.status = status;
        if (details !== undefined)
            this.details = details;
    }
}
export const USER_UPLOAD_HEADER = 'x-mavis-assignment-user-uploads';
export const EXTERNAL_ASSIGNMENT_PURPOSE_PREFIX = BUNNY_EXTERNAL_ASSIGNMENT_PURPOSE_PREFIX;
export function createExternalAssignmentPurpose(coordinator) {
    return `${EXTERNAL_ASSIGNMENT_PURPOSE_PREFIX}${coordinator.coordinatorId}:${coordinator.sessionId}`;
}
//# sourceMappingURL=contract.js.map