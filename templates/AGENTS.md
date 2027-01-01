# 项目协作与记忆规则（AGENTS.md）

本项目使用本地双轨记忆系统（`.memory/` / `rivetmem-mcp`）防止长会话失忆、幻觉与交接丢包。

## 1. 开工与压缩后恢复（强制）
- 在新窗口第 1 轮、或察觉上下文发生摘要压缩后，**修改任何文件前**必须先调用 MCP 工具 `memory_bootstrap`（必须显式传入当前项目 `workspace` 绝对路径；若 MCP 不可用，直接用 `read_file` 读取 `.memory/pinned/spec.md`、`.memory/pinned/redlines.md` 与 `.memory/pinned/active-checkpoint.md`）。
- 涉及具体模块设计、历史决策或报错排查时，先调用 `memory_search`；需要细节再调 `memory_get` 展开原文，**禁止凭印象猜测**。

## 2. 阶段落盘（强制）
- 每完成一个子任务/里程碑、修复非平凡 Bug、或用户拍板设计变更后，立即调用 `memory_record`（记录决策/踩坑/约定）并更新 `memory_checkpoint`。
- 若新决策推翻旧决策，优先使用 `memory_supersede` 显式建立替代链，保留历史出处。
- **严禁**向记忆系统写入任何 API Key、Token 或私钥。

## 3. 规划 → 执行交接纪律
- 交接任务时**不靠口头转述重写细节**，必须只传递文件指针（`.memory/pinned/spec.md`、`redlines.md`、`active-checkpoint.md`）及具体任务 ID，要求执行端直接读取原文。
- 若发现返回结果中存在 `degraded: true` 或 `EMBEDDING_CONFIG_MISMATCH` 告警，向用户如实说明已降级为本地 FTS5 检索，不得隐瞒。

## 4. 硬约束红线（末尾复述，始终有效）
1. 硬约束文件（`.memory/pinned/spec.md`、`redlines.md`）永不交由自动摘要或整理任务覆盖。
2. 禁止硬编码或提交任何 API Key / Token / 私钥到代码、配置或 Git 仓库。
3. 未经用户明确批准，不得修改锁定范围外的文件或触发大规模重建/付费批处理。
4. 遇到检索未命中的接口/参数细节，必须读源码或文档核验，严禁编造。
