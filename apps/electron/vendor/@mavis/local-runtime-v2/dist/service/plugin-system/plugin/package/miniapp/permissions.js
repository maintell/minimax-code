import { MINIAPP_SWITCH_BY_CAPABILITY, miniAppPermissionId, } from '@mavis/shared/miniapp-surface';
/** Switchable permissions the validated manifest declares, without installed authorization state. */
export function declaredMiniAppPermissions(miniapp) {
    return [
        ...(miniapp.hostConnectorAccess?.providers ?? []).map((provider) => miniAppPermissionId('connector', provider)),
        // The policy stores capabilities (`agent.run`, `session.read`); the panel switches their ids.
        ...(miniapp.agentAccess ?? []).map((capability) => MINIAPP_SWITCH_BY_CAPABILITY[capability]),
        ...(miniapp.toolAccess?.includes('call') ? [miniAppPermissionId('tool', 'call')] : []),
        ...(miniapp.deviceAccess ?? []).map((item) => miniAppPermissionId('device', item)),
        ...(miniapp.hostAccess ?? []).map((item) => miniAppPermissionId('host', item)),
    ];
}
//# sourceMappingURL=permissions.js.map