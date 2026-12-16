import { MiniAppAutostartStore } from './autostart.service.js';
export function initializeMiniAppAutostart(input) {
    return new MiniAppAutostartStore(input.db, input.ports);
}
//# sourceMappingURL=initialize.js.map