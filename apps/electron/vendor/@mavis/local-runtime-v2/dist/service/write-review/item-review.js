import { SAFETY_SCENE } from '../content-safety/index.js';
import { initializeBunnyWriteReview } from './initialize.js';
/**
 * Every gate the space library needs, built with the same defaults: `writeReview` for
 * context.md and `itemReview` for an item's name and goal. Each is reviewed under its own
 * Bunny scene, so the safety backend can give each write source its own policy.
 *
 * A write that goes ahead without a verdict (outage, expired login, a scene the transport or the
 * gateway does not know) is logged as `bunny.write_review.degraded` with its scene.
 */
export function initializeBunnySpaceReview(options) {
    const { isByokSession, ...gateOptions } = options;
    return {
        writeReview: initializeBunnyWriteReview({
            ...gateOptions,
            scene: SAFETY_SCENE.BunnySpaceContext,
        }),
        itemReview: {
            name: initializeBunnyWriteReview({ ...gateOptions, scene: SAFETY_SCENE.BunnyItemName }),
            goal: initializeBunnyWriteReview({ ...gateOptions, scene: SAFETY_SCENE.BunnyItemGoal }),
        },
        ...(isByokSession ? { isByokSession } : {}),
    };
}
//# sourceMappingURL=item-review.js.map