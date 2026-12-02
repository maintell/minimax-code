import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { ComputerUseError, record } from './contracts.js';
import { CUA_VERSION } from './component.js';
const PIPE_ROTATION_RETRY_WINDOW_MS = 250;
const PIPE_ROTATION_RETRY_DELAY_MS = 25;
const PIPE_ROTATION_CODES = new Set(['ENOENT', 'EBUSY']);
function daemonControlOnce(endpoint, method, args) {
    return new Promise((resolve) => {
        const socket = createConnection(endpoint);
        let bytes = '';
        let settled = false;
        let connected = false;
        const finish = (error, result) => {
            if (settled)
                return;
            settled = true;
            socket.destroy();
            resolve({ result, error, connected });
        };
        socket.setTimeout(2_000, () => finish(new ComputerUseError('computer_channel_timeout', 'Driver control did not respond.')));
        socket.on('error', (error) => finish(error));
        socket.on('end', () => finish(new ComputerUseError('computer_channel_closed', 'Driver control closed before a response.')));
        socket.on('connect', () => {
            connected = true;
            socket.write(`${JSON.stringify({ method, args })}\n`);
        });
        socket.setEncoding('utf8');
        socket.on('data', (chunk) => {
            bytes += chunk;
            if (bytes.length > 65_536)
                return finish(new ComputerUseError('computer_protocol_error', 'Oversized lifecycle response.'));
            const newline = bytes.indexOf('\n');
            if (newline < 0)
                return;
            try {
                const response = record(JSON.parse(bytes.slice(0, newline)));
                const result = record(response?.result);
                if (response?.ok !== true || !result)
                    throw new ComputerUseError('computer_protocol_error', 'Driver refused the lifecycle request.');
                finish(undefined, result);
            }
            catch (error) {
                finish(error instanceof Error ? error : new Error(String(error)));
            }
        });
    });
}
/**
 * Narrow 0.47.9 lifecycle protocol; product tools only use the SDK. Sent requests never retry;
 * on Windows, pre-connect ENOENT/EBUSY retries briefly across single-instance pipe recreation.
 */
export async function daemonControl(endpoint, method, args) {
    const retryDeadline = process.platform === 'win32' ? Date.now() + PIPE_ROTATION_RETRY_WINDOW_MS : 0;
    for (;;) {
        const outcome = await daemonControlOnce(endpoint, method, args);
        if (outcome.result)
            return outcome.result;
        if (!outcome.error)
            throw new ComputerUseError('computer_protocol_error', 'Empty lifecycle response.');
        const code = outcome.error.code;
        if (!outcome.connected &&
            process.platform === 'win32' &&
            typeof code === 'string' &&
            PIPE_ROTATION_CODES.has(code) &&
            Date.now() + PIPE_ROTATION_RETRY_DELAY_MS <= retryDeadline) {
            await delay(PIPE_ROTATION_RETRY_DELAY_MS);
            continue;
        }
        throw outcome.error;
    }
}
export function validateDaemonMetadata(metadata, pid) {
    if (metadata.driver_version !== CUA_VERSION ||
        metadata.contract_version !== '0.8.0' ||
        metadata.tools_list_schema_version !== '1' ||
        metadata.capability_version !== '1' ||
        metadata.mcp_protocol_version !== '2025-06-18' ||
        metadata.pid !== pid ||
        metadata.embedded !== false) {
        throw new ComputerUseError('computer_component_version_mismatch', 'Driver metadata/PID does not match the owned 0.47.9 standalone component.');
    }
}
//# sourceMappingURL=daemon-control.js.map