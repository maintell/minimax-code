import { Buffer } from 'node:buffer';
import { readInputNavigationLatestAssistantHead, readInputNavigationUserCandidateRows, readInputNavigationWindowAssets, readInputNavigationWindowCandidateDiffMessageIds, readInputNavigationWindowDiffRowIds, } from '../repo/input-navigation/reader.js';
import { SessionInputSummaryServiceError } from './errors.js';
import { isNavigableUserInput, projectNavigationText, takeUnicodeCodePoints } from './text.js';
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 100;
const CONTENT_HEAD_CODE_POINTS = 200;
/** Native v2 input-navigation policy over v2 display rows and asset projections. */
export class SessionInputSummaryService {
    options;
    constructor(options) {
        this.options = options;
    }
    async list(input) {
        const pagination = normalizePagination(input);
        const beforeRowId = pagination.before
            ? decodeCursor(input.sessionId, pagination.before)
            : undefined;
        await this.options.readiness.ensureDisplayReady(input.sessionId);
        if (!(await this.options.sessions.get(input.sessionId))) {
            throw new SessionInputSummaryServiceError('session-not-found', `Session not found: ${input.sessionId}`);
        }
        await this.options.readiness.ensureAssetsReady(input.sessionId);
        const selection = this.options.db.transaction((tx) => selectPageIntervals(tx, input.sessionId, pagination.limit, beforeRowId));
        if (selection.selected.length === 0 || !selection.window) {
            return { summaries: [], total: selection.total, hasMore: selection.hasMore };
        }
        const diffs = await this.options.diffs.listSessionDiffs(input.sessionId, selection.windowCandidateMessageIds);
        return this.options.db.transaction((tx) => {
            const hydrated = hydrateIntervals(tx, input.sessionId, selection.selectedIntervals, diffs);
            return {
                summaries: selection.selected.map((anchor) => {
                    const result = hydrated.get(anchor.interval);
                    return {
                        userInput: withoutRowId(anchor.userInput),
                        ...(result?.assistantResponse ? { assistantResponse: result.assistantResponse } : {}),
                        artifacts: result?.artifacts ?? [],
                        fileChangeCount: result?.fileChangeCount ?? 0,
                    };
                }),
                total: selection.total,
                hasMore: selection.hasMore,
                ...(selection.hasMore && selection.selected[0]
                    ? {
                        nextCursor: encodeCursor(input.sessionId, selection.selected[0].userInput.messageRowId),
                    }
                    : {}),
            };
        });
    }
}
function buildUserIntervals(rows) {
    const completed = [];
    let current;
    for (const row of rows) {
        const message = parseMessage(row);
        if (!message || !isNavigableUserInput(message))
            continue;
        const head = userMessageHead(row, message);
        if (message.kind === 'steered_user' && current !== undefined) {
            current.steeredInputs.push(head);
            continue;
        }
        if (current) {
            current.endRowId = row.id;
            completed.push(current);
        }
        current = {
            startRowId: row.id,
            userInput: head,
            steeredInputs: [],
        };
    }
    if (current)
        completed.push(current);
    return completed;
}
function uniqueOrderedIntervals(selected) {
    const result = [];
    let previous;
    for (const anchor of selected) {
        if (anchor.interval !== previous) {
            result.push(anchor.interval);
            previous = anchor.interval;
        }
    }
    return result;
}
function selectPageIntervals(db, sessionId, limit, beforeRowId) {
    const intervals = buildUserIntervals(readInputNavigationUserCandidateRows(db, sessionId));
    const anchors = intervals.flatMap((interval) => [interval.userInput, ...interval.steeredInputs].map((userInput) => ({ interval, userInput })));
    const total = anchors.length;
    const end = exclusiveEndIndex(anchors, beforeRowId);
    const start = Math.max(0, end - limit);
    const selected = anchors.slice(start, end);
    const hasMore = start > 0;
    const selectedIntervals = uniqueOrderedIntervals(selected);
    const firstInterval = selectedIntervals[0];
    const lastInterval = selectedIntervals.at(-1);
    if (!firstInterval || !lastInterval) {
        return {
            total,
            hasMore,
            selected,
            selectedIntervals,
            window: undefined,
            windowCandidateMessageIds: [],
        };
    }
    const window = {
        startRowId: firstInterval.startRowId,
        ...(lastInterval.endRowId !== undefined ? { endRowId: lastInterval.endRowId } : {}),
    };
    return {
        total,
        hasMore,
        selected,
        selectedIntervals,
        window,
        windowCandidateMessageIds: readInputNavigationWindowCandidateDiffMessageIds(db, sessionId, window),
    };
}
function hydrateIntervals(db, sessionId, intervals, diffs) {
    const firstInterval = intervals[0];
    const lastInterval = intervals.at(-1);
    if (!firstInterval || !lastInterval)
        return new Map();
    const window = {
        startRowId: firstInterval.startRowId,
        ...(lastInterval.endRowId !== undefined ? { endRowId: lastInterval.endRowId } : {}),
    };
    const artifactsByInterval = groupWindowAssets(db, sessionId, intervals, window);
    const diffMessageIds = [
        ...new Set(diffs.flatMap((diff) => (diff.assistantMessageId ? [diff.assistantMessageId] : []))),
    ];
    const fileChangesByInterval = accumulateIntervalDiffs(intervals, diffs, readInputNavigationWindowDiffRowIds(db, sessionId, diffMessageIds, window));
    const hydrated = new Map();
    for (const interval of intervals) {
        const assistantResponse = findLatestAssistantHead(db, sessionId, interval.startRowId, interval.endRowId);
        const artifacts = [...(artifactsByInterval.get(interval)?.values() ?? [])]
            .sort((left, right) => left.messageRowId - right.messageRowId || left.assetIndex - right.assetIndex)
            .map(withoutAssetRowId);
        hydrated.set(interval, {
            ...(assistantResponse ? { assistantResponse } : {}),
            artifacts,
            fileChangeCount: fileChangesByInterval.get(interval)?.size ?? 0,
        });
    }
    return hydrated;
}
function groupWindowAssets(db, sessionId, intervals, window) {
    const grouped = new Map();
    for (const asset of readInputNavigationWindowAssets(db, sessionId, window)) {
        const interval = findIntervalForRowId(intervals, asset.messageRowId);
        if (!interval)
            continue;
        const existing = grouped.get(interval);
        if (existing)
            existing.set(asset.assetKey, asset);
        else
            grouped.set(interval, new Map([[asset.assetKey, asset]]));
    }
    return grouped;
}
function accumulateIntervalDiffs(intervals, diffs, rowIdByMessageId) {
    const grouped = new Map();
    for (const diff of diffs) {
        const rowId = diff.assistantMessageId
            ? rowIdByMessageId.get(diff.assistantMessageId)
            : undefined;
        const interval = rowId === undefined ? undefined : findIntervalForRowId(intervals, rowId);
        const paths = interval ? diff.filePaths.map((file) => file.trim()).filter(Boolean) : [];
        if (!interval || paths.length === 0)
            continue;
        const set = grouped.get(interval) ?? new Set();
        for (const path of paths)
            set.add(path);
        grouped.set(interval, set);
    }
    return grouped;
}
function findLatestAssistantHead(db, sessionId, startRowId, endRowId) {
    const row = readInputNavigationLatestAssistantHead(db, sessionId, startRowId, endRowId);
    if (!row)
        return undefined;
    const [snakeContent, camelContent] = JSON.parse(row.contentJson);
    const contentHead = toContentHead(snakeContent ?? camelContent);
    return {
        msgId: row.messageId,
        timestamp: row.createdAtMs,
        ...(contentHead ? { contentHead } : {}),
    };
}
function findIntervalForRowId(intervals, rowId) {
    let low = 0;
    let high = intervals.length - 1;
    while (low <= high) {
        const mid = (low + high) >> 1;
        const interval = intervals[mid];
        if (!interval)
            return undefined;
        if (rowId < interval.startRowId) {
            high = mid - 1;
        }
        else if (interval.endRowId !== undefined && rowId >= interval.endRowId) {
            low = mid + 1;
        }
        else {
            return interval;
        }
    }
    return undefined;
}
function parseMessage(row) {
    try {
        const parsed = row.dataJson === null ? undefined : JSON.parse(row.dataJson);
        if (!isRecord(parsed))
            return undefined;
        const legacySource = typeof parsed.source === 'string' ? parsed.source : undefined;
        const message = { ...parsed, msg_id: row.messageId };
        delete message.source;
        delete message.sourceContext;
        if (row.role)
            message.role = row.role;
        const source = row.source ?? legacySource;
        if (source)
            message.source = source;
        return message;
    }
    catch {
        return undefined;
    }
}
function userMessageHead(row, message) {
    const contentHead = toContentHead(message.msg_content ?? message.msgContent);
    return {
        messageRowId: row.id,
        msgId: row.messageId,
        timestamp: row.createdAtMs,
        ...(contentHead ? { contentHead } : {}),
    };
}
function toContentHead(content) {
    return takeUnicodeCodePoints(projectNavigationText({ msg_content: typeof content === 'string' ? content : '' }), CONTENT_HEAD_CODE_POINTS);
}
function exclusiveEndIndex(anchors, beforeRowId) {
    if (beforeRowId === undefined)
        return anchors.length;
    const found = anchors.findIndex((anchor) => anchor.userInput.messageRowId >= beforeRowId);
    return found < 0 ? anchors.length : found;
}
function withoutAssetRowId(asset) {
    return {
        messageId: asset.messageId,
        messageCreatedAtMs: asset.messageCreatedAtMs,
        assetIndex: asset.assetIndex,
        assetKey: asset.assetKey,
        sourceTag: asset.sourceTag,
        path: asset.path,
        name: asset.name,
        assetType: asset.assetType,
        dataJson: asset.dataJson,
    };
}
function withoutRowId(head) {
    return {
        msgId: head.msgId,
        timestamp: head.timestamp,
        ...(head.contentHead ? { contentHead: head.contentHead } : {}),
    };
}
function normalizePagination(input) {
    const requested = input.limit ?? DEFAULT_LIMIT;
    const limit = Math.floor(requested);
    if (!Number.isFinite(requested) || limit <= 0) {
        throw new SessionInputSummaryServiceError('invalid-request', 'limit must be greater than 0');
    }
    if (input.before !== undefined && input.before.length === 0) {
        throw new SessionInputSummaryServiceError('invalid-request', 'before cursor must not be empty');
    }
    return {
        limit: Math.min(limit, MAX_LIMIT),
        ...(input.before !== undefined ? { before: input.before } : {}),
    };
}
function encodeCursor(sessionId, beforeRowId) {
    return Buffer.from(JSON.stringify({ version: 1, sessionId, beforeRowId }), 'utf8').toString('base64url');
}
function decodeCursor(sessionId, cursor) {
    try {
        const payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
        if (!isValidCursor(payload, sessionId))
            throw new Error('invalid cursor');
        return payload.beforeRowId;
    }
    catch {
        throw new SessionInputSummaryServiceError('invalid-request', 'invalid before cursor');
    }
}
function isValidCursor(value, sessionId) {
    return (isRecord(value) &&
        value.version === 1 &&
        value.sessionId === sessionId &&
        typeof value.beforeRowId === 'number' &&
        Number.isSafeInteger(value.beforeRowId) &&
        value.beforeRowId > 0);
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
//# sourceMappingURL=service.js.map