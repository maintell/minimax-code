import { MemoryExecutionLedger } from './execution/ledger.js';
import { MemoryDiagnostics, traceMemoryPort } from './diagnostics.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readPromptWithBuiltinFallback } from '../agent/index.js';
import { resolveBuiltinPromptAssetsDir } from '../prompt-config/index.js';
import { createGlobalMemoryModelCompletion } from './model-call/completion.js';
import { createMemoryAgentExtension, createMemorySessionDeletionHook, } from './adapters/runtime-bridge.js';
import { resolveMemorySystemConfig, resolveMemoryV2Config } from './config.js';
import { initializeMemorySystem } from './initialize.js';
import { MemoryV2ModelGateway } from './adapters/model-gateway.js';
import { SessionMemorySourceAdapter } from './adapters/session-source.js';
import { MemorySubscriptionQuota, } from './model-call/memory-quota.js';
import { createProductionSessionSystemPort, } from './adapters/session-source.production.js';
/** kind 与 `assets/agents/memory-v2-*.md` 的固定对应。 */
const PROMPT_ASSETS = {
    capture: 'memory-v2-extraction.md',
    consolidation: 'memory-v2-consolidation.md',
    migration: 'memory-v2-migration.md',
};
export function initializeProductionMemoryV2System(input) {
    const nowMs = input.nowMs ?? (() => Date.now());
    const config = () => resolveMemoryV2Config(input.appConfig());
    const execution = new MemoryExecutionLedger(input.db, nowMs);
    const diagnostics = new MemoryDiagnostics({
        dataDir: input.dataDir,
        enabled: () => config().detailedLoggingEnabled,
        nowMs,
    });
    const source = new SessionMemorySourceAdapter(createProductionSessionSystemPort({
        sessions: input.sessions,
        projects: input.projects,
        history: input.history,
        nowMs,
        ...(input.memoryRecallOff ? { memoryRecallOff: input.memoryRecallOff } : {}),
        ...(input.isCoordinatorAgent ? { isCoordinatorAgent: input.isCoordinatorAgent } : {}),
    }));
    const readPrompt = (kind) => input.readPrompt(PROMPT_ASSETS[kind]);
    const quota = input.quota ? new MemorySubscriptionQuota({ ...input.quota, nowMs }) : undefined;
    const model = new MemoryV2ModelGateway({
        readSubscriptionQuota: quota ? (modelName) => quota.read(modelName) : undefined,
        config,
        readPrompt,
        completion: traceMemoryPort(diagnostics, 'completion', createGlobalMemoryModelCompletion({
            createContextCompactor: input.createContextCompactor,
            ...(input.retrySleep ? { retrySleep: input.retrySleep } : {}),
            preparation: input.preparation,
            defaultModelName: input.defaultModelName,
            nowMs,
            diagnosticEvent: (event, payload) => diagnostics.event(event, payload),
            modelCalls: execution.modelCalls,
        })),
    });
    return initializeMemorySystem({
        disableLegacyRecall: input.disableLegacyRecall,
        db: input.db,
        dataDir: input.dataDir,
        source,
        config,
        model,
        diagnostics,
        execution,
        nowMs,
        ...(input.rollout
            ? {
                rollout: {
                    ...(quota ? { readPlan: () => quota.readPlan() } : {}),
                    defaultModelName: input.defaultModelName,
                    ...input.rollout,
                },
            }
            : {}),
    });
}
/** 读取受控 Prompt 资产，优先用线上快照，回落到内置文件。 */
async function readMemoryPromptAsset(key, source) {
    const builtinAssetsDir = await resolveBuiltinPromptAssetsDir();
    const builtin = await readFile(join(builtinAssetsDir, key), 'utf8');
    return readPromptWithBuiltinFallback({ ...(source ? { source } : {}), key, builtin });
}
/**
 * Runtime 侧入口，入参形状与 `services.ts` 现有装配保持一致。
 *
 * 所属 Runtime 不装配记忆（`enableMemory` 为 false，如 CLI / TUI）时返回 undefined；Memory V2 自身的
 * 读写开关由 §2.3 的 `writeEnabled` / `recallEnabled` 控制，默认关闭。
 */
export function initializeRuntimeMemoryV2System(input) {
    if (!input.enableMemory)
        return undefined;
    const memory = () => input.product.preparation.configBuilder.config().memory;
    // 沿用配置分支缺失时跳过装配的行为；存在 memory 分支（含 { enabled: false }）时惰性装配，支持运行期经 /config 开启 V2。
    if (!memory())
        return undefined;
    const appConfig = () => resolveMemorySystemConfig(memory());
    const { memoryMigration } = input.options.compatibility;
    const disableMemory = memoryMigration.disableMemoryV2?.bind(memoryMigration);
    const setMemoryModel = memoryMigration.setMemoryV2Model?.bind(memoryMigration);
    const system = initializeProductionMemoryV2System({
        createContextCompactor: input.createContextCompactor,
        quota: input.quota,
        rollout: {
            ...(disableMemory ? { disableMemory } : {}),
            ...(setMemoryModel ? { setMemoryModel } : {}),
        },
        disableLegacyRecall: memoryMigration.disableLegacyRecall,
        db: input.options.db,
        dataDir: input.options.dataDir,
        sessions: input.sessionSystem.repositories.sessions,
        projects: input.sessionSystem.repositories.projects,
        history: input.sessionSystem.canonicalHistory,
        ...memoryRecallOffFor(input.promptOverride),
        ...(input.isCoordinatorAgent ? { isCoordinatorAgent: input.isCoordinatorAgent } : {}),
        preparation: input.preparation,
        appConfig,
        defaultModelName: () => input.product.preparation.configBuilder.config().defaultModel ?? 'minimax/MiniMax-M3',
        readPrompt: (key) => readMemoryPromptAsset(key, input.product.promptSnapshots),
        nowMs: input.nowMs,
    });
    return {
        ...system,
        // 唤醒与引用记账都由扩展承载（turn_start / after_llm_call，§5.10、§5.7）。
        agentExtension: createMemoryAgentExtension(system.agent, system.turnObserver, input.nowMs),
        // 摘要以隐藏消息放在历史里，由 Turn 系统决定位置与压缩后的补回（§2.5）。
        summaryContext: (sessionId) => system.agent.loadSummaryContext(sessionId),
        sessionDeletion: createMemorySessionDeletionHook(system.governance),
    };
}
/** 覆盖关闭记忆层时把该会话的召回视为关闭；没有覆盖服务时不注入。 */
function memoryRecallOffFor(promptOverride) {
    if (!promptOverride)
        return {};
    return {
        memoryRecallOff: async (session) => (await promptOverride.service.decisionFor(session))?.layers.memory === false,
    };
}
//# sourceMappingURL=production.js.map