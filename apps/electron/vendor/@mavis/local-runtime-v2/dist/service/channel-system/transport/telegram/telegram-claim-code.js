/**
 * One-time owner claim code for a Telegram binding.
 *
 * The code is the only proof that the human who just messaged the bot is the
 * one who bound it, so it has to be both unguessable and unambiguous to retype
 * off a desktop panel. Both properties live here: a 31-symbol alphabet without
 * `0/O/1/I/L`, and an unbiased draw from `crypto.randomBytes`.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
/** No `0/O/1/I/L`: the code is read on a desktop panel and typed on a phone. */
const CLAIM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CLAIM_CODE_LENGTH = 8;
/**
 * A fresh 8-symbol code. Rejection sampling keeps every symbol equally likely;
 * a plain `byte % 31` would favour the first eight symbols of the alphabet.
 */
export function generateTelegramOwnerClaimCode() {
    const alphabetSize = CLAIM_CODE_ALPHABET.length;
    const unbiasedLimit = Math.floor(256 / alphabetSize) * alphabetSize;
    let code = '';
    while (code.length < CLAIM_CODE_LENGTH) {
        for (const byte of randomBytes(CLAIM_CODE_LENGTH)) {
            if (byte >= unbiasedLimit)
                continue;
            code += CLAIM_CODE_ALPHABET.charAt(byte % alphabetSize);
            if (code.length === CLAIM_CODE_LENGTH)
                break;
        }
    }
    return code;
}
/**
 * The claim code a message is trying to present, or `undefined` when it is
 * not shaped like one. `/start <code>` is accepted because Telegram's own
 * deep link sends exactly that. Compared case-insensitively: phones
 * auto-capitalise, and the code carries no meaning in its casing.
 */
export function readTelegramOwnerClaimCandidate(text) {
    const trimmed = text.trim();
    if (!trimmed)
        return undefined;
    const startMatch = /^\/start(?:@\S+)?\s+(\S+)$/u.exec(trimmed);
    const candidate = (startMatch?.[1] ?? trimmed).trim().toUpperCase();
    return candidate || undefined;
}
/**
 * Constant-time comparison of a presented code with the stored one. Lengths
 * are compared first because `timingSafeEqual` throws on a mismatch; the code
 * length is fixed and not a secret.
 */
export function telegramOwnerClaimCodeMatches(expected, actual) {
    const left = Buffer.from(expected, 'utf8');
    const right = Buffer.from(actual, 'utf8');
    if (left.length !== right.length)
        return false;
    return timingSafeEqual(left, right);
}
/** A persisted code that no longer matches the alphabet is treated as absent. */
export function isTelegramOwnerClaimCode(value) {
    return (typeof value === 'string' &&
        value.length === CLAIM_CODE_LENGTH &&
        /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]+$/u.test(value));
}
//# sourceMappingURL=telegram-claim-code.js.map