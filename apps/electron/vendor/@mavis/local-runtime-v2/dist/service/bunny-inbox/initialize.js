import { BunnyInboxRepository } from './inbox.repository.js';
import { BunnyInboxService } from './inbox.service.js';
/** Bunny's inbox and its Worker over the Bunny store. */
export function initializeBunnyInbox(input) {
    return new BunnyInboxService({
        repository: new BunnyInboxRepository(input.bunnyDb),
        nowMs: input.nowMs,
        logger: input.logger,
        ...(input.telemetry ? { telemetry: input.telemetry } : {}),
        ...(input.fault ? { fault: input.fault } : {}),
    });
}
//# sourceMappingURL=initialize.js.map