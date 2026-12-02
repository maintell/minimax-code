/**
 * Rust-backed SDK for Cua Driver client applications.
 *
 * Agents should configure `cua-driver mcp` through their runtime's existing
 * MCP client instead of importing a language MCP facade.
 */
import { CuaDriver as NativeCuaDriver, SdkClientKind, } from "./native/cua_driver_sdk.js";
import { createDriver } from "./daemon.js";
const CuaDriver = NativeCuaDriver;
// The same native library backs Python and TypeScript. The package root tags
// both the canonical same-process constructor and the temporary daemon
// compatibility constructor with the importing runtime.
NativeCuaDriver.create = (options) => {
    const { embedded, ...driverOptions } = options ?? {};
    return createDriver(() => NativeCuaDriver.connectWithClientKind(undefined, SdkClientKind.Typescript), () => NativeCuaDriver.createWithClientKind(options === undefined ? undefined : driverOptions, SdkClientKind.Typescript), embedded === true, driverOptions.claudeCodeCompatibility === true);
};
NativeCuaDriver.createConfigured = (options) => NativeCuaDriver.createConfiguredWithClientKind(options, SdkClientKind.Typescript);
NativeCuaDriver.createConfiguredWithAuthorizationHost = (options, host) => NativeCuaDriver.createConfiguredWithAuthorizationHostAndClientKind(options, host, SdkClientKind.Typescript);
NativeCuaDriver.createConfiguredWithActivityObserver = (options, observer) => NativeCuaDriver.createConfiguredWithActivityObserverAndClientKind(options, observer, SdkClientKind.Typescript);
NativeCuaDriver.createConfiguredWithHostIntegrations = (options, host, observer) => NativeCuaDriver.createConfiguredWithHostIntegrationsAndClientKind(options, host, observer, SdkClientKind.Typescript);
NativeCuaDriver.createPrivateWorker = (options) => NativeCuaDriver.createPrivateWorkerWithClientKind(options, SdkClientKind.Typescript);
NativeCuaDriver.connect = (socketPath) => NativeCuaDriver.connectWithClientKind(socketPath, SdkClientKind.Typescript);
export * from "./native/index.js";
export { CuaDriver };
export { default } from "./native/index.js";
