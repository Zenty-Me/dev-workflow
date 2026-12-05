---
description: 启动 Orca 多模型开发工作流（支持 Full / Quick / Direct 模式 + 写护栏 + 波次并发派发 + 英文实时状态栏）
argument-hint: "[quick|direct] <需求描述>"
---
请加载并严格遵循 `orca-dev-workflow` skill，并通过 `dev_flow_control` 扩展控制面执行本次任务。

本次任务输入：
${@:-(未提供需求，请先简短询问我要做什么，完成 Preflight 后进入需求诱导)}

模式识别：
- 若首词为 `quick`，调用 `dev_flow_control({ action: "create_run", mode: "quick", ... })` 跳过架构/终审直接并行派活；
- 若首词为 `direct`，调用 `dev_flow_control({ action: "create_run", mode: "direct", ... })` 允许本轮直接修改仓库；
- 其余默认 `mode: "full"`（严格 5 阶段，主控全程只拆任务、并行派活与讨论需求，禁止直接改仓库）。
- 随时可用 `/dev-flow-mode <full|quick|direct>` 显式切换模式，`/dev-flow-panel` 查看实时面板。

核心门禁：
1. **Preflight（OpenSpec 可选）**：调用 `dev_flow_control(create_run)` 建立 `<tmp>` 控制目录与实时状态栏；仅仓库已有 `openspec/` 或我明确指定时启用 OpenSpec。
2. **并行调研与需求冻结（Full）**：用 Pi `subagent`（`aigocode-copy/deepseek-v4.1-flash:high`）并行只读查事实，用 `grilling` 分轮收敛需求，等我明确确认后冻结。
3. **方案收敛（Full）**：用只读 Codex 架构师（`--spec-file` <500B 指针）冻结接口契约与互斥写集。
4. **波次并行实施与局部改向（Full / Quick）**：优先用 `dev_flow_control(launch_wave)` 一次性并发派发互斥写集 worker；按需 `interrupt_worker` / `resume_worker` 携带 `wip_sha` 续作；`merge_worker` 硬校验 `contract_rev` 与写集后 `squash` 合入并跑全量测试。
5. **冷启动评审（Full）与零残留收尾**：新开 Codex 冷启动评审外部 packet（2 轮熔断），最终调用 `dev_flow_control(cleanup_run)` 并附 `git status --porcelain=v1 --ignored=matching -uall`、`git worktree list`、`git log --name-only` 硬核验。
