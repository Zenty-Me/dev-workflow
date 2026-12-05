# Dev Workflow · Orca 多模型并行开发工作流

面向 [Pi](https://pi.dev) 与 [Orca](https://github.com/orca-cli) 的多模型并行开发控制面插件。将 **Gemini 主控调度、DeepSeek 并行只读调研、Codex 只读架构收敛与冷启动独立终审、多 worktree 并行实施** 封装为一个带代码层硬护栏的 Pi Package（Extension + Skill + `/dev-flow` Prompt）。

[系统架构](#系统架构) · [界面预览](#界面预览) · [核心机制](#核心机制) · [安装与使用](#安装与使用) · [命令与工具参考](#命令与工具参考) · [开发验证](#开发验证)

> 环境要求：Pi **1.x**、Node.js **22.19.0+**、Git 与已登录/可用的 `orca` CLI。

---

## 系统架构

### 1. 多模型编排与控制面硬护栏

```mermaid
flowchart TB
    User["用户 /dev-flow [quick|direct] &lt;需求&gt;"] --> Coord["主控会话 (Pi · Gemini)<br/>需求冻结 · 契约决策 · 调度合入"]

    subgraph ControlPlane["dev-workflow 控制面扩展 (extensions/orca-dev-workflow)"]
        Guard["tool_call 写仓库硬护栏<br/>Full / Quick 拦截主控直改仓库"]
        Tool["dev_flow_control 工具<br/>create_run · launch_wave · interrupt · resume · merge · cleanup"]
        Fence["代际栅栏 (contract_rev)<br/>+ Git 写集白名单校验"]
        UI["终端实时状态栏 + /dev-flow-panel<br/>(Workers / Spans / Events)"]
    end

    Coord <--> Guard
    Coord --> Tool
    Tool --> Fence
    Tool --> UI

    Coord -. "Pi subagent (只读并行)" .-> Scout["调研员 (DeepSeek high)<br/>scout / researcher"]
    Coord -. "Orca worker (&lt;500B 指针 spec)" .-> Arch["只读架构师 (Codex)<br/>冻结接口契约与互斥写集"]

    Tool -- "launch_wave (并发 ≤ 4, 独占子 worktree)" --> W1["Worker A (DS high)<br/>writeScope: 模块 A"]
    Tool -- "launch_wave (自动隔离为静默 worker)" --> W2["Worker B (DS high)<br/>writeScope: 模块 B"]
    Tool -- "one_for_one 局部打断 + WIP 检查点" --> W3["Worker C (DS high)<br/>wip_sha 原地/fork 续作"]

    W1 -->|"merge_worker (git merge --squash)"| MainRepo["主工作区 (线性提交 + 全量测试)"]
    W2 -->|"merge_worker (硬校验 rev + writeScope)"| MainRepo
    W3 -->|"merge_worker"| MainRepo

    MainRepo -. "全新 Orca worker (冷启动)" .-> Review["独立评审员 (Codex)<br/>VERDICT: PASS / CHANGES_REQUESTED"]
```

### 2. 五阶段流水线与局部打断（`one_for_one`）

```mermaid
flowchart LR
    P1["1. Preflight<br/>create_run · BASE_SHA<br/>&lt;tmp&gt; 控制目录"] --> P2["2. 并行调研 &amp; 需求冻结<br/>DS subagent + grilling<br/>HITL 确认范围"]
    P2 --> P3["3. 方案与契约冻结<br/>Codex 架构师<br/>接口契约 + 互斥写集"]
    P3 --> P4["4. 波次并行实施<br/>launch_wave (≤4)<br/>独占 worktree"]

    P4 -- "单任务改向 / 偏航" --> Int["interrupt_worker<br/>取消哨兵 → wip_sha<br/>contract_rev++"]
    Int --> Res["resume_worker<br/>结构化交接包<br/>健康兄弟不受影响"]
    Res --> P4

    P4 --> Merge["merge_worker<br/>rev 栅栏 + 写集校验<br/>git merge --squash"]
    Merge --> P5["5. 冷启动评审 &amp; 清理<br/>新 Codex 评审 (2 轮熔断)<br/>cleanup_run 零残留核验"]
```

---

## 界面预览

以下预览由扩展内置的 `createWidgetComponent` 与 `WorkflowPanelComponent` 实际 `render()` 输出结合 Pi 深色主题生成，使用示例运行态数据。

<table>
  <tr>
    <td>
      <strong>顶部实时状态栏（Widget）</strong><br/>
      <img src="docs/screenshots/widget.svg" alt="Dev Workflow 顶部实时状态栏" />
    </td>
    <td>
      <strong>交互式面板 · Workers 标签页</strong><br/>
      <img src="docs/screenshots/panel-workers.svg" alt="Dev Workflow 交互式面板 Workers" />
    </td>
  </tr>
  <tr>
    <td>
      <strong>交互式面板 · Trace / Spans 标签页</strong><br/>
      <img src="docs/screenshots/panel-spans.svg" alt="Dev Workflow 交互式面板 Trace/Spans" />
    </td>
    <td>
      <strong>交互式面板 · Event History 标签页</strong><br/>
      <img src="docs/screenshots/panel-events.svg" alt="Dev Workflow 交互式面板 Event History" />
    </td>
  </tr>
</table>

运行 `npm run preview` 可在本地重新生成上述 4 张 SVG。

---

## 核心机制

### 三种显式运行模式

| 模式 | 适用场景 | 主控写仓库护栏 | 评审门禁 | 启动 / 切换 |
| --- | --- | --- | --- | --- |
| **Full（默认）** | 中大型需求、跨模块改造、需要架构与独立终审 | **硬拦截** `edit` / `write` / 改仓 `bash` | 完整 5 阶段（含 Codex 架构 + 冷启动终审） | `/dev-flow <需求>` 或 `/dev-flow-mode full` |
| **Quick** | 需求明确、写集清晰，跳过架构/终审直接并行派活 | **硬拦截**主控直接改仓库 | 跳过架构与终审，直接 `launch_wave` → `merge_worker` → `cleanup_run` | `/dev-flow quick <需求>` 或 `/dev-flow-mode quick` |
| **Direct** | 用户显式授权主控直接小改/热修 | 放行（改仓后在回合结束提醒回切） | 无 | `/dev-flow direct <需求>` 或 `/dev-flow-mode direct` |

### 关键工程护栏

- **代码层硬拦截（`tool_call`）**：在 Full / Quick 模式下，扩展直接拦截主控对目标仓库的 `edit` / `write` 及写仓库型 `bash` 命令，但放行只读检查、测试命令与 `<tmp>` 临时设计/评审文档写入。
- **双角色自动隔离**：同一扩展同时加载在主控和 Worker 会话中；Worker 启动时自动按 `terminalHandle` / `worktreePath` 识别自身角色，禁用控制面工具与状态栏，仅保留轻量心跳上报和取消哨兵检测。
- **`one_for_one` 局部打断与 WIP 续作**：支持在不触碰健康并行兄弟的前提下单独打断指定 Worker——自动写入协同取消哨兵、停止终端、清理 `.git/*.lock`、按策略提交 `wip_sha` 检查点并递增 `contract_rev`，随后携带 `wip_sha`、`git diff --stat` 与保留/撤销指引无缝续作。
- **单调代际栅栏与写集白名单（`merge_worker`）**：合入前在代码层强校验 `contract_rev`（拒绝旧代际晚到产物）、工作区干净度、Git 实际改动文件是否严格落在 `writeScope` 白名单内以及跨 Worker 写集重叠，通过后执行 `git merge --squash` 保持线性提交历史。
- **零残留清理（`cleanup_run`）**：工作流过程文件全部写入系统临时目录 `<tmp>/orca-dev-workflow`，绝不污染目标仓库；收尾统一清理所有 Worker、终端、子 worktree、临时分支与状态栏。

---

## 安装与使用

### 安装

通过 GitHub 直接安装为 Pi 全局插件：

```bash
pi install git:github.com/Zenty-Me/dev-workflow
```

或仅在单次会话中试用（不写入配置）：

```bash
pi -e git:github.com/Zenty-Me/dev-workflow
```

安装后在已打开的 Pi 会话中执行 `/reload`，然后输入：

```text
/dev-flow 实现 OAuth2 token 自动刷新与会话中间件改造
```

> 若此前在 `~/.pi/agent/` 下手工放过旧版 `extensions/orca-dev-workflow`、`skills/orca-dev-workflow` 或 `prompts/dev-flow.md`，切换到本插件前请先移除旧散落文件，避免命令与工具重复注册。

---

## 命令与工具参考

### 斜杠命令与快捷键

| 命令 / 快捷键 | 用途 |
| --- | --- |
| `/dev-flow [quick\|direct] <需求>` | 启动工作流（Prompt 入口，自动加载 `orca-dev-workflow` skill） |
| `/dev-flow-panel` / `Ctrl+Shift+O` | 打开交互式状态面板（`1/2/3` 或 `Tab` 切页，`i` 打断、`u` 续作、`r` 刷新、`p` 切换状态栏位置、`x` 取消运行） |
| `/dev-flow-mode <full\|quick\|direct>` | 显式切换当前运行模式 |
| `/dev-flow-status` | 查看当前运行状态摘要 |
| `/dev-flow-interrupt <workerId> [原因]` | 手动打断单个 Worker（`one_for_one`） |
| `/dev-flow-cancel` | 取消当前运行并执行统一清理 |
| `/dev-flow-config [key] [value]` | 配置偏好项（`placement` / `wip` / `confirm` / `worker-mode` / `shortcut`） |

### 控制面工具：`dev_flow_control`

| Action | 说明 |
| --- | --- |
| `create_run` | 初始化 Orca Run、记录 `BASE_SHA`、创建 `<tmp>` 控制目录并激活状态栏 |
| `set_stage` | 推进工作流阶段（`preflight` / `research` / `plan` / `implement` / `merge` / `review` / `cleanup`） |
| `launch_wave` | 一次性预检写集冲突并并发启动最多 4 个互斥写集 Worker |
| `launch_worker` | 启动单个 Worker（支持 `pi` 或 `slim-pi` 模式） |
| `status` | 同步本地心跳与 Orca 遥测状态，返回所有 Worker 与栅栏版本 |
| `interrupt_worker` | 局部打断单个 Worker，保存 WIP 检查点并递增 `contract_rev` |
| `resume_worker` | 生成结构化交接包并原地（或 `fork`）续作已打断的 Worker |
| `merge_worker` | 硬校验 `contract_rev` 与 `writeScope` 后执行 `git merge --squash`（支持 `dryRun`） |
| `cleanup_run` | 统一清理活跃/历史 Worker、worktree、临时分支与控制面状态 |

---

## 开发验证

### 目录结构

```text
dev-workflow/
├── package.json                      # Pi package 清单与 peerDependencies
├── extensions/orca-dev-workflow/     # 控制面扩展源码（index / core / runtime / ui / types）
├── skills/orca-dev-workflow/SKILL.md # 工作流编排规范 Skill
├── prompts/dev-flow.md               # /dev-flow 斜杠入口模板
├── docs/screenshots/                 # 面板与状态栏真实渲染 SVG 预览
└── tests/
    ├── control-plane.test.ts         # 栅栏、写集、打断续作、护栏与波次并发单元测试
    ├── ui-and-extension.mjs          # 80/100/120 列 UI 渲染与双角色隔离集成测试
    └── preview.mjs                   # SVG 截屏生成脚本
```

### 运行测试与重新生成截图

```bash
npm test      # 运行单元测试 + UI/扩展集成测试
npm run preview  # 重新生成 docs/screenshots/*.svg
```
