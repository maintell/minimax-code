import { parseMiniAppPermissionList } from "@mavis/shared/miniapp-surface";
import { requestUtilityMiniApp } from "../local-runtime/utility";
const PERMISSIONS_UNAVAILABLE = 'Mini App permissions unavailable';
export function createUtilityMiniAppPermissionSwitches() {
    const readList = async (pluginId) => {
        const result = await requestUtilityMiniApp('permissions.list', pluginId);
        const list = 'permissions' in result ? parseMiniAppPermissionList(result.permissions) : null;
        return list && list.pluginId === pluginId ? list : null;
    };
    const enabledPermissions = async (pluginId) => {
        const list = await readList(pluginId);
        return new Set(list?.items.filter((item) => item.state !== 'deny').map((item) => item.id));
    };
    return {
        enabledPermissions,
        async readPermissionState(pluginId, permission) {
            const list = await readList(pluginId);
            if (!list)
                throw new Error(PERMISSIONS_UNAVAILABLE);
            const item = list.items.find((candidate) => candidate.id === permission);
            return item
                ? { declared: true, enabled: item.state !== 'deny' }
                : { declared: false, enabled: false };
        },
        async isEnabled(pluginId, permission) {
            try {
                return (await enabledPermissions(pluginId)).has(permission);
            }
            catch {
                return false;
            }
        },
    };
}
