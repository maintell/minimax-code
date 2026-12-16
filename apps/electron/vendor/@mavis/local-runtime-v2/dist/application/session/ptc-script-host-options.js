import { homedir } from 'node:os';
import { createPtcScriptHost, readPtcScriptCatalog, renderPtcScriptCatalog, } from '@mavis/agent-tools';
import { currentBetaResolutionContext, resolveBetaFeature } from '@mavis/config';
import { report, } from '../../service/turn-system/index.js';
import { ptcScriptRefusedImport } from './ptc-script-import-check.js';
import { ptcScriptSkillRoots } from './ptc-script-skill-roots.js';
/**
 * `beta.ptcScripts`, read once while the Turn System is composed and
 * never again. The switch decides whether run_code offers the saved-script
 * child tool, so a value that changed mid-Session would change the prompt
 * prefix; turning it on or off therefore needs a restart, which is deliberate.
 * Task child capture resolves the switch again per child Session, so the two
 * can disagree until that restart (`ptcScriptsEnabled` in
 * `task-agent-binding-capture.ts`).
 */
export function ptcScriptsSwitch(input) {
    return resolveBetaFeature('ptcScripts', input.product.preparation.configBuilder.config().beta?.ptcScripts, currentBetaResolutionContext());
}
/**
 * The PTC script directories and the catalog reminder that lists what is saved
 * in them. The directories are the project `.minimax/ptc`, the user
 * `<dataDir>/ptc` and the skill roots PTC asks for, so a script shipped inside
 * a skill can be imported. A Session that is not in PTC mode gets no catalog at
 * all.
 *
 * Those skill roots are what `ptcScriptSkillRoots` returns for this call,
 * which is still not exactly the set the skill registry ends up scanning: PTC
 * passes no `compatibleAgentNames`, so the compatibility directories of legacy
 * agent names are missing. It does apply the registry's Agent-resource rule
 * (`excludeAgentResources` and the frozen owner incarnation), so the
 * agent-level and Agent-scoped builtin roots the registry would drop are
 * dropped here too.
 *
 * The catalog below lists only the project and user directories
 * (`ptcScriptCatalogDirectories`); a skill root is never listed, so an
 * unverified Agent incarnation has nothing to hide from the reminder even
 * though the loader allowlist is what really decides what `import()` reads.
 *
 * `scriptsEnabled` is `beta.ptcScripts`, already resolved by the caller. Off
 * wires nothing at all, which is the same shape a host without script
 * support has: `ptcScriptSupport` then returns undefined, so no save tool is
 * built, the Worker installs no `import()` loader, and the catalog
 * reminder is withdrawn.
 */
export function ptcScriptHostOptions(input, scriptsEnabled) {
    if (!scriptsEnabled)
        return {};
    const config = () => input.product.preparation.configBuilder.config();
    const host = createPtcScriptHost({
        dataDir: () => config().dataDir,
        homeDir: () => homedir(),
        // The Agent resource scope travels with the call: `ptcScriptSupport`
        // forwards this Turn's `agentProfile`, so the roots the loader allowlist
        // gets obey the same private-resource rule the `skill` tool obeys.
        skillRoots: (scope) => ptcScriptSkillRoots(config(), scope),
        refusedImport: ptcScriptRefusedImport,
    });
    return {
        ptcScripts: host,
        ptcScriptCatalog: async (sessionId) => {
            const session = await input.sessionSystem.sessions.repository.get(sessionId);
            // Not a PTC Session, or already gone: no copy may reach the model. Only
            // the tool call mode decides this, so a window that already carries a
            // copy is withdrawn without touching the script directories.
            if (!session || session.toolCallMode !== 'ptc')
                return { status: 'disabled' };
            return {
                status: 'enabled',
                // Reading both directories and every listed header happens here, so it
                // runs only on a Turn that really places a copy.
                load: async () => {
                    const catalog = readPtcScriptCatalog(
                    // The same filtered roots the loader gets, so the reminder never
                    // offers a script `import()` would refuse.
                    host.importable({
                        workspaceDir: session.workspaceDir,
                        agentName: session.agentName,
                        ...(session.isDefaultWorkspace ? { isDefaultWorkspace: true } : {}),
                    }));
                    const content = renderPtcScriptCatalog(catalog);
                    return content
                        ? {
                            content,
                            entries: catalog.entries.length,
                            truncated: catalog.hidden > 0,
                        }
                        : undefined;
                },
            };
        },
        // Counted when a copy really reaches a provider request, not on every Turn
        // that looked for one: a window that already carries a frozen copy places
        // nothing, and an empty catalog places nothing either.
        ptcScriptCatalogInjected: (injected) => report(() => input.product.runner.metricsClient?.histogram('ptc_script_catalog_entries', injected.entries, { truncated: injected.truncated ? 'true' : 'false' })),
    };
}
//# sourceMappingURL=ptc-script-host-options.js.map