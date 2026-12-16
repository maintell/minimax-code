/**
 * Sentinel `next_attempt_at_ms` (9999-12-31T23:59:59.999Z) for a record whose server-refusal
 * delivery budget is spent. The row stays in the outbox for inspection or later replay, is never
 * claimed again, and is ignored by the per-session sequence gate so later records keep shipping.
 */
export const SESSION_CLIO_OUTBOX_RETIRED_AT_MS = 253_402_300_799_999;
//# sourceMappingURL=contracts.js.map