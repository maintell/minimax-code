import { isAssignedByBunny, } from '../../service/session-system/index.js';
import { missingReplyAddressFields, readReplyAddress } from '../../service/channel-system/index.js';
/**
 * The IM chat an open task Bunny dispatched from that chat asks the user in. A task Turn is a
 * desktop Turn, so its ask_user carries no chat of its own; without this the question shows only
 * in the desktop Bunny conversation while the user talks to Bunny in the chat. Desktop-dispatched
 * tasks, other assigners and closed tasks answer undefined. Whether the stored address can be sent
 * to, and which of its fields go out, is the channel system's one reply-address rule, the same one
 * report-back and wake replies are checked by; an incomplete address stays on the desktop.
 */
export function createBunnyTaskAskChannel(ports) {
    return async (sessionId) => {
        const task = await ports.tasks.get(sessionId);
        if (!isAssignedByBunny(task) || task.completion)
            return undefined;
        const channel = task.originChannel;
        if (!channel)
            return undefined;
        const missing = missingReplyAddressFields(channel);
        if (missing) {
            ports.logger?.warn({ sessionId, platform: channel.platform, missing, reason: 'origin_channel_incomplete' }, 'Bunny task ask stays on the desktop: its chat address is incomplete');
            return undefined;
        }
        return readReplyAddress(channel);
    };
}
//# sourceMappingURL=bunny-task-ask-channel.js.map