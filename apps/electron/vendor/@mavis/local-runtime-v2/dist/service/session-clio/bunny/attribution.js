/**
 * Pure deterministic attribution rules for Bunny main-conversation turns.
 *
 * Strictly zero LLM calls, zero time-window hard-absorption (other than L1d
 * pre-create 15-minute contiguous unattributed backfill), no `send_to_user`
 * schema changes, and no `<task-report>` inheritance.
 */
/** @internal */
export const BUNNY_PRE_CREATE_WINDOW_MS = 15 * 60 * 1000;
const MIN_QUOTE_LENGTH = 6;
const SPACE_TOOLS = new Set([
    'assignment_create',
    'assignment_send',
    'assignment_summary',
    'assignment_claim_verdict',
    'bunny_task_space_context_read',
    'bunny_task_space_context_write',
    'bunny_task_space_create',
    'bunny_task_space_delete',
    'bunny_task_space_get',
    'bunny_task_space_ledger_read',
    'bunny_task_space_link_session',
    'bunny_task_space_merge',
    'bunny_task_space_move_task',
    'bunny_task_space_split',
    'bunny_task_space_unlink_session',
    'bunny_task_space_update',
    'space_context_read',
    'space_context_write',
    'session_messages',
    'session_get',
    'working_state',
    'cron_create',
    'cron_update',
]);
const CREATE_TOOLS = new Set([
    'bunny_task_space_create',
    'bunny_task_space_split',
    'assignment_create',
]);
const PATH_TOOLS = new Set([
    'read',
    'glob',
    'grep',
    'bash',
    'edit',
    'write',
    'run_code',
    'cron_create',
    'cron_update',
]);
const HUMAN_SOURCES = new Set(['api', 'channel:feishu', 'questionnaire']);
const RE_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu;
// 兼容已派出的 SSH 任务，其会话 ID 保留了 UUID 分隔符。
const SESSION_ID = `mvs_(?:[0-9a-f]{32}|${RE_UUID.source})`;
const RE_MVS = new RegExp(SESSION_ID, 'gu');
const RE_TASK_ID = /task_[0-9a-zA-Z_-]+/gu;
const RE_SPACE_LINK = /#bunny\/space\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gu;
const RE_TASK_LINK = new RegExp(`#bunny/task/(${SESSION_ID})`, 'gu');
const RE_RUN_CODE_TOOL = /tools\.([a-zA-Z0-9_]+)\s*\(/gu;
const RE_SPACE_PATH = /\/bunny\/spaces\/(?:(?:[^/"\s]*-)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|(default))(?:\/|"|\s|$)/gu;
const RE_WS_SCOPE = /"scope"\s*:\s*"space:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gu;
const RE_ASK_USER_REQ = /ask_[0-9a-f]+/u;
const RE_MD_STRIP = /[*\x60_#>]+/gu;
const RE_WS_COLLAPSE = /\s+/gu;
export function isBunnyHumanSource(source) {
    return HUMAN_SOURCES.has(source);
}
export function normalizeQuoteText(text) {
    if (!text)
        return '';
    return text.replace(RE_MD_STRIP, '').replace(RE_WS_COLLAPSE, ' ').trim().toLowerCase();
}
/** @internal */
export function extractSpaceIdsFromText(text, lookup) {
    const found = new Set();
    if (!text)
        return found;
    for (const match of text.matchAll(RE_UUID)) {
        if (lookup.hasSpace(match[0]))
            found.add(match[0]);
    }
    for (const match of text.matchAll(RE_MVS)) {
        const sp = lookup.spaceIdForSession(match[0]);
        if (sp && lookup.hasSpace(sp))
            found.add(sp);
    }
    for (const match of text.matchAll(RE_TASK_ID)) {
        const sp = lookup.spaceIdForTask(match[0]);
        if (sp && lookup.hasSpace(sp))
            found.add(sp);
    }
    return found;
}
function addRule(map, spaceId, rule) {
    const list = map.get(spaceId) ?? [];
    if (!list.includes(rule))
        list.push(rule);
    map.set(spaceId, list);
}
function collectAssistantLinks(assistantTexts, lookup) {
    const links = new Set();
    for (const text of assistantTexts) {
        for (const m of text.matchAll(RE_SPACE_LINK)) {
            if (m[1] && lookup.hasSpace(m[1]))
                links.add(m[1]);
        }
        for (const m of text.matchAll(RE_TASK_LINK)) {
            const sp = m[1] ? lookup.spaceIdForSession(m[1]) : undefined;
            if (sp && lookup.hasSpace(sp))
                links.add(sp);
        }
    }
    return [...links].sort();
}
function matchWorkingStateScopes(argsStr, lookup) {
    const sps = new Set();
    for (const m of argsStr.matchAll(RE_WS_SCOPE)) {
        if (m[1] && lookup.hasSpace(m[1]))
            sps.add(m[1]);
    }
    return sps;
}
function attributeRunCodeCall(input) {
    const innerTools = new Set();
    for (const m of input.argsStr.matchAll(RE_RUN_CODE_TOOL)) {
        if (m[1])
            innerTools.add(m[1]);
    }
    const matchedInner = [...innerTools].filter((name) => SPACE_TOOLS.has(name)).sort();
    if (matchedInner.length === 0)
        return;
    const useRes = [...innerTools].some((name) => CREATE_TOOLS.has(name));
    const isOnlyWs = matchedInner.length === 1 && matchedInner[0] === 'working_state';
    const sps = isOnlyWs
        ? matchWorkingStateScopes(input.argsStr, input.lookup)
        : extractSpaceIdsFromText(useRes ? `${input.argsStr} ${input.resStr}` : input.argsStr, input.lookup);
    const label = `L1b:run_code:${matchedInner.slice(0, 2).join('+')}`;
    for (const sp of sps) {
        addRule(input.matched, sp, label);
        if (innerTools.has('bunny_task_space_create') && !input.createdSpaceIds.includes(sp)) {
            input.createdSpaceIds.push(sp);
        }
    }
}
function attributeCreateToolCall(input) {
    const isSpaceCreate = input.toolName === 'bunny_task_space_create';
    for (const sp of extractSpaceIdsFromText(input.text, input.lookup)) {
        addRule(input.matched, sp, `L1b:${input.toolName}`);
        if (isSpaceCreate && !input.createdSpaceIds.includes(sp)) {
            input.createdSpaceIds.push(sp);
        }
    }
}
function attributeToolCallByName(input) {
    const { toolName, argsStr, resStr, lookup, matched, createdSpaceIds } = input;
    if (toolName === 'working_state') {
        for (const sp of matchWorkingStateScopes(argsStr, lookup)) {
            addRule(matched, sp, 'L1b:working_state');
        }
        return;
    }
    if (CREATE_TOOLS.has(toolName)) {
        attributeCreateToolCall({
            toolName,
            text: `${argsStr} ${resStr}`,
            lookup,
            matched,
            createdSpaceIds,
        });
        return;
    }
    if (SPACE_TOOLS.has(toolName)) {
        for (const sp of extractSpaceIdsFromText(argsStr, lookup)) {
            addRule(matched, sp, `L1b:${toolName}`);
        }
        return;
    }
    if (toolName === 'run_code') {
        attributeRunCodeCall({ argsStr, resStr, lookup, matched, createdSpaceIds });
    }
}
function unwrapMcpInvokeToolCall(tc) {
    if (tc.toolName !== 'mcp_invoke')
        return tc;
    try {
        const parsed = JSON.parse(tc.argsText || '{}');
        let innerName = '';
        if (typeof parsed.tool_name === 'string')
            innerName = parsed.tool_name;
        else if (typeof parsed.toolName === 'string')
            innerName = parsed.toolName;
        if (!innerName)
            return tc;
        const rawArgs = parsed.arguments_json ?? parsed.arguments;
        let innerArgs = '';
        if (typeof rawArgs === 'string')
            innerArgs = rawArgs;
        else if (rawArgs)
            innerArgs = JSON.stringify(rawArgs);
        return { toolName: innerName, argsText: innerArgs, resultText: tc.resultText };
    }
    catch {
        return tc;
    }
}
function attributeToolCall(input) {
    const { lookup, matched, createdSpaceIds, askUserRequestIds } = input;
    const tc = unwrapMcpInvokeToolCall(input.tc);
    const argsStr = tc.argsText || '';
    const resStr = tc.resultText || '';
    if (tc.toolName === 'ask_user') {
        const m = RE_ASK_USER_REQ.exec(resStr);
        if (m?.[0] && !askUserRequestIds.includes(m[0]))
            askUserRequestIds.push(m[0]);
    }
    attributeToolCallByName({
        toolName: tc.toolName,
        argsStr,
        resStr,
        lookup,
        matched,
        createdSpaceIds,
    });
    if (PATH_TOOLS.has(tc.toolName)) {
        addSpacePathsFromText(argsStr, lookup, matched, `L1b:${tc.toolName}:space_path`);
    }
}
function addSpacePathsFromText(text, lookup, matched, rule) {
    const normalized = text.replace(/\\\\/gu, '/').replace(/\\/gu, '/');
    for (const m of normalized.matchAll(RE_SPACE_PATH)) {
        const sp = m[1] || m[2];
        if (sp && lookup.hasSpace(sp))
            addRule(matched, sp, rule);
    }
}
function attributeUserLinksAndPaths(userText, lookup, matched) {
    for (const m of userText.matchAll(RE_SPACE_LINK)) {
        if (m[1] && lookup.hasSpace(m[1]))
            addRule(matched, m[1], 'L1c:space_link');
    }
    for (const m of userText.matchAll(RE_TASK_LINK)) {
        const sp = m[1] ? lookup.spaceIdForSession(m[1]) : undefined;
        if (sp && lookup.hasSpace(sp))
            addRule(matched, sp, 'L1c:task_link');
    }
    if (userText.includes('<user-provided-context>') || userText.includes('<filepath>')) {
        addSpacePathsFromText(userText, lookup, matched, 'L1c:user_context_path');
    }
}
function matchesHistoryEntry(entry, probes) {
    const rawHit = entry.rawText.includes(probes.probeRaw) ||
        (probes.tailRaw !== undefined && entry.rawText.includes(probes.tailRaw));
    if (rawHit)
        return 'raw';
    const normHit = probes.qNormLen >= MIN_QUOTE_LENGTH &&
        (entry.normText.includes(probes.probeNorm) ||
            (probes.tailNorm !== undefined && entry.normText.includes(probes.tailNorm)));
    return normHit ? 'norm' : undefined;
}
function buildQuoteProbes(quotedPart) {
    const qNorm = normalizeQuoteText(quotedPart);
    return {
        probeRaw: quotedPart.slice(0, 80),
        tailRaw: quotedPart.length >= 12 ? quotedPart.slice(-40) : undefined,
        qNormLen: qNorm.length,
        probeNorm: qNorm.slice(0, 80),
        tailNorm: qNorm.length >= 12 ? qNorm.slice(-40) : undefined,
    };
}
function attributeQuoteReply(input) {
    const quoteIdx = input.userText.indexOf('》');
    if (quoteIdx === -1)
        return;
    const quotedPart = input.userText.slice(0, quoteIdx).trim();
    if (quotedPart.length < MIN_QUOTE_LENGTH)
        return;
    const probes = buildQuoteProbes(quotedPart);
    for (let i = input.history.length - 1; i >= 0; i -= 1) {
        const entry = input.history[i];
        if (!entry)
            continue;
        const hitKind = matchesHistoryEntry(entry, probes);
        if (!hitKind)
            continue;
        const tag = hitKind === 'raw' ? 'L1c:quote_reply' : 'L1c:quote_reply_norm';
        for (const sp of entry.spaceIds) {
            if (input.lookup.hasSpace(sp))
                addRule(input.matched, sp, tag);
        }
        break;
    }
}
function attributeQuestionnaireReply(input) {
    if (input.turn.source !== 'questionnaire' || !input.turn.sourceContextJson)
        return;
    try {
        const parsed = JSON.parse(input.turn.sourceContextJson);
        const reqId = typeof parsed?.origin?.requestId === 'string' ? parsed.origin.requestId : undefined;
        const inherited = reqId ? input.askUserTurnSpaces.get(reqId) : undefined;
        if (!inherited)
            return;
        for (const sp of inherited) {
            if (input.lookup.hasSpace(sp))
                addRule(input.matched, sp, 'L1c:questionnaire_reply');
        }
    }
    catch {
        // Ignore malformed sourceContextJson
    }
}
export function attributeBunnyMainTurn(input) {
    const matched = new Map();
    const createdSpaceIds = [];
    const askUserRequestIds = [];
    for (const tc of input.turn.toolCalls) {
        attributeToolCall({
            tc,
            lookup: input.lookup,
            matched,
            createdSpaceIds,
            askUserRequestIds,
        });
    }
    const userText = input.turn.userText.trim();
    attributeUserLinksAndPaths(userText, input.lookup, matched);
    attributeQuoteReply({ userText, history: input.history, lookup: input.lookup, matched });
    attributeQuestionnaireReply({
        turn: input.turn,
        askUserTurnSpaces: input.askUserTurnSpaces,
        lookup: input.lookup,
        matched,
    });
    const spaceIds = [...matched.keys()].sort();
    const spaceRules = {};
    for (const sp of spaceIds)
        spaceRules[sp] = matched.get(sp) ?? [];
    return {
        spaceIds,
        spaceRules,
        createdSpaceIds,
        assistantLinkSpaceIds: collectAssistantLinks(input.turn.assistantTexts, input.lookup),
        askUserRequestIds,
    };
}
/**
 * L1d: Finds contiguous unattributed main-conversation turns immediately preceding
 * a `bunny_task_space_create` turn within the 15-minute gap threshold.
 *
 * Returns matching turnIds in chronological order (oldest first).
 */
export function findPreCreateWindowTurns(input) {
    const windowMs = input.windowMs ?? BUNNY_PRE_CREATE_WINDOW_MS;
    const matched = [];
    let nextTimestampMs = input.createTurnTimestampMs;
    for (let i = input.priorTurns.length - 1; i >= 0; i -= 1) {
        const prev = input.priorTurns[i];
        if (!prev || prev.isAttributed)
            break;
        if (nextTimestampMs - prev.timestampMs > windowMs)
            break;
        matched.push(prev.turnId);
        nextTimestampMs = prev.timestampMs;
    }
    matched.reverse();
    return matched;
}
//# sourceMappingURL=attribution.js.map