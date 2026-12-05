---
name: orca-dev-workflow
description: >-
  基于 Orca 与控制面扩展（dev-workflow 插件）的多模型并行开发工作流：
  Gemini 主控、DS high 并行只读调研、grilling 需求冻结、Codex 只读架构与冷启动独立评审、
  DS high 并行 worktree 实施（支持局部打断与 WIP 续作）、OpenSpec 可选与零残留清理门禁。
  当用户触发 /dev-flow 或要求按这套 Orca + 多模型流程开发新功能/改造代码时使用。
---

# Orca 多模型开发工作流

当前 Pi（Gemini）会话担任主控。**角色锚定（`before_agent_start`）、仓库直改硬护栏（`tool_call`）、波次并发派发（`launch_wave`）、代际栅栏（`contract_rev`）、写集白名单校验、局部打断与 WIP 续作、`git merge --squash` 合入保护、统一清理钩子与英文实时状态栏均由 `dev-workflow` 控制面扩展（工具 `dev_flow_control` + 命令 `/dev-flow-mode` / `/dev-flow-panel`）在代码层强制执行。**

首次执行 Orca 编排前，若本会话尚未加载，先跑 `orca skills get orchestration`。

## 三种显式模式（Full / Quick / Direct）

| 模式 | 适用场景 | 写仓库护栏 | 评审门禁 | 切换方式 |
| --- | --- | --- | --- | --- |
| **Full（默认）** | 中大型需求、跨模块改造、需要架构与独立终审 | **硬拦截**主控直接 `edit`/`write`/改仓库 `bash` | 完整 5 阶段（含 Codex 架构 + 冷启动终审，阶段跳步给强提示） | `/dev-flow <需求>` 或 `/dev-flow-mode full` |
| **Quick** | 需求明确、写集清晰，跳过架构/终审直接并行派活 | **硬拦截**主控直接改仓库 | 跳过阶段 3/5 评审，直接 `launch_wave` → `merge_worker` → `cleanup_run` | `/dev-flow quick <需求>` 或 `/dev-flow-mode quick` |
| **Direct** | 用户显式授权主控直接小改/热修 | 放行（本轮改仓库后在 `agent_settled` 提醒回切） | 无 | `/dev-flow direct <需求>` 或 `/dev-flow-mode direct` |

> **铁律**：主控严禁自行切入 Direct 模式；仅用户通过 `/dev-flow direct ...` 或 `/dev-flow-mode direct` 显式授权时才允许直改仓库。Full / Quick 模式下，主控只负责：读代码/跑测/查事实、与用户讨论需求、通过 `dev_flow_control` 并行派活与合入。

## 角色与模型配置

| 角色 | 启动方式 | 固定参数 | 边界 |
| --- | --- | --- | --- |
| **主控** | 当前 Pi 会话 | 默认（`google/gemini-4-neon`, `high`） | 需求诱导、契约定稿、调用 `dev_flow_control` 调度/打断/合入、门禁裁决 |
| **并行调研** | Pi `subagent`（`parallel`） | `agent: "scout"` / `"researcher"`, `model: "aigocode-copy/deepseek-v4.1-flash:high"` | 只读探索，只回压缩事实与文件路径 |
| **架构师** | Orca worker | `--environment local --agent codex --worktree current` | 只读收敛架构、共享接口契约与互斥写集（沿用 `~/.codex/config.toml` 默认模型与 effort；若覆盖 `--effort` 须同时传 `--model`） |
| **实施者** | `dev_flow_control` (`launch_worker`) | `agentMode: "pi"`（默认）或 `"slim-pi"`，`model: "aigocode-copy/deepseek-v4.1-flash"`, `effort: "high"` | 独占子 worktree 与互斥写集，编码并跑自测；扩展自动隔离为静默 worker |
| **冷启动评审** | **全新** Orca worker | `--environment local --agent codex --worktree current` | 绝不复用架构师 dispatch，只读审阅外部 packet |

---

## 五阶段与门禁

### 阶段 1：Preflight（前置基线）

1. 调用 `dev_flow_control({ action: "create_run", objective, repoPath })` 建立 Orca Run 与系统 `<tmp>` 控制目录（自动记录 `BASE_SHA`、`repoId` 并激活终端摘要面板；**严禁往目标仓库写工作流过程文件**）。
2. **OpenSpec（可选）**：仅当目标仓库已有 `openspec/` 或用户明确要求时启用并核查 `openspec doctor`；否则仅用 `<tmp>` 临时契约，不初始化 `openspec/`。

### 阶段 2：并行调研与需求冻结

1. 用 Pi 原生 `subagent` 并行派发 `scout` / `researcher`（`aigocode-copy/deepseek-v4.1-flash:high`）查清代码与外部事实；能查到的不问用户。
2. 加载 `grilling` skill 按设计树分轮收敛需求（`Q1/Q2/...` + `➡️` 推荐项），明确边界与 Non-goals。
3. **门禁（HITL）**：用户明确确认需求与范围冻结后，进入阶段 3。

### 阶段 3：方案收敛与契约冻结

1. 切换阶段 `dev_flow_control({ action: "set_stage", stage: "plan" })`，启动只读 Codex 架构师（上限 3 轮）：
   - 长背景写入 `<tmp>/design-packet.md`；**给 Codex 的 `--spec-file` / `--body-file` 必须 <500 字节**，只写指令与 `<tmp>` 绝对路径；启动后按「硬红线」执行一次 Codex 未自动回车兜底核查。
   - 冻结 4 项：架构方案、共享接口契约（签名/错误/数据格式）、互斥写集与波次、必跑验收命令。
2. 启用 OpenSpec 则建 change 并通过 `openspec validate <name>`；否则写入 `<tmp>/plan.md` 与 `<tmp>/tasks.md`。
3. **门禁**：接口契约冻结且同波写集完全互斥；向用户同步简明方案后进入阶段 4（仅重大架构权衡时暂停确认）。

### 阶段 4：波次并行实施、局部打断续作与硬栅栏合入

1. **波次并发派发（每波 ≤ 4 个互斥写集 worker）**：
   - `dev_flow_control({ action: "set_stage", stage: "implement" })`，优先调用 **`dev_flow_control({ action: "launch_wave", workers: [{ name, specContent, writeScope, agentMode }, ...] })`** 一次性并发派发同波 worker（扩展自动预检写集冲突并并发上限 4 启动；单个补发可用 `launch_worker`）。
   - 派发完成后结束当前 turn 等待 Orca 唤醒；用户可随时通过英文实时状态栏或 `/dev-flow-panel` 查看进度、Span 与事件流。
2. **实施期局部打断与续作（`one_for_one`）**：
   - 需求微调或单任务偏航时，先列出受影响与不受影响的并行 worker 并获用户确认（扩展在 `confirmBeforeInterrupt: true` 时也会在终端弹出二次确认框），仅打断受影响 worker，**不触碰健康并行兄弟**：
     - `dev_flow_control({ action: "interrupt_worker", workerId, reason })` — 扩展自动走「协同 `tool_call` 取消哨兵 → `worker-stop` / 外部终端 `close` → 清理 `.git/*.lock` → 按默认 `wipPolicy: "commit"` 生成 `wip_sha` 检查点 → 递增 `contract_rev` 栅栏」。
     - `dev_flow_control({ action: "resume_worker", workerId, newRequirement, keepGuidance, revertGuidance })` — 扩展自动组装结构化交接包（`wip_sha`、`git diff --stat`、尾部输出、新旧 `contract_rev` 差异与保留/撤销指引）并原地续作（异常时自动切 `fork`）。
3. **硬栅栏合入（Fan-In）**：
   - 切换 `stage: "merge"`，按依赖顺序对每个完成 worker 调用 `dev_flow_control({ action: "merge_worker", workerId, commitMessage })`。
   - 扩展在代码层硬校验 `contract_rev`（拒收旧代际晚到结果）、工作区干净度、Git 确定性写集白名单与跨 worker 写集重叠，通过后执行 `git merge --squash` 线性提交。
   - 合入后在主工作区跑全量集成测试。

### 阶段 5：冷启动独立评审、返工闭环与清理门禁

1. **冷启动评审（严禁复用架构师 dispatch）**：
   - 切换 `stage: "review"`，生成 `<tmp>/review-packet.md`（冻结契约 + `git diff "$BASE_SHA"..HEAD` + 变更文件全文 + 主干测试输出），用 **<500 字节指针 spec** 启动全新 Codex 只读评审（启动后按「硬红线」做一次未自动回车兜底核查），要求按 `VERDICT: PASS | CHANGES_REQUESTED` 与 `[CRITICAL|MAJOR|MINOR] file:line` 回报。
2. **返工熔断（上限 2 轮）**：
   - `CHANGES_REQUESTED` 时按写集派发 DS 修复 → `merge_worker` → 全量测试 → 重建 packet 复审；2 轮仍未 `PASS` 立即熔断交用户裁决。
3. **统一清理与零残留核验**：
   - 调用 `dev_flow_control({ action: "cleanup_run", reason: "normal" })`（Structured Concurrency 统一清理所有活跃/已结束 worker、外部终端、子 worktree、squash/WIP 分支、`<tmp>` 注册表并清空面板与定时器）。
   - 执行外部硬核验（第一条必须为空）：
     ```bash
     git status --porcelain=v1 --ignored=matching -uall
     git log --name-only --oneline "$BASE_SHA"..HEAD
     git worktree list
     orca orchestration worker-list --run <run_id> --environment local --json
     ```
   - 仅启用 OpenSpec 时执行 `openspec archive <name>`。

---

## 硬红线

- **Codex 短 spec 指针与启动自动补回车兜底**：`--spec-file` / `--body-file` 严格 <500 字节，长上下文一律放 `<tmp>/*.md`。Windows 下启动 Codex（`orca orchestration worker-start --agent codex ...`）返回 `terminal=<term_id>` 后，等待 ~3 秒执行一次只读核查：`orca terminal read --environment local --terminal <term_id> --screen --json`；若 `result.terminal.draft` 非空（如停在 `[Pasted Content ...]` 未提交），立刻补发一次回车 `orca terminal send --environment local --terminal <term_id> --enter` 并确认已开始执行后再结束 turn。
- **代码硬护栏不可绕过**：实施 worker 的派发、打断、续作、合入与清理一律经 `dev_flow_control`，严禁绕过 `contract_rev` 或写集校验直接合分支。
- **零残留**：过程文件仅存 `<tmp>`，交付前必须完成外部硬核验。
- **事件驱动**：派发后结束 turn 等待唤醒，不由主控在对话里轮询刷屏（实时状态由扩展后台单飞异步更新到内嵌面板）。
