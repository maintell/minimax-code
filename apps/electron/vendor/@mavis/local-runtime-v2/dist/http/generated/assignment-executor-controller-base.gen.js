import { NotImplementedError } from '../errors.js';
export class AssignmentExecutorControllerBase {
    async executeAssignment(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('executeAssignment');
    }
    async continueAssignment(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('continueAssignment');
    }
    async closeAssignment(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('closeAssignment');
    }
    async pullAssignmentEvents(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('pullAssignmentEvents');
    }
    async ackAssignmentEvents(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('ackAssignmentEvents');
    }
    async getAssignmentExecution(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getAssignmentExecution');
    }
}
//# sourceMappingURL=assignment-executor-controller-base.gen.js.map