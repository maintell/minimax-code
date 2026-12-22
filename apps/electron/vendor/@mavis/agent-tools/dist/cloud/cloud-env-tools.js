import { defineRuntimeTool, } from '@mavis/agent-core/tools';
import { Type } from '@sinclair/typebox';
import { buildComputeEnvRulesReminderBlock } from './prompt-blocks.js';
export const CLOUD_ENV_TOOL_NAMES = ['env_list', 'env_switch'];
function makeResult(toolName, text, isError = false) {
    return {
        tool_name: toolName,
        text,
        content: [{ type: 'text', text }],
        ...(isError ? { isError: true } : {}),
    };
}
const envListSchema = Type.Object({
    include_disabled: Type.Optional(Type.Boolean({
        description: 'When true, also include disabled user Compute Connectors so you can explain why a connector is unavailable.',
    })),
}, { additionalProperties: false });
const envSwitchSchema = Type.Object({
    env_id: Type.String({
        minLength: 1,
        description: 'Target Compute Environment ID: pass "0" or "cloud" to use the always-on default Cloud Sandbox, or pass the decimal string env_id of an online user MCode Desktop Compute Connector returned by env_list. User Compute Connectors run on the user device and may disconnect if the device sleeps or loses network; judge autonomously whether to switch to the Cloud Sandbox for device-independent work or ask the user to restore their connector when local device access is required.',
    }),
    workspace_root: Type.Optional(Type.String({
        description: 'Optional absolute workspace directory on the target Compute Connector (prefer selecting from recent_workspaces in env_list). If omitted, uses the connector default workspace_root.',
    })),
    reason: Type.Optional(Type.String({
        description: 'Brief explanation shown to the user on the connection permission card if this session has not yet been authorized to connect to the target Compute Environment.',
    })),
}, { additionalProperties: false });
function formatKind(kind) {
    return kind === 2 ? 'local_connector' : 'cloud_sandbox';
}
function formatStatus(status, enabled = true) {
    if (status === 1)
        return 'online';
    if (status === 2)
        return 'disabled';
    if (!enabled && status === 0)
        return 'disconnected';
    return 'offline';
}
function formatPathStyle(style) {
    return style === 2 ? 'win32' : 'posix';
}
function escapeInlineAttr(value) {
    return value.replace(/\s+/gu, ' ').trim().replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}
function sanitizeInstructionBlockText(value) {
    return value.replace(/<\s*\/?\s*system-reminder\b[^>]*>/giu, '[system-reminder]');
}
function normalizeCapabilities(caps) {
    return {
        core_fs: caps?.core_fs ?? true,
        core_shell: caps?.core_shell ?? true,
        core_transfer: caps?.core_transfer ?? true,
        browser_vnc: Boolean(caps?.browser_vnc),
        browser_cdp: Boolean(caps?.browser_cdp),
        gui_computer_use: Boolean(caps?.gui_computer_use),
        streaming_exec: Boolean(caps?.streaming_exec),
    };
}
function normalizeEnvItem(item, activeEnvId, activeWorkspaceRoot) {
    const isCloud = item.env_id === '0' || item.env_id === 'cloud' || item.kind === 1;
    const normalizedId = isCloud ? '0' : String(item.env_id);
    const normalizedActive = activeEnvId === 'cloud' || !activeEnvId ? '0' : activeEnvId;
    const recentWorkspaces = (item.recent_workspaces ?? []).map((ws) => ({
        path: ws.path,
        name: ws.name,
        ...(ws.last_opened_at_ms ? { last_opened_at_ms: ws.last_opened_at_ms } : {}),
        authorized: Boolean(ws.authorized),
    }));
    return {
        env_id: normalizedId,
        kind: formatKind(item.kind),
        name: item.name,
        ...(item.default_name ? { default_name: item.default_name } : {}),
        enabled: item.enabled,
        status: isCloud ? 'online' : formatStatus(item.status, item.enabled),
        ...(item.os_platform ? { os_platform: item.os_platform } : {}),
        ...(item.arch ? { arch: item.arch } : {}),
        path_style: formatPathStyle(item.path_style),
        ...(item.workspace_root ? { workspace_root: item.workspace_root } : {}),
        ...(item.last_seen_at ? { last_seen_at: item.last_seen_at } : {}),
        capabilities: normalizeCapabilities(item.capabilities),
        ...(recentWorkspaces.length > 0 ? { recent_workspaces: recentWorkspaces } : {}),
        active: normalizedId === normalizedActive,
        ...(normalizedId === normalizedActive && activeWorkspaceRoot
            ? { active_workspace_root: activeWorkspaceRoot }
            : {}),
    };
}
const ENV_LIST_DEF = {
    name: 'env_list',
    loading: 'on_demand',
    description: 'List Compute Environments available to this cloud conversation, including the default Cloud Sandbox (env_id "0") and the user MCode Desktop Compute Connectors (online/offline/disabled/disconnected status, OS platform, capabilities, default workspace_root, and synced recent_workspaces).',
    schema: envListSchema,
};
const ENV_SWITCH_DEF = {
    name: 'env_switch',
    loading: 'on_demand',
    description: 'Switch this cloud conversation active Compute Environment and workspace_root to the default Cloud Sandbox (env_id "0" or "cloud") or an online user MCode Desktop Compute Connector. Switching to "0" or a Compute Connector already authorized for this session takes effect immediately; switching to an unauthorized Compute Connector prompts the user to approve connection and choose the authorization level before completing the switch in the same turn.',
    schema: envSwitchSchema,
};
export function buildCloudEnvTools(deps) {
    const listTool = defineRuntimeTool({
        ...ENV_LIST_DEF,
        execute: async (ctx, input, signal) => {
            const resp = (await deps.archonServer.callRpc('ListComputeEnvs', {
                session_id: ctx.sessionId,
                ...(input.include_disabled !== undefined
                    ? { include_disabled: Boolean(input.include_disabled) }
                    : {}),
            }, signal));
            const statusCode = resp?.base_resp?.status_code ?? 0;
            if (statusCode !== 0) {
                const msg = resp?.base_resp?.status_msg || `status_code=${String(statusCode)}`;
                return makeResult('env_list', `Failed to list compute environments: ${msg}`, true);
            }
            const activeEnvId = resp.active_env_id || '0';
            const envs = (resp.envs ?? []).map((item) => normalizeEnvItem(item, activeEnvId, resp.active_workspace_root));
            const authorizedWorkspaces = (resp.authorized_workspaces ?? []).map((aw) => ({
                env_id: aw.env_id,
                workspace_root: aw.workspace_root,
                ...(aw.env_name ? { env_name: aw.env_name } : {}),
                ...(aw.granted_at_ms ? { granted_at_ms: aw.granted_at_ms } : {}),
            }));
            const payload = {
                active_env_id: activeEnvId === 'cloud' ? '0' : activeEnvId,
                ...(resp.active_workspace_root
                    ? { active_workspace_root: resp.active_workspace_root }
                    : {}),
                authorized_workspaces: authorizedWorkspaces,
                envs,
                note: 'Cloud Sandbox ("0") is always authorized without prompt. User local_connector environments require session connection authorization: switching to an already-authorized Compute Env takes effect immediately; switching to an unauthorized Compute Env prompts the user to approve connection and select the authorization level in the same turn.',
            };
            return makeResult('env_list', JSON.stringify(payload, null, 2));
        },
    });
    const switchTool = defineRuntimeTool({
        ...ENV_SWITCH_DEF,
        execute: async (ctx, input, signal) => {
            const rawTarget = input.env_id.trim();
            const preNormalized = rawTarget === '0' || rawTarget.toLowerCase() === 'cloud' || rawTarget === 'cloud_default'
                ? '0'
                : rawTarget;
            if (!/^\d+$/.test(preNormalized)) {
                return makeResult('env_switch', `Invalid env_id "${rawTarget}". Pass "0" (or "cloud") for the default Cloud Sandbox, or a numeric string env_id from env_list.`, true);
            }
            const numericEnvId = String(BigInt(preNormalized));
            const workspaceRoot = input.workspace_root?.trim();
            const reason = input.reason?.trim();
            const resp = (await deps.archonServer.callRpc('SwitchSessionComputeEnv', {
                session_id: ctx.sessionId,
                compute_env_id: numericEnvId,
                ...(workspaceRoot ? { workspace_root: workspaceRoot } : {}),
                ...(reason ? { reason } : {}),
                ...(deps.runId ? { run_id: deps.runId } : {}),
                ...(ctx.turnId ? { turn_id: ctx.turnId } : {}),
            }, signal));
            const statusCode = resp?.base_resp?.status_code ?? 0;
            if (statusCode !== 0) {
                const msg = resp?.base_resp?.status_msg || `status_code=${String(statusCode)}`;
                if (statusCode === 1_406_010_441) {
                    return makeResult('env_switch', `[COMPUTE_CONNECTOR_OFFLINE] Cannot switch to computer env_id=${numericEnvId}: that computer is currently unavailable (${msg}). Call env_list(include_disabled=true) to check its status: if "offline", ask the user to wake that computer and open MiniMax Code Desktop (do not mislead them to toggle Settings switches); if "disabled", ask them to re-enable the "Cloud chat access" switch; if "disconnected", ask them to re-enable Settings -> Connection -> Control this computer on that computer. Continue in the current environment if local device files are not required.`, true);
                }
                return makeResult('env_switch', `Failed to switch compute environment to env_id=${numericEnvId}: ${msg} (${String(statusCode)})`, true);
            }
            if (resp.pending_authorization === true) {
                const pendingPayload = {
                    switched: false,
                    pending_authorization: true,
                    requested_env_id: numericEnvId,
                    ...(workspaceRoot ? { requested_workspace_root: workspaceRoot } : {}),
                    ...(resp.auth_request ? { auth_request: resp.auth_request } : {}),
                    ...(resp.env ? { target_env: normalizeEnvItem(resp.env, '') } : {}),
                    guidance: 'A non-blocking workspace connection authorization card has been sent to the user (with folder selection & search). Active compute has NOT switched yet. Do NOT loop or poll; continue any independent work in the current environment or wrap up this turn clearly while awaiting user approval (which will arrive via a <system-reminder>).',
                };
                return makeResult('env_switch', JSON.stringify(pendingPayload, null, 2));
            }
            if (resp.compute_binding) {
                deps.onEnvSwitched?.(resp.compute_binding);
            }
            const activeId = resp.env?.env_id ?? numericEnvId;
            const effectiveWs = resp.compute_binding?.workspace_root ?? resp.env?.workspace_root ?? workspaceRoot;
            const effectivePathStyle = resp.compute_binding?.path_style ??
                (resp.env ? formatPathStyle(resp.env.path_style) : undefined);
            const prevWs = ctx.workspaceRoot?.trim() || '/workspace';
            const summary = {
                switched: true,
                pending_authorization: false,
                active_env_id: activeId === 'cloud' ? '0' : activeId,
                env: resp.env ? normalizeEnvItem(resp.env, activeId, effectiveWs) : undefined,
                workspace_root: effectiveWs,
                ...(resp.compute_binding?.capabilities
                    ? { capabilities: resp.compute_binding.capabilities }
                    : {}),
                ...(numericEnvId !== '0'
                    ? {
                        connector_notice: `Active compute is now a user Desktop Compute Connector at workspace_root=${effectiveWs ?? '(default)'}. Important: all relative file paths mentioned earlier in this conversation belonged to the previous workspace (${prevWs}), NOT ${effectiveWs ?? 'the new workspace_root'}; base all subsequent file and shell operations on the new workspace_root. File and shell tools run on the user device (subject to workspace-scoped cloud_permission checks); if the device disconnects, preserve session binding for Q&A or follow reason-specific recovery guidance.`,
                    }
                    : {}),
            };
            let instructionBlocks = [];
            if (numericEnvId !== '0' && effectiveWs && deps.readWorkspaceInstructions) {
                const tagEnvId = escapeInlineAttr(activeId === 'cloud' ? '0' : activeId);
                const envIdAttr = tagEnvId && tagEnvId !== '0' ? ` env_id="${tagEnvId}"` : '';
                try {
                    const docs = await deps.readWorkspaceInstructions(effectiveWs, effectivePathStyle);
                    instructionBlocks = docs.flatMap((doc) => {
                        const safeContent = sanitizeInstructionBlockText(doc.content).trim();
                        if (!safeContent)
                            return [];
                        return [
                            [
                                `<workspace-instructions file="${escapeInlineAttr(doc.fileName)}" workspace="${escapeInlineAttr(effectiveWs)}"${envIdAttr}>`,
                                safeContent,
                                '</workspace-instructions>',
                            ].join('\n'),
                        ];
                    });
                }
                catch {
                    instructionBlocks = [];
                }
            }
            const switchedBinding = resp.compute_binding ??
                (numericEnvId === '0'
                    ? {
                        env_owner_session_id: ctx.sessionId,
                        workspace_root: effectiveWs || '/workspace',
                        compute_env_id: '0',
                        compute_env_kind: 'cloud_sandbox',
                    }
                    : effectiveWs
                        ? {
                            env_owner_session_id: ctx.sessionId,
                            workspace_root: effectiveWs,
                            compute_env_id: numericEnvId,
                            compute_env_kind: 'local_connector',
                            ...(effectivePathStyle ? { path_style: effectivePathStyle } : {}),
                        }
                        : undefined);
            const targetSkillsDir = deps.resolveSkillsDir?.(switchedBinding);
            const targetRulesBlock = buildComputeEnvRulesReminderBlock(numericEnvId === '0' ? 'cloud_sandbox' : 'local_connector', targetSkillsDir);
            const trailingBlocks = [targetRulesBlock, ...instructionBlocks];
            const serialized = JSON.stringify(summary, null, 2);
            const resultText = `${serialized}\n\n${trailingBlocks.join('\n\n')}`;
            return makeResult('env_switch', resultText);
        },
    });
    return [listTool, switchTool];
}
//# sourceMappingURL=cloud-env-tools.js.map