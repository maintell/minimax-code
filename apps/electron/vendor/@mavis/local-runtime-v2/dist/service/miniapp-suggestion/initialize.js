import { getRuntimeBuildEnv, getRuntimeRegion } from '@mavis/config';
import { MiniAppSuggestionStore } from './suggestion-store.service.js';
export function initializeMiniAppSuggestion(db, deployment = `${getRuntimeRegion()}-${getRuntimeBuildEnv()}`) {
    return new MiniAppSuggestionStore(db, deployment);
}
//# sourceMappingURL=initialize.js.map