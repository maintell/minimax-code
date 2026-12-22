import { estimateCharsToTokensCjkAware } from '@mavis/context-manager';
import { globalConstraintLine, resolveGlobalConstraintsTitle, ledgerDeltaLine, ledgerHeaderText, ledgerOmittedLine, ledgerWithdrawnLine, } from '../coordinator-text/index.js';
import { CLOSED_ENTRY_INJECTION_MS, FULL_BLOCK_LEDGER_TOKENS, GLOBAL_CONSTRAINT_EXCERPT_TOKENS, } from './contracts.js';
/** The delivery key of a withdrawn entry: the model has been told it is gone. */
const WITHDRAWN_DELIVERY_KEY = 'withdrawn';
const RULES_BUCKET_SHARE = 0.7;
/** @internal Exported only for focused tests. */
export function estimateWorkingStateTokens(text) {
    return estimateCharsToTokensCjkAware(text);
}
/**
 * Entries the model still sees: active ones, and closed ones for 7 days after closing,
 * marked closed (13.3). Superseded entries are represented by the entry that replaced them.
 */
export function isInjectedWorkingStateEntry(entry, nowMs) {
    if (entry.status === 'active')
        return true;
    if (entry.status !== 'done')
        return false;
    return nowMs - (entry.closedAtMs ?? entry.updatedAtMs) < CLOSED_ENTRY_INJECTION_MS;
}
function byAge(left, right) {
    return left.createdAtMs - right.createdAtMs || left.id.localeCompare(right.id);
}
function isRuleBucketEntry(entry) {
    return entry.kind === 'correction' || entry.kind === 'constraint';
}
function mergeByAge(left, right) {
    return [...left, ...right].sort(byAge);
}
/**
 * Cuts oldest entries from `bucket` until `costOf(kept) <= maxCost`.
 * Returns the kept suffix (oldest to newest) and the dropped prefix (oldest to newest).
 */
function trimBucketToFloor(bucket, maxCost, costOf) {
    let start = 0;
    while (start < bucket.length && costOf(bucket.slice(start)) > maxCost) {
        start += 1;
    }
    return { kept: bucket.slice(start), dropped: bucket.slice(0, start) };
}
function cutClosedEntriesToFit(closed, active, budgetTokens, measure) {
    for (let cutClosed = 1; cutClosed <= closed.length; cutClosed += 1) {
        const candidate = mergeByAge(closed.slice(cutClosed), active);
        if (measure(candidate, cutClosed) <= budgetTokens) {
            return { kept: candidate, truncated: cutClosed };
        }
    }
    return undefined;
}
function donateFromDropped(kept, dropped, fits) {
    let current = kept;
    const pool = [...dropped];
    while (pool.length > 0) {
        const candidate = [pool.at(-1), ...current];
        if (!fits(candidate))
            break;
        current = candidate;
        pool.pop();
    }
    return current;
}
function rebalanceDualBucketsToFit(initialRules, initialQuestions, bucketCost, fitsCombined) {
    let keptRules = initialRules;
    let keptQuestions = initialQuestions;
    while ((keptRules.length > 0 || keptQuestions.length > 0) &&
        !fitsCombined(keptRules, keptQuestions)) {
        const ruleRatio = keptRules.length > 0 ? bucketCost(keptRules) / RULES_BUCKET_SHARE : -1;
        const questionRatio = keptQuestions.length > 0 ? bucketCost(keptQuestions) / (1 - RULES_BUCKET_SHARE) : -1;
        const dropQuestion = keptQuestions.length > 0 && (keptRules.length === 0 || questionRatio > ruleRatio);
        if (dropQuestion)
            keptQuestions = keptQuestions.slice(1);
        else
            keptRules = keptRules.slice(1);
    }
    return mergeByAge(keptRules, keptQuestions);
}
/**
 * Dual-bucket truncation (`70% : 30%` independent floor with bidirectional spare borrowing):
 * 1. Closed entries (`status === 'done'` within 7 days) are cut first, oldest to newest.
 * 2. Active entries split into Rules (`correction + constraint`, 70% floor) and Questions/Gaps
 *    (`open_question + context_gap`, 30% floor). Each bucket first secures its newest entries
 *    within its floor; any remaining budget is donated bidirectionally to the newest dropped
 *    entries of the other bucket, while guaranteeing the final rendered output fits `budgetTokens`.
 */
function truncateByDualBuckets(entries, budgetTokens, measure) {
    const total = entries.length;
    if (!Number.isFinite(budgetTokens) || measure(entries, 0) <= budgetTokens) {
        return { kept: [...entries], truncated: 0 };
    }
    const closed = entries.filter((entry) => entry.status !== 'active');
    const active = entries.filter((entry) => entry.status === 'active');
    const closedFit = cutClosedEntriesToFit(closed, active, budgetTokens, measure);
    if (closedFit)
        return closedFit;
    const rules = active.filter(isRuleBucketEntry);
    const questions = active.filter((entry) => !isRuleBucketEntry(entry));
    const overhead = measure([], Math.max(1, total));
    const available = Math.max(0, budgetTokens - overhead);
    const floorRules = Math.floor(available * RULES_BUCKET_SHARE);
    const floorQuestions = available - floorRules;
    const bucketCost = (subset) => subset.length === 0 ? 0 : Math.max(0, measure(subset, 1) - overhead);
    const trimmedRules = trimBucketToFloor(rules, floorRules, bucketCost);
    const trimmedQuestions = trimBucketToFloor(questions, floorQuestions, bucketCost);
    const fitsCombined = (nextRules, nextQuestions) => {
        const merged = mergeByAge(nextRules, nextQuestions);
        return measure(merged, total - merged.length) <= budgetTokens;
    };
    const keptRules = donateFromDropped(trimmedRules.kept, trimmedRules.dropped, (c) => fitsCombined(c, trimmedQuestions.kept));
    const keptQuestions = donateFromDropped(trimmedQuestions.kept, trimmedQuestions.dropped, (c) => fitsCombined(keptRules, c));
    const kept = rebalanceDualBucketsToFit(keptRules, keptQuestions, bucketCost, fitsCombined);
    return { kept, truncated: total - kept.length };
}
/**
 * The ledger part of a handoff header (12.9): injected entries in section order, cut to
 * `budgetTokens` with `70% : 30%` dual-bucket floors, the cut count and the `working_state list` hint.
 */
export function renderWorkingStateHeader(entries, input) {
    const { kept, truncated } = truncateByDualBuckets(entries.filter((entry) => isInjectedWorkingStateEntry(entry, input.nowMs)).sort(byAge), input.budgetTokens, (candidates, cut) => estimateWorkingStateTokens(ledgerHeaderText(candidates, cut)));
    const text = ledgerHeaderText(kept, truncated);
    return {
        text,
        entryIds: kept.map((entry) => entry.id),
        truncated,
        tokens: estimateWorkingStateTokens(text),
    };
}
/**
 * What the delta block compares with the delivery baseline: an entry is redelivered only
 * when one of these changes. Confirming an inferred entry does not change it.
 * @internal Exported only for focused tests.
 */
export function workingStateDeliveryKey(entry) {
    return JSON.stringify([
        entry.status,
        entry.closeReason ?? null,
        entry.closeNote ?? null,
        entry.kind,
        entry.scope,
        entry.text,
        entry.replaces ?? null,
        entry.expiresAtMs ?? null,
    ]);
}
/**
 * The delta block's ledger lines (9.2): changes Bunny did not make itself — the user's
 * additions, edits and closures in "近期约定", expiries, and entries the compactor wrote
 * that have not reached Bunny in a handoff header. Bunny's own writes are already in
 * history: they advance the baseline silently. Without a baseline every injected entry is
 * listed as the current state (9.4), cut like the handoff header to `fullBudgetTokens`
 * (defaulting to {@link FULL_BLOCK_LEDGER_TOKENS}) with a count of the rest. Cut
 * entries still enter the baseline, so a later change to one is reported as a change.
 */
export function renderWorkingStateDelta(entries, input) {
    const baseline = input.delivered;
    const withdrawn = input.withdrawn ?? [];
    if (baseline === undefined) {
        const full = renderFullLedger(entries, input.nowMs, input.fullBudgetTokens);
        const told = new Map(full.delivered);
        const lines = withdrawnLines(withdrawn, new Map(), told);
        return { lines: [...lines, ...full.lines], delivered: told };
    }
    const delivered = new Map();
    const lines = withdrawnLines(withdrawn, baseline, delivered);
    for (const entry of [...entries].sort(byAge)) {
        const key = workingStateDeliveryKey(entry);
        if (baseline.get(entry.id) === key)
            continue;
        delivered.set(entry.id, key);
        if (!isInjectedWorkingStateEntry(entry, input.nowMs))
            continue;
        const silent = entry.updatedBy === 'front' ||
            (entry.updatedBy === 'compactor' && entry.handoffAtMs !== undefined);
        const line = silent ? undefined : ledgerDeltaLine(entry, false);
        if (line)
            lines.push(line);
    }
    return { lines, delivered };
}
/** One line for each withdrawn entry the model may have read and was not yet told about. */
function withdrawnLines(withdrawn, baseline, delivered) {
    const lines = [];
    for (const entry of withdrawn) {
        if (baseline.get(entry.id) === WITHDRAWN_DELIVERY_KEY)
            continue;
        delivered.set(entry.id, WITHDRAWN_DELIVERY_KEY);
        if (entry.carried || baseline.has(entry.id))
            lines.push(ledgerWithdrawnLine(entry.id));
    }
    return lines;
}
function renderFullLedger(entries, nowMs, budgetTokens = FULL_BLOCK_LEDGER_TOKENS) {
    const delivered = new Map();
    for (const entry of entries)
        delivered.set(entry.id, workingStateDeliveryKey(entry));
    const listed = entries.filter((entry) => isInjectedWorkingStateEntry(entry, nowMs)).sort(byAge);
    const linesOf = (kept, truncated) => [
        ...kept.flatMap((entry) => ledgerDeltaLine(entry, true) ?? []),
        ...(truncated ? [ledgerOmittedLine(truncated)] : []),
    ];
    const { kept, truncated } = truncateByDualBuckets(listed, budgetTokens, (candidates, cut) => estimateWorkingStateTokens(linesOf(candidates, cut).join('\n')));
    return { lines: linesOf(kept, truncated), delivered };
}
/**
 * The active `global` + item (`spaceScope`) constraints and corrections a dispatched task follows,
 * item entries prioritized over global and newest first within each scope, up to `maxTokens`
 * (default 1,800 tokens). Other spaces, open questions and context gaps are excluded.
 */
export function renderGlobalConstraintExcerpt(entries, maxTokens = GLOBAL_CONSTRAINT_EXCERPT_TOKENS, spaceScope) {
    const title = resolveGlobalConstraintsTitle();
    const lines = [];
    let tokens = estimateWorkingStateTokens(title);
    const itemScope = spaceScope && spaceScope !== 'global' ? spaceScope : undefined;
    const activeMatching = entries.filter((entry) => entry.status === 'active' &&
        (entry.kind === 'constraint' || entry.kind === 'correction') &&
        (entry.scope === 'global' || (itemScope !== undefined && entry.scope === itemScope)));
    const itemEntries = itemScope
        ? activeMatching.filter((entry) => entry.scope === itemScope).sort((a, b) => byAge(b, a))
        : [];
    const globalEntries = activeMatching
        .filter((entry) => entry.scope === 'global')
        .sort((a, b) => byAge(b, a));
    for (const entry of [...itemEntries, ...globalEntries]) {
        const line = globalConstraintLine(entry);
        const cost = estimateWorkingStateTokens(`\n${line}`);
        if (tokens + cost > maxTokens)
            break;
        tokens += cost;
        lines.push(line);
    }
    return lines.length ? [title, ...lines] : [];
}
//# sourceMappingURL=render.js.map