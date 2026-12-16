/**
 * LocalGlobTool —— `glob` 工具的 desktop 实现（对应 cloud/cloud-glob.ts）：
 * host 中立的 CoreGlobTool（`../core-tools/glob-tool.ts`）绑定物理 fs 与内置
 * ripgrep 的薄包装。argv 组装等纯函数从原路径继续导出。
 */
var __esDecorate = (this && this.__esDecorate) || function (ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
    function accept(f) { if (f !== void 0 && typeof f !== "function") throw new TypeError("Function expected"); return f; }
    var kind = contextIn.kind, key = kind === "getter" ? "get" : kind === "setter" ? "set" : "value";
    var target = !descriptorIn && ctor ? contextIn["static"] ? ctor : ctor.prototype : null;
    var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {});
    var _, done = false;
    for (var i = decorators.length - 1; i >= 0; i--) {
        var context = {};
        for (var p in contextIn) context[p] = p === "access" ? {} : contextIn[p];
        for (var p in contextIn.access) context.access[p] = contextIn.access[p];
        context.addInitializer = function (f) { if (done) throw new TypeError("Cannot add initializers after decoration has completed"); extraInitializers.push(accept(f || null)); };
        var result = (0, decorators[i])(kind === "accessor" ? { get: descriptor.get, set: descriptor.set } : descriptor[key], context);
        if (kind === "accessor") {
            if (result === void 0) continue;
            if (result === null || typeof result !== "object") throw new TypeError("Object expected");
            if (_ = accept(result.get)) descriptor.get = _;
            if (_ = accept(result.set)) descriptor.set = _;
            if (_ = accept(result.init)) initializers.unshift(_);
        }
        else if (_ = accept(result)) {
            if (kind === "field") initializers.unshift(_);
            else descriptor[key] = _;
        }
    }
    if (target) Object.defineProperty(target, contextIn.name, descriptor);
    done = true;
};
var __runInitializers = (this && this.__runInitializers) || function (thisArg, initializers, value) {
    var useValue = arguments.length > 2;
    for (var i = 0; i < initializers.length; i++) {
        value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg);
    }
    return useValue ? value : void 0;
};
import { bindTool } from '@mavis/agent-core/tools';
import { CoreGlobTool } from '../core-tools/glob-tool.js';
import { LocalGlobToolDef } from './builtin-defs.js';
import { localCoreToolHost } from './local-core-tool-host.js';
import { resolveDesktopPrivateRuntimeRoots } from './local-grep.js';
export { buildGlobArgs, splitAbsoluteGlob } from '../core-tools/glob-tool.js';
let LocalGlobTool = (() => {
    let _classDecorators = [bindTool(LocalGlobToolDef)];
    let _classDescriptor;
    let _classExtraInitializers = [];
    let _classThis;
    let _classSuper = CoreGlobTool;
    var LocalGlobTool = class extends _classSuper {
        static { _classThis = this; }
        static {
            const _metadata = typeof Symbol === "function" && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0;
            __esDecorate(null, _classDescriptor = { value: _classThis }, _classDecorators, { kind: "class", name: _classThis.name, metadata: _metadata }, null, _classExtraInitializers);
            LocalGlobTool = _classThis = _classDescriptor.value;
            if (_metadata) Object.defineProperty(_classThis, Symbol.metadata, { enumerable: true, configurable: true, writable: true, value: _metadata });
            __runInitializers(_classThis, _classExtraInitializers);
        }
        constructor(workspaceRoot, options = {}) {
            const { privateRuntimeRoots, ...rgOptions } = options;
            super(workspaceRoot, localCoreToolHost, {
                rgOptions,
                privateRuntimeRoots: resolveDesktopPrivateRuntimeRoots(privateRuntimeRoots),
            });
        }
    };
    return LocalGlobTool = _classThis;
})();
export { LocalGlobTool };
//# sourceMappingURL=local-glob.js.map