/**
 * Migration copy (MR1) of v1 `channels/adapters/telegram/telegram-poller.ts`.
 */
/**
 * Telegram Bot API long-poll loop.
 *
 * Bot API `getUpdates` is the only inbound mechanism that works for a
 * desktop client without exposing a public webhook URL (the dual mechanism,
 * `setWebhook`, requires HTTPS reachable from telegram.org). We long-poll
 * with `timeout=25` so each call holds the connection up to 25s server-side
 * before responding, then immediately re-issue with the new offset. Until
 * the first successful round of a start the poller short-polls
 * (`timeout=0`) so the token is confirmed at once (`firstSuccessPending`).
 *
 * Design mirrors the historical iLink monitor in
 * `apps/electron/main/modules/imGateway/wechat-sdk/ilink-monitor.ts` ported
 * to the Telegram Bot API surface:
 *   - EventEmitter so the adapter wires `on('message', ...)` symmetrically
 *     with WeChat (`WeChatMonitorHandle`).
 *   - start() / stop() / isRunning() lifecycle; start() is idempotent.
 *   - AbortController for graceful shutdown; in-flight fetch is aborted.
 *   - Persistent `offset` cursor (the next update_id we have NOT yet seen).
 *
 * Error handling:
 *   - 401 (token invalid)  → emit('error', TELEGRAM_TOKEN_INVALID) + stop()
 *   - 409 (conflict)       → classify by Bot API `description`, then back off
 *                            and RETRY (never fatal — a 409 is transient):
 *                              · "...webhook is active / is currently set" →
 *                                best-effort `deleteWebhook`, then retry
 *                                (TELEGRAM_WEBHOOK_CONFLICT)
 *                              · "terminated by other getUpdates request" →
 *                                another consumer / a stale long-poll from a
 *                                previous instance is still held server-side;
 *                                back off and retry once it clears
 *                                (TELEGRAM_POLL_CONFLICT)
 *                            Permanently stopping on a single transient 409
 *                            silently kills inbound after any network flap or
 *                            brief restart overlap, so we keep the loop alive.
 *   - 429 (rate limit)     → respect `retry_after`, then continue
 *   - network / 5xx        → exponential backoff (2s, 4s, 8s, capped 30s),
 *                            up to MAX_CONSECUTIVE_FAILURES before
 *                            emit('error') + back to retry
 *
 * No platform adapter imports — keeps the poller usable from any module
 * without dragging the LocalTelegramChannelAdapter into the import graph.
 */
import { detach, settleOr } from '../../settle.js';
import { EventEmitter } from 'node:events';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
import { isNetworkTimeoutError } from '../../ingress/channel-transport-status.js';
const LONG_POLL_TIMEOUT_SECONDS = 25;
const MAX_CONSECUTIVE_FAILURES = 5;
const BACKOFF_MIN_MS = 2_000;
const BACKOFF_MAX_MS = 30_000;
const RATE_LIMIT_FALLBACK_MS = 5_000;
const TELEGRAM_API_HOST = 'https://api.telegram.org';
class TelegramPollerError extends Error {
    kind;
    retryable;
    constructor(kind, message, retryable) {
        super(message);
        this.name = 'TelegramPollerError';
        this.kind = kind;
        this.retryable = retryable;
    }
}
export class TelegramPoller extends EventEmitter {
    options;
    offset;
    running = false;
    abortController = new AbortController();
    consecutiveFailures = 0;
    /**
     * True from `start()` until the first successful round. Those rounds use
     * `timeout=0` — Bot API short polling answers at once — so a valid token
     * is confirmed within about a second instead of after a 25 s long-poll
     * hold, also when the first attempts failed and the network came back.
     */
    firstSuccessPending = true;
    constructor(options) {
        super();
        this.options = {
            botToken: options.botToken,
            initialOffset: options.initialOffset ?? 0,
            allowedUpdates: options.allowedUpdates ?? [
                'message',
                'edited_message',
                'channel_post',
                'callback_query',
            ],
            fetcher: options.fetcher ?? fetch,
            sleep: options.sleep ?? defaultSleep,
            apiHost: options.apiHost ?? TELEGRAM_API_HOST,
            dropPendingOnStart: options.dropPendingOnStart === true,
        };
        this.offset = this.options.initialOffset;
    }
    /** Current update_id offset (for persistence). */
    getOffset() {
        return this.offset;
    }
    isRunning() {
        return this.running;
    }
    /**
     * Start the long-poll loop. Idempotent. The loop runs detached — callers
     * do NOT await this method. Stop with `stop()`.
     */
    start() {
        if (this.running)
            return;
        this.running = true;
        this.abortController = new AbortController();
        this.firstSuccessPending = true;
        this.emit('status', 'starting');
        // Detached poll loop; a crashed loop surfaces via the 'error' event.
        detach(this.runLoopEmittingErrors());
    }
    async runLoopEmittingErrors() {
        try {
            await this.loop();
        }
        catch (err) {
            this.emit('poll', { outcome: 'crashed' });
            this.emit('error', new TelegramPollerError('TELEGRAM_NETWORK_ERROR', `poll loop crashed: ${err instanceof Error ? err.message : String(err)}`, false));
            this.running = false;
            this.emit('status', 'stopped');
        }
    }
    stop() {
        if (!this.running)
            return;
        this.running = false;
        this.abortController.abort();
        this.emit('status', 'stopped');
    }
    async loop() {
        if (this.options.dropPendingOnStart)
            await this.drainPendingUpdates();
        while (this.running) {
            const url = this.buildGetUpdatesUrl();
            let response;
            try {
                this.emit('status', 'polling');
                response = await this.options.fetcher(url, {
                    method: 'GET',
                    signal: this.abortController.signal,
                });
            }
            catch (err) {
                if (!this.running)
                    return;
                if (err instanceof Error && err.name === 'AbortError')
                    return;
                await this.handleNetworkError(err);
                continue;
            }
            if (!response.ok) {
                const handled = await this.handleErrorResponse(response);
                if (handled === 'fatal') {
                    this.running = false;
                    this.emit('status', 'stopped');
                    return;
                }
                continue;
            }
            const result = await this.readUpdateBatch(response);
            if (!result)
                continue;
            this.consecutiveFailures = 0;
            this.firstSuccessPending = false;
            this.emit('poll', { outcome: 'ok' });
            this.emitUpdateBatch(result);
        }
    }
    /** Parse the getUpdates body; malformed payloads count as a network error. */
    async readUpdateBatch(response) {
        const body = (await settleOr(response.json(), null));
        if (!body || body.ok !== true || !Array.isArray(body.result)) {
            await this.handleNetworkError(new Error('malformed getUpdates response'));
            return undefined;
        }
        return body.result;
    }
    /** Advance the offset per update and emit; a throwing listener never kills the loop. */
    emitUpdateBatch(result) {
        for (const update of result) {
            if (!isRecord(update))
                continue;
            const updateId = typeof update.update_id === 'number' ? update.update_id : undefined;
            if (updateId !== undefined && updateId >= this.offset) {
                this.offset = updateId + 1;
            }
            try {
                this.emit('update', update);
            }
            catch (err) {
                this.emit('error', new TelegramPollerError('TELEGRAM_NETWORK_ERROR', `update listener threw: ${err instanceof Error ? err.message : String(err)}`, true));
            }
        }
    }
    buildGetUpdatesUrl() {
        const params = new URLSearchParams();
        params.set('timeout', String(this.firstSuccessPending ? 0 : LONG_POLL_TIMEOUT_SECONDS));
        if (this.offset > 0)
            params.set('offset', String(this.offset));
        if (this.options.allowedUpdates.length > 0) {
            params.set('allowed_updates', JSON.stringify(this.options.allowedUpdates));
        }
        return `${this.options.apiHost}/bot${this.options.botToken}/getUpdates?${params.toString()}`;
    }
    /**
     * A 409 is transient in practice and must NOT permanently stop the poller.
     * Two distinct causes share this status; classify by the Bot API
     * `description` so the log is honest and the recovery is correct. A set
     * webhook blocks long-polling until cleared — clear it ourselves
     * (best-effort) so the next getUpdates can succeed instead of waiting for
     * out-of-band intervention.
     */
    async handleConflictResponse(response) {
        this.emit('poll', { outcome: 'conflict' });
        const description = await readDescription(response);
        const webhookActive = /webhook/i.test(description);
        if (webhookActive) {
            await this.tryDeleteWebhook();
        }
        this.consecutiveFailures += 1;
        this.emit('error', new TelegramPollerError(webhookActive ? 'TELEGRAM_WEBHOOK_CONFLICT' : 'TELEGRAM_POLL_CONFLICT', webhookActive
            ? `getUpdates returned 409 (webhook active): ${description || 'a webhook is currently set'}; attempted deleteWebhook, will retry`
            : `getUpdates returned 409 (conflict): ${description || 'terminated by other getUpdates request'}; another consumer or a stale long-poll is active, will retry`, true));
        await this.backoffOnce();
        return 'retry';
    }
    async handleErrorResponse(response) {
        if (response.status === 401) {
            this.emit('poll', { outcome: 'token_invalid' });
            this.emit('error', new TelegramPollerError('TELEGRAM_TOKEN_INVALID', 'getUpdates returned 401: bot token is invalid', false));
            return 'fatal';
        }
        if (response.status === 409) {
            return this.handleConflictResponse(response);
        }
        if (response.status === 429) {
            this.emit('poll', { outcome: 'rate_limited' });
            const body = (await settleOr(response.json(), null));
            const retryAfterMs = (body?.parameters?.retry_after ?? 5) * 1000;
            this.emit('error', new TelegramPollerError('TELEGRAM_RATE_LIMITED', `getUpdates rate limited, retry_after=${retryAfterMs}ms`, true));
            this.emit('status', 'backoff');
            await this.options.sleep(retryAfterMs || RATE_LIMIT_FALLBACK_MS);
            return 'retry';
        }
        this.emit('poll', { outcome: 'http_error', httpStatus: response.status });
        this.emit('error', new TelegramPollerError('TELEGRAM_SERVER_ERROR', `getUpdates returned ${response.status}`, true));
        await this.backoffOnce();
        return 'retry';
    }
    async handleNetworkError(err) {
        this.consecutiveFailures += 1;
        this.emit('poll', { outcome: 'network_error', timeout: isNetworkTimeoutError(err) });
        this.emit('error', new TelegramPollerError('TELEGRAM_NETWORK_ERROR', `getUpdates network error: ${err instanceof Error ? err.message : String(err)}`, true));
        if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            // Stay running but back off hard to give the network time to recover.
            this.consecutiveFailures = MAX_CONSECUTIVE_FAILURES;
        }
        await this.backoffOnce();
    }
    async backoffOnce() {
        this.emit('status', 'backoff');
        const exp = BACKOFF_MIN_MS * 2 ** Math.min(this.consecutiveFailures, 4);
        const wait = Math.min(exp, BACKOFF_MAX_MS);
        await this.options.sleep(wait);
    }
    /**
     * Best-effort `deleteWebhook` so a webhook-induced 409 self-heals on the
     * next getUpdates. Never throws — failure is surfaced by the subsequent
     * retry hitting 409 again and backing off further.
     */
    async tryDeleteWebhook(dropPendingUpdates = false) {
        const query = dropPendingUpdates ? '?drop_pending_updates=true' : '';
        try {
            await this.options.fetcher(`${this.options.apiHost}/bot${this.options.botToken}/deleteWebhook${query}`, { method: 'GET', signal: this.abortController.signal });
        }
        catch {
            // Swallow: the loop will retry getUpdates and back off if still blocked.
        }
    }
    /**
     * Advance the cursor past everything already queued, so the first real poll
     * only sees messages that arrive after this start. `offset=-1` returns just
     * the newest queued update; a webhook blocking long polling is cleared with
     * its own backlog dropped. Best-effort: a failure leaves the cursor alone.
     *
     * A well-formed answer here already proves the token and counts as the
     * first successful round, so the loop long-polls right away instead of
     * repeating a short poll. A 409 / non-2xx / malformed body / network error
     * proves nothing and leaves `firstSuccessPending` set, so the loop still
     * short-polls until Telegram answers.
     */
    async drainPendingUpdates() {
        try {
            const response = await this.options.fetcher(`${this.options.apiHost}/bot${this.options.botToken}/getUpdates?offset=-1&timeout=0`, { method: 'GET', signal: this.abortController.signal });
            if (response.status === 409) {
                await this.tryDeleteWebhook(true);
                logger.info({ op: 'telegram_pending_updates_drained', outcome: 'webhook_cleared' }, 'Telegram poller cleared a blocking webhook before its first poll');
                return;
            }
            if (!response.ok)
                return;
            const body = (await settleOr(response.json(), null));
            // A malformed body proves nothing about the token: leave
            // `firstSuccessPending` set so the loop still short-polls first.
            const queued = body?.ok === true && Array.isArray(body.result) ? body.result : undefined;
            if (queued)
                this.applyDrainedBatch(queued);
        }
        catch {
            // Swallow: the regular loop still starts from the current offset.
        }
    }
    /**
     * A drained batch came back well-formed, so this round answered with a
     * valid token: move the cursor past it (no `update` events — the backlog
     * is dropped on purpose) and report it like any other successful round,
     * which lets the loop long-poll immediately.
     */
    applyDrainedBatch(queued) {
        if (!this.running)
            return;
        const newest = queued[queued.length - 1];
        const updateId = isRecord(newest) && typeof newest.update_id === 'number' ? newest.update_id : undefined;
        if (updateId !== undefined && updateId + 1 > this.offset)
            this.offset = updateId + 1;
        this.consecutiveFailures = 0;
        this.firstSuccessPending = false;
        this.emit('poll', { outcome: 'ok' });
        logger.info({
            op: 'telegram_pending_updates_drained',
            outcome: 'offset_advanced',
            dropped: queued.length,
        }, 'Telegram poller skipped updates queued before this start');
    }
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** Read the Bot API `description` field from an error response, best-effort. */
async function readDescription(response) {
    const body = (await settleOr(response.json(), null));
    return typeof body?.description === 'string' ? body.description : '';
}
function defaultSleep(ms) {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        if (typeof timer.unref === 'function')
            timer.unref();
    });
}
//# sourceMappingURL=telegram-poller.js.map