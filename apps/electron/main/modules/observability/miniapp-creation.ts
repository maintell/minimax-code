import { miniAppCreationOutboxFields, parseMiniAppCreationOutboxPayload } from "@mavis/shared/miniapp-launchpad";
import { isOutboxOwnerUserId } from "./owner";
export let MINIAPP_CREATION_STATE_EVENT = 'miniapp_creation.state';
/** The outbox line the renderer reads back into an observation before mapping it onto the event. */
export function miniAppCreationOutboxPayload(event, ownerUserId) {
    return { ...miniAppCreationOutboxFields(event), owner_user_id: ownerUserId };
}
/** Applied on persistence and replay: anything outside this bounded shape is dropped. */
export function sanitizeMiniAppCreationPayload(payload) {
    const observation = parseMiniAppCreationOutboxPayload(payload);
    const owner = payload.owner_user_id;
    if (!observation || !isOutboxOwnerUserId(owner))
        return {};
    return miniAppCreationOutboxPayload(observation, owner);
}
