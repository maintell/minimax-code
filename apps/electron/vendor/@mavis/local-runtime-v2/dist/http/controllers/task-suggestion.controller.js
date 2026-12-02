import { taskSuggestionFailure, } from '../../application/session/task-suggestion-application.js';
import { TaskSuggestionControllerBase } from '../generated/task-suggestion-controller-base.gen.js';
export class TaskSuggestionController extends TaskSuggestionControllerBase {
    application;
    constructor(application) {
        super();
        this.application = application;
    }
    /**
     * Cards exist only on this desktop. Remote control reaches the routes through its generic channel,
     * which marks every request it forwards, so the routes refuse it as Mini App creation does, with
     * the answer of a conversation that carries no task suggestions.
     */
    requireApplication(ctx) {
        if (!this.application || ctx.fromRemoteControl)
            throw taskSuggestionFailure('UNAVAILABLE');
        return this.application;
    }
    listTaskSuggestions(ctx, req) {
        return this.requireApplication(ctx).listTaskSuggestions(req);
    }
    updateTaskSuggestion(ctx, req) {
        return this.requireApplication(ctx).updateTaskSuggestion(req);
    }
}
//# sourceMappingURL=task-suggestion.controller.js.map