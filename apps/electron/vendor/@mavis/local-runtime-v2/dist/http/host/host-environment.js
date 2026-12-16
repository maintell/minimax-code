import { existsSync } from 'node:fs';
import path from 'node:path';
import { ensureCurrentLocalRuntimeDataMigratedToV2OrThrow, hasCompletedV2LayoutMigrationReceipt, } from '../../infra/legacy-db/v2-migration.js';
import { ensureTrashScript, observeStartupTrashRuntimeHealth, } from '../../infra/process/ensure-trash-script.js';
import { ensureRmShim } from '../../infra/process/ensure-rm-shim.js';
import { ensureBinInProcessPath } from '../../infra/process/ensure-bin-in-path.js';
import { logger } from '../../infra/logging/logger.js';
import { getConfig } from '@mavis/config';
import { resolveLocalBashShell } from '@mavis/agent-tools/desktop';
import { createDeferredPluginHookPermissionCapability } from '@mavis/permission';
import { createDeferredContentSafetyCapability } from '@mavis/shared/local-runtime-safety';
import { createDeferredSkillRuntimeCapability } from '@mavis/shared/local-runtime-skills';
import { createFailClosedAgentRuntimePort } from '../../service/agent/index.js';
import { resolveBuiltinReviewPromptDir } from '../../service/review/index.js';
import { updateLocalConfigFile } from '../../infra/config/update.js';
import { createLLMFailureReportHook } from '../../infra/error-reporting/index.js';
import { LocalBashCompletionCorrelation } from '../../infra/observability/bash-completion-correlation.js';
import { resolveLocalRuntimeMode } from '../../infra/runtime-owner/mode.js';
import { makeRuntimeOwnerId } from './host-support.js';
import { createLocalModelResolver } from './turn/host-turn-service-factories.js';
export function resolveHostIdentityOptions(options) {
    const runtimeOwnerKind = options.runtimeOwnerKind ?? 'runtime';
    return {
        agentName: options.agentName ?? 'mavis',
        agentDisplayName: options.agentDisplayName ?? 'Mavis',
        reviewPromptDir: options.reviewPromptDir ?? resolveBuiltinReviewPromptDir(),
        runtimeMode: options.runtimeMode ?? resolveLocalRuntimeMode(),
        lockOwner: {
            ownerKind: runtimeOwnerKind,
            ownerId: options.runtimeOwnerId ?? makeRuntimeOwnerId(runtimeOwnerKind),
        },
        channelCapabilityEnabled: (options.channelComposition ?? 'internal') === 'external' &&
            options.capabilityProfile !== 'cli',
    };
}
export function resolveHostConfigOptions(options) {
    return {
        configGetter: options.configGetter ?? (() => getConfig()),
        configUpdater: options.configUpdater ?? updateLocalConfigFile,
        nowMs: options.nowMs ?? (() => Date.now()),
        isContextWindowUsageEnabled: options.isContextWindowUsageEnabled ?? (() => false),
        llmRequestFailureHook: options.llmRequestFailureHook ??
            (options.errorReporter ? createLLMFailureReportHook(options.errorReporter) : undefined),
        bashCompletionCorrelation: options.bashCompletionCorrelation ??
            new LocalBashCompletionCorrelation(options.metricsClient),
    };
}
export function resolveHostCapabilityOptions(options) {
    const agentRuntimePort = options.agentRuntimePort ?? createFailClosedAgentRuntimePort();
    return {
        agentRuntimePort,
        agentResolver: options.agentResolver ?? agentRuntimePort,
        contentSafety: options.contentSafety ?? createDeferredContentSafetyCapability().capability,
        skillRuntime: options.skillRuntime ?? createDeferredSkillRuntimeCapability().capability,
        pluginHookPermissionStore: options.pluginHookPermissionStore ??
            createDeferredPluginHookPermissionCapability().capability,
    };
}
export function resolveHostModelResolver(options, input) {
    return options.modelResolver ?? createLocalModelResolver(input);
}
/**
 * 被动得知入口：网关响应带 40321 时把包体交给封控状态服务。
 * 第二个参数是发那个请求时的身份，切换账号后迟到的拒绝据此丢弃。
 */
export function hostAccountHoldReporter(accountHold) {
    return accountHold
        ? (body, sender) => accountHold.reportFromResponseBody(body, sender)
        : undefined;
}
/** 模型解析的封控端口；没有封控服务时一个都不给。 */
export function hostAccountHoldModelResolverPorts(accountHold) {
    if (!accountHold)
        return {};
    return {
        accountHold: () => accountHold.resolveHold(),
        // 模型代理的失败钩子只有 turnId：解析托管模型时登记发送者，被动上报按 turnId 查回去。
        registerAccountHoldSender: (turnId, sender) => accountHold.registerTurnSender(turnId, sender),
    };
}
function reportTrashSeedFailure(error) {
    const nodeError = error instanceof Error ? error : undefined;
    logger.error({
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof Error ? { error_name: error.name } : {}),
        ...(typeof nodeError?.code === 'string' ? { error_code: nodeError.code } : {}),
        ...(typeof nodeError?.syscall === 'string' ? { syscall: nodeError.syscall } : {}),
    }, 'local_runtime.trash_seed_failed');
}
/** 在 Host 存储打开前完成目录迁移与当前 profile 的命令环境准备。 */
export function initializeHostEnvironment(input) {
    const { options, configGetter, nowMs } = input;
    if (!hasCompletedV2LayoutMigrationReceipt(options, () => configGetter().dataDir)) {
        ensureCurrentLocalRuntimeDataMigratedToV2OrThrow(() => configGetter().dataDir, nowMs, options.metricsReporter);
    }
    const runtimeConfig = configGetter();
    const dataDir = runtimeConfig.dataDir;
    // 原生删除模式下 `rm` 不经过回收站，启动时既不修复 rm shim，也不检查回收站可用性。
    const nativeDelete = runtimeConfig.permission?.nativeDelete === true;
    try {
        // 两种模式都保留显式的 mavis-trash。
        ensureTrashScript(dataDir);
        if (!nativeDelete)
            ensureRmShim(dataDir);
    }
    catch (error) {
        reportTrashSeedFailure(error);
    }
    try {
        // `<dataDir>/bin` 只注入当前进程 PATH，不写用户 shell rc 或 HKCU\Environment。
        ensureBinInProcessPath(dataDir);
    }
    catch {
        // PATH 注入保持 best-effort；删除安全性由下方检查报告。
    }
    if (!nativeDelete)
        reportTrashRuntimeHealth(dataDir);
}
function reportTrashRuntimeHealth(dataDir) {
    observeStartupTrashRuntimeHealth(dataDir, (trashRuntime) => {
        logger.error({ reason: trashRuntime.reason, ...trashRuntime.diagnostics }, 'local_runtime.trash_unavailable');
    });
}
function hasExecutableOnWindowsPath(executableName, env, fileExists) {
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path');
    const rawPath = pathKey ? (env[pathKey] ?? '') : '';
    for (const entry of rawPath.split(';')) {
        const trimmed = entry.trim().replace(/^"+|"+$/gu, '');
        if (!trimmed)
            continue;
        if (fileExists(path.win32.join(trimmed, executableName)))
            return true;
    }
    return false;
}
/**
 * Mirrors `getShellConfig()` family precedence on Windows via pure filesystem
 * lookups so lazy fallback reads never invoke `spawnSync('where', ...)` on the
 * Runtime main thread.
 */
function resolveWindowsHostShellFamily(env, fileExists) {
    const systemRoot = env.SystemRoot || env.windir || 'C:\\Windows';
    const powerShellCandidates = [
        'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
        path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ];
    if (powerShellCandidates.some((candidate) => fileExists(candidate)) ||
        hasExecutableOnWindowsPath('pwsh.exe', env, fileExists)) {
        return 'powershell';
    }
    const gitBashCandidates = [env.ProgramFiles, env['ProgramFiles(x86)']]
        .filter((dir) => Boolean(dir))
        .map((dir) => path.win32.join(dir, 'Git', 'bin', 'bash.exe'));
    if (gitBashCandidates.some((candidate) => fileExists(candidate)) ||
        hasExecutableOnWindowsPath('bash.exe', env, fileExists)) {
        return 'posix';
    }
    return undefined;
}
/**
 * 产品入口未显式指定时，按执行器实际选用的 Shell 推导 shell family。Windows 上的
 * Git Bash / sh 同样记为 POSIX；无法判定时保持 undefined，原生删除继续 fail closed。
 */
function mapLocalBashShellToFamily(shell) {
    if (shell === 'powershell' || shell === 'pwsh')
        return 'powershell';
    if (shell === 'bash' || shell === 'sh')
        return 'posix';
    return undefined;
}
function resolveHostShellFamily(explicit, probe) {
    if (explicit)
        return explicit;
    // Electron UtilityRuntime executes shells via AgentShellService and runs
    // under a 45s health watchdog; never fall back to synchronous `where.exe`.
    const platform = probe?.platform ?? process.platform;
    if (probe?.runtimeOwnerKind === 'electron' && platform === 'win32') {
        return resolveWindowsHostShellFamily(probe?.env ?? process.env, probe?.fileExists ?? existsSync);
    }
    return mapLocalBashShellToFamily(resolveLocalBashShell());
}
export function createLazyHostShellFamily(explicit, probe) {
    let resolved = false;
    let cached;
    return () => {
        if (!resolved) {
            cached = resolveHostShellFamily(explicit, probe);
            resolved = true;
        }
        return cached;
    };
}
/** TUI-only startup opt-out; every other owner keeps the Windows hard-safety checks. */
export function readTuiWindowsHardSafetyOptOut(runtimeOwnerKind, configGetter) {
    return runtimeOwnerKind === 'tui' && configGetter().skipWindowsHardSafetyChecks === true;
}
//# sourceMappingURL=host-environment.js.map