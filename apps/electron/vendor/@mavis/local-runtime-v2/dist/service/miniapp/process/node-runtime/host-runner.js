import { timingSafeEqual } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMiniAppAgentCapability, miniAppPermissionVerdict, } from '@mavis/shared/miniapp-surface';
import { MINIAPP_LOOPBACK_HEALTH_PATH, MINIAPP_LOOPBACK_TOKEN_HEADER, hasMiniAppCapability, miniAppDeprecationWarning, } from '../../contracts.js';
import { MINIAPP_AGENT_MAX_CONCURRENCY } from '../../agent/contracts.js';
import { boundMiniAppRuntimeErrorText } from '../../errors.js';
import { createMiniAppDeprecationReporter, createMiniAppHostConnectorRuntimeClient, } from '../host-connector/host-connector.js';
import { agentClientError } from '../host-connector/agent/agent-codec.js';
import { connectorNotGrantedClientError } from '../host-connector/host-connector-errors.js';
import { toolClientError } from '../host-connector/host-connector-tool.js';
const MAX_LOG_MESSAGE_LENGTH = 4 * 1024;
const runnerObservations = new Set();
const MINIAPP_LISTEN_PORT_ERROR_CODES = new Set([
    'EADDRINUSE',
    'LISTEN_EACCES',
]);
export function isMiniAppListenPortErrorCode(code) {
    return MINIAPP_LISTEN_PORT_ERROR_CODES.has(code);
}
const MINIAPP_RUNNER_ERROR_CODES = new Set([
    'ENTRY_OUTSIDE_ARTIFACT',
    'HOST_CONNECTOR_UNAVAILABLE',
    'RUNNER_LIFECYCLE_INVALID',
    'RUNNER_PROTOCOL_ERROR',
    'START_EXPORT_MISSING',
]);
export class MiniAppRunnerError extends Error {
    code;
    name = 'MiniAppRunnerError';
    constructor(code, message, options) {
        super(message, options);
        this.code = code;
    }
}
/** Loads the package entry and gives it only the frozen, Host-owned runtime context. */
export async function startMiniAppModule(init, options = {}) {
    const resolveRealPath = options.resolveRealPath ?? realpath;
    const packageRoot = await resolveRealPath(init.packageRoot);
    const start = await loadStartFunction(init, packageRoot, resolveRealPath, options.loadModule);
    const logger = createLogger(options.emit);
    const clients = hostOwnedClients(init, options, options.deprecation ?? createMiniAppDeprecationReporter(deprecationWarner(options.emit)));
    const abortController = new AbortController();
    const context = Object.freeze({
        pluginId: init.pluginId,
        pluginRoot: packageRoot,
        dataDir: init.dataDir,
        generationId: init.processGeneration,
        listen: Object.freeze({ ...init.listen }),
        signal: abortController.signal,
        logger,
        capabilities: Object.freeze({ has: (name) => hasMiniAppCapability('node', name) }),
        ...clients,
    });
    let result;
    try {
        result = await start(context);
    }
    catch (error) {
        abortController.abort();
        throw error;
    }
    const dispose = readDispose(result, abortController);
    let stopPromise;
    return {
        stop() {
            stopPromise ??= (async () => {
                abortController.abort();
                await dispose?.();
            })();
            return stopPromise;
        },
    };
}
async function loadStartFunction(init, packageRoot, resolveRealPath, loadModule) {
    const entryPath = await resolveRealPath(path.resolve(packageRoot, init.nodeEntry));
    if (!isInside(packageRoot, entryPath)) {
        throw new MiniAppRunnerError('ENTRY_OUTSIDE_ARTIFACT', 'Mini App Node entry resolved outside its package artifact');
    }
    const loaded = (await (loadModule ?? ((url) => import(url)))(pathToFileURL(entryPath).href));
    if (typeof loaded.start !== 'function') {
        throw new MiniAppRunnerError('START_EXPORT_MISSING', 'Mini App Node entry must export a named start function');
    }
    return loaded.start;
}
function assertConnectorAvailable(init, create) {
    if (init.hostConnectorPolicy.kind === 'allowlist' && !create) {
        throw new MiniAppRunnerError('HOST_CONNECTOR_UNAVAILABLE', 'Host Connector access requires a Host-owned client');
    }
}
function assertAgentAvailable(init, create) {
    if (init.agentPolicy.kind === 'allowlist' && !create) {
        throw new MiniAppRunnerError('HOST_CONNECTOR_UNAVAILABLE', 'Mini App Agent access requires a Host-owned client');
    }
}
/**
 * Every namespace is present. The manifest decides which calls reach the Host, where the user's
 * switches are checked. The deprecated `hostConnector` alias wraps whatever `connector` receives.
 */
function hostOwnedClients(init, factories, deprecation) {
    assertConnectorAvailable(init, factories.createHostConnector);
    assertAgentAvailable(init, factories.createAgent);
    assertToolAvailable(init, factories.createTool);
    const identity = { pluginId: init.pluginId, processGeneration: init.processGeneration };
    const connector = factories.createHostConnector?.({
        ...identity,
        policy: init.hostConnectorPolicy,
    }) ?? refusingClient(CONNECTOR_CLIENT_METHODS, connectorNotGrantedClientError);
    const tool = needsToolClient(init)
        ? factories.createTool?.({ ...identity, policy: init.toolPolicy })
        : undefined;
    return {
        ...agentClients(init, factories, deprecation),
        tool: tool ??
            refusingClient(TOOL_CLIENT_METHODS, () => toolClientError(miniAppPermissionVerdict({ declared: false, enabled: false }))),
        connector,
        // The old name stays present, so `'hostConnector' in context` keeps answering true; its
        // methods warn once, then reach the same client.
        hostConnector: deprecatedClient(connector, 'MINIAPP-DEP-007', deprecation),
    };
}
/** `context.agent` and `context.session`: the Host-owned clients, narrowed to what is declared. */
function agentClients(init, factories, deprecation) {
    const { agentPolicy: policy } = init;
    const identity = { pluginId: init.pluginId, processGeneration: init.processGeneration, policy };
    const agent = factories.createAgent?.(identity);
    const session = agent ? factories.createSession?.(identity) : undefined;
    if (!agent || !session || policy.kind !== 'allowlist') {
        return {
            agent: refusingClient(AGENT_CLIENT_METHODS, notPermittedAgentError),
            session: refusingClient(SESSION_CLIENT_METHODS, notPermittedAgentError),
        };
    }
    const declared = declaredSessionClient(session, policy.capabilities);
    return {
        agent: declaredAgentClient(agent, declared, policy.capabilities, deprecation),
        session: declared,
    };
}
function notPermittedAgentError() {
    return agentClientError(miniAppPermissionVerdict({ declared: false, enabled: false }));
}
/**
 * `context.session` with each method the manifest does not declare refused locally, before any
 * argument is encoded or sent: `run` needs `session.run`, `list` needs `session.read`, and `get` /
 * `observe` need `session.read` or `agent.run` (a Mini App reads its own sessions under the
 * latter; the Host checks which session is asked for).
 */
function declaredSessionClient(session, capabilities) {
    const refused = refusingClient(SESSION_CLIENT_METHODS, notPermittedAgentError);
    const reads = capabilities.includes('session.read');
    const ownReads = reads || capabilities.includes('agent.run');
    return Object.freeze({
        run: capabilities.includes('session.run') ? session.run : refused.run,
        list: reads ? session.list : refused.list,
        get: ownReads ? session.get : refused.get,
        observe: ownReads ? session.observe : refused.observe,
    });
}
/**
 * `context.agent` without `agent.run` refuses its own methods locally. Its deprecated session
 * aliases still reach `context.session` (with their warning), under that namespace's own rules.
 */
function declaredAgentClient(agent, session, capabilities, deprecation) {
    const own = capabilities.includes('agent.run')
        ? agent
        : refusingClient(AGENT_CLIENT_METHODS, notPermittedAgentError);
    return Object.freeze({
        ...own,
        observe: deprecation.once('MINIAPP-DEP-004', session.observe),
        sessions: deprecation.once('MINIAPP-DEP-002', session.list),
        session: deprecation.once('MINIAPP-DEP-003', session.get),
    });
}
const AGENT_CLIENT_METHODS = {
    run: true,
    reply: true,
    answer: true,
    models: true,
    list: true,
    agents: true,
    create: true,
    observe: true,
    sessions: true,
    session: true,
};
const SESSION_CLIENT_METHODS = {
    run: true,
    list: true,
    get: true,
    observe: true,
};
const TOOL_CLIENT_METHODS = {
    list: true,
    call: true,
    request: true,
};
const CONNECTOR_CLIENT_METHODS = {
    list: true,
    call: true,
};
/**
 * The client a module gets for a namespace its manifest does not grant: every method rejects with
 * the code the Host would answer, as the page's namespace does, and none opens the IPC channel.
 */
function refusingClient(methods, refusal) {
    const client = {};
    for (const name of Object.keys(methods))
        client[name] = () => Promise.reject(refusal());
    return Object.freeze(client);
}
/** A copy of `client` whose methods all report `id` through the shared reporter. */
function deprecatedClient(client, id, deprecation) {
    const copy = {};
    for (const [name, value] of Object.entries(client)) {
        copy[name] =
            typeof value === 'function'
                ? deprecation.once(id, value)
                : value;
    }
    return copy;
}
/** The one line a module's log prints for a retired name; the page prints the same line. */
function deprecationWarner(emit) {
    const logger = createLogger(emit);
    return (id) => logger.warn(miniAppDeprecationWarning(id, 'context.'));
}
/** Client factories over one lazily opened `miniapp:connector` channel, for any role. */
function channelClientFactories(init, channel) {
    return {
        ...(init.hostConnectorPolicy.kind === 'allowlist'
            ? { createHostConnector: () => channel().client }
            : {}),
        ...(init.agentPolicy.kind === 'allowlist'
            ? { createAgent: () => channel().agent, createSession: () => channel().session }
            : {}),
        ...(needsToolClient(init) ? { createTool: () => channel().tool } : {}),
    };
}
/** Only `toolAccess: ["call"]` grants `context.tool`; `hostConnectorAccess` keeps its own client. */
function needsToolClient(init) {
    return init.toolPolicy.kind === 'allowlist';
}
function assertToolAvailable(init, create) {
    if (needsToolClient(init) && !create) {
        throw new MiniAppRunnerError('HOST_CONNECTOR_UNAVAILABLE', 'Mini App tool access requires a Host-owned client');
    }
}
function readDispose(result, abortController) {
    if (result === undefined)
        return undefined;
    if (!isRecord(result) || typeof result.dispose !== 'function') {
        abortController.abort();
        throw new MiniAppRunnerError('RUNNER_LIFECYCLE_INVALID', 'Mini App start must return void or include dispose()');
    }
    return result.dispose.bind(result);
}
function createLogger(emit) {
    const log = (level, message, fields) => {
        emit?.({
            type: 'miniapp:log',
            level,
            message: boundedLogMessage(message),
            fieldKeys: Object.keys(fields ?? {}),
        });
    };
    return Object.freeze({
        debug: (message, fields) => log('debug', message, fields),
        info: (message, fields) => log('info', message, fields),
        warn: (message, fields) => log('warn', message, fields),
        error: (message, fields) => log('error', message, fields),
    });
}
/** Child executable entry. IPC routes lifecycle and Connector messages; stdio carries logs. */
export function runMiniAppHostRunner(options = {}) {
    const processPort = options.process ?? nativeProcessPort();
    const send = (message) => {
        if (processPort.connected === false || !processPort.send)
            return;
        try {
            processPort.send(message);
        }
        catch {
            // Parent loss is handled by disconnect plus direct Node root ownership.
        }
    };
    const sendStopped = () => flushRunnerMessage(processPort, { type: 'miniapp:stopped' });
    const disconnect = () => {
        if (processPort.connected === false || !processPort.disconnect)
            return;
        try {
            processPort.disconnect();
        }
        catch {
            // A concurrent parent disconnect already releases the IPC handle.
        }
    };
    const transport = runnerIpcTransport(processPort);
    const start = options.start ?? ((init) => startWithIpcConnector(init, send, transport));
    let running;
    let initialized = false;
    let acceptedListen;
    let stopping;
    const stop = (exitCode) => {
        stopping ??= (async () => {
            await running?.stop();
            await sendStopped();
            processPort.exitCode = exitCode;
            disconnect();
        })();
        return stopping;
    };
    const fail = async (error) => {
        send({
            type: 'miniapp:error',
            code: errorCode(error, acceptedListen),
            errorText: errorText(error),
        });
        await stop(1);
    };
    const dispatch = (operation) => {
        const observed = dispatchOperation(operation, processPort, () => runnerObservations.delete(observed));
        runnerObservations.add(observed);
    };
    processPort.on('message', (message) => {
        // Connector responses must be delivered while start(context) is awaiting list().
        if (isConnectorMessage(message))
            return;
        dispatch((async () => {
            if (isStopMessage(message)) {
                await stop(0);
                return;
            }
            if (!isMiniAppRunnerInitMessage(message) || initialized) {
                await fail(new MiniAppRunnerError('RUNNER_PROTOCOL_ERROR', 'Invalid runner init'));
                return;
            }
            initialized = true;
            acceptedListen = message.listen;
            try {
                const started = await start(message);
                if (stopping || processPort.connected === false) {
                    await started.stop();
                    return;
                }
                running = started;
                send({
                    type: 'miniapp:started',
                    pluginId: message.pluginId,
                    processGeneration: message.processGeneration,
                    readiness: message.readiness,
                });
            }
            catch (error) {
                await fail(error);
            }
        })());
    });
    processPort.once('disconnect', () => dispatch(stop(0)));
    processPort.on('SIGTERM', () => {
        if (stopping) {
            processPort.exit?.(processPort.exitCode ?? 0);
            return;
        }
        dispatch(stop(0));
    });
    processPort.once('SIGINT', () => dispatch(stop(0)));
    processPort.once('uncaughtException', (error) => dispatch(fail(error)));
    processPort.once('unhandledRejection', (error) => dispatch(fail(error)));
}
function flushRunnerMessage(processPort, message) {
    if (processPort.connected === false || !processPort.send)
        return Promise.resolve();
    const send = processPort.send.bind(processPort);
    return new Promise((resolve) => {
        let settled = false;
        const complete = () => {
            if (settled)
                return;
            settled = true;
            resolve();
        };
        try {
            send(message, complete);
        }
        catch {
            complete();
        }
    });
}
async function dispatchOperation(operation, processPort, complete) {
    try {
        await operation;
    }
    catch {
        processPort.exitCode = 1;
    }
    finally {
        complete();
    }
}
async function startWithIpcConnector(init, emit, transport) {
    const deprecation = createMiniAppDeprecationReporter(deprecationWarner(emit));
    let connector;
    const channel = () => {
        connector ??= createMiniAppHostConnectorRuntimeClient({ transport, deprecation });
        return connector;
    };
    const closeConnector = () => {
        connector?.close();
    };
    // Must precede import(entry): plugin servers inherit the guard from the patched prototype.
    installMiniAppLoopbackGuard({ port: init.listen.port, token: init.loopbackToken });
    try {
        const running = await startMiniAppModule(init, {
            emit,
            deprecation,
            ...channelClientFactories(init, channel),
        });
        return {
            async stop() {
                try {
                    await running.stop();
                }
                finally {
                    closeConnector();
                }
            },
        };
    }
    catch (error) {
        closeConnector();
        throw error;
    }
}
const GUARDED_REQUEST_EVENTS = new Set([
    'request',
    'checkContinue',
    'checkExpectation',
]);
const GUARDED_SOCKET_EVENTS = new Set(['upgrade', 'connect']);
/**
 * Authenticates every `node:http` server in this process before plugin code can
 * observe a request. Only the Host-issued token on the exact loopback Host passes;
 * `GET /__mavis/health` is answered here so readiness proves the guard is in path.
 */
function installMiniAppLoopbackGuard(input) {
    const prototype = http.Server.prototype;
    const originalEmit = prototype.emit;
    const expectedHost = `127.0.0.1:${input.port}`;
    const expectedToken = Buffer.from(input.token, 'utf8');
    const authorized = (request) => request.headers.host === expectedHost &&
        tokenMatches(request.headers[MINIAPP_LOOPBACK_TOKEN_HEADER], expectedToken);
    prototype.emit = function guardedEmit(event, ...args) {
        if (typeof event === 'string' && GUARDED_REQUEST_EVENTS.has(event)) {
            const [request, response] = args;
            if (!authorized(request)) {
                response.writeHead(401).end();
                return true;
            }
            if (isHealthRequest(request)) {
                response.writeHead(204).end();
                return true;
            }
            stripLoopbackToken(request);
        }
        else if (typeof event === 'string' && GUARDED_SOCKET_EVENTS.has(event)) {
            const [request, socket] = args;
            if (!authorized(request)) {
                socket.destroy();
                return true;
            }
            stripLoopbackToken(request);
        }
        return Reflect.apply(originalEmit, this, [event, ...args]);
    };
}
function tokenMatches(value, expected) {
    if (typeof value !== 'string')
        return false;
    const actual = Buffer.from(value, 'utf8');
    return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected);
}
/** Application code never needs the credential; removing it keeps proxies and header dumps clean. */
function stripLoopbackToken(request) {
    delete request.headers[MINIAPP_LOOPBACK_TOKEN_HEADER];
    const raw = request.rawHeaders;
    for (let index = raw.length - 2; index >= 0; index -= 2) {
        if (raw[index]?.toLowerCase() === MINIAPP_LOOPBACK_TOKEN_HEADER)
            raw.splice(index, 2);
    }
}
function isHealthRequest(request) {
    const url = request.url ?? '';
    return (request.method === 'GET' &&
        (url === MINIAPP_LOOPBACK_HEALTH_PATH || url.startsWith(`${MINIAPP_LOOPBACK_HEALTH_PATH}?`)));
}
export function isMiniAppRunnerInitMessage(value) {
    if (!isRecord(value))
        return false;
    const keys = [
        'type',
        'protocolVersion',
        'pluginId',
        'processGeneration',
        'packageRoot',
        'nodeEntry',
        'dataDir',
        'listen',
        'readiness',
        'loopbackToken',
        'hostConnectorPolicy',
        'agentPolicy',
        'toolPolicy',
    ];
    if (!hasExactKeys(value, keys))
        return false;
    return (value.type === 'miniapp:init' &&
        value.protocolVersion === 1 &&
        hasStringIdentityFields(value) &&
        isListenAddress(value.listen) &&
        isReadinessIdentity(value.readiness) &&
        isLoopbackToken(value.loopbackToken) &&
        hasAccessPolicies(value));
}
function hasAccessPolicies(value) {
    return (isConnectorPolicy(value.hostConnectorPolicy) &&
        isAgentPolicy(value.agentPolicy) &&
        isToolPolicy(value.toolPolicy));
}
function isLoopbackToken(value) {
    return typeof value === 'string' && value.length > 0;
}
function hasStringIdentityFields(value) {
    return ['pluginId', 'processGeneration', 'packageRoot', 'nodeEntry', 'dataDir'].every((field) => typeof value[field] === 'string');
}
function isListenAddress(value) {
    return (isRecord(value) &&
        hasExactKeys(value, ['host', 'port']) &&
        value.host === '127.0.0.1' &&
        Number.isInteger(value.port));
}
function isReadinessIdentity(value) {
    return (isRecord(value) &&
        hasExactKeys(value, ['startupToken', 'nodeDigest']) &&
        typeof value.startupToken === 'string' &&
        typeof value.nodeDigest === 'string');
}
function nativeProcessPort() {
    return {
        get connected() {
            return process.connected;
        },
        get exitCode() {
            return typeof process.exitCode === 'number' ? process.exitCode : undefined;
        },
        set exitCode(value) {
            process.exitCode = value;
        },
        on(event, listener) {
            process.on(event, listener);
            return this;
        },
        once(event, listener) {
            process.once(event, listener);
            return this;
        },
        removeListener(event, listener) {
            process.removeListener(event, listener);
            return this;
        },
        send(message, callback) {
            if (!process.send) {
                callback?.(new Error('Runner IPC channel is unavailable'));
                return false;
            }
            return callback ? process.send(message, callback) : process.send(message);
        },
        disconnect() {
            if (process.connected)
                process.disconnect();
        },
        exit(code) {
            process.exit(code);
        },
    };
}
function runnerIpcTransport(processPort) {
    return {
        get connected() {
            return processPort.connected;
        },
        send(message, callback) {
            if (!processPort.send) {
                callback(new Error('Runner IPC channel is unavailable'));
                return false;
            }
            return processPort.send(message, callback);
        },
        on: (event, listener) => processPort.on(event, listener),
        removeListener: (event, listener) => processPort.removeListener(event, listener),
    };
}
function isConnectorMessage(value) {
    return isRecord(value) && value.type === 'miniapp:connector';
}
function isConnectorPolicy(value) {
    if (!isRecord(value))
        return false;
    return value.kind === 'deny-all'
        ? hasExactKeys(value, ['kind'])
        : value.kind === 'allowlist' &&
            hasExactKeys(value, ['kind', 'providers']) &&
            Array.isArray(value.providers) &&
            value.providers.every((provider) => typeof provider === 'string');
}
function isAgentPolicy(value) {
    if (!isRecord(value))
        return false;
    return value.kind === 'deny-all'
        ? hasExactKeys(value, ['kind'])
        : value.kind === 'allowlist' &&
            hasExactKeys(value, ['kind', 'capabilities', 'maxConcurrent']) &&
            Array.isArray(value.capabilities) &&
            value.capabilities.every(isMiniAppAgentCapability) &&
            isAgentConcurrency(value.maxConcurrent);
}
function isAgentConcurrency(value) {
    return (typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= 1 &&
        value <= MINIAPP_AGENT_MAX_CONCURRENCY);
}
function isToolPolicy(value) {
    if (!isRecord(value))
        return false;
    return value.kind === 'deny-all'
        ? hasExactKeys(value, ['kind'])
        : value.kind === 'allowlist' &&
            hasExactKeys(value, ['kind', 'capabilities']) &&
            Array.isArray(value.capabilities) &&
            value.capabilities.length > 0 &&
            value.capabilities.every((capability) => capability === 'call');
}
function isStopMessage(value) {
    return isRecord(value) && hasExactKeys(value, ['type']) && value.type === 'miniapp:stop';
}
function isInside(root, candidate) {
    const relative = path.relative(root, candidate);
    return (relative === '' ||
        (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)));
}
function errorText(value) {
    let text;
    try {
        const candidate = value instanceof Error ? (value.stack ?? `${value.name}: ${value.message}`) : value;
        text = typeof candidate === 'string' ? candidate : String(candidate);
    }
    catch {
        text = 'Runner error could not be converted to text';
    }
    return boundMiniAppRuntimeErrorText(text, 'runner error text');
}
function boundedLogMessage(message) {
    return message.slice(0, MAX_LOG_MESSAGE_LENGTH);
}
function errorCode(error, listen) {
    if (error instanceof MiniAppRunnerError)
        return error.code;
    if (!isRecord(error) || typeof error.code !== 'string')
        return 'RUNNER_START_FAILED';
    // EADDRINUSE stays code-only to keep the compatibility surface of existing plugins unchanged.
    if (error.code === 'EADDRINUSE')
        return error.code;
    if (error.code === 'EACCES' && isHostListenFailure(error, listen))
        return 'LISTEN_EACCES';
    return 'RUNNER_START_FAILED';
}
/**
 * `EACCES` is ambiguous (file access, other sockets, spawn). Only Node's own listen failure on
 * the Host-assigned address carries `syscall: 'listen'` plus the matching port.
 */
function isHostListenFailure(error, listen) {
    return (listen !== undefined &&
        error.syscall === 'listen' &&
        error.port === listen.port &&
        (error.address === undefined || error.address === listen.host));
}
/** Re-validates child IPC before a runner failure crosses into the Host runtime. */
export function normalizeMiniAppRunnerFailureCode(code) {
    if (isMiniAppListenPortErrorCode(code) || code === 'RUNNER_START_FAILED')
        return code;
    return MINIAPP_RUNNER_ERROR_CODES.has(code)
        ? code
        : 'RUNNER_START_FAILED';
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function hasExactKeys(value, keys) {
    const actual = Object.keys(value).sort();
    const expected = [...keys].sort();
    return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    runMiniAppHostRunner();
}
//# sourceMappingURL=host-runner.js.map