/** Binds each Bunny seam onto the concrete HTTP host. */
export function createV1BunnyHostBindings(api) {
    return {
        bindAssignmentTools: (tools) => {
            api.assignmentTools = tools;
        },
        bindBunnySshTools: (ports) => {
            api.bunnySshToolPorts = ports;
        },
        bindQuestionnaireTaskChannel: (resolve) => {
            api.questionnaireTaskChannel = resolve;
        },
        bindQueuedPeerDelivery: (delivery) => {
            api.queuedPeerDelivery = delivery;
        },
        bindUserInputInbox: (inbox) => {
            api.userInputInbox = inbox;
        },
        userInputInbox: () => api.userInputInbox,
        bindPermissionAskOrigin: (resolve) => {
            api.bunnyPermissionAskOrigin = resolve;
        },
    };
}
//# sourceMappingURL=bunny-host-compatibility.js.map