import { defineRuntimeTool, resolvePtcWallClock, TURN_TERMINATING_TOOL_RESULT_DETAIL, } from '@mavis/agent-core/tools';
import { classifyDesktopPtcTruncation, projectDesktopPtcToolResult, } from '@mavis/agent-tools/ptc';
import { isMavisBackedTool, mavisExecutorOnlyTools, resolveMavisChildCall, } from '@mavis/agent-tools/namespaced-tools';
import { readPtcToolEvidenceSource, registerPtcChildTools } from '../../execution/ptc/catalog.js';
import { createPtcToolBridge } from '../../execution/ptc/child/tool-bridge.js';
import { isPtcJsonValue, PTC_LIMITS, PTC_RESULT_TOO_LARGE, PtcInputsSerializationError, serializePtcInputs, } from '../../execution/ptc/contracts.js';
import { programWallClock } from '../../execution/ptc/program-wall-clock.js';
import { truncateUtf8 } from '../../execution/ptc/return-spill.js';
import { parentDescriptionOf, prepareRunCode, prepareRunCodeWithoutScripts, WALL_CLOCK_HINT, } from '../../execution/ptc/run-code-description.js';
import { ptcToolNameAliases } from '../../execution/ptc/tool-name-alias.js';
import { executePtcQuickJs } from './quickjs-executor.js';
import { extractChildMedia, mediaDeliverySummary, projectPtcOuterMedia, resolveCuaMediaTargetKey, resolvePtcContextMediaCapabilities, } from './media-projection.js';
import { buildOuterText, consoleBlock, withReturnSpill, } from './outer-result-text.js';
import { createPtcProgramTiming, logRunCodeFinished, logRunCodeRejected, writeRunCodeEvent, ptcChildCallStatus, ptcChildOutputFields, ptcRunCodeSource, reportPtcProgramFinished, } from './ptc-observability.js';
import { runCodeDescription, RunCodeSchema } from './tool-sdk.js';
const RUN_CODE_NAME = 'run_code';
/** Keyed by one turn's identity object; an entry dies with that turn. */
const pendingProgramByTurn = new WeakMap();
const RUN_CODE_UNAVAILABLE = 'run_code is available only during an active turn.';
/**
 * Creates the one Desktop-only PTC entry from an already filtered catalog.
 * The child catalog stays in a private WeakMap and is never exposed to guest JS.
 *
 * `onDemandTools` are this Turn's Tool Search long tail (deferred MCP tools and
 * on-demand built-ins such as cron_*). They are callable as `tools.<name>` like
 * any child and go through the same validation, permission and hook path, but
 * are left out of the description: Tool Search exists to keep their
 * definitions out of every request, and `tool_search` hands the model a
 * definition when it needs one.
 */
export function createPtcRunCodeTool(childTools, options = {}, trustedNativeTools = [], onDemandTools = []) {
    const listedTools = onDemandTools.length > 0 ? [...childTools, ...onDemandTools] : childTools;
    // A name the children already carry keeps that tool: the hidden list is for
    // names this Turn has no listed tool for.
    const listedNames = new Set(listedTools.map((child) => child.def.name));
    const hiddenChildTools = (options.hiddenChildTools ?? []).filter((tool) => !listedNames.has(tool.def.name));
    // Hidden names are callable, so they never become direct-only stubs.
    const callableNames = new Set([
        ...listedNames,
        ...hiddenChildTools.map((child) => child.def.name),
    ]);
    const directOnlyToolNames = [
        ...new Set([RUN_CODE_NAME, ...(options.directToolNames ?? [])]),
    ].filter((name) => !callableNames.has(name));
    const tool = defineRuntimeTool({
        name: RUN_CODE_NAME,
        label: 'Run code',
        description: runCodeDescription(childTools, nativeDataTools(trustedNativeTools), options.runCodeParagraphs?.(childTools) ?? [], {
            aliases: ptcToolNameAliases(callableNames, directOnlyToolNames),
            withStore: options.sessionStore !== undefined,
        }),
        schema: RunCodeSchema,
        // `scriptRoots` is the host's report of `beta.ptcScripts`: without it no
        // `path` is expanded and the call is left to the schema, so run_code behaves
        // exactly as it did before saved script files existed.
        prepareArguments: options.scriptRoots ? prepareRunCode : prepareRunCodeWithoutScripts,
        executionMode: 'sequential',
        source: 'builtin',
        execute: async (context, input, signal) => await executeRunCode(context, input, signal, {
            ...options,
            childTools: listedTools,
            directOnlyToolNames,
            hiddenChildTools,
            runCode: tool,
        }),
    });
    // Resolvable by the executor, never a guest function: it runs every mavis_* call.
    // Hidden children stay out of the registered catalog on purpose: nothing
    // reads that list to resolve them (the bridge answers them itself), and
    // keeping them out leaves every "which tools does this Turn offer" reader —
    // the SDK, the reminder, the direct-call resolver — exactly as it was.
    const { executorOnly } = mavisExecutorOnlyTools(childTools, listedTools);
    // A namespaced tool that stands for a mavis command runs as itself now, so it
    // — not a `mavis`-named proxy — carries the builtin evidence its child result
    // needs for the projection to report `complete`.
    const mavisBackedChildren = listedTools.filter(isMavisBackedTool);
    return registerPtcChildTools(tool, [...listedTools, ...executorOnly], [...trustedNativeTools, ...mavisBackedChildren, ...executorOnly]);
}
/** Native tools whose `data` shape the SDK can promise; a same-name MCP tool gets none. */
function nativeDataTools(trustedNativeTools) {
    return new Set(trustedNativeTools);
}
/**
 * Guest limits of one program: the wall clock run_code resolved, plus the Host's
 * compute-budget override when it set one. The override is conditional because
 * mergedPtcLimits spreads over PTC_LIMITS, so an explicit `undefined` would
 * overwrite the production default instead of leaving it in place.
 */
function programLimits(wallClockMs, maxComputeMs) {
    return maxComputeMs === undefined
        ? { maxWallClockMs: wallClockMs }
        : { maxWallClockMs: wallClockMs, maxComputeMs };
}
async function executeRunCode(context, input, signal, options) {
    const { childTools } = options;
    const parentToolCallId = context.toolCallId;
    const executor = context.ptcExecutor;
    // Resolved once. The Agent Core batch deadline is raised to it, and the
    // guest wall clock, the child-call cutoff and PTC Bash timeouts all derive
    // from that one deadline; a separate 120s anywhere would stop the program
    // early no matter what the model asked for.
    const wallClock = resolvePtcWallClock(input.timeout_ms);
    if (!parentToolCallId || !executor) {
        return rejectRunCode(context, input, wallClock, {
            code: 'PTC_UNAVAILABLE',
            message: options.unavailableMessage ?? RUN_CODE_UNAVAILABLE,
        });
    }
    const parentDescription = parentDescriptionOf(context, parentToolCallId, input.description);
    noteAdjustedWallClock(context, parentToolCallId, wallClock);
    // The collector is stable across output-review retries that replace Pi's executor.
    const turnIdentity = context.ptcFactCollector ?? executor;
    if (pendingProgramByTurn.has(turnIdentity)) {
        return rejectRunCode(context, input, wallClock, {
            code: 'PTC_PREVIOUS_CALL_PENDING',
            message: 'An earlier run_code still has unfinished child calls in this turn. No new child operation was admitted.',
        });
    }
    const batch = executor.getBatch(parentToolCallId, wallClock.ms);
    // The guest stops exactly at the batch deadline that also refuses late child
    // calls and bounds Bash children; with the default timeout_ms this is the
    // same 120s shared by every run_code call in the response as before.
    const startedAtMs = Date.now();
    const wallClockMs = batch ? Math.max(0, batch.deadlineAtMs - startedAtMs) : 0;
    // A foreground Bash child with a long timeout may extend the batch deadline
    // (Agent Core owns that); the guest wall clock reads it again when it fires.
    const readDeadlineAtMs = () => executor.getBatch(parentToolCallId)?.deadlineAtMs;
    const readDeadlinePaused = () => executor.getBatch(parentToolCallId)?.paused === true;
    if (wallClockMs === 0) {
        return rejectRunCode(context, input, wallClock, {
            code: 'PTC_BATCH_EXPIRED',
            message: 'The run_code batch deadline has expired.',
        });
    }
    const admittedInputs = admitRunCodeInputs(context, input, wallClock);
    if (admittedInputs.failure)
        return admittedInputs.failure;
    const stop = new AbortController();
    const combinedSignal = anyAbortSignal(signal, stop.signal);
    const childToolCallIds = new Map();
    // Same classifier as the durable facts and guest field, kept only for the log.
    const truncationByChild = new Map();
    // In-memory only: failure codes for the log and quotable tool text for the
    // outer failure line. The durable child_error fact keeps just the code.
    const failureByChild = new Map();
    const cuaTargetByChild = new Map();
    // Aggregate child timing for the finished line; never one line per child.
    const timing = createPtcProgramTiming();
    let uncappedChildren = 0;
    const descriptors = [
        ...childTools.map((tool) => ({
            name: tool.def.name,
            ...(executor.getToolExecutionMode(tool.def.name)
                ? { executionMode: executor.getToolExecutionMode(tool.def.name) }
                : {}),
        })),
        // No execution mode: the executor never sees these, so it cannot report one.
        ...options.hiddenChildTools.map((tool) => ({ name: tool.def.name })),
    ];
    const hiddenByName = new Map(options.hiddenChildTools.map((tool) => [tool.def.name, tool]));
    const bridge = createPtcToolBridge({
        tools: descriptors,
        maxConcurrentToolCalls: PTC_LIMITS.maxConcurrentToolCalls,
        describe: ({ requestId, name }) => {
            const childToolCallId = crypto.randomUUID();
            childToolCallIds.set(requestId, childToolCallId);
            timing.queued(requestId);
            return {
                child_tool_call_id: childToolCallId,
                parent_tool_call_id: parentToolCallId,
                tool_name: name,
                status: 'unknown',
                outcome_unknown: true,
            };
        },
        execute: async (call) => {
            // A hidden child is answered here, never through the Turn executor: its
            // name is in no catalog, so the executor cannot resolve it. It has no
            // side effect to gate — it only refuses — and it stays out of the
            // registered child catalog, so every reader of "this Turn's tools" is
            // unchanged.
            const hidden = hiddenByName.get(call.name);
            if (hidden) {
                const hiddenOutcome = await timing.run(call.requestId, () => runHiddenChildTool({
                    tool: hidden,
                    call,
                    context,
                    parentToolCallId,
                    childToolCallId: childToolCallIds.get(call.requestId) ?? crypto.randomUUID(),
                }));
                truncationByChild.set(hiddenOutcome.record.child_tool_call_id, classifyChildTruncation(hiddenOutcome));
                const hiddenAdapted = adaptChildOutcome(hiddenOutcome, (event, fields) => writeRunCodeEvent(context, parentToolCallId, event, fields), 'builtin');
                noteChildFailure(failureByChild, hiddenOutcome, hiddenAdapted);
                context.ptcObserver?.childCallSettled(call.name, ptcChildCallStatus(hiddenAdapted, combinedSignal.aborted, hiddenOutcome, 'builtin'));
                if (mustStopProgram(hiddenAdapted))
                    stop.abort('ptc_control_fact');
                return hiddenAdapted;
            }
            // A mavis_* child runs as the mavis call it stands for, so the gate and the
            // hooks see tool `mavis`; a namespaced tool runs as itself.
            const listed = childTools.find((tool) => tool.def.name === call.name);
            const mavis = resolveMavisChildCall(childTools, call.name);
            const evidenceSource = readPtcToolEvidenceSource(options.runCode, mavis?.executor ?? listed);
            const outcome = await timing.run(call.requestId, () => executor.execute({
                parentToolCallId,
                ...parentDescription,
                toolCallId: childToolCallIds.get(call.requestId) ?? crypto.randomUUID(),
                toolName: mavis ? mavis.executor.def.name : call.name,
                args: mavis ? { command: mavis.command, args: call.args } : call.args,
                signal: call.signal,
                ...(evidenceSource ? { evidenceSource } : {}),
            }));
            truncationByChild.set(outcome.record.child_tool_call_id, classifyChildTruncation(outcome));
            const cuaTarget = resolveCuaMediaTargetKey(call.name, call.args, outcome);
            if (cuaTarget)
                cuaTargetByChild.set(outcome.record.child_tool_call_id, cuaTarget);
            if (outcome.programmatic?.uncappedOutput === true)
                uncappedChildren += 1;
            const adapted = adaptChildOutcome(outcome, (event, fields) => writeRunCodeEvent(context, parentToolCallId, event, fields), evidenceSource?.source);
            noteChildFailure(failureByChild, outcome, adapted);
            // A cancelled Turn or a stopped program makes this a cancellation, not
            // a failing tool. Not call.signal: it also fires on wall-clock, budget
            // and guest-finished stops, which stay errors as before.
            context.ptcObserver?.childCallSettled(call.name, ptcChildCallStatus(adapted, combinedSignal.aborted, outcome, evidenceSource?.source));
            // A user denial is not a stop: like a native denial it fails only this
            // child (PTC_PERMISSION_DENIED) and the program goes on to its next call.
            if (mustStopProgram(adapted))
                stop.abort('ptc_control_fact');
            return adapted;
        },
    });
    const program = {};
    pendingProgramByTurn.set(turnIdentity, program);
    // One program's view of the Session store: its writes are staged and only
    // persisted when the program itself ends.
    const store = programStoreOf(options.sessionStore, context.sessionId, context.turnId);
    try {
        const result = await executePtcQuickJs({
            code: input.code,
            inputsJson: admittedInputs.inputsJson,
            bridge,
            directOnlyToolNames: options.directOnlyToolNames,
            hiddenToolNames: options.hiddenChildTools.map((tool) => tool.def.name),
            signal: combinedSignal,
            store,
            limits: programLimits(wallClockMs, options.maxComputeMs),
            readDeadlineAtMs,
            readDeadlinePaused,
            workerFactory: options.workerFactory,
            workerUrl: options.workerUrl,
            scriptRoots: options.scriptRoots,
            logContext: {
                sessionId: context.sessionId,
                turnId: context.turnId,
                ptcLogger: context.ptcLogger,
            },
        });
        const { allowedMs, admissionWaitMs } = programWallClock({ batch, startedAtMs, wallClockMs }, executor.getBatch(parentToolCallId));
        const outer = await runCodeToolResult(result, context, failureByChild, {
            wallClockMs: allowedMs,
            writeReturnArtifact: options.writeReturnArtifact,
            cuaTargetByChild,
        });
        logRunCodeFinished(context, parentToolCallId, result, {
            verdicts: truncationByChild,
            failures: failureByChild,
            returnTruncated: outer.returnTruncated !== undefined,
            returnTruncation: outer.returnTruncated?.report,
            childOutput: ptcChildOutputFields(result, uncappedChildren, !!outer.returnTruncated?.spilled),
            wallClock,
            wallClockMs: allowedMs,
            admissionWaitMs,
            timing: timing.fields(),
            storeBytes: sessionStoreBytes(options.sessionStore, context.sessionId),
            inputsKeysCount: admittedInputs.keysCount,
            inputsBytes: admittedInputs.bytes,
        });
        reportPtcProgramFinished(context.ptcObserver, result, Date.now() - startedAtMs, {
            source: ptcRunCodeSource(input, options.scriptRoots !== undefined),
            hasInputs: admittedInputs.hasInputs,
        });
        return outer.toolResult;
    }
    finally {
        // A bounded outer result cannot release exclusivity while a child ignores abort.
        program.completion = releaseProgramAfterDrain(bridge, turnIdentity, program);
    }
}
/**
 * One hidden child's outcome, built here instead of by the Turn executor: the
 * name is in no catalog, so the executor cannot resolve it. The record is the
 * executor's shape, so the durable facts, the guest projection and the logs
 * read it like any other child call.
 */
async function runHiddenChildTool(input) {
    const result = await input.tool.impl.execute(input.context, input.call.args, input.call.signal);
    const failed = result.isError === true;
    return {
        result,
        isError: failed,
        source: 'builtin',
        record: {
            child_tool_call_id: input.childToolCallId,
            parent_tool_call_id: input.parentToolCallId,
            tool_name: input.call.name,
            status: failed ? 'failed' : 'completed',
        },
        retainedFacts: [],
        terminateAgent: false,
    };
}
/**
 * The in-memory note one settled child leaves behind: a failure code for the
 * finished log and quotable tool text for the outer failure line. The listed
 * and the hidden path record it the same way; the durable child_error fact
 * keeps just the code.
 */
function noteChildFailure(failures, outcome, adapted) {
    if (adapted.isError !== true)
        return;
    failures.set(outcome.record.child_tool_call_id, {
        tool: outcome.record.tool_name,
        code: adapted.error?.code ?? 'PTC_TOOL_FAILED',
        ...(outcome.error?.quotable === true ? { message: outcome.error.message } : {}),
    });
}
/** This program's view of the Session store; absent when the Turn has none. */
function programStoreOf(sessionStore, sessionId, turnId) {
    return sessionStore?.program(sessionId, turnId);
}
/** Bytes the Session's store file holds; 0 when the Turn has no store. */
function sessionStoreBytes(sessionStore, sessionId) {
    return sessionStore === undefined ? 0 : sessionStore.sessionBytes(sessionId);
}
/** Keys and bytes this program persisted, for the outer result's details. */
function storeResultDetail(writes) {
    if (!writes || writes.keys.length === 0)
        return {};
    return { ptc_store: { keys: [...writes.keys], bytes: writes.bytes } };
}
async function releaseProgramAfterDrain(bridge, turnIdentity, program) {
    try {
        await bridge.drain();
        if (pendingProgramByTurn.get(turnIdentity) === program)
            pendingProgramByTurn.delete(turnIdentity);
    }
    catch {
        // Failed drainage cannot prove exclusivity has ended; keep this turn blocked.
    }
}
/**
 * Builds the guest payload of one settled child. Every call resolves to the
 * same shape: `isError` is always present, failures add `error` instead of
 * rejecting the guest promise. `data` and `error.raw` come only from the
 * tool's own payload, which Agent Core already withheld if a hook or safety
 * step changed the result.
 */
function adaptChildOutcome(outcome, writeEvent, listedSource) {
    const failed = outcome.isError === true || outcome.record.status !== 'completed';
    const toolCallId = outcome.record.child_tool_call_id;
    const projected = projectChildGuestResult(outcome, failed, writeEvent);
    const guestError = failed ? childGuestError(outcome, toolCallId, writeEvent) : undefined;
    // A call refused before it ran has no result; a native tool still gets its
    // (empty) data so the SDK type holds.
    const native = (outcome.evidenceSource ?? outcome.source ?? listedSource) === 'builtin';
    return {
        result: {
            isError: failed,
            ...(projected ?? {
                status: 'failed',
                ...(native ? { data: {} } : {}),
                truncation: { truncated: 'unknown' },
            }),
            ...(guestError ? { error: guestError } : {}),
        },
        ...(guestError
            ? { isError: true, error: { code: guestError.code, message: guestError.message, toolCallId } }
            : {}),
        record: outcome.record,
        retainedFacts: outcome.retainedFacts,
        ...(outcome.taskOutputReads ? { taskOutputReads: outcome.taskOutputReads } : {}),
        ...childControlFields(outcome, projected?.refs),
    };
}
/** Host-side media and stop controls; never part of the guest payload. */
function childControlFields(outcome, refs) {
    const extracted = outcome.result === undefined ? undefined : extractChildMedia(outcome.result);
    return {
        ...(extracted ? { media: extracted.media } : {}),
        ...(extracted && Object.keys(extracted.notes).length > 0
            ? { mediaNotes: extracted.notes }
            : {}),
        ...(refs ? { refs } : {}),
        ...(outcome.terminateAgent ? { terminateAgent: true } : {}),
    };
}
function guestChildStatus(outcome, failed) {
    if (!failed)
        return 'completed';
    return outcome.record.status === 'unknown' ? 'unknown' : 'failed';
}
function projectChildGuestResult(outcome, failed, writeEvent) {
    if (outcome.result === undefined)
        return undefined;
    const dropped = (reason) => writeEvent('ptc child data dropped', {
        child_tool_call_id: outcome.record.child_tool_call_id,
        tool: outcome.record.tool_name,
        reason,
    });
    const projected = projectDesktopPtcToolResult(outcome.result, outcome.record.tool_name, outcome.evidenceSource ?? outcome.source, {
        ...(outcome.programmatic ? { programmatic: outcome.programmatic } : {}),
        status: guestChildStatus(outcome, failed),
        ...(outcome.resultRewritten ? { rewritten: true } : {}),
        ...(outcome.imageEncoding ? { imageEncoding: outcome.imageEncoding } : {}),
        // The tool's data is not a JSON object; the text output still carries the content.
        onDataRejected: dropped,
    });
    if (projected.data === undefined || isPtcJsonValue(projected.data))
        return projected;
    // The bridge refuses reserved keys (__proto__, constructor, prototype) and
    // deep nesting. A third-party payload must not end the whole program, so its
    // data is dropped and the text output still carries the content.
    dropped('not_bridge_json');
    const rest = Object.fromEntries(Object.entries(projected).filter(([key]) => key !== 'data'));
    return {
        ...rest,
        ...((outcome.evidenceSource ?? outcome.source) === 'builtin' ? { data: {} } : {}),
    };
}
function childGuestError(outcome, toolCallId, writeEvent) {
    const raw = boundedErrorRaw(outcome.programmatic?.errorRaw);
    if (raw.reason) {
        writeEvent('ptc child error raw bounded', {
            child_tool_call_id: toolCallId,
            tool: outcome.record.tool_name,
            reason: raw.reason,
        });
    }
    return {
        // Codes are host-enumerated (Agent Core errorFromFailure); a third-party
        // payload can never choose one, so scripts may branch on it safely.
        code: outcome.error?.code ?? 'PTC_TOOL_FAILED',
        message: outcome.error?.message ?? 'Tool execution failed.',
        toolCallId,
        ...(raw.value === undefined ? {} : { raw: raw.value }),
    };
}
/** Table 1: `error.raw` carries at most 16 KiB of JSON. */
const MAX_ERROR_RAW_BYTES = 16 * 1024;
/**
 * Raw third-party errors pass through unchanged when they fit; otherwise the
 * guest gets the first 16 KiB of their JSON text with `truncated: true`. The
 * host never reads the value to decide anything.
 */
function boundedErrorRaw(raw) {
    if (raw === undefined)
        return {};
    let json;
    try {
        json = JSON.stringify(raw);
    }
    catch {
        return { reason: 'unserializable' };
    }
    if (json === undefined)
        return { reason: 'unserializable' };
    if (new TextEncoder().encode(json).byteLength > MAX_ERROR_RAW_BYTES) {
        return {
            value: { truncated: true, json: truncateUtf8(json, MAX_ERROR_RAW_BYTES) },
            reason: 'too_large',
        };
    }
    const value = JSON.parse(json);
    return isPtcJsonValue(value)
        ? { value }
        : { value: { truncated: false, json }, reason: 'not_bridge_json' };
}
/**
 * Re-applies the projection's classifier with the final record status (a
 * nonzero Bash exit is already reclassified as completed there) and the same
 * host evidence source as the guest projection, so the log explains exactly
 * the truncation value the program receives (and the outer line for a cut).
 */
function classifyChildTruncation(outcome) {
    const source = outcome.evidenceSource ?? outcome.source;
    return classifyDesktopPtcTruncation({
        toolName: outcome.record.tool_name,
        ...(source ? { source } : {}),
        result: outcome.result,
        status: outcome.record.status,
        ...(outcome.programmatic ? { programmatic: outcome.programmatic } : {}),
    });
}
/**
 * Failures now resolve inside the program, so only these still stop it: a
 * plugin terminating the Agent or giving mandatory feedback, and the outer
 * call being cancelled (the child itself then reports PTC_CANCELLED or
 * PTC_ABORTED). Budgets stop it in the executor. A user rejecting an
 * approval card no longer stops it: that child fails with
 * PTC_PERMISSION_DENIED and the program continues, as a native denial does.
 */
function mustStopProgram(outcome) {
    return (outcome.terminateAgent === true ||
        outcome.error?.code === 'PTC_CANCELLED' ||
        outcome.error?.code === 'PTC_ABORTED' ||
        outcome.retainedFacts?.some((fact) => fact.kind === 'plugin_feedback' && fact.phase === 'post_tool_feedback') === true);
}
function hostStatusSummary(result, failures = new Map()) {
    const summaries = [
        ...completedBeforeFailureSummary(result, failures),
        ...result.details.child_calls.flatMap((call) => call.status === 'completed' ? [] : [incompleteChildSummary(call)]),
    ];
    const toolNames = childToolNames(result);
    for (const fact of result.details.retained_facts) {
        summaries.push(...factSummary(fact, { toolNames, failures }));
    }
    summaries.push(...returnValueSummary(result));
    return summaries;
}
/** Facts stay keyed by child id only (durable format); names come from the records. */
function childToolNames(result) {
    return new Map(result.details.child_calls.map((call) => [call.child_tool_call_id, call.tool_name]));
}
/** Completed child calls listed one by one; the rest are counted per tool. */
const MAX_LISTED_COMPLETED_CHILDREN = 30;
/** Product wording the model reads next to each completed child of a failed program. */
const COMPLETED_DO_NOT_REDO = '已完成，不要重做';
/**
 * A failed program (guest error, thrown exception, budget, wall clock,
 * cancellation) may already have run writes such as dispatches. Without this
 * list the model saw only the error and ran the whole program again, sending
 * the same dispatch twice. Tools carry no read-only marker, so every child
 * that completed without an error is listed. A child whose tool reported an
 * error is left to its own failure line.
 */
function completedBeforeFailureSummary(result, failures) {
    if (result.status === 'completed')
        return [];
    const completed = result.details.child_calls.filter((call) => call.status === 'completed' && !failures.has(call.child_tool_call_id));
    const listed = completed
        .slice(0, MAX_LISTED_COMPLETED_CHILDREN)
        .map((call) => `PTC child ${call.tool_name} (${call.child_tool_call_id}) completed before run_code failed: ${COMPLETED_DO_NOT_REDO} (do not run it again).`);
    const rest = completed.slice(MAX_LISTED_COMPLETED_CHILDREN);
    if (rest.length === 0)
        return listed;
    const counts = new Map();
    for (const call of rest)
        counts.set(call.tool_name, (counts.get(call.tool_name) ?? 0) + 1);
    const perTool = [...counts].map(([name, count]) => `${name} x${count}`).join(', ');
    return [
        ...listed,
        `PTC also completed ${rest.length} more child calls before run_code failed: ${perTool}. ${COMPLETED_DO_NOT_REDO} (do not run them again).`,
    ];
}
function factSummary(fact, context = {}) {
    const toolNames = context.toolNames ?? new Map();
    switch (fact.kind) {
        case 'truncation':
            // Only a real cut gets a line; see truncationSummary for why "unknown" gets none.
            return fact.truncated === 'true'
                ? [truncationSummary(fact, toolNames.get(fact.child_tool_call_id))]
                : [];
        case 'background_task':
            return [
                `PTC started background task ${fact.task_id}; run_code completion does not mean that task has finished.`,
            ];
        case 'bash_exit':
            return [
                `PTC Bash child ${fact.child_tool_call_id} completed with exit code ${String(fact.exit_code)}.`,
            ];
        case 'approval':
            // A denial no longer stops the program (see mustStopProgram), so the
            // line says only this call was skipped.
            return [
                `PTC child ${fact.child_tool_call_id} approval was ${fact.status}; that call did not run and the program continued.`,
            ];
        case 'outcome_unknown':
            return [
                `PTC child ${fact.child_tool_call_id} has an unknown outcome; do not replay it automatically.`,
            ];
        case 'child_error':
            return [
                fact.code === 'PTC_RESULT_DELIVERY_FAILED'
                    ? `PTC child ${fact.child_tool_call_id} result delivery failed; its completed side-effect record remains authoritative.`
                    : childFailureSummary(fact, toolNames.get(fact.child_tool_call_id), context.failures?.get(fact.child_tool_call_id)?.message),
            ];
        default:
            return supplementalFactSummary(fact, toolNames);
    }
}
/** Table 4 excerpt length of the tool's own error text in the outer failure line. */
const FAILURE_EXCERPT_CHARS = 200;
/**
 * The tool's text is JSON-quoted on one line so the model reads it as tool
 * data, not as a host conclusion. Text that a hook or safety step changed is
 * never quoted (`message` is then absent) and the line keeps only the code.
 */
function childFailureSummary(fact, toolName, message) {
    // The tool ran; only its result was over the per-call bridge limit (quickjs-executor.ts).
    if (fact.code === PTC_RESULT_TOO_LARGE)
        return `PTC child ${toolName ?? 'unknown-tool'} (${fact.child_tool_call_id}) ran, but its result exceeded a bridge size limit and was not delivered (${PTC_RESULT_TOO_LARGE}); the program continued.`;
    const child = `PTC child ${toolName ?? 'unknown-tool'} (${fact.child_tool_call_id}) failed with ${fact.code}`;
    if (message === undefined)
        return `${child}.`;
    const excerpt = Array.from(message).slice(0, FAILURE_EXCERPT_CHARS).join('');
    return `${child}; tool message: ${JSON.stringify(excerpt)}.`;
}
/** Paths are guest-built strings; keep each one short and on one line. */
const MAX_DROPPED_PATH_CHARS = 200;
function returnValueSummary(result) {
    if (result.status !== 'completed' || !result.droppedUndefinedCount)
        return [];
    const paths = (result.droppedUndefinedPaths ?? []).slice(0, 5).map((path) => Array.from(path)
        .slice(0, MAX_DROPPED_PATH_CHARS)
        .join('')
        .replace(/[\u0000-\u001f\u2028\u2029]/g, (character) => JSON.stringify(character).slice(1, -1)));
    return paths.length > 0
        ? [`PTC return value dropped undefined fields: ${paths.join(', ')} (up to 5 listed).`]
        : [];
}
function supplementalFactSummary(fact, toolNames) {
    switch (fact.kind) {
        case 'plugin_feedback':
            return fact.text
                ? []
                : [`PTC child ${fact.child_tool_call_id} returned mandatory plugin feedback.`];
        case 'terminate_agent':
            return ['PTC requested that the Agent terminate.'];
        case 'delivery_incomplete':
            return [deliveryIncompleteSummary(fact)];
        case 'media_delivery':
            return mediaDeliverySummary(fact, toolNames.get(fact.child_tool_call_id));
        case 'budget_exceeded':
            // A tool_calls fact with a count comes from refusals that let the program
            // continue; without the count it is an older run that the budget stopped.
            return [
                fact.budget === 'tool_calls' && fact.refused_calls !== undefined
                    ? `PTC refused ${fact.refused_calls} child calls after reaching the ${PTC_LIMITS.maxToolCalls}-call limit.`
                    : `PTC ${fact.budget} budget was exceeded; the program stopped before additional work could run.`,
            ];
        default:
            return assertNeverPtcFact(fact);
    }
}
function assertNeverPtcFact(value) {
    throw new Error(`Unknown PTC retained fact: ${String(value)}`);
}
function incompleteChildSummary(call) {
    return `PTC child ${call.tool_name} (${call.child_tool_call_id}) finished with ${call.status}; do not assume its side effect completed.${call.result_ref ? ` Controlled result reference: ${call.result_ref}` : ''}`;
}
/**
 * Line for a child whose output was cut (`truncated: 'true'`). `has_more`
 * alone is not a continuation parameter (it only repeats that more output
 * exists), so such facts point the model at the tool text, which carries the
 * human-readable offset.
 *
 * A child that could not be confirmed complete (`truncated: 'unknown'`) gets
 * no line. The host never cuts MCP, Plugin or other non-builtin results (the
 * Desktop output limits only apply to builtin tools), and a builtin result
 * with any cut marker is classified `'true'` before `'unknown'` is
 * considered, so dropping the line hides no cut the host can see. Most
 * unknowns were MCP calls, where the line was noise on every call. The guest
 * still receives `truncation.truncated: "unknown"` (never upgraded to
 * complete), and the durable fact and the `ptc run_code finished` unknown
 * count and reasons are unchanged. Cost: if a builtin tool ever returns a cut
 * through a path that forgot its marker, the model is no longer told; only
 * the log's unknown reasons show it.
 */
function truncationSummary(fact, toolName) {
    const child = `PTC child ${toolName ?? 'unknown-tool'} (${fact.child_tool_call_id})`;
    const continuation = fact.continuation;
    const structured = continuation !== undefined && Object.keys(continuation).some((key) => key !== 'has_more');
    return structured
        ? `${child} output was truncated. Continuation: ${JSON.stringify(continuation)}.`
        : `${child} output was truncated. No structured continuation was provided; see the tool text.`;
}
function deliveryIncompleteSummary(fact) {
    return `PTC output could not fit in the outer result; delivery is incomplete.${fact.reference ? ` Controlled reference: ${fact.reference}` : ''}`;
}
async function runCodeToolResult(result, context, failures, options) {
    const forced = result.details.retained_facts.flatMap((fact) => fact.kind === 'plugin_feedback' && fact.text ? [fact.text] : []);
    const toolNames = childToolNames(result);
    const media = projectPtcOuterMedia(result.media, resolvePtcContextMediaCapabilities(context), options.cuaTargetByChild);
    // Order: host notes, then console output, then the return value.
    const notes = [
        ...hostStatusSummary(result, failures),
        ...media.retainedFacts.flatMap((fact) => factSummary(fact, { toolNames })),
        ...media.notes,
        ...forced,
    ];
    const primary = primaryResult(result, options.wallClockMs);
    let outer = buildOuterText(notes, consoleBlock(result.console), primary);
    // Only a return value that is actually cut is saved, then the note names the artifact.
    if (outer.returnTruncated && options.writeReturnArtifact) {
        outer = await withReturnSpill(outer, context, primary.body, options.writeReturnArtifact);
    }
    const details = {
        ...result.details,
        retained_facts: [
            ...result.details.retained_facts,
            ...media.retainedFacts,
            ...(outer.incomplete
                ? [{ kind: 'delivery_incomplete', reason: 'outer_limit' }]
                : []),
        ],
    };
    const toolResult = {
        tool_name: RUN_CODE_NAME,
        text: outer.text,
        content: [{ type: 'text', text: outer.text }, ...media.content],
        details: {
            ptc: {
                ...details,
                ...(outer.forcedContent ? { host_forced_content: outer.forcedContent } : {}),
            },
            // Keys and encoded bytes this program persisted; never the values.
            ...storeResultDetail(result.storeWrites),
            ...(result.details.retained_facts.some((fact) => fact.kind === 'terminate_agent')
                ? { [TURN_TERMINATING_TOOL_RESULT_DETAIL]: true }
                : {}),
        },
        // A shortened return value is not an error: the program completed and the
        // note says how much is shown. Only an undeliverable host prefix is.
        ...(result.status === 'completed' && !result.incomplete && !outer.incomplete
            ? {}
            : { isError: true }),
    };
    return {
        toolResult,
        ...(outer.returnTruncated ? { returnTruncated: outer.returnTruncated } : {}),
    };
}
const NO_RETURN_VALUE = 'No return value.';
function primaryResult(result, wallClockMs) {
    if (result.status !== 'completed')
        return {
            body: `<ptc_error code="${result.error.code}">${failureMessage(result.error, wallClockMs)}</ptc_error>`,
            truncatable: false,
        };
    const body = result.valueJson ?? NO_RETURN_VALUE;
    const truncatable = result.valueJson !== undefined;
    return result.incomplete
        ? {
            header: '<ptc_error code="PTC_INCOMPLETE">run_code returned before every child call settled. Do not assume incomplete child operations succeeded.</ptc_error>',
            body,
            truncatable,
        }
        : { body, truncatable };
}
/**
 * A program stopped by its wall clock is usually a long command, which the
 * model can fix by raising timeout_ms or going to the background; say how,
 * and how long this program actually had (less than timeout_ms when an earlier
 * run_code in the same response already used part of the shared deadline,
 * more when a Bash child's timeout extended it). Time a child spent waiting
 * for admission or approval is not part of it.
 */
function failureMessage(error, wallClockMs) {
    if (error.code !== 'wall_clock_exceeded')
        return error.message;
    return `${error.message} This program had ${Math.round(wallClockMs)} ms. ${WALL_CLOCK_HINT}`;
}
/** The model asked for something other than what runs; say what was used. */
function noteAdjustedWallClock(context, parentToolCallId, wallClock) {
    if (wallClock.source !== 'capped' && wallClock.source !== 'invalid')
        return;
    writeRunCodeEvent(context, parentToolCallId, 'ptc run_code timeout_ms adjusted', {
        timeout_ms: wallClock.ms,
        timeout_ms_source: wallClock.source,
    });
}
/**
 * Whether the call carries a non-empty top-level `inputs` object. The refusals
 * that happen before `admitRunCodeInputs` never serialize anything, so they
 * only need this shape check to keep the Turn summary and the metric counting
 * an adoption attempt the host refused.
 */
function hasNonEmptyInputs(value) {
    return (value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.keys(value).length > 0);
}
/**
 * Validates and serializes the call's top-level `inputs`. A refusal is already
 * logged and returned as the outer `run_code` result, so the caller only has to
 * hand it back; `hasInputs` counts a non-empty payload even then, so the Turn
 * summary and the metric see an adoption attempt the host refused.
 */
function admitRunCodeInputs(context, input, wallClock) {
    const hasInputs = hasNonEmptyInputs(input.inputs);
    try {
        return { ...serializePtcInputs(input.inputs, PTC_LIMITS.maxBridgeMessageBytes), hasInputs };
    }
    catch (error) {
        if (!(error instanceof PtcInputsSerializationError))
            throw error;
        const failure = rejectRunCode(context, input, wallClock, error);
        return { failure, keysCount: 0, bytes: 0, hasInputs };
    }
}
function rejectRunCode(context, input, wallClock, refusal) {
    logRunCodeRejected(context, context.toolCallId, {
        code: refusal.code,
        wallClock,
        hasInputs: hasNonEmptyInputs(input.inputs),
    });
    return failedRunCode(refusal.code, refusal.message);
}
function failedRunCode(code, message) {
    const text = `<ptc_error code="${code}">${message}</ptc_error>`;
    return {
        tool_name: RUN_CODE_NAME,
        text,
        content: [{ type: 'text', text }],
        details: { ptc: { version: 1, child_calls: [], retained_facts: [] } },
        isError: true,
    };
}
function anyAbortSignal(first, second) {
    return first ? AbortSignal.any([first, second]) : second;
}
//# sourceMappingURL=run-code-tool.js.map