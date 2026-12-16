import { WorkShareKind, } from '@mavis/thrift-gen/generated/desktop-service/types';
import { declaredMiniAppPermissions } from '../../plugin-system/index.js';
import { isScriptFile } from '../pack/packer.js';
/**
 * Install consent for a Plugin, computed only from the verified staging package so a
 * forged `summary_json` cannot hide executable capabilities. Env values never leave
 * the runtime; only their keys are shown.
 */
export function pluginConsent(plugin) {
    return {
        kind: WorkShareKind.PLUGIN,
        mcpServers: plugin.mcpServers.map((server) => {
            const transport = server.resolvedServer.transport;
            if (transport.type === 'stdio') {
                return {
                    name: server.name,
                    transport: 'stdio',
                    command: transport.command,
                    args: [...transport.args],
                    envKeys: Object.keys(transport.env ?? {}).sort(),
                };
            }
            return { name: server.name, transport: transport.type, url: transport.url };
        }),
        hooks: (plugin.hooks ?? []).map((hook) => ({
            event: hook.event,
            ...(hook.matcher ? { matcher: hook.matcher } : {}),
            command: hook.command,
            ...(hook.args ? { args: [...hook.args] } : {}),
        })),
        ...(plugin.miniapp
            ? {
                miniapp: {
                    entry: plugin.miniapp.runtime.entry,
                    permissions: [...declaredMiniAppPermissions(plugin.miniapp)],
                },
            }
            : {}),
        agents: (plugin.agents ?? []).map((agent) => ({
            name: agent.name,
            ...(agent.description ? { description: agent.description } : {}),
        })),
        skills: plugin.skills.map((skill) => ({
            name: skill.name,
            ...(skill.description ? { description: skill.description } : {}),
        })),
        diagnostics: plugin.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.capability, diagnostic.name].filter(Boolean).join(':')),
    };
}
/** Install consent for a Skill: the complete file list with scripts flagged. */
export function skillConsent(files) {
    return {
        kind: WorkShareKind.SKILL,
        files: files.map((file) => ({
            path: file.path,
            sizeBytes: file.content.length,
            isScript: isScriptFile(file.path, file.mode),
        })),
    };
}
//# sourceMappingURL=consent.js.map