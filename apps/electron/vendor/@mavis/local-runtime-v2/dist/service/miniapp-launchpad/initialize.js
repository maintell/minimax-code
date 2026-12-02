import { MiniAppLaunchpadStore } from './launchpad-store.service.js';
export function initializeMiniAppLaunchpad(db, deployment, onChanged, createObservationSink) {
    return new MiniAppLaunchpadStore(db, deployment, onChanged, createObservationSink);
}
//# sourceMappingURL=initialize.js.map