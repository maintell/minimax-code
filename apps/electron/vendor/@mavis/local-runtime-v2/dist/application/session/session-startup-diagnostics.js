export function createSessionBackfillDiagnostics(input) {
    return {
        reportAgentDefinitionSkip: (entry) => {
            input.logger.warn({
                code: entry.code,
                reason: entry.reason,
                sessionId: entry.sessionId,
                agentName: entry.agentName,
                status: entry.status,
                sessionKind: entry.sessionKind,
            }, 'startup_backfill_agent_definition_skipped');
            input.reportFailure?.('startup-backfill', `owner=session-system;stage=startup-backfill;reason=${entry.reason};code=${entry.code};sessionId=${entry.sessionId};agentName=${entry.agentName}`);
        },
    };
}
export function createProjectHistoryRepairOptions(input) {
    return {
        rootProjectHistoryRepairDiagnostics: createRootProjectHistoryRepairDiagnostics({
            logger: input.logger,
        }),
        legacyDefaultProjectHistoryRepairDiagnostics: createLegacyDefaultProjectHistoryRepairDiagnostics({ logger: input.logger }),
        archivedProjectSidebarBaselineDiagnostics: createArchivedProjectSidebarBaselineDiagnostics({
            logger: input.logger,
        }),
        staleEmptySessionSweepDiagnostics: createStaleEmptySessionSweepDiagnostics({
            logger: input.logger,
        }),
        getAgentOwnerIdentity: createAgentOwnerIdentityReader(input.agentService),
    };
}
function createAgentOwnerIdentityReader(agentService) {
    return async (agentName) => {
        try {
            const document = await agentService.getConfigDocument(`agent:${agentName}`);
            return {
                exactOwnerName: document.exactOwnerName,
                ownerKind: document.ownerKind,
                ...(document.ownerInstanceId ? { ownerInstanceId: document.ownerInstanceId } : {}),
            };
        }
        catch {
            // Historical repair is evidence-bound: an unreadable current owner is not proof.
            return undefined;
        }
    };
}
function createRootProjectHistoryRepairDiagnostics(input) {
    return {
        reportSummary: (summary) => input.logger.info({
            scanned: summary.scanned,
            repaired: summary.repaired,
            repairedSessionIds: summary.repairedSessionIds,
            failed: summary.failed,
            skipped: summary.skipped,
        }, 'startup_root_project_history_repair_summary'),
        reportFailure: (entry) => input.logger.warn({
            stage: entry.stage,
            error: entry.error,
            ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
            ...(entry.agentName ? { agentName: entry.agentName } : {}),
        }, 'startup_root_project_history_repair_failed'),
    };
}
function createLegacyDefaultProjectHistoryRepairDiagnostics(input) {
    return {
        reportSummary: (summary) => input.logger.info({
            scanned: summary.scanned,
            repaired: summary.repaired,
            repairedSessionIds: summary.repairedSessionIds,
            failed: summary.failed,
            skipped: summary.skipped,
        }, 'startup_legacy_default_project_history_repair_summary'),
        reportFailure: (entry) => input.logger.warn({
            stage: entry.stage,
            reason: entry.reason,
            ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
            ...(entry.agentName ? { agentName: entry.agentName } : {}),
        }, 'startup_legacy_default_project_history_repair_failed'),
    };
}
function createArchivedProjectSidebarBaselineDiagnostics(input) {
    return {
        reportSummary: (summary) => {
            if (!summary.applied)
                return;
            input.logger.info({ hiddenProjectIds: summary.hiddenProjectIds }, 'startup_archived_project_sidebar_baseline_applied');
        },
        reportFailure: (error) => input.logger.warn({ error }, 'startup_archived_project_sidebar_baseline_failed'),
    };
}
function createStaleEmptySessionSweepDiagnostics(input) {
    return {
        reportSummary: (summary) => {
            if (summary.status !== 'swept' || summary.archived === 0)
                return;
            input.logger.info({
                scanned: summary.scanned,
                archived: summary.archived,
                archivedSessionIds: summary.archivedSessionIds,
            }, 'startup_stale_empty_session_sweep_summary');
        },
        reportFailure: (error) => input.logger.warn({ error }, 'startup_stale_empty_session_sweep_failed'),
    };
}
//# sourceMappingURL=session-startup-diagnostics.js.map