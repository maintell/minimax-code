import { BunnyOutboxDeliveryError } from './contracts.js';
/** Tries of one write before it is given up and the caller goes on without the record (6.9). */
const WRITE_ATTEMPTS = 3;
/** Records an outlet reads per store read. */
const PAGE = 100;
/**
 * The outbox and dispatch's asynchronous side (spec 6.3). Writes never throw: a write the store
 * refuses is tried again in place, then given up, logged and counted, and the caller hands its
 * output on as it did before. Asynchronous outlets are woken by a new record and by startup,
 * never by a period; each reads on from its cursor, moving the cursor past a record before
 * handing it over, so a failure or a process that stops in between never sends it twice. A record
 * is handed over without waiting for the ones before it to go out, as each Turn's IM reply went
 * out on its own: one slow send holds no other back. Close hands over what was written before it
 * and does not wait for the sends, as shutdown did not wait for replies in flight.
 */
export class BunnyOutboxService {
    options;
    repo;
    outlets = [];
    /** Outlets whose cursor this process kept or found: an outlet new to the store starts once. */
    cursorsStarted = new Set();
    /** Where an outlet new to the store starts: before the first record this process wrote. */
    startAt = new Map();
    running;
    /** Records handed over whose outlet did not settle yet, each under a key of its own. */
    sending = new Map();
    again = false;
    started = false;
    closed = false;
    constructor(options) {
        this.options = options;
        this.repo = options.repository;
    }
    append(input) {
        const written = this.attempt('append', input.kind, () => {
            this.options.fault?.beforeWrite('append', input.kind);
            return this.repo.insert(input, this.options.nowMs());
        });
        if (!written.ok)
            return { status: 'failed', error: written.error };
        const record = written.value;
        if (!record)
            return { status: 'duplicate' };
        this.report((telemetry) => telemetry.recorded(record));
        this.startCursors(record.seq - 1);
        this.notify();
        return { status: 'written', record };
    }
    update(dedupeKey, payload) {
        const changed = this.attempt('update', undefined, () => {
            const before = this.repo.byDedupeKey(dedupeKey);
            if (!before)
                return undefined;
            this.options.fault?.beforeWrite('update', before.kind);
            return this.repo.update(before.seq, payload, this.options.nowMs());
        });
        if (!changed.ok)
            return { status: 'failed', error: changed.error };
        return changed.value ? { status: 'updated', record: changed.value } : { status: 'unchanged' };
    }
    find(dedupeKey) {
        return this.repo.byDedupeKey(dedupeKey);
    }
    addOutlet(outlet) {
        this.outlets.push(outlet);
        this.notify();
    }
    position(outlet) {
        return this.repo.position(outlet);
    }
    async start() {
        if (this.closed || this.started)
            return;
        this.started = true;
        this.notify();
        // The outlets read on and hand their records over; startup never waits for a send (6.3).
        while (this.running)
            await this.running;
    }
    async idle() {
        while (this.running || this.sending.size) {
            await Promise.all([this.running, ...this.sending.values()]);
        }
    }
    async close() {
        const wasClosed = this.closed;
        this.closed = true;
        // A record written before close still goes out in this process: one more pass reads it.
        if (this.started && !wasClosed) {
            this.again = true;
            this.kick();
        }
        while (this.running)
            await this.running;
    }
    /**
     * An outlet that never had a cursor reads only what is written after it was registered: the
     * records before it were the output of Turns it never took, so they are not sent again (6.3).
     * Its cursor is kept the first time this process writes a record or the outlet reads, never at
     * registration, which happens while the store may not be open yet. It starts before the first
     * record this process wrote, however late the store takes the cursor. One that kept a cursor
     * reads on from it.
     */
    startCursors(throughSeq) {
        for (const outlet of this.outlets) {
            if (this.cursorsStarted.has(outlet.name))
                continue;
            if (!this.startAt.has(outlet.name))
                this.startAt.set(outlet.name, throughSeq);
            try {
                this.startCursor(outlet.name);
            }
            catch (error) {
                // The outlet's first read keeps it instead.
                this.options.logger.warn({ outlet: outlet.name, error: errorText(error) }, 'Bunny outbox outlet cursor could not be started');
                this.report((telemetry) => telemetry.failure(error, { op: 'read', outlet: outlet.name }));
            }
        }
    }
    /** Keeps an outlet's starting cursor once in this process; throws when the store does. */
    startCursor(outlet) {
        if (this.cursorsStarted.has(outlet))
            return;
        this.repo.startCursor(outlet, this.options.nowMs(), this.startAt.get(outlet));
        this.cursorsStarted.add(outlet);
        this.startAt.delete(outlet);
    }
    /** Runs a write up to {@link WRITE_ATTEMPTS} times; the last failure is logged and counted. */
    attempt(op, kind, run) {
        if (this.closed)
            return { ok: false, error: new Error('Bunny outbox is closed') };
        let last;
        for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt += 1) {
            try {
                return { ok: true, value: run() };
            }
            catch (error) {
                last = error;
            }
        }
        this.options.logger.warn({ op, kind, attempts: WRITE_ATTEMPTS, error: errorText(last) }, 'Bunny outbox write failed; the output goes on without its record');
        this.report((telemetry) => telemetry.failure(last, { op, ...(kind === undefined ? {} : { kind }) }));
        return { ok: false, error: last };
    }
    /** A new record or a new outlet: every outlet reads on, one pass at a time. After close, none. */
    notify() {
        if (!this.started || this.closed)
            return;
        this.again = true;
        this.kick();
    }
    /** Starts a pass unless one runs. */
    kick() {
        if (this.running)
            return;
        this.running = this.loop();
    }
    /**
     * Reads every outlet on until no wake came in; the records it read are handed over, not awaited. Its first await comes before the `finally`, so
     * `running` is cleared only after it was assigned; a wake that came in meanwhile starts the
     * next pass.
     */
    async loop() {
        try {
            await Promise.resolve();
            while (this.again) {
                this.again = false;
                for (const outlet of [...this.outlets])
                    this.drainSafely(outlet);
            }
        }
        finally {
            this.running = undefined;
            if (this.again)
                this.kick();
        }
    }
    drainSafely(outlet) {
        try {
            this.drain(outlet);
        }
        catch (error) {
            // The store failed under the outlet: the next record or start reads on.
            this.options.logger.warn({ outlet: outlet.name, error: errorText(error) }, 'Bunny outbox outlet could not read on');
            this.report((telemetry) => telemetry.failure(error, { op: 'read', outlet: outlet.name }));
        }
    }
    /** One outlet reads on from its cursor until it caught up. */
    drain(outlet) {
        this.startCursor(outlet.name);
        for (;;) {
            const page = this.repo.after(this.repo.position(outlet.name), PAGE);
            if (!page.length)
                return;
            for (const record of page) {
                // The cursor is kept before the record goes out: never sent twice, at worst not at all.
                this.repo.advance(outlet.name, record.seq, this.options.nowMs());
                this.send(outlet, record);
            }
        }
    }
    /** Hands a record over without waiting for it; {@link idle} waits for it. */
    send(outlet, record) {
        const key = {};
        this.sending.set(key, this.sent(key, outlet, record));
    }
    /** Its first await comes before the `finally`, so the key is dropped only after it was set. */
    async sent(key, outlet, record) {
        try {
            await this.hand(outlet, record);
        }
        finally {
            this.sending.delete(key);
        }
    }
    async hand(outlet, record) {
        try {
            this.options.fault?.beforeHand(record.kind);
            await outlet.deliver(record);
        }
        catch (error) {
            const failed = new BunnyOutboxDeliveryError(outlet.name, record, error);
            this.options.logger.warn({ outlet: outlet.name, seq: record.seq, kind: record.kind, error: failed.message }, 'Bunny outbox outlet failed a record; it is not sent again');
            this.report((telemetry) => telemetry.failure(failed, { op: 'outlet', outlet: outlet.name, kind: record.kind }));
        }
    }
    report(run) {
        const telemetry = this.options.telemetry;
        if (!telemetry)
            return;
        try {
            run(telemetry);
        }
        catch {
            // Telemetry never changes what the outbox does.
        }
    }
}
function errorText(error) {
    return error instanceof Error ? error.message : String(error);
}
//# sourceMappingURL=outbox.service.js.map