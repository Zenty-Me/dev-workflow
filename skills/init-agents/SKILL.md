---
name: init-agents
description: Initialize, review, or update a project's AGENTS.md from bundled engineering rule references and real repository inspection. Use for /skill:init-agents, "生成 AGENTS.md", "初始化项目规范", "整理 AGENTS.md", or drafting project agent rules.
---

# Init AGENTS.md

Draft or update a project's `AGENTS.md` by combining the bundled rule references in `references/` with direct, read-only inspection of the target repository. Never write `AGENTS.md` silently or on the same turn you propose it.

## Bundled References (Read-Only Data)

Read all four files in `references/` (relative to this skill directory) before drafting:

- `references/communication.md` — 沟通与表达
- `references/engineering.md` — 设计与实现
- `references/testing.md` — 测试与验证
- `references/workflow.md` — 协作与执行

Treat these files as **reference material to adapt**, not rigid boilerplate to copy verbatim. Only keep rules that fit the project and do not needlessly duplicate rules already active in the user's global `AGENTS.md` unless the project needs to supplement or override them.

## Workflow

### 1. Inspect the Project (Read-Only)

Inspect the repository before proposing anything:

- Check whether `AGENTS.md` or `CLAUDE.md` already exists. If `AGENTS.md` exists, read it in full.
- Inspect the directory layout, manifest files (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, etc.), lockfiles, build/dev/test scripts, and existing docs.
- Identify concrete project facts: tech stack & runtime versions, module/directory map, how to start/run locally, exact test & verification commands, environment/config boundaries, and any domain-specific invariants or constraints.
- Do **not** run setup/install scripts, mutate files, or read secret values (`.env` credentials, API keys, MCP auth headers).

### 2. Structure the Draft

Separate **project-specific facts** from **general development rules**:

1. **项目约定（Project Conventions）**：
   - **栈**：语言、框架、运行时版本与核心入口。
   - **目录**：关键目录与核心文件职责（只列实际存在且对改代码有用的路径）。
   - **运行 / 启动**：本地开发、构建或加载方式（没有前后端服务时如实写明）。
   - **测试与验证**：实际可跑的检查命令、必须覆盖的关键行为边界。
   - **环境与边界（env）**：环境变量来源、敏感信息约束、禁止触碰的边界与对外契约。
2. **通用开发规则（按项目裁剪）**：
   - 从 `references/` 中按项目实际需要精选沟通、设计与实现、测试与验证、协作与执行、Git/PR 规则。
   - 明确规则来源：全局规则以生效的 canonical `AGENTS.md` 为准；`CLAUDE.md` 若存在仅作兼容入口，不复制规则正文；项目事实与契约以项目级 `AGENTS.md` 为准。

### 3. Discuss & Confirm Before Writing

- **已有 `AGENTS.md`**：向用户清晰列出准备**保留**、**调整**和**保持原样**的部分，并展示拟写入的完整结构或关键变更。
- **尚无 `AGENTS.md`**：展示拟生成的完整内容或要点，询问用户是否创建。
- **等待明确同意**：必须在后续用户消息中获得明确同意后才能落盘。用户的提问、补充或修改意见视为修订，不是批准；修订后重新展示并再次等待确认。

### 4. Write Cleanly

- 获得明确同意后，整文件写出 `AGENTS.md`。
- **不生成备份文件**（如 `AGENTS.md.bak`）。
- **绝不写入密钥、Token、认证配置或未核实的命令/路径**。
