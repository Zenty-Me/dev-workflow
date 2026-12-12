# pstack in Pi

pstack skills are authored with Cursor names. When running in Pi, read this adapter once per session and map every Cursor name in any pstack skill or playbook through the tables below. `<pstack>` is the `resources/pstack` directory inside this plugin package (whose absolute path is injected by the `pstack` Pi extension on `before_agent_start`).

Never pass a Cursor-only field or model slug that Pi's tool schema rejects.

## Tools

| Cursor | Pi |
| --- | --- |
| `Task` | `subagent` |
| `AskQuestion` | Ask directly in plain text (concise numbered options). |
| Open a todolist / copy playbook steps into todolist | Keep a compact checklist in your working plan / reply and update it at phase transitions. |
| Invoke another pstack skill (`/name` or "the **name** skill") | `read` `<pstack>/skills/<name>/SKILL.md` (or `~/.agents/skills/<name>/SKILL.md` for globally installed skills like `unslop`, `technical-writing`, `sharpen`, `reframe`, `in-your-own-words`). |
| `Grep`, `Glob` | `bash` with `rg` / `rg --files` |
| `Read`, `Write`, `StrReplace` | `read`, `write`, `edit` |

## Subagent fields (`Task` -> `subagent`)

| Cursor | Pi (`subagent`) |
| --- | --- |
| Single `Task` call | `subagent({ agent, task, model?, cwd?, worktree?, label? })` |
| Multiple parallel `Task` calls | `subagent({ workflow: "parallel", args: { tasks: [{ agent, task, model?, cwd?, label? }, ...] }, worktree? })` |
| `subagent_type: "generalPurpose"` | `agent: "worker"` (or `"scout"` / `"researcher"` when `readonly: true`) |
| `subagent_type: "poteto-agent"` | `agent: "worker"`, and prepend `<pstack>/agents/poteto-agent.md` instructions + `Read <pstack>/skills/dev-mode/worker.md before anything else.` and `<pstack>/skills/dev-mode/SKILL.md` absolute path in `task`. |
| `subagent_type: "comment-sicko"` | `agent: "reviewer"` (or `"worker"` readonly), and instruct it to read `<pstack>/agents/comment-sicko.md` in full first. |
| `readonly: true` | `agent: "scout"` / `"researcher"` / `"reviewer"`, plus state `"do not edit files"` in `task`. |
| `environment: "cloud"` | `worktree: true` (managed git worktree isolation). |
| `environment: "local"` | Omit `worktree` (or `worktree: false`). |
| `run_in_background: true` | Default in Pi (`async: true`). Return control and wait for native completion wake; never poll or sleep. |
| `resume` | `subagent({ action: "resume", id, message })` or spawn a fresh child with the prior report. |
| `file_attachments` | List absolute file paths in `task`. |

## Models & Config

| Cursor | Pi |
| --- | --- |
| `~/.cursor/rules/pstack-models.mdc` | `~/.pi/agent/pstack-models.md` (auto-injected every turn by the `pstack` extension when present). |
| Cursor slug (e.g. `claude-opus-5-5-xhigh-fast`) | Pi model spec `provider/model-id:effort` (e.g. `google/gemini-4-neon:high`). Call `subagent({ action: "models" })` to discover exact available models. |
| `auto` or `inherit-parent` | Omit `model` so the child inherits the parent session model. |
| External Codex CLI role (`codex-exec` / `codex-exec-writer`) | Use `agent: "codex-exec"` (read-only analysis/architecture/review) or `agent: "codex-exec-writer"` (workspace-writing implementation/repro, pair with `worktree: true`). **Do NOT pass `model`**, `resume`, or `steer`—external CLI profiles use local `~/.codex/config.toml` and are one-shot async only. |
| Custom Mode (`Option+Enter` / `Alt+Enter` on `/poteto-mode`) | Run `/dev-mode` (toggles persistent `dev-mode` on/off for the session, persisted across restarts). Use `/dev-mode on`, `/dev-mode off`, or `/dev-mode <task>`. |

## External Codex CLI (`codex-exec` / `codex-exec-writer`)

Pi's `subagent` ships builtin external-CLI profiles for the local `codex` binary:
- `codex-exec`: read-only one-shot analysis (`architect`, `blast-radius`, `arena` judge, read-only review).
- `codex-exec-writer`: workspace-writing one-shot execution (`interrogate` adversarial repro, `arena` runner, `swarm` worker; always pair with `worktree: true` when parallel or exploratory).

Rules when dispatching `codex-exec` / `codex-exec-writer`:
- **Never pass `model`** (external CLI profiles reject Pi model overrides; Codex uses local `~/.codex/config.toml`).
- **One-shot async only**: do not call `resume` or `steer`; for a follow-up pass, spawn a fresh child with prior findings.
- **No nested subagents**: put all needed file paths and instructions directly in `task`.
- In `~/.pi/agent/pstack-models.md`, any role may specify `codex-exec` or `codex-exec-writer` instead of `provider/model:effort` (e.g., `interrogate reviewers: codex-exec-writer, <other-vendor-model>`).

## setup-pstack in Pi

When running `setup-pstack`:
1. Detect available models via `subagent({ action: "models" })` and available agents via `subagent({ action: "list" })` (never invent or write Cursor slugs).
2. Read existing `~/.pi/agent/pstack-models.md` if present; otherwise start from the role list (`feature, refactoring`, `bug-fix`, `perf-issue`, `hillclimb`, `judgment and prose`, `arena runners`, `arena cross-judge pool`, `swarm workers`, `interrogate reviewers`).
3. Ask the user for reasoning budget (`large` / `medium` / `small`) and confirm per-role `provider/model:effort`, `inherit-parent`, or external CLI agent (`codex-exec` / `codex-exec-writer`).
4. Write `~/.pi/agent/pstack-models.md` (plain markdown, no `.mdc` frontmatter). The `pstack` extension reads it automatically on the next turn—no restart needed.

## Cursor-only features

Pi has no Cursor Automations, Bugbot, Cursor cloud dashboard, or `cursor-team-kit` (`/deslop`, `control-ui`, `control-cli`).
- Skip Cursor Automations / Bugbot / cloud-agent dashboard steps with a one-line note: `Skipped in Pi: <step>. <reason>.`
- For `opening-a-pr`, use `gh pr create` directly.
- For UI / CLI verification where pstack mentions `control-ui` / `control-cli`, use Pi's available browser tools (`ego-browser` / `browser_*`) or direct CLI commands.
