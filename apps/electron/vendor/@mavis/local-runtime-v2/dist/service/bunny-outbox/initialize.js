import { BunnyOutboxRepository } from './outbox.repository.js';
import { BunnyOutboxService } from './outbox.service.js';
/** Bunny's outbox over the Bunny store, with dispatch's asynchronous outlets. */
export function initializeBunnyOutbox(input) {
    return new BunnyOutboxService({
        repository: new BunnyOutboxRepository(input.bunnyDb),
        nowMs: input.nowMs,
        logger: input.logger,
        ...(input.telemetry ? { telemetry: input.telemetry } : {}),
        ...(input.fault ? { fault: input.fault } : {}),
    });
}
//# sourceMappingURL=initialize.js.map