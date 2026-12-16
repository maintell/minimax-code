/**
 * Migration copy (MR1) of v1 `channels/adapters/feishu/feishu-card-header.ts`.
 */
/**
 * Shared Feishu / Lark Card 2.0 header builder + default bot name.
 *
 * Kept in its own file so both `feishu-card.ts` (questionnaire / submitted /
 * expired cards) and `feishu-reply-card.ts` (reply / thinking cards) can
 * import the same primitive without crossing the 500-line layout budget.
 *
 * Pure data — no SDK / `axios` / `node:crypto` import here.
 */
import { isCoordinatorAgentName } from '../../../ingress/coordinator-inbound.js';
/** Default bot display name shown in every card header. */
export const DEFAULT_BOT_NAME = 'MiniMax Code';
/** Card header display name for a coordinator Feishu channel. */
const COORDINATOR_BOT_NAME = 'Bunny';
function normalizeFeishuIdentity(value) {
    const trimmed = value?.trim();
    if (!trimmed)
        return undefined;
    const stripped = trimmed.startsWith('feishu:') ? trimmed.slice('feishu:'.length).trim() : trimmed;
    return stripped.toLowerCase();
}
/**
 * Whether a Feishu outbound surface belongs to a coordinator (Bunny) channel.
 */
export function isCoordinatorFeishuChannel(scope) {
    return (isCoordinatorAgentName(normalizeFeishuIdentity(scope?.agentName)) ||
        isCoordinatorAgentName(normalizeFeishuIdentity(scope?.clientName)) ||
        isCoordinatorAgentName(normalizeFeishuIdentity(scope?.botName)));
}
/**
 * Resolve the Feishu Card 2.0 header title for a channel surface.
 *
 * Explicit `botName` wins; otherwise a coordinator agent or `feishu:<agent>`
 * client renders `'Bunny'`, and every other conversation keeps `'MiniMax Code'`.
 */
export function resolveFeishuCardBotName(scope) {
    const explicit = scope?.botName?.trim();
    if (explicit)
        return explicit;
    if (isCoordinatorAgentName(normalizeFeishuIdentity(scope?.agentName)) ||
        isCoordinatorAgentName(normalizeFeishuIdentity(scope?.clientName))) {
        return COORDINATOR_BOT_NAME;
    }
    return DEFAULT_BOT_NAME;
}
/**
 * Build a Card 2.0 `header` object with the standard `(title, template,
 * text_tag_list, [icon], [subtitle])` shape used across reply / thinking /
 * questionnaire / submitted / expired cards.
 */
export function makeHeader(opts) {
    const header = {
        title: { tag: 'plain_text', content: opts.title },
        template: opts.template,
        text_tag_list: [
            {
                tag: 'text_tag',
                text: { tag: 'plain_text', content: opts.tagText },
                color: opts.tagColor,
            },
        ],
    };
    if (opts.icon)
        header.icon = { tag: 'standard_icon', token: opts.icon };
    if (opts.subtitle)
        header.subtitle = { tag: 'plain_text', content: opts.subtitle };
    return header;
}
//# sourceMappingURL=feishu-card-header.js.map