import { COMMAND_ARGS_MAX, COMMAND_ARGUMENT_HINT_MAX, COMMAND_DEADLINE_MS, COMMAND_DESCRIPTION_MAX, COMMAND_NAME_PATTERN, COMMAND_TEXT_MAX, commandNameKey, isReservedCommandName, skillCommandKeys, } from '@mavis/shared/plugin-extension';
import { isPlainObject, } from '../contracts.js';
import { ExtensionServiceError } from '../errors.js';
import { COMMAND_REGISTRATION } from './quota.js';
/**
 * How long `session.start` may wait for the user's skills.
 * @internal Exported only for focused tests, which also pin the bound stated in the author docs.
 */
export const USER_SKILLS_TIMEOUT_MS = 3_000;
/**
 * `ctx.command` and the plugin commands the user runs. Commands are per session; the first plugin
 * to register a name keeps it, and a record leaves with the activation that registered it
 * (withdraw, disable, uninstall, a new revision, the session's deletion), so the renderer's
 * `command.snapshot` never lists a name the live code no longer registers. Kept in memory: the
 * plugins register again in `session.start`.
 */
export class ExtensionCommandService {
    deps;
    /**
     * `sessionId → commandNameKey(name) → record`, in the order the names were first registered. The
     * key is the command; the record keeps the spelling, which is only shown.
     */
    sessions = new Map();
    /** The activations that may register, until they are disposed. */
    activations = new Map();
    /** Sessions whose registration changed and have not published their snapshot yet. */
    pending = new Set();
    flushing = false;
    constructor(deps) {
        this.deps = deps;
    }
    /**
     * An activation starts serving its session: what it may not register is computed here, once, so
     * `register` does no IO. The session's skills are in place at once; the returned promise resolves
     * when the user's own skills are too, or when reading them took too long, and `session.start`
     * waits for it. It never rejects: names that cannot be read are diagnosed and refuse nothing. A
     * skill that appears later takes no command back.
     */
    async startActivation(input) {
        const skills = new Set();
        this.activations.set(input.activationId, {
            declares: input.declares,
            skills,
            registerCalls: 0,
        });
        const reserve = (names) => {
            for (const key of names.flatMap(skillCommandKeys))
                skills.add(key);
        };
        try {
            reserve(this.deps.skillsOf(input.sessionId));
        }
        catch (error) {
            this.reportUnreadSkills(input, "the session's skill names", error);
        }
        try {
            reserve(await this.readUserSkills(input.sessionId));
        }
        catch (error) {
            this.reportUnreadSkills(input, "the user's skill names", error);
        }
    }
    /** Synchronous: every check sees the registry this call writes, whoever else is registering. */
    register(callId, spec) {
        return this.deps.boundary.runSync({ callId, domain: 'command', method: 'register' }, ({ origin: { sessionId, pluginId, activationId } }) => {
            const parsed = readSpec(spec);
            const key = commandNameKey(parsed.name);
            const activation = this.activations.get(activationId);
            if (!activation?.declares(key)) {
                throw new ExtensionServiceError('ARGUMENT_INVALID', `command name "${parsed.name}" was not declared with a literal in \`ctx.command.register\``);
            }
            const commands = this.sessions.get(sessionId) ?? new Map();
            const held = commands.get(key);
            if (held?.activationId === activationId && sameSpec(held.spec, parsed)) {
                return { command: parsed.name };
            }
            assertAvailable({ pluginId, name: parsed.name, key, held, skills: activation.skills });
            if (held === undefined && commands.size >= COMMAND_REGISTRATION.perSession) {
                throw new ExtensionServiceError('COMMAND_LIMIT_REACHED', `${pluginId}: command.register: "/${parsed.name}" refused: the session already holds ${COMMAND_REGISTRATION.perSession} plugin commands`);
            }
            // Last: only a call that changes the session spends, so a refused one is free.
            spendRegisterCall(activation, pluginId, parsed.name);
            commands.set(key, { activationId, pluginId, spec: parsed });
            this.sessions.set(sessionId, commands);
            this.publish(sessionId);
            return { command: parsed.name };
        });
    }
    async list(callId) {
        return this.deps.boundary.run({ callId, domain: 'command', method: 'list' }, async (invocation) => this.snapshot(invocation.origin.sessionId));
    }
    /**
     * Hands the command to its plugin's `command.run` hooks and resolves the first one's `text`, for
     * the caller to show: the outcome is only what this resolves or rejects with, never a frame. A run
     * is a gesture on the plugin's press queue: it waits neither for the conversation's turn nor for
     * the plugin's observe hooks. When no hook answered it rejects with `COMMAND_UNHANDLED`, or
     * `COMMAND_FAILED` when the hook failed — the renderer words the miss for the user and the author's guidance stays in the diagnostic — and
     * when the plugin could not take the run now, with a code the renderer words: a full queue is
     * `COMMAND_BUSY`, as it is `GESTURE_QUEUE_FULL` for a press.
     *
     * Past `COMMAND_DEADLINE_MS` a queued run is dropped and a running one's answer ignored: the hook
     * may already have run, so it rejects with `COMMAND_TIMEOUT`, which the renderer does not retry.
     * `args` is trimmed; what is then over `COMMAND_ARGS_MAX` is refused here, whoever runs the
     * command.
     */
    async run(sessionId, name, typedArgs) {
        const args = typedArgs.trim();
        if (args.length > COMMAND_ARGS_MAX) {
            throw new ExtensionServiceError('COMMAND_ARGS_TOO_LONG', `/${name} takes at most ${COMMAND_ARGS_MAX} characters of arguments`);
        }
        const record = this.sessions.get(sessionId)?.get(commandNameKey(name));
        if (!record) {
            throw new ExtensionServiceError('COMMAND_UNKNOWN', `no plugin registered /${name} in this session`);
        }
        // The plugin reads the spelling it registered, whatever the user typed.
        const registered = record.spec.name;
        const at = { sessionId, pluginId: record.pluginId, name: registered };
        const result = await this.answerWithinDeadline({
            sessionId,
            event: 'command.run',
            match: { command: registered },
            payload: { sessionId, command: registered, args },
            pluginId: record.pluginId,
        });
        if (result === 'timeout') {
            this.deps.diagnose({
                code: 'COMMAND_TIMEOUT',
                message: `/${registered} got no answer within ${COMMAND_DEADLINE_MS / 1000} s; the plugin's earlier presses or commands were slow or the hook was, and the hook may have run anyway`,
                pluginId: at.pluginId,
                sessionId,
            });
            throw new ExtensionServiceError('COMMAND_TIMEOUT', `/${registered} got no answer within ${COMMAND_DEADLINE_MS / 1000} s`);
        }
        if (!result.answered) {
            return this.reportMiss(at, result.reason);
        }
        return this.readAnswer(at, result.value);
    }
    /** The plugin that holds `/name` in the session. */
    ownerOf(sessionId, name) {
        return this.sessions.get(sessionId)?.get(commandNameKey(name))?.pluginId;
    }
    snapshot(sessionId) {
        return [...(this.sessions.get(sessionId)?.values() ?? [])].map(({ pluginId, spec }) => {
            const displayName = this.deps.displayNameOf(pluginId);
            return { pluginId, ...(displayName === undefined ? {} : { displayName }), ...spec };
        });
    }
    /** The activation left its session: its commands go, renderers are told. */
    disposeActivation(activationId) {
        this.activations.delete(activationId);
        for (const [sessionId, commands] of this.sessions) {
            let removed = false;
            for (const [name, record] of commands) {
                if (record.activationId !== activationId)
                    continue;
                commands.delete(name);
                removed = true;
            }
            if (commands.size === 0)
                this.sessions.delete(sessionId);
            if (removed)
                this.publish(sessionId);
        }
    }
    /** The session is gone with its commands; its activations are disposed right after. */
    deleteSession(sessionId) {
        this.sessions.delete(sessionId);
        this.pending.delete(sessionId);
    }
    async answerWithinDeadline(request) {
        const deadline = new AbortController();
        const answer = this.deps.host.runHook({ ...request, signal: deadline.signal });
        return withinDeadline(answer, COMMAND_DEADLINE_MS, () => {
            deadline.abort();
            return 'timeout';
        });
    }
    /**
     * No hook answered. None at all (`COMMAND_UNHANDLED`): the author is told how to add one, and the
     * renderer words the code as one neutral sentence. One that failed (`COMMAND_FAILED`): the author
     * is sent to the hook's own diagnostic. A paused, busy or departing plugin refuses the run with
     * its own code, and the author gets the real reason.
     */
    reportMiss(at, reason) {
        const { sessionId, pluginId, name } = at;
        const where = { pluginId, sessionId };
        switch (reason) {
            case 'none': {
                const plugin = this.deps.displayNameOf(pluginId) ?? pluginId;
                this.deps.diagnose({
                    code: 'COMMAND_UNHANDLED',
                    message: `${plugin} registered /${name} but no command.run hook answered it: add on("command.run", { command: "${name}" }, (ctx, e) => ({ text: … })) to the plugin.`,
                    ...where,
                });
                throw new ExtensionServiceError('COMMAND_UNHANDLED', `/${name} was not answered`);
            }
            case 'failed':
                this.deps.diagnose({
                    code: 'COMMAND_FAILED',
                    message: `the command.run hook of /${name} threw, ran past its budget or lost its worker; its own diagnostic has the error`,
                    ...where,
                });
                throw new ExtensionServiceError('COMMAND_FAILED', `/${name} failed`);
            case 'paused':
                this.deps.diagnose({
                    code: 'COMMAND_PAUSED',
                    message: `/${name} ran while its command.run hook is paused by the circuit breaker`,
                    ...where,
                });
                throw new ExtensionServiceError('COMMAND_PAUSED', `/${name} is paused`);
            case 'dropped':
                // The host diagnosed `GESTURE_QUEUE_FULL` when the press queue had no room.
                throw new ExtensionServiceError('COMMAND_BUSY', `/${name} was dropped by a full queue`);
            case 'retired':
                this.deps.diagnose({
                    code: 'COMMAND_RETIRED',
                    message: `/${name} ran while the plugin was leaving the session or being replaced`,
                    ...where,
                });
                throw new ExtensionServiceError('COMMAND_RETIRED', `/${name} left with its plugin`);
            default: {
                // A new miss does not compile until it has a case: no run without an answer succeeds.
                const unknown = reason;
                throw new Error(`/${name} missed for an unknown reason: ${String(unknown)}`);
            }
        }
    }
    /** The answer's text; a truncated text and an answer of the wrong shape are diagnosed. */
    readAnswer(at, value) {
        const { sessionId, pluginId, name } = at;
        const answer = answerOf(value);
        if (answer.invalid) {
            // The hook ran and its effects stand: for the user this is a hook that answered nothing, so
            // nothing is shown and the run succeeds; only the author hears of it.
            this.deps.diagnose({
                code: 'COMMAND_ANSWER_INVALID',
                message: `the command.run answer to /${name} is neither { text } nor nothing (an object with keys other than text, or a non-string text); nothing was shown`,
                pluginId,
                sessionId,
            });
            return {};
        }
        if (answer.truncated) {
            this.deps.diagnose({
                code: 'COMMAND_TEXT_TRUNCATED',
                message: `the command.run answer to /${name} is longer than ${COMMAND_TEXT_MAX} characters; the user sees the first ${COMMAND_TEXT_MAX}`,
                pluginId,
                sessionId,
            });
        }
        return answer.text ? { text: answer.text } : {};
    }
    /** Bounded: a read that hangs must not hold up `session.start` and the observe hooks behind it. */
    async readUserSkills(sessionId) {
        const { userSkillNames } = this.deps;
        if (!userSkillNames)
            return [];
        return withinDeadline(userSkillNames(sessionId), USER_SKILLS_TIMEOUT_MS, () => {
            throw new Error(`not read within ${USER_SKILLS_TIMEOUT_MS / 1000} s`);
        });
    }
    reportUnreadSkills(at, what, error) {
        this.deps.diagnose({
            code: 'EXTENSION_OBSERVE_FAILED',
            message: `${what} could not be read, so a command may take one: ${error instanceof Error ? error.message : String(error)}`,
            pluginId: at.pluginId,
            sessionId: at.sessionId,
        });
    }
    /**
     * One `command.snapshot` per tick however many registrations changed the session in it: a plugin
     * that registers its commands in a row costs the renderer one frame, not one per command.
     */
    publish(sessionId) {
        this.pending.add(sessionId);
        if (this.flushing)
            return;
        this.flushing = true;
        const flush = () => {
            this.flushing = false;
            const sessions = [...this.pending];
            this.pending.clear();
            for (const pending of sessions) {
                this.deps.emit({
                    type: 'command.snapshot',
                    sessionId: pending,
                    commands: this.snapshot(pending),
                });
            }
        };
        (this.deps.scheduleFlush ?? scheduleTick)(flush);
    }
}
/** `work`, unless `ms` pass first: then what `late` returns, or its throw. The timer never outlives it. */
async function withinDeadline(work, ms, late) {
    let timer;
    const deadline = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
            try {
                resolve(late());
            }
            catch (error) {
                reject(error);
            }
        }, ms);
    });
    try {
        return await Promise.race([work, deadline]);
    }
    finally {
        clearTimeout(timer);
    }
}
/** The default coalescing window: the end of this tick. */
function scheduleTick(flush) {
    setTimeout(flush, 0);
}
function spendRegisterCall(activation, pluginId, name) {
    if (activation.registerCalls >= COMMAND_REGISTRATION.registerCallsPerActivation) {
        throw new ExtensionServiceError('COMMAND_LIMIT_REACHED', `${pluginId}: command.register: "/${name}" refused: at most ${COMMAND_REGISTRATION.registerCallsPerActivation} calls that change a command per activation`);
    }
    activation.registerCalls += 1;
}
/** Built-in names and skill names are reserved; a name another plugin holds is taken. */
function assertAvailable(input) {
    const { pluginId, name, key, held } = input;
    // The refusal reaches the plugin: it does not say which of the user's skills holds the name.
    const reserved = (holder) => new ExtensionServiceError('COMMAND_NAME_RESERVED', `"/${name}" is reserved: ${holder} answers to it`);
    if (isReservedCommandName(name))
        throw reserved('a built-in command');
    if (input.skills.has(key))
        throw reserved('a skill in this conversation');
    if (held !== undefined && held.pluginId !== pluginId) {
        throw new ExtensionServiceError('COMMAND_NAME_TAKEN', `${pluginId}: command.register: "/${name}" refused: the plugin ${held.pluginId} registered it already`);
    }
}
function readSpec(spec) {
    const { name, description, argumentHint } = (isPlainObject(spec) ? spec : {});
    if (typeof name !== 'string' ||
        !COMMAND_NAME_PATTERN.test(name) ||
        !isText(description, COMMAND_DESCRIPTION_MAX) ||
        (argumentHint !== undefined && !isText(argumentHint, COMMAND_ARGUMENT_HINT_MAX))) {
        throw new ExtensionServiceError('ARGUMENT_INVALID', `command.register takes { name, description, argumentHint? }: a name matching ${COMMAND_NAME_PATTERN.source}, a description of 1-${COMMAND_DESCRIPTION_MAX} characters and a hint of 1-${COMMAND_ARGUMENT_HINT_MAX}`);
    }
    return { name, description, ...(argumentHint === undefined ? {} : { argumentHint }) };
}
function isText(value, max) {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}
/** Whether the palette would show the same; a new spelling of the same command is a change. */
function sameSpec(left, right) {
    return (left.name === right.name &&
        left.description === right.description &&
        left.argumentHint === right.argumentHint);
}
/** The realm judged the answer's shape (`CommandAnswer`); this only reads the verdict. */
function answerOf(value) {
    if (value === undefined)
        return { truncated: false, invalid: false };
    if ('invalid' in value)
        return { truncated: false, invalid: true };
    return { text: value.text, truncated: value.truncated === true, invalid: false };
}
//# sourceMappingURL=command.service.js.map