import { buildRuntimeDoctorSnapshot } from './host-support.js';
/**
 * Redacted process-local diagnostics owned by the concrete Runtime host.
 * Kept out of `host.ts` so the host stays within the local-runtime layout budget.
 */
export function hostRuntimeDiagnostics(host, facts) {
    return buildHostDoctorSnapshot(host, facts, host.configGetter());
}
/** Redacted account/model status for process-local product surfaces. */
export async function hostRuntimeAccountStatus(host, facts, sessionId) {
    const baseConfig = host.configGetter();
    const session = sessionId ? await host.getSessionById(sessionId) : undefined;
    const config = session?.effectiveModel
        ? { ...baseConfig, defaultModel: session.effectiveModel }
        : baseConfig;
    return buildHostDoctorSnapshot(host, facts, config);
}
function buildHostDoctorSnapshot(host, facts, config) {
    return buildRuntimeDoctorSnapshot({
        config,
        authContext: host.authContextGetter?.(),
        runtimeMode: facts.runtimeMode,
        runtimeOwnerKind: facts.runtimeOwnerKind,
        runtimeOwnerId: facts.runtimeOwnerId,
        runtimeStartupToken: facts.runtimeStartupToken,
        capabilities: { ...facts.capabilities },
        surfaces: { ...facts.surfaces },
        hostDiagnosticsAvailable: Boolean(facts.hostDiagnosticsProvider),
    });
}
//# sourceMappingURL=host-diagnostics.js.map