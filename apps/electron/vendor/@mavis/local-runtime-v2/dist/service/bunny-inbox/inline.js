/**
 * Registers the Worker's side of {@link BunnyInboxHand} for `types`, each with how the source takes
 * up an event the previous process left open. Before `ready()` says the inbox takes events up, or
 * when the write is refused, the writer delivers directly; once an event is written, only the
 * Worker delivers it, so one write is never delivered twice by this process. An inbox that closes
 * first ends the event bypassed, and the writer delivers it; one that closes while the Worker
 * delivers it lets that delivery end the event and answer the writer.
 */
export function createBunnyInboxHand(inbox, types, ready) {
    const runs = new Map();
    for (const [type, leftover] of Object.entries(types))
        inbox.register(type, {
            process: async (events) => {
                const outcomes = [];
                for (const event of events)
                    outcomes.push(await takeUp(runs, event, leftover));
                return outcomes;
            },
        });
    return {
        async hand(input, deliver, outcome, refused) {
            if (!ready())
                return deliver();
            let answered;
            const attempt = async () => {
                try {
                    const value = await deliver();
                    answered = { value };
                    return outcome(value);
                }
                catch (error) {
                    answered = { error };
                    // A refusal is the delivery's answer; anything else gives the event up (spec 3.6).
                    return refused?.(error) === true
                        ? { kind: 'skipped', reason: 'refused' }
                        : { kind: 'failed', error };
                }
            };
            // Every claim takes up the one delivery: a claim made after an earlier one lapsed waits for
            // it, or gets its answer once it ended, so the delivery never runs twice (spec 3.6).
            let running;
            runs.set(input.dedupeKey, () => {
                running ??= attempt();
                return running;
            });
            try {
                await inbox.appendAndWait(input);
            }
            catch {
                // Not written, or the inbox closed: the Worker's delivery, if one ran, answered first.
            }
            finally {
                runs.delete(input.dedupeKey);
            }
            // The inbox stopped waiting for a delivery that still runs: its answer is the writer's.
            if (!answered && running)
                await running;
            // Never handed to the Worker (not written, or bypassed at close): the writer delivers, once.
            if (!answered)
                return deliver();
            if ('error' in answered)
                throw answered.error;
            return answered.value;
        },
    };
}
async function takeUp(runs, event, leftover) {
    const run = runs.get(event.dedupeKey);
    if (run)
        return run();
    if (!leftover)
        return { kind: 'skipped', reason: 'writer-gone' };
    try {
        return await leftover(event);
    }
    catch (error) {
        return { kind: 'failed', error };
    }
}
//# sourceMappingURL=inline.js.map