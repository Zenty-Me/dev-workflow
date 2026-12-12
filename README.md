# dev-mode (Pi 工程工作流插件)

将 [pstack](https://github.com/cursor/plugins/tree/main/pstack) 裁剪并适配为面向 [Pi](https://pi.dev) 的个人工程工作流插件，原生支持 Pi `subagent`（并行 + worktree 隔离）、本机外部 Codex CLI（`codex-exec` / `codex-exec-writer`），并内置 `init-agents` 技能用于规范生成项目 `AGENTS.md`。

## 1. 安装与加载

```bash
# 永久安装本地插件
pi install D:/code/pi-plugins/dev-mode

# 或仅当前会话试用
pi -e D:/code/pi-plugins/dev-mode
```

> 若之前装过旧版 `dev-workflow`（`orca-dev-workflow`），先移除旧路径并删除 `~/.pi/agent/skills/orca-dev-workflow`（如有），再重新安装或在 Pi 中执行 `/reload`。

## 2. 首次配置（配好模型与 Codex CLI）

在 Pi 中执行一次：

```text
/skill:setup-pstack
```

它会检测当前可用模型和代理，引导你生成 `~/.pi/agent/pstack-models.md`。插件会在每轮对话自动读取该文件，**改完即生效，无需重启**。

你也可以直接手动创建/编辑 `~/.pi/agent/pstack-models.md`，例如把外部 Codex CLI 配到架构、评审和赛马角色里：

```markdown
# pstack models (Pi)

- feature, refactoring: inherit-parent
- bug-fix: inherit-parent
- perf-issue: inherit-parent
- hillclimb: inherit-parent
- judgment and prose: inherit-parent
- arena runners: inherit-parent, codex-exec-writer
- arena cross-judge pool: codex-exec
- swarm workers: inherit-parent
- interrogate reviewers: codex-exec-writer, inherit-parent
```

> **关于外部 Codex CLI**：
> - `codex-exec`：只读一次性分析（架构、影响面、裁判、只读评审）。
> - `codex-exec-writer`：可写工作区一次性执行（`interrogate` 实跑复现、`arena` 赛马、`swarm` 并行；搭配 `worktree: true` 隔离）。
> - 二者均读取你本机 `~/.codex/config.toml`，不支持传 Pi 的 `model` 覆盖参数，也不支持 `resume`/`steer`。

## 3. 日常怎么用

### 方式一：开启常驻 `dev-mode`（推荐）

像 Cursor 的 Custom Mode 一样，开启后整个会话都会按工程原则与 17 套剧本（开发、排障、重构、性能、原型、长程迭代等）工作：

```text
/dev-mode 帮我重构支付模块并补齐测试   # 开启模式并立即开始干活
/dev-mode on                            # 仅开启模式（状态栏显示 dev-mode: ON）
/dev-mode status                        # 查看当前状态
/dev-mode off                           # 关闭模式
/dev-mode                               # 快捷切换开/关
```

状态会随当前会话持久化，重启/恢复会话自动保持。

### 方式二：按场景直接调 13 个高频技能

不必开 `dev-mode` 也能随时单独调用（输入 `/skill:<名称>` 或直接自然语言触发）：

| 你想做什么 | 命令 / 技能 |
| --- | --- |
| 结合内置通用规则素材与项目现状，讨论并规范生成/更新 `AGENTS.md` | `/skill:init-agents` |
| 先定接口、类型与模块边界，再写代码 | `/skill:architect` |
| 让多个模型各自写一版方案，裁判打分并嫁接最优解 | `/skill:arena` |
| 把大任务切块，用多 worktree 并行跑完再汇总 | `/skill:swarm` |
| 派多个模型实跑测试来“搞崩”你的改动（实证式对抗评审） | `/skill:interrogate` |
| 改动前摸清调用链、依赖和潜在影响范围 | `/skill:blast-radius` |
| 查清楚某段代码现在到底怎么跑的 | `/skill:how` |
| 查清楚某段代码当初为什么这么写（结合 git 历史） | `/skill:why` |
| 快速补课：总结最近改动、分支进展或仓库现状 | `/skill:ketchup` |
| 任务结束后复盘，把踩坑沉淀进规则或项目文档 | `/skill:reflect` |
| 配置/修改各角色使用的模型与 Codex CLI | `/skill:setup-pstack` |
| 查看全部可用技能与用法速查 | `/skill:poteto-help` |
| 手动按 `dev-mode` 流程跑单次任务 | `/skill:dev-mode` |

### 按需加载的内置资源（不占常驻上下文）

以下内容放在 `resources/pstack/` 中，模型只在需要时自动读取，不会塞满每轮 system prompt：
- **10 个按需技能**：`correct`、`create-verification-skill`、`maintain-verification-skill`、`figure-it-out`、`no-comments`、`recall`、`show-me-your-work`、`tdd`、`teach`、`typescript-best-practices`（想用时直接说“按 `tdd` 写”或“用 `no-comments` 清理一下”即可）。
- **24 条工程原则**（`principle-*`）、**17 套工作流剧本**（`dev-mode/playbooks/`）与 **2 个代理定义**（`poteto-agent`、`comment-sicko`）。
- 全局 `~/.agents/skills/` 中已有的写作类技能（`unslop`、`technical-writing`、`sharpen`、`reframe`、`in-your-own-words`）直接复用，本插件不重复注册。

## 4. 目录结构与自测

```text
extensions/dev-mode/index.ts # /dev-mode 开关与 pstack-models.md 自动注入
skills/init-agents/          # 规范生成/更新项目 AGENTS.md 的技能及 4 份通用规则素材
docs/harness/pi.md           # Cursor -> Pi 工具/子代理/Codex CLI 映射表
resources/pstack/            # 裁剪后的 pstack skills、principles、playbooks、agents
tests/dev-mode.test.ts       # 清单路径、裁剪范围与扩展行为测试
```

运行测试：

```bash
npm test
```
