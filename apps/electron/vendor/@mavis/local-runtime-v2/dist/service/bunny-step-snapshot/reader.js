import { readManifests } from './store.js';
/** Kept steps, oldest first. */
export function listSteps(dir) {
    return readManifests(dir);
}
//# sourceMappingURL=reader.js.map