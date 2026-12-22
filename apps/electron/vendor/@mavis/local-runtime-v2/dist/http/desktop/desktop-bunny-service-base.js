import { DesktopMergeRequestServiceBase } from './desktop-merge-request-service-base.js';
/**
 * Bunny's routes belong to the v2 BunnyController (entry, assignments, working-state ledger,
 * trace, task telemetry, message reactions and read state); v1 never serves them, so each answers unavailable.
 */
export class DesktopBunnyServiceBase extends DesktopMergeRequestServiceBase {
    ensureBunny = () => this.unimplementedGeneratedMethod('ensureBunny');
    resetBunny = () => this.unimplementedGeneratedMethod('resetBunny');
    reportBunnyViewState = () => this.unimplementedGeneratedMethod('reportBunnyViewState');
    listAgentAssignments = () => this.unimplementedGeneratedMethod('listAgentAssignments');
    setAssignmentCompletion = () => this.unimplementedGeneratedMethod('setAssignmentCompletion');
    setBunnyPermissionMode = () => this.unimplementedGeneratedMethod('setBunnyPermissionMode');
    setBunnyModelPreset = () => this.unimplementedGeneratedMethod('setBunnyModelPreset');
    setBunnyTaskModel = () => this.unimplementedGeneratedMethod('setBunnyTaskModel');
    listBunnyBackups = () => this.unimplementedGeneratedMethod('listBunnyBackups');
    restoreBunnyBackup = () => this.unimplementedGeneratedMethod('restoreBunnyBackup');
    listWorkingStateEntries = () => this.unimplementedGeneratedMethod('listWorkingStateEntries');
    addWorkingStateEntry = () => this.unimplementedGeneratedMethod('addWorkingStateEntry');
    updateWorkingStateEntry = () => this.unimplementedGeneratedMethod('updateWorkingStateEntry');
    closeWorkingStateEntry = () => this.unimplementedGeneratedMethod('closeWorkingStateEntry');
    confirmWorkingStateEntry = () => this.unimplementedGeneratedMethod('confirmWorkingStateEntry');
    listBunnyTraceEvents = () => this.unimplementedGeneratedMethod('listBunnyTraceEvents');
    listBunnyTaskTelemetry = () => this.unimplementedGeneratedMethod('listBunnyTaskTelemetry');
    ackBunnyTaskTelemetry = () => this.unimplementedGeneratedMethod('ackBunnyTaskTelemetry');
    listBunnyMessageReactions = () => this.unimplementedGeneratedMethod('listBunnyMessageReactions');
    setBunnyMessageReaction = () => this.unimplementedGeneratedMethod('setBunnyMessageReaction');
    getBunnyReadState = () => this.unimplementedGeneratedMethod('getBunnyReadState');
    saveBunnyReadState = () => this.unimplementedGeneratedMethod('saveBunnyReadState');
    executeAssignment = () => this.unimplementedGeneratedMethod('executeAssignment');
    continueAssignment = () => this.unimplementedGeneratedMethod('continueAssignment');
    closeAssignment = () => this.unimplementedGeneratedMethod('closeAssignment');
    pullAssignmentEvents = () => this.unimplementedGeneratedMethod('pullAssignmentEvents');
    ackAssignmentEvents = () => this.unimplementedGeneratedMethod('ackAssignmentEvents');
    getAssignmentExecution = () => this.unimplementedGeneratedMethod('getAssignmentExecution');
}
//# sourceMappingURL=desktop-bunny-service-base.js.map