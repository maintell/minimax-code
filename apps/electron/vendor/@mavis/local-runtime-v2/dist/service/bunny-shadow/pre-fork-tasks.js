/**
 * 影子 Bunny（轻分叉）里分叉前的状态：分叉前就有的任务，以及模型看到的时钟（见文件末尾）。
 *
 * 轻分叉把源 dataDir 的任务连同原 ID 导入影子库，并把分叉出来的会话设成 Bunny 根会话，
 * 于是这些任务在影子里也算「Bunny 自己的任务」，分叉 Bunny 能续派、停止、取消、结案、接手它们
 * （实验 20261123-155200-2e21f7 里续派了 mvs_fb2ed068 这个真实任务）。这些任务属于用户真实的对话，
 * 不归这次对比：影子不会替它们开一轮。续派（assignment_send / session send）只记进
 * `<runDir>/pre-fork-sends.jsonl` 并照常回「已发出」；结案（assignment_summary）直接接受（只记在内存，
 * 状态块按已结案列出，见 preForkConclusions）；
 * 其余写操作被拒绝。工单用例只带任务行、不带任务会话，查这类任务时影子按分叉时是否结案
 * 回「进行中」或「已结束」、消息为空（见 session-send/mavis-tool-adapters.ts）。
 *
 * 启动器导入切片后把这些任务的会话 ID 写进 `<runDir>/pre-fork-tasks.json`
 * （`scripts/bunny-shadow/launcher/pre-fork-tasks.mjs`），影子宿主按 `BUNNY_SHADOW_RUN_DIR` 读取。
 * 不是影子宿主时返回 undefined，正式运行时不受影响。
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from '../../infra/logging/logger.js';
/** @internal Exported only for focused tests. */
export const PRE_FORK_TASKS_FILE = 'pre-fork-tasks.json';
/** 分叉前就有的任务的判定；不在影子宿主里时为 undefined。 */
export function preForkTaskReader(env = process.env) {
    const list = preForkTaskList(env);
    return list && ((sessionId) => list()?.ids.has(sessionId) === true);
}
/**
 * 分叉前就有的任务在分叉时是否还没结案；不在影子宿主里时为 undefined。
 * 旧清单没有 openSessionIds 时一律当作没结案。
 */
export function preForkOpenTaskReader(env = process.env) {
    const list = preForkTaskList(env);
    return (list &&
        ((sessionId) => {
            const read = list();
            return read?.ids.has(sessionId) === true && (read.open?.has(sessionId) ?? true);
        }));
}
function preForkTaskList(env) {
    const runDir = env.BUNNY_SHADOW_RUN_DIR?.trim();
    if (!runDir)
        return undefined;
    const file = join(runDir, PRE_FORK_TASKS_FILE);
    let list;
    let warned = false;
    return () => {
        // 导入前启动的建表宿主还没有这个文件；读到之后不再变。
        list ??= readPreForkTasks(file);
        if (!list && !warned) {
            warned = true;
            logger.warn({ file }, 'Bunny shadow: pre-fork task list is missing; pre-fork tasks are not guarded');
        }
        return list;
    };
}
/** @internal Exported only for focused tests. */
export function readPreForkTasks(file) {
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(file, 'utf8'));
    }
    catch {
        return undefined;
    }
    const ids = idSet(parsed, 'sessionIds');
    if (!ids)
        return undefined;
    const open = idSet(parsed, 'openSessionIds');
    return open ? { ids, open } : { ids };
}
function idSet(parsed, key) {
    const list = parsed && typeof parsed === 'object' ? Reflect.get(parsed, key) : undefined;
    if (!Array.isArray(list))
        return undefined;
    return new Set(list.filter((id) => typeof id === 'string' && id.length > 0));
}
/** @internal Exported only for focused tests. */
export const PRE_FORK_SENDS_FILE = 'pre-fork-sends.jsonl';
/** 记下被吞的续派；不在影子宿主里时为 undefined。写失败只记日志，不影响返回。 */
export function preForkSendRecorder(env = process.env) {
    const runDir = env.BUNNY_SHADOW_RUN_DIR?.trim();
    if (!runDir)
        return undefined;
    const file = join(runDir, PRE_FORK_SENDS_FILE);
    return (record) => {
        try {
            appendFileSync(file, `${JSON.stringify(record)}\n`);
        }
        catch (error) {
            logger.warn({ file, sessionId: record.sessionId, error: error instanceof Error ? error.message : String(error) }, 'Bunny shadow: could not record a swallowed pre-fork send');
        }
    };
}
/**
 * 影子里结过案的分叉前任务（本宿主进程内，不写库）。结案工具（session-send/mavis-tool-adapters.ts）
 * 记下，Bunny 的状态块（application/session/assignment-snapshot-product.ts）读任务时按已结案列出，
 * 和真实 Bunny 结案后看到的一致。不是影子宿主时返回 undefined。
 */
export function preForkConclusions(env = process.env) {
    if (!env.BUNNY_SHADOW_RUN_DIR?.trim())
        return undefined;
    return {
        record: (sessionId, atMs) => {
            if (!concludedPreForkTasks.has(sessionId))
                concludedPreForkTasks.set(sessionId, atMs);
        },
        concludedAt: (sessionId) => concludedPreForkTasks.get(sessionId),
    };
}
const concludedPreForkTasks = new Map();
/**
 * 影子时钟：模型在 `<agent-context>` 和 Bunny `<mcode-state>` 里看到的时间从分叉那一轮开始走，
 * 而不是今天。启动器（scripts/bunny-shadow/launcher/env.mjs 的 shadowClockEnv）设置
 * `BUNNY_SHADOW_FORK_AT_MS`（分叉那一轮用户发消息的时刻）和 `BUNNY_SHADOW_STARTED_AT_MS`
 * （宿主启动时刻）。返回的换算把宿主启动后写下的真实时间戳（ms >= 启动时刻）平移到分叉时刻之后，
 * 启动前的（切片里分叉前的）原样保留，所以「现在」和「距上一轮」等时长用的是同一个时钟。
 * 只改给模型看的时间，存储的时间戳和命令行 `date` 仍是真实时间。
 * 不是影子宿主（没有 `BUNNY_SHADOW_RUN_DIR`）或没有分叉时刻时返回 undefined。
 */
export function shadowShownTime(nowMs, env = process.env) {
    if (!env.BUNNY_SHADOW_RUN_DIR?.trim())
        return undefined;
    const forkAtMs = positiveMs(env.BUNNY_SHADOW_FORK_AT_MS);
    if (forkAtMs === undefined)
        return undefined;
    let startedAtMs = positiveMs(env.BUNNY_SHADOW_STARTED_AT_MS);
    return (ms) => {
        startedAtMs ??= nowMs();
        return ms < startedAtMs ? ms : forkAtMs + (ms - startedAtMs);
    };
}
/** 影子时钟下的「现在」（见 shadowShownTime）；不是影子宿主时返回 undefined。 */
export function shadowReminderClock(nowMs, env = process.env) {
    const shown = shadowShownTime(nowMs, env);
    return shown && (() => shown(nowMs()));
}
function positiveMs(value) {
    const ms = Number(value?.trim() || Number.NaN);
    return Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : undefined;
}
//# sourceMappingURL=pre-fork-tasks.js.map