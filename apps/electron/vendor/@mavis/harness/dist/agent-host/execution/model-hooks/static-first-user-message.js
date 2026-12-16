import { compactionSummaryKey, compactionSummaryTimestamp, createToolSearchContextHook, findLastCompactionSummary, } from '../../tools/tool-search.js';
import { toolSearchContextHooks } from './tool-search-context.js';
/** @internal Exported for focused tests. */
export const STATIC_FIRST_USER_MESSAGE_REASON = 'static-first-user-message';
const DEFERRED_CATALOG_PREFIX = '<system-reminder>\n<deferred-tool-catalog>\n';
const MAX_SESSIONS = 512;
/**
 * Markers that exclusively appear in the opening persisted user message of an
 * uncompacted pre-split window (or an uncompacted window whose Turn 1 fell back
 * to inline mode). Periodic dynamic backoff blocks (`<async-audit>`,
 * `<media-output-reminder>`) are intentionally excluded.
 */
const STRICT_LEGACY_START_MARKERS = [
    '\n  sessionRole: ',
    '<mcode-tools-master-reminder>',
    'PTC is enabled for this turn.',
];
const sessionStates = new Map();
function unwrapReminderBody(block) {
    const trimmed = block.trim();
    if (!trimmed)
        return '';
    return trimmed
        .replace(/^<system-reminder>\s*/u, '')
        .replace(/\s*<\/system-reminder>$/u, '')
        .trim();
}
function activeWindowBounds(messages) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        const msg = messages[i];
        if (!msg || typeof msg !== 'object')
            continue;
        if (Reflect.get(msg, 'role') === 'compactionSummary') {
            return {
                startIndex: i + 1,
                generation: compactionSummaryKey(msg),
            };
        }
        if (Object.hasOwn(msg, 'archonCompaction')) {
            return {
                startIndex: i + 1,
                generation: `archon:${String(Reflect.get(msg, 'timestamp') ?? i)}`,
            };
        }
    }
    return { startIndex: 0, generation: 'start' };
}
function isUserRecord(msg) {
    return Boolean(msg) && typeof msg === 'object' && Reflect.get(msg, 'role') === 'user';
}
function readRawContentText(content) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return '';
    return content
        .flatMap((part) => part && typeof part === 'object' && Reflect.get(part, 'type') === 'text'
        ? [String(Reflect.get(part, 'text') ?? '')]
        : [])
        .join('\n');
}
function extractRuntimeUserPrefix(message) {
    const fullText = readRawContentText(Reflect.get(message, 'content'));
    if (!fullText)
        return '';
    const range = Reflect.get(message, 'canonicalTextRange');
    const start = range && typeof range === 'object' ? Reflect.get(range, 'startOffset') : undefined;
    if (typeof start === 'number' && Number.isSafeInteger(start) && start >= 0) {
        return fullText.slice(0, start);
    }
    return fullText;
}
/**
 * Detects an uncompacted `start` window whose opening persisted user message
 * already inlined static reminders (created before the static-first-message
 * split). Post-upgrade windows whose in-memory state was later disposed (CHS
 * idle disposal, cross-replica dispatch, Desktop restart, or LRU eviction) do
 * NOT carry these markers on their persisted user messages, so they re-inject
 * the stateless static `messages[0]` to keep their prefix intact.
 */
export function isLegacyInlinedStartWindow(messages) {
    if (!messages || messages.length === 0)
        return false;
    const { generation } = activeWindowBounds(messages);
    if (generation !== 'start')
        return false;
    const firstUser = messages.find(isUserRecord);
    if (!firstUser)
        return false;
    const prefix = extractRuntimeUserPrefix(firstUser);
    return STRICT_LEGACY_START_MARKERS.some((marker) => prefix.includes(marker));
}
function hasNonEmptyTrimmedString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}
function isSignedThinkingBlock(block) {
    if (!block || typeof block !== 'object' || Reflect.get(block, 'type') !== 'thinking') {
        return false;
    }
    return (Reflect.get(block, 'redacted') === true ||
        hasNonEmptyTrimmedString(Reflect.get(block, 'thinkingSignature')) ||
        hasNonEmptyTrimmedString(Reflect.get(block, 'signature')));
}
function isSignedAssistantMessage(msg) {
    if (!msg || typeof msg !== 'object' || Reflect.get(msg, 'role') !== 'assistant')
        return false;
    const content = Reflect.get(msg, 'content');
    return Array.isArray(content) && content.some(isSignedThinkingBlock);
}
/**
 * True when ANY assistant turn in the active window carries a cryptographic
 * thinking signature, regardless of the currently selected model. Locking the
 * frozen static prefix whenever a signed block exists protects round-trip model
 * switches (e.g. prefix-bound BYOK A -> managed B -> BYOK A) from overwriting
 * A's original prefix while temporarily running on B.
 */
function windowHasAnySignedThinking(messages, startIndex) {
    return messages.slice(startIndex).some(isSignedAssistantMessage);
}
/**
 * True when this process already holds a frozen static first message entry for
 * the active compaction window of `sessionId`.
 */
export function hasTrackedStaticWindow(sessionId, messages) {
    const active = sessionStates.get(sessionId)?.activeWindow;
    if (!active)
        return false;
    const { generation } = activeWindowBounds(messages ?? []);
    return active.generation === generation;
}
/**
 * True when the active window is locked by signed thinking to an earlier PTC
 * declaration different from `currentPtcReminder`, so `prompt.ts` keeps the
 * updated PTC declaration on the current Turn's user prefix without mutating
 * `messages[0]`.
 */
export function isStaticWindowLockedWithDifferentPtc(params) {
    const current = params.currentPtcReminder?.trim() || undefined;
    if (!current)
        return false;
    const active = sessionStates.get(params.sessionId)?.activeWindow;
    if (!active)
        return false;
    const list = params.messages ?? [];
    const { startIndex, generation } = activeWindowBounds(list);
    if (active.generation !== generation)
        return false;
    if (!windowHasAnySignedThinking(list, startIndex))
        return false;
    return active.ptcReminder !== current;
}
function isDeferredCatalogMessage(message) {
    return (message !== undefined &&
        message.role === 'user' &&
        typeof message.content === 'string' &&
        message.content.startsWith(DEFERRED_CATALOG_PREFIX));
}
/**
 * Places the PTC declaration inside the single `<system-reminder>` envelope so
 * consumers like `advisor-transcript` recognize `messages[0]` as a reminder-only
 * header message rather than the user's opening task prompt.
 */
function composeStaticFirstMessageContent(input) {
    const reminderBodies = [input.ptcReminder, input.deferredCatalogBody, input.staticInnerBody]
        .map((part) => part?.trim() ?? '')
        .filter(Boolean);
    return reminderBodies.length > 0
        ? `<system-reminder>\n${reminderBodies.join('\n\n')}\n</system-reminder>`
        : '';
}
function requestModelKey(hookInput) {
    const model = hookInput.model;
    return `${model?.provider ?? ''}/${model?.id ?? ''}`;
}
function requestCapacity(hookInput) {
    const model = hookInput.model;
    return JSON.stringify([
        model?.provider ?? null,
        model?.id ?? null,
        model?.contextWindow ?? null,
        hookInput.maxTokens ?? model?.maxTokens ?? null,
        hookInput.maxSerializedInputBytes ?? null,
    ]);
}
function getOrCreateSessionState(sessionId) {
    let state = sessionStates.get(sessionId);
    if (!state) {
        state = { activeWindow: undefined, pendingTemplate: undefined };
        sessionStates.set(sessionId, state);
        if (sessionStates.size > MAX_SESSIONS) {
            const oldest = sessionStates.keys().next().value;
            if (oldest !== undefined)
                sessionStates.delete(oldest);
        }
    }
    return state;
}
function applyStaticFirstMessageToMessages(messages, entry, timestamp, includeDeferredCatalog = true) {
    const summaryIndex = findLastCompactionSummary(messages);
    const insertAt = summaryIndex + 1;
    const candidateAtSlot = messages[insertAt];
    const hasCatalog = isDeferredCatalogMessage(candidateAtSlot);
    const deferredCatalogBody = includeDeferredCatalog && hasCatalog ? unwrapReminderBody(candidateAtSlot.content) : undefined;
    const content = composeStaticFirstMessageContent({
        ptcReminder: entry.ptcReminder,
        deferredCatalogBody,
        staticInnerBody: entry.staticInnerBody,
    });
    if (!content)
        return undefined;
    const marker = { role: 'user', content, timestamp };
    const afterSlot = hasCatalog ? messages.slice(insertAt + 1) : messages.slice(insertAt);
    const beforeSlot = messages.slice(0, insertAt);
    return {
        nextMessages: [...beforeSlot, marker, ...afterSlot],
        baseMessages: [...beforeSlot, ...afterSlot],
        marker,
        markerText: content,
    };
}
function applyPtcOnlyFallback(messages, ptcReminder, timestamp) {
    const trimmed = ptcReminder?.trim();
    if (!trimmed)
        return undefined;
    const content = `<system-reminder>\n${trimmed}\n</system-reminder>`;
    const summaryIndex = findLastCompactionSummary(messages);
    const insertAt = summaryIndex + 1;
    const hasCatalog = isDeferredCatalogMessage(messages[insertAt]);
    const afterSlot = hasCatalog ? messages.slice(insertAt + 1) : messages.slice(insertAt);
    const beforeSlot = messages.slice(0, insertAt);
    const marker = { role: 'user', content, timestamp };
    return {
        nextMessages: [...beforeSlot, marker, ...afterSlot],
        baseMessages: [...beforeSlot, ...afterSlot],
        marker,
        markerText: content,
    };
}
export function buildRequestPrefixHooks(params) {
    return toolSearchContextHooks(withStaticFirstUserMessageHook(createToolSearchContextHook({
        tools: params.lightweightMode ? [] : params.tools,
        sessionId: params.sessionId,
        logger: params.logger,
        canAppend: params.canAppend,
    }), {
        sessionId: params.sessionId,
        ptcReminder: params.staticPtcReminder,
        staticReminderBlocks: params.staticReminderBlocks,
        disabled: params.lightweightMode,
        canAppend: params.canAppend,
    }));
}
/**
 * Wraps the Tool Search context hook so that whenever this Turn supplies static
 * system reminder blocks (or already froze an active window for the current
 * compaction generation), `messages[0]` (or `messages[summaryIndex + 1]` after
 * compaction) is a single window-frozen static `user` message combining the PTC
 * declaration, `<deferred-tool-catalog>` (when present) and static SR blocks.
 * @internal Exported for focused tests.
 */
export function withStaticFirstUserMessageHook(toolSearchHook, options) {
    if (options.disabled === true) {
        sessionStates.delete(options.sessionId);
        return toolSearchHook;
    }
    const staticInnerBody = options.staticReminderBlocks
        .map(unwrapReminderBody)
        .filter(Boolean)
        .join('\n\n');
    const ptcReminder = options.ptcReminder?.trim() || undefined;
    const existingState = sessionStates.get(options.sessionId);
    if (!staticInnerBody && !existingState?.activeWindow) {
        if (existingState)
            existingState.pendingTemplate = undefined;
        return toolSearchHook;
    }
    const state = existingState ?? getOrCreateSessionState(options.sessionId);
    state.pendingTemplate = staticInnerBody ? { staticInnerBody, ptcReminder } : undefined;
    return async (hookInput) => {
        const toolSearchDecision = await toolSearchHook(hookInput);
        const inspectMessages = hookInput.canonicalMessages ?? hookInput.messages;
        if (isLegacyInlinedStartWindow(inspectMessages)) {
            state.activeWindow = undefined;
            state.pendingTemplate = undefined;
            return toolSearchDecision;
        }
        const workingMessages = toolSearchDecision?.type === 'replaceRequestMessages'
            ? toolSearchDecision.messages
            : hookInput.messages;
        const resolved = resolveWindowEntry({
            state,
            workingMessages,
            inspectMessages,
            hookInput,
            staticInnerBody,
            ptcReminder,
        });
        if (!resolved)
            return toolSearchDecision;
        const selected = selectAdmittedApplication({
            workingMessages,
            windowEntry: resolved.windowEntry,
            timestamp: resolved.timestamp,
            canAppend: options.canAppend,
            hookInput,
        });
        if (!selected)
            return toolSearchDecision;
        return {
            type: 'replaceRequestMessages',
            reason: STATIC_FIRST_USER_MESSAGE_REASON,
            messages: selected.nextMessages,
        };
    };
}
function selectAdmittedApplication(params) {
    const candidates = [
        applyStaticFirstMessageToMessages(params.workingMessages, params.windowEntry, params.timestamp, true),
        applyStaticFirstMessageToMessages(params.workingMessages, params.windowEntry, params.timestamp, false),
        applyPtcOnlyFallback(params.workingMessages, params.windowEntry.ptcReminder, params.timestamp),
    ];
    for (const candidate of candidates) {
        if (candidate &&
            admitWindowMarker(params.canAppend, params.hookInput, params.windowEntry, candidate)) {
            return candidate;
        }
    }
    return undefined;
}
function shouldRefreshWindow(params) {
    if (!params.existing)
        return true;
    if (params.existing.generation !== params.generation)
        return true;
    if (params.lockedBySignedThinking)
        return false;
    return (params.existing.modelKey !== params.modelKey ||
        params.existing.ptcReminder !== params.ptcReminder);
}
function keepExistingWindowCapacity(existing, capacity) {
    return existing.capacity === capacity ? existing : { ...existing, dropped: new Set(), capacity };
}
function resolveWindowEntry(params) {
    const summaryIndex = findLastCompactionSummary(params.workingMessages);
    const summary = summaryIndex >= 0 ? params.workingMessages[summaryIndex] : undefined;
    const generation = summary ? compactionSummaryKey(summary) : 'start';
    const timestamp = summary ? compactionSummaryTimestamp(summary) : 0;
    const capacity = requestCapacity(params.hookInput);
    const existing = params.state.activeWindow;
    if (!params.staticInnerBody) {
        if (!existing || existing.generation !== generation) {
            params.state.activeWindow = undefined;
            return undefined;
        }
        const kept = keepExistingWindowCapacity(existing, capacity);
        params.state.activeWindow = kept;
        return { windowEntry: kept, timestamp };
    }
    const { startIndex } = activeWindowBounds(params.inspectMessages);
    const lockedBySignedThinking = windowHasAnySignedThinking(params.inspectMessages, startIndex);
    const modelKey = requestModelKey(params.hookInput);
    const windowEntry = !existing ||
        shouldRefreshWindow({
            existing,
            generation,
            modelKey,
            ptcReminder: params.ptcReminder,
            lockedBySignedThinking,
        })
        ? {
            generation,
            modelKey,
            staticInnerBody: params.staticInnerBody,
            ptcReminder: params.ptcReminder,
            dropped: new Set(),
            capacity,
        }
        : keepExistingWindowCapacity(existing, capacity);
    params.state.activeWindow = windowEntry;
    return { windowEntry, timestamp };
}
function admitWindowMarker(canAppend, hookInput, windowEntry, applied) {
    if (windowEntry.dropped.has(applied.markerText))
        return false;
    if (!canAppend)
        return true;
    const sizedInput = {
        ...hookInput,
        messages: applied.baseMessages,
    };
    if (canAppend(sizedInput, applied.marker))
        return true;
    windowEntry.dropped.add(applied.markerText);
    return false;
}
export function isStaticWindowFrozenWithout(params) {
    const active = sessionStates.get(params.sessionId)?.activeWindow;
    if (!active)
        return false;
    const { startIndex, generation } = activeWindowBounds(params.messages);
    if (active.generation !== generation)
        return false;
    const lockedBySignedThinking = windowHasAnySignedThinking(params.messages, startIndex);
    if (active.modelKey !== params.modelKey && !lockedBySignedThinking) {
        return false;
    }
    return !active.staticInnerBody.includes(params.needle);
}
export function projectStaticFirstUserMessage(sessionId, messages) {
    if (isLegacyInlinedStartWindow(messages))
        return messages;
    const state = sessionStates.get(sessionId);
    if (!state)
        return messages;
    const summaryIndex = findLastCompactionSummary(messages);
    const summary = summaryIndex >= 0 ? messages[summaryIndex] : undefined;
    const generation = summary ? compactionSummaryKey(summary) : 'start';
    const timestamp = summary ? compactionSummaryTimestamp(summary) : 0;
    const active = state.activeWindow;
    const template = selectProjectionTemplate(active, state.pendingTemplate, generation);
    if (!template)
        return messages;
    const dropped = active && active.generation === generation ? active.dropped : undefined;
    return selectProjectedMessages(messages, template, timestamp, dropped);
}
function selectProjectionTemplate(active, pending, generation) {
    if (active && active.generation === generation)
        return active;
    return pending;
}
function selectProjectedMessages(messages, template, timestamp, dropped) {
    const candidates = [
        applyStaticFirstMessageToMessages(messages, template, timestamp, true),
        applyStaticFirstMessageToMessages(messages, template, timestamp, false),
        applyPtcOnlyFallback(messages, template.ptcReminder, timestamp),
    ];
    for (const candidate of candidates) {
        if (candidate && !dropped?.has(candidate.markerText))
            return candidate.nextMessages;
    }
    return messages;
}
export function disposeStaticFirstUserMessageSession(sessionId) {
    sessionStates.delete(sessionId);
}
/** @internal Exported for focused tests. */
export function __resetStaticFirstUserMessageSessionsForTest() {
    sessionStates.clear();
}
//# sourceMappingURL=static-first-user-message.js.map