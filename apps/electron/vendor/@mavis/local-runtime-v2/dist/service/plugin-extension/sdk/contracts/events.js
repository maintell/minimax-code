/**
 * Author-facing event model: `register(on)`, site hooks and observe events (one.md §4). Sites
 * are an open registry; adding one means adding a member here and a row to the site table.
 */
import { commandNameKey } from '@mavis/shared/plugin-extension';
const toolFields = Object.freeze([
    { name: 'tool', required: false },
    { name: 'server', required: false },
]);
const OBSERVE_EVENT_TABLE = Object.freeze([
    { event: 'session.start', matcherFields: [] },
    { event: 'turn.start', matcherFields: [] },
    { event: 'turn.complete', matcherFields: [] },
    { event: 'tool.call', matcherFields: toolFields },
    { event: 'tool.result', matcherFields: toolFields },
    { event: 'session.measure', matcherFields: [] },
    { event: 'ui.close', matcherFields: [{ name: 'id', required: false }] },
    { event: 'command.run', matcherFields: [{ name: 'command', required: true }] },
    { event: 'ui.message', matcherFields: [{ name: 'element', required: false }] },
    { event: 'ui.fault', matcherFields: [{ name: 'element', required: false }] },
]);
export const OBSERVE_EVENT_NAMES = Object.freeze(OBSERVE_EVENT_TABLE.map((spec) => spec.event));
export function isObserveEventName(name) {
    return OBSERVE_EVENT_NAMES.includes(name);
}
export function observeEventSpec(name) {
    const spec = OBSERVE_EVENT_TABLE.find((candidate) => candidate.event === name);
    if (!spec)
        throw new Error(`Observe event "${name}" is missing from the observe event table`);
    return spec;
}
/** The fields a matcher is compared by: a command name is its key, any other value is itself. */
export function matcherIdentity(event, matcher) {
    if (event !== 'command.run' || matcher?.command === undefined)
        return matcher;
    return { ...matcher, command: commandNameKey(matcher.command) };
}
export function matchesObserveHook(hook, event, match) {
    if (hook.slot !== event)
        return false;
    const wanted = matcherIdentity(event, hook.matcher) ?? {};
    const actual = matcherIdentity(event, match) ?? {};
    return observeEventSpec(event).matcherFields.every(({ name }) => wanted[name] === undefined || wanted[name] === actual[name]);
}
//# sourceMappingURL=events.js.map