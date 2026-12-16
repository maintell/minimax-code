import { getRuntimeLocaleLanguage } from './runtime-i18n/index.js';
/** One assignment delivery can contain several reports, each with its own model-only reminders. */
export const TASK_REPORT_OPEN = '<task-report>';
export const TASK_REPORT_CLOSE = '</task-report>';
export const SYSTEM_REMINDER_OPEN = '<system-reminder>';
export const SYSTEM_REMINDER_CLOSE = '</system-reminder>';
/**
 * Whether Bunny runtime text should render in English.
 *
 * - Explicit `locale`: follows `getRuntimeLocaleLanguage(locale) !== "zh"`.
 * - Omitted `locale`: checks `process.env.MAVIS_ELECTRON_LOCALE` (always set by the Desktop host);
 *   when unset (headless/unit tests without Electron locale), keeps historical Chinese defaults.
 */
export function isBunnyEnglishLocale(locale) {
    const explicit = locale?.trim();
    if (explicit)
        return getRuntimeLocaleLanguage(explicit) !== 'zh';
    const electronLocale = typeof process !== 'undefined' ? process.env.MAVIS_ELECTRON_LOCALE?.trim() : undefined;
    if (!electronLocale)
        return false;
    return getRuntimeLocaleLanguage(electronLocale) !== 'zh';
}
export const TASK_REPORT_FIELDS = {
    task: '任务：',
    sessionId: '会话 ID：',
    link: '任务链接：',
    initiator: '发起：',
    status: '状态：',
    userWords: '用户原话：',
    /**
     * Reports written before the report was thinned carried the task description here; new
     * reports leave it in the task session. Kept so the search index can still read old ones.
     */
    goal: '任务说明：',
    criteria: '完成标准：',
    finalReply: '最终回复：',
    files: '交付的文件：',
    deliverables: '已标为交付物（会自动出卡片）：',
    evidence: '证据：',
    unlabeled: '未标角色（默认不会自动出卡片）：',
};
export const TASK_REPORT_FIELDS_EN = {
    task: 'Task: ',
    sessionId: 'Session ID: ',
    link: 'Task link: ',
    initiator: 'Initiator: ',
    status: 'Status: ',
    userWords: 'User words: ',
    goal: 'Task description: ',
    criteria: 'Completion criteria: ',
    finalReply: 'Final reply: ',
    files: 'Delivered files: ',
    deliverables: 'Deliverables (auto-shown as cards): ',
    evidence: 'Evidence: ',
    unlabeled: 'Unlabeled role (not auto-shown as cards): ',
};
export function getTaskReportFields(locale) {
    return isBunnyEnglishLocale(locale) ? TASK_REPORT_FIELDS_EN : TASK_REPORT_FIELDS;
}
const REPORT_STATES = [
    'completed',
    'failed',
    'stopped',
    'waiting_approval',
    'waiting_answer',
];
export function isAssignmentReportState(value) {
    return REPORT_STATES.some((state) => state === value);
}
const HEADER_DIALECT_ZH = {
    taskLabel: TASK_REPORT_FIELDS.task,
    locationLead: '',
    open: '（',
    close: '）',
    sessionField: `，${TASK_REPORT_FIELDS.sessionId}`,
    headerId: new RegExp(`，${TASK_REPORT_FIELDS.sessionId}([^）\\s]+)）(?=\\r?\\n|$)`, 'u'),
};
const HEADER_DIALECT_EN = {
    taskLabel: TASK_REPORT_FIELDS_EN.task,
    locationLead: ' ',
    open: '(',
    close: ')',
    sessionField: `, ${TASK_REPORT_FIELDS_EN.sessionId}`,
    headerId: new RegExp(`, ${TASK_REPORT_FIELDS_EN.sessionId}([^)\\s]+)\\)(?=\\r?\\n|$)`, 'u'),
};
const HEADER_DIALECTS = [HEADER_DIALECT_ZH, HEADER_DIALECT_EN];
const TASK_REPORT_PATTERN = new RegExp(`${TASK_REPORT_OPEN}([\\s\\S]*?)${TASK_REPORT_CLOSE}`, 'gu');
const SESSION_ID_IN_TEXT = new RegExp(`(?:${TASK_REPORT_FIELDS.sessionId}|${TASK_REPORT_FIELDS_EN.sessionId})([^）)\\s]+)`, 'u');
function reportTitlePrefix(title, dialect) {
    return `${dialect.taskLabel}${title}${dialect.locationLead}${dialect.open}`;
}
function formatTaskReportHeader(title, location, sessionId, dialect) {
    return `${reportTitlePrefix(title, dialect)}${location}${dialect.sessionField}${sessionId}${dialect.close}`;
}
/** The Runtime passes already escaped report fields, including the optional space in location. */
export function taskReportHeader(title, location, sessionId, locale) {
    const dialect = isBunnyEnglishLocale(locale) ? HEADER_DIALECT_EN : HEADER_DIALECT_ZH;
    return formatTaskReportHeader(title, location, sessionId, dialect);
}
/** Compaction has only the text. Skip matching bracket pairs belonging to the project name. */
function locationStart(text, end, dialect) {
    let depth = 0;
    for (let i = end - 1; i >= dialect.taskLabel.length; i--) {
        if (text[i] === dialect.close)
            depth++;
        if (text[i] === dialect.open) {
            if (depth === 0)
                return i;
            depth--;
        }
    }
    return -1;
}
function readHeaderWithDialect(text, dialect, declaredTitle) {
    const prefix = declaredTitle === undefined ? dialect.taskLabel : reportTitlePrefix(declaredTitle, dialect);
    if (!text.startsWith(prefix))
        return undefined;
    const id = dialect.headerId.exec(text.slice(prefix.length));
    if (!id?.[1])
        return undefined;
    const locationEnd = prefix.length + id.index;
    const start = declaredTitle === undefined ? locationStart(text, locationEnd, dialect) : prefix.length - 1;
    if (start < 0)
        return undefined;
    const titleEnd = declaredTitle === undefined &&
        dialect.locationLead &&
        text.slice(start - dialect.locationLead.length, start) === dialect.locationLead
        ? start - dialect.locationLead.length
        : start;
    const end = locationEnd + id[0].length;
    return {
        title: declaredTitle ?? text.slice(dialect.taskLabel.length, titleEnd),
        sessionId: id[1],
        location: text.slice(start + 1, locationEnd),
        header: text.slice(0, end),
        fields: text.slice(end),
    };
}
/** With origin metadata, skip the complete title even when it contains brackets or field labels. */
export function readTaskReportHeader(body, declaredTitle) {
    const text = body.trimStart();
    for (const dialect of HEADER_DIALECTS) {
        const parsed = readHeaderWithDialect(text, dialect, declaredTitle);
        if (parsed)
            return parsed;
    }
    return undefined;
}
export function hasTaskReport(text) {
    return text.includes(TASK_REPORT_OPEN);
}
/** Report fields are escaped by the runtime, so only the envelope can close a report. */
export function taskReportBodies(text) {
    return Array.from(text.matchAll(TASK_REPORT_PATTERN), ([, body = '']) => body);
}
/** Escape a data field before embedding it in the coordinator's message envelope. */
export function escapeAssignmentData(value) {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
export function unescapeAssignmentData(value) {
    return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
export function taskReportSessionId(body) {
    return SESSION_ID_IN_TEXT.exec(body)?.[1];
}
function hasReportIdentity(body, item) {
    const title = escapeAssignmentData(item.title);
    const parsed = readTaskReportHeader(body, title);
    if (!item.sessionId || !parsed)
        return false;
    const { header, location } = parsed;
    if (typeof item.projectName === 'string') {
        const project = escapeAssignmentData(item.projectName);
        if (location !== project && !location.endsWith(` · ${project}`))
            return false;
    }
    else if (/[\r\n]/u.test(location)) {
        // Without location metadata, do not read past the header into arbitrary report text.
        return false;
    }
    const escapedId = escapeAssignmentData(item.sessionId);
    return HEADER_DIALECTS.some((dialect) => header === formatTaskReportHeader(title, location, escapedId, dialect));
}
function isReportSeparator(text) {
    const gap = text.trim();
    if (!gap)
        return true;
    if (!gap.startsWith(SYSTEM_REMINDER_OPEN) || !gap.endsWith(SYSTEM_REMINDER_CLOSE))
        return false;
    const reminder = gap.slice(SYSTEM_REMINDER_OPEN.length, -SYSTEM_REMINDER_CLOSE.length);
    return !reminder.includes(SYSTEM_REMINDER_OPEN) && !reminder.includes(SYSTEM_REMINDER_CLOSE);
}
/** Hide model-only instructions only when the entire delivery matches its declared reports. */
export function displayTaskReportBodies(text, items) {
    const content = text.trim();
    if (!content.startsWith(TASK_REPORT_OPEN))
        return undefined;
    const bodies = [];
    let end = 0;
    for (const match of content.matchAll(TASK_REPORT_PATTERN)) {
        if (!isReportSeparator(content.slice(end, match.index)))
            return undefined;
        const body = (match[1] ?? '').trim();
        const item = items[bodies.length];
        if (!item || body.includes(TASK_REPORT_OPEN) || !hasReportIdentity(body, item)) {
            return undefined;
        }
        bodies.push(unescapeAssignmentData(body));
        end = match.index + match[0].length;
    }
    return bodies.length > 0 &&
        bodies.length === items.length &&
        isReportSeparator(content.slice(end))
        ? bodies
        : undefined;
}
//# sourceMappingURL=bunny-task-report.js.map