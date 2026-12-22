export class ConnectorMetricsCollector {
    connectAttempts = 0;
    connectSuccesses = 0;
    connectFailures = 0;
    heartbeatSuccesses = 0;
    heartbeatFailures = 0;
    commandsReceived = 0;
    commandsSucceeded = 0;
    commandsFailed = 0;
    commandsDeduplicated = 0;
    inFlightCommands = 0;
    byMethod = new Map();
    recordConnectAttempt() {
        this.connectAttempts += 1;
    }
    recordConnectSuccess() {
        this.connectSuccesses += 1;
    }
    recordConnectFailure() {
        this.connectFailures += 1;
    }
    recordHeartbeat(ok) {
        if (ok)
            this.heartbeatSuccesses += 1;
        else
            this.heartbeatFailures += 1;
    }
    recordCommandStart() {
        this.commandsReceived += 1;
        this.inFlightCommands += 1;
    }
    recordCommandDeduplicated() {
        this.commandsDeduplicated += 1;
    }
    recordCommandFinish(method, ok, durationMs) {
        this.inFlightCommands = Math.max(0, this.inFlightCommands - 1);
        if (ok)
            this.commandsSucceeded += 1;
        else
            this.commandsFailed += 1;
        const existing = this.byMethod.get(method) ?? {
            calls: 0,
            succeeded: 0,
            failed: 0,
            totalDurationMs: 0,
            maxDurationMs: 0,
        };
        existing.calls += 1;
        if (ok)
            existing.succeeded += 1;
        else
            existing.failed += 1;
        existing.totalDurationMs += Math.max(0, durationMs);
        existing.maxDurationMs = Math.max(existing.maxDurationMs, durationMs);
        this.byMethod.set(method, existing);
    }
    snapshot() {
        const byMethodObj = {};
        for (const [k, v] of this.byMethod) {
            byMethodObj[k] = { ...v };
        }
        return {
            connectAttempts: this.connectAttempts,
            connectSuccesses: this.connectSuccesses,
            connectFailures: this.connectFailures,
            heartbeatSuccesses: this.heartbeatSuccesses,
            heartbeatFailures: this.heartbeatFailures,
            commandsReceived: this.commandsReceived,
            commandsSucceeded: this.commandsSucceeded,
            commandsFailed: this.commandsFailed,
            commandsDeduplicated: this.commandsDeduplicated,
            inFlightCommands: this.inFlightCommands,
            byMethod: byMethodObj,
        };
    }
}
//# sourceMappingURL=metrics.js.map