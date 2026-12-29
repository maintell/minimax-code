# cleanminimax

MiniMax Code 数据目录（默认 `%USERPROFILE%\.minimax`）的空间分析与**人工确认后**清理工具，Rust + GPUI 实现。

## 能做什么

| 标签页 | 内容 |
| --- | --- |
| 空间总览 | 总占用、各一级条目占比、`v2` 子目录构成、按风险分级的分类表（每类给出可清理原因） |
| 会话树 | `v2/sessions` 与 `background-tasks` 合并成树：子 Agent 会话缩进挂在父会话下，后台任务挂在打开它的会话下；勾选父节点会连带整个子树；可折叠、虚拟滚动 |
| 清理记录 | 上一次清理的删除 / 随父删除 / 跳过 / 失败明细 |

树的构建规则（`src/tree.rs`）：

- 会话按 `parentSessionId` 建立父子关系（来自 `messages.jsonl` 首行注入的上下文或 manifest）；自引用与成环的链接会被丢弃，保证每个节点可达。
- 后台任务按「哪个会话的 `messages.jsonl` 首次提到该 `bg_...` id」归属；没有会话引用的任务保留为顶层条目，不会被隐藏。
- 每个节点显示自身大小与整棵子树大小，按子树大小排序。

清理永远分两步：勾选 → 「生成清理清单」 → 在确认框里核对路径与大小 → 「确认删除」。
删除是永久的（不进回收站），执行前每个目标都会重新校验：

- 必须位于数据目录之内；
- 拒绝删除数据目录本身或一级条目；
- 拒绝 `v2/sqlite`、`auth`、`memory`、`memories`、`agents`、`.builtin-skills`、`plugins`、`config.yaml`。
- 父目录与子项同时被选时，子项随父目录一并删除（在「清理记录」里标为「随父删除」），不会因为「路径已不存在」被误报为跳过。

## 构建

产物定向到 F 盘（`.cargo/config.toml` 中的 `target-dir`）：

```powershell
cd D:\Code\minimax-code\cleanminimax
$env:CARGO_INCREMENTAL = '0'
cargo build --release
# F:\Build\cleanminimax\target\release\cleanminimax.exe
```

要求：Rust 1.88+（edition 2024 依赖）、MSVC 工具链、`gpui` / `gpui_platform` 0.3。

数据目录可用环境变量覆盖：`MINIMAX_DATA_DIR=<path>`。

## 测试

核心逻辑（扫描解析、树构建、删除保护）不依赖 GPUI，可无界面测试：

```powershell
cargo test --lib
```
