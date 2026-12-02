import { isProjectIconText } from '@mavis/shared/project-icon';
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u;
/**
 * One grapheme that is an emoji: letters and punctuation are not reactions.
 *
 * @internal Exported for focused tests.
 */
export function isReactionEmoji(value) {
    return isProjectIconText(value) && EMOJI.test(value);
}
//# sourceMappingURL=reaction-values.js.map