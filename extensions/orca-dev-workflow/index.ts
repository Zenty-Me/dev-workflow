import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	appendEvent,
	atomicWriteJson,
	buildCoordinatorSystemSection,
	buildModeSwitchMessage,
	detectRole,
	evaluateCoordinatorGuardrail,
	getFullModeStageAdvisory,
	isBashRepoMutation,
	isPathInsideRepo,
	loadConfig,
	loadRegistry,
	loadRunState,
	persistRunState,
	planPartialInterrupt,
	safeReadJson,
	saveConfig,
} from "./core.ts";
import {
	cleanupRun,
	createWorkflowRun,
	interruptWorker,
	launchWave,
	launchWorker,
	resumeWorker,
	setRunMode,
	setRunStage,
	syncLocalHeartbeats,
	syncOrcaTelemetry,
	verifyAndMergeWorker,
} from "./runtime.ts";
import type {
	ActiveWorkerEntry,
	AgentMode,
	CancelAck,
	CancelSentinel,
	ResumeMode,
	RunStage,
	RunState,
	WaveWorkerSpec,
	WipPolicy,
	WorkflowConfig,
	WorkflowMode,
	WorkerHeartbeat,
} from "./types.ts";
import { createWidgetComponent, type PanelAction, type TelemetryMeta, WorkflowPanelComponent } from "./ui.ts";

const WIDGET_KEY = "orca-dev-workflow";

const WaveWorkerParams = Type.Object({
	name: Type.String({ description: "Logical worker name (unique in wave)" }),
	specContent: Type.String({ description: "Self-contained worker spec markdown" }),
	writeScope: Type.Array(Type.String(), { description: "Allowed relative file/dir/glob write whitelist" }),
	agentMode: Type.Optional(Type.Union([Type.Literal("pi"), Type.Literal("slim-pi")])),
	model: Type.Optional(Type.String()),
	effort: Type.Optional(Type.String()),
	baseBranch: Type.Optional(Type.String()),
	promptSummary: Type.Optional(Type.String()),
});

const ControlParams = Type.Object({
	action: Type.Union([
		Type.Literal("create_run"),
		Type.Literal("launch_worker"),
		Type.Literal("launch_wave"),
		Type.Literal("status"),
		Type.Literal("interrupt_worker"),
		Type.Literal("resume_worker"),
		Type.Literal("merge_worker"),
		Type.Literal("set_stage"),
		Type.Literal("cleanup_run"),
	]),
	objective: Type.Optional(Type.String({ description: "Run objective (for create_run)" })),
	repoPath: Type.Optional(Type.String({ description: "Target Git repo path (for create_run; defaults to cwd)" })),
	mode: Type.Optional(
		Type.Union([Type.Literal("full"), Type.Literal("quick"), Type.Literal("direct")], {
			description: "Initial workflow mode for create_run (default: full; direct only when user explicitly requested it)",
		}),
	),
	runId: Type.Optional(Type.String({ description: "Optional existing runId to attach/operate on" })),
	workerId: Type.Optional(Type.String({ description: "Worker ID (for interrupt_worker, resume_worker, merge_worker)" })),
	name: Type.Optional(Type.String({ description: "Logical worker name (for launch_worker)" })),
	specContent: Type.Optional(Type.String({ description: "Self-contained worker spec markdown (for launch_worker)" })),
	writeScope: Type.Optional(Type.Array(Type.String(), { description: "Allowed relative file/dir/glob write whitelist" })),
	workers: Type.Optional(Type.Array(WaveWorkerParams, { description: "Parallel worker specs for launch_wave (max 4 concurrent)" })),
	maxConcurrency: Type.Optional(Type.Number({ description: "Max parallel launches for launch_wave (1-4, default 4)" })),
	agentMode: Type.Optional(Type.Union([Type.Literal("pi"), Type.Literal("slim-pi")])),
	model: Type.Optional(Type.String()),
	effort: Type.Optional(Type.String()),
	reason: Type.Optional(Type.String({ description: "Reason for interrupt or cleanup" })),
	wipPolicy: Type.Optional(Type.Union([Type.Literal("commit"), Type.Literal("unstaged"), Type.Literal("auto")])),
	newRequirement: Type.Optional(Type.String({ description: "Updated requirement for resume_worker" })),
	previousRequirement: Type.Optional(Type.String({ description: "Previous requirement summary for resume_worker" })),
	keepGuidance: Type.Optional(Type.String({ description: "What existing WIP code to KEEP on resume" })),
	revertGuidance: Type.Optional(Type.String({ description: "What conflicting WIP code to REVERT/REMOVE on resume" })),
	resumeMode: Type.Optional(Type.Union([Type.Literal("inplace"), Type.Literal("fork")])),
	commitMessage: Type.Optional(Type.String({ description: "Squash commit message for merge_worker" })),
	dryRun: Type.Optional(Type.Boolean({ description: "Check fence & writeScope without merging" })),
	stage: Type.Optional(
		Type.Union([
			Type.Literal("preflight"),
			Type.Literal("research"),
			Type.Literal("plan"),
			Type.Literal("implement"),
			Type.Literal("merge"),
			Type.Literal("review"),
			Type.Literal("cleanup"),
			Type.Literal("completed"),
			Type.Literal("cancelled"),
			Type.Literal("failed"),
		]),
	),
});

function hasActiveWorkers(state: RunState | null): boolean {
	if (!state) return false;
	if (["completed", "cancelled", "failed"].includes(state.stage)) return false;
	return Object.values(state.workers).some((w) =>
		["pending", "starting", "running", "stalled", "interrupting"].includes(w.status),
	);
}

export default function orcaDevWorkflowExtension(pi: ExtensionAPI) {
	// Dual-role state: detect immediately at load time so pre-registered child workers
	// never even register coordinator tools, slash commands, shortcuts, or UI hooks.
	const initialRole = detectRole(process.env, process.cwd(), loadRegistry());
	let role: "coordinator" | "worker" = initialRole.role;
	let workerEntry: ActiveWorkerEntry | undefined = initialRole.entry;
	let workerToolCount = 0;
	let shutdownTriggered = false;

	// Coordinator state
	let config: WorkflowConfig = loadConfig();
	let activeRun: RunState | null = null;
	let pendingMode: WorkflowMode | undefined;
	let lastCtx: ExtensionContext | null = null;
	let telemetryMeta: TelemetryMeta = {};
	let widgetComp: (ReturnType<typeof createWidgetComponent>) | null = null;
	let activePanel: WorkflowPanelComponent | null = null;
	let requestWidgetRender: (() => void) | null = null;

	// Single-flight async polling + lightweight animation handles (ZERO timers when idle)
	let localTimer: ReturnType<typeof setInterval> | null = null;
	let orcaTimer: ReturnType<typeof setInterval> | null = null;
	let animTimer: ReturnType<typeof setInterval> | null = null;
	let orcaPollInFlight = false;
	let pollAbort: AbortController | null = null;

	function writeWorkerHeartbeat(phase: WorkerHeartbeat["phase"], lastTool?: string): void {
		if (!workerEntry) return;
		const hb: WorkerHeartbeat = {
			ts: Date.now(),
			pid: process.pid,
			terminalHandle: process.env.ORCA_TERMINAL_HANDLE,
			cwd: process.cwd(),
			phase,
			lastTool,
			toolCount: workerToolCount,
		};
		try {
			atomicWriteJson(workerEntry.heartbeatPath, hb);
		} catch {
			// Never crash worker execution on telemetry I/O
		}
	}

	function resolveWorkerEntry(cwd: string): ActiveWorkerEntry | undefined {
		const detected = detectRole(process.env, cwd, loadRegistry());
		if (detected.role === "worker") {
			role = "worker";
			workerEntry = detected.entry;
			return workerEntry;
		}
		return undefined;
	}

	function stopPolling(): void {
		if (localTimer) {
			clearInterval(localTimer);
			localTimer = null;
		}
		if (orcaTimer) {
			clearInterval(orcaTimer);
			orcaTimer = null;
		}
		if (animTimer) {
			clearInterval(animTimer);
			animTimer = null;
		}
		if (pollAbort) {
			pollAbort.abort();
			pollAbort = null;
		}
		orcaPollInFlight = false;
	}

	function clearWidget(ctx?: ExtensionContext | null): void {
		const target = ctx ?? lastCtx;
		if (target?.hasUI) {
			target.ui.setWidget(WIDGET_KEY, undefined);
		}
		widgetComp = null;
		requestWidgetRender = null;
	}

	function notifyWidgetDirty(): void {
		widgetComp?.markDirty();
		requestWidgetRender?.();
		activePanel?.refresh();
	}

	function mountWidget(ctx: ExtensionContext): void {
		if (role !== "coordinator" || !ctx.hasUI || !activeRun) return;
		if (["completed", "cancelled", "failed"].includes(activeRun.stage)) {
			clearWidget(ctx);
			return;
		}
		ctx.ui.setWidget(
			WIDGET_KEY,
			(tui, theme: Theme) => {
				const comp = createWidgetComponent(
					() => activeRun,
					() => config,
					() => telemetryMeta,
					theme,
				);
				widgetComp = comp;
				requestWidgetRender = () => tui.requestRender();
				return comp;
			},
			{ placement: config.widgetPlacement },
		);
	}

	function syncTimers(ctx?: ExtensionContext | null): void {
		if (role !== "coordinator") {
			stopPolling();
			return;
		}
		if (!activeRun || !hasActiveWorkers(activeRun)) {
			stopPolling();
			if (activeRun && ["completed", "cancelled", "failed"].includes(activeRun.stage)) {
				clearWidget(ctx);
			}
			return;
		}

		if (ctx && !widgetComp) {
			mountWidget(ctx);
		}

		if (!animTimer) {
			animTimer = setInterval(() => {
				if (!activeRun || !hasActiveWorkers(activeRun)) {
					stopPolling();
					return;
				}
				telemetryMeta = {
					...telemetryMeta,
					spinnerFrame: ((telemetryMeta.spinnerFrame ?? 0) + 1) % 10,
				};
				notifyWidgetDirty();
			}, config.animationIntervalMs ?? 120);
			animTimer.unref?.();
		}

		if (!localTimer) {
			localTimer = setInterval(() => {
				if (!activeRun) {
					stopPolling();
					return;
				}
				const changed = syncLocalHeartbeats(activeRun, config);
				if (changed) notifyWidgetDirty();
			}, config.localPollIntervalMs);
			localTimer.unref?.();
		}

		if (!orcaTimer) {
			orcaTimer = setInterval(() => {
				if (!activeRun || orcaPollInFlight) return;
				if (!hasActiveWorkers(activeRun)) {
					stopPolling();
					return;
				}
				orcaPollInFlight = true;
				pollAbort = new AbortController();
				void syncOrcaTelemetry(activeRun, config, { signal: pollAbort.signal })
					.then((res) => {
						telemetryMeta = {
							lastOrcaPollMs: res.durationMs,
							lastOrcaPollAt: Date.now(),
							lastPollError: res.error,
						};
						notifyWidgetDirty();
						if (!hasActiveWorkers(activeRun)) {
							stopPolling();
						}
					})
					.catch((err) => {
						telemetryMeta = { ...telemetryMeta, lastPollError: String(err) };
					})
					.finally(() => {
						orcaPollInFlight = false;
						pollAbort = null;
					});
			}, config.orcaPollIntervalMs);
			orcaTimer.unref?.();
		}
	}

	function ensureRun(runId?: string): RunState {
		if (activeRun && (!runId || activeRun.runId === runId)) return activeRun;
		if (runId) {
			const loaded = loadRunState(runId);
			if (loaded) {
				activeRun = loaded;
				return loaded;
			}
		}
		throw new Error(runId ? `Run '${runId}' not found in <tmp> control store.` : "No active workflow run.");
	}

	async function confirmWorkerInterrupt(
		ctx: ExtensionContext,
		run: RunState,
		workerId: string,
		wipPolicy: WipPolicy,
		opts: { reason?: string; isResume?: boolean } = {},
	): Promise<boolean> {
		if (!config.confirmBeforeInterrupt || !ctx.hasUI) return true;
		const plan = planPartialInterrupt(run, [workerId]);
		const targetName = run.workers[workerId]?.name || workerId;
		const affectedNames =
			plan.affected.length > 0 ? plan.affected.map((w) => w.name || w.id).join("、") : targetName;
		const unaffectedNames =
			plan.unaffected.length > 0 ? plan.unaffected.map((w) => w.name || w.id).join("、") : "无";
		const saveHint =
			wipPolicy === "unstaged"
				? "已写到一半的代码会保留在工作区，不会丢失"
				: "已写到一半的代码会自动保存，不会丢失";
		const title = opts.isResume
			? `确认暂停并重启子任务 ${targetName}？`
			: `确认暂停子任务 ${targetName}？`;
		const lines = [
			opts.reason?.trim() ? `原因：${opts.reason.trim()}` : null,
			`将被暂停：${affectedNames}（${saveHint}）`,
			`继续运行：${unaffectedNames}`,
			"",
			opts.isResume
				? "确认 = 暂停后按新要求重启；取消 = 保持现状继续运行"
				: "确认 = 立即暂停该任务；取消 = 保持现状继续运行",
		].filter((line): line is string => line !== null);
		return ctx.ui.confirm(title, lines.join("\n"));
	}

	async function openPanel(ctx: ExtensionContext): Promise<void> {
		if (role !== "coordinator" || !ctx.hasUI) return;
		while (true) {
			const action = await ctx.ui.custom<PanelAction>(
				(tui, theme, _kb, done) => {
					const comp = new WorkflowPanelComponent(
						() => activeRun,
						() => config,
						() => telemetryMeta,
						theme,
						done,
						() => tui.requestRender(),
					);
					activePanel = comp;
					return {
						render: (w) => comp.render(w),
						invalidate: () => comp.invalidate(),
						handleInput: (d) => comp.handleInput(d),
						dispose: () => {
							if (activePanel === comp) activePanel = null;
						},
					};
				},
				{
					overlay: true,
					overlayOptions: {
						width: "88%",
						maxHeight: "82%",
						anchor: "center",
					},
				},
			);

			if (!action || action.type === "close") return;

			if (action.type === "refresh" && activeRun) {
				const res = await syncOrcaTelemetry(activeRun, config);
				telemetryMeta = { lastOrcaPollMs: res.durationMs, lastOrcaPollAt: Date.now(), lastPollError: res.error };
				notifyWidgetDirty();
				continue;
			}

			if (action.type === "toggle_placement") {
				const nextPlacement = config.widgetPlacement === "aboveEditor" ? "belowEditor" : "aboveEditor";
				config = saveConfig({ widgetPlacement: nextPlacement });
				if (activeRun) mountWidget(ctx);
				ctx.ui.notify(`Widget placement -> ${nextPlacement}`, "info");
				continue;
			}

			if (action.type === "interrupt" && activeRun) {
				const target = activeRun.workers[action.workerId];
				if (!target) continue;
				const ok = await confirmWorkerInterrupt(ctx, activeRun, target.id, config.wipPolicy);
				if (!ok) continue;
				const reason = (await ctx.ui.input("Interrupt reason", "requirement change / pause")) || "user interrupt";
				const res = await interruptWorker(activeRun, target.id, { reason, wipPolicy: config.wipPolicy });
				notifyWidgetDirty();
				syncTimers(ctx);
				ctx.ui.notify(
					`Interrupted ${res.workerId} via ${res.stopMethod} (wip:${res.wipSha?.slice(0, 7) ?? "none"}, unaffected:${res.unaffectedWorkers.length})`,
					"info",
				);
				continue;
			}

			if (action.type === "resume" && activeRun) {
				const target = activeRun.workers[action.workerId];
				if (!target) continue;
				const newReq = await ctx.ui.input("Updated requirement for resume", "Describe delta requirement");
				if (!newReq) continue;
				if (["starting", "running", "stalled"].includes(target.status)) {
					const ok = await confirmWorkerInterrupt(ctx, activeRun, target.id, config.wipPolicy, {
						reason: newReq,
						isResume: true,
					});
					if (!ok) continue;
					await interruptWorker(activeRun, target.id, { reason: `resume: ${newReq}`, wipPolicy: config.wipPolicy });
				}
				const keep = (await ctx.ui.input("KEEP guidance", "Keep existing non-conflicting changes")) || "Keep existing non-conflicting WIP code.";
				const revert = (await ctx.ui.input("REVERT guidance", "Remove conflicting/broken WIP")) || "Remove any conflicting or failing placeholder code.";
				const resumed = await resumeWorker(activeRun, target.id, {
					newRequirement: newReq,
					keepGuidance: keep,
					revertGuidance: revert,
					agentMode: config.defaultWorkerMode,
				});
				notifyWidgetDirty();
				syncTimers(ctx);
				ctx.ui.notify(`Resumed ${target.id} -> ${resumed.id} (rev:${resumed.contractRev})`, "info");
				continue;
			}

			if (action.type === "cancel_run" && activeRun) {
				const ok = await ctx.ui.confirm(
					"确认取消当前工作流？",
					"将停止所有运行中的子任务，并清理临时工作区和临时分支（已合入主分支的代码不受影响）。",
				);
				if (!ok) continue;
				const summary = await cleanupRun(activeRun, { reason: "cancel" });
				stopPolling();
				clearWidget(ctx);
				ctx.ui.notify(
					`Cancelled ${activeRun.runId}: stopped=${summary.stoppedDispatches.length}, worktrees=${summary.removedWorktrees.length}, branches=${summary.deletedBranches.length}`,
					"warning",
				);
				return;
			}
		}
	}

	// ---- Lifecycle hooks ----

	pi.on("session_start", async (_event, ctx) => {
		lastCtx = ctx;
		config = loadConfig();
		const detected = detectRole(process.env, ctx.cwd, loadRegistry());
		role = detected.role;
		workerEntry = detected.entry;

		if (role === "worker") {
			// Strict child-worker isolation: no UI, no footer, no widget, no polling.
			writeWorkerHeartbeat("starting");
			return;
		}
	});

	pi.on("turn_start", async (_event, ctx) => {
		if (role !== "worker" && !activeRun) {
			const maybe = resolveWorkerEntry(ctx.cwd);
			if (maybe) writeWorkerHeartbeat("starting");
		}
	});

	// Coordinator dynamic role/state anchoring (cache-friendly section diff via systemPromptOptions.sections)
	pi.on("before_agent_start", async (event, ctx) => {
		if (role !== "coordinator") return;
		lastCtx = ctx;
		const sections = event.systemPromptOptions?.sections;
		if (!sections) return;
		if (activeRun && !["completed", "cancelled", "failed"].includes(activeRun.stage)) {
			sections.orca_workflow = buildCoordinatorSystemSection(activeRun);
		} else if ("orca_workflow" in sections) {
			delete sections.orca_workflow;
		}
	});

	// Coordinator tool_call guardrail + child worker cooperative cancellation checkpoint & heartbeat
	pi.on("tool_call", async (event, ctx) => {
		// Re-check registry lazily in case registration landed milliseconds after boot
		if (role !== "worker" && !activeRun) {
			const maybe = resolveWorkerEntry(ctx.cwd);
			if (maybe) writeWorkerHeartbeat("starting");
		}
		if (role === "coordinator") {
			if (!activeRun || ["completed", "cancelled", "failed"].includes(activeRun.stage)) return undefined;
			const input = (event.input ?? {}) as Record<string, unknown>;
			const decision = evaluateCoordinatorGuardrail({
				state: activeRun,
				toolName: event.toolName,
				input,
				cwd: ctx.cwd,
			});
			if (decision.blocked) {
				const ev = appendEvent(activeRun, {
					type: "guardrail_blocked",
					detail: `Blocked ${event.toolName} (${decision.category ?? "policy"}) in ${activeRun.mode} mode`,
				});
				persistRunState(activeRun, undefined, ev);
				notifyWidgetDirty();
				return { block: true, reason: decision.reason };
			}
			// Track repo edits performed in Direct mode so we can remind the user on agent_settled
			if ((activeRun.mode ?? "full") === "direct") {
				const editedRepo =
					((event.toolName === "edit" || event.toolName === "write") &&
						typeof input.path === "string" &&
						isPathInsideRepo(input.path, activeRun.repoPath, ctx.cwd)) ||
					(event.toolName === "bash" &&
						typeof input.command === "string" &&
						isBashRepoMutation(input.command, activeRun.repoPath));
				if (editedRepo && !activeRun.directModeEdited) {
					activeRun.directModeEdited = true;
					persistRunState(activeRun);
					notifyWidgetDirty();
				}
			}
			return undefined;
		}
		if (role !== "worker" || !workerEntry) return undefined;

		if (fs.existsSync(workerEntry.cancelSentinelPath)) {
			const sentinel = safeReadJson<CancelSentinel>(workerEntry.cancelSentinelPath);
			const ack: CancelAck = {
				runId: workerEntry.runId,
				workerId: workerEntry.workerId,
				dispatchId: workerEntry.dispatchId,
				pid: process.pid,
				ackedAt: Date.now(),
				blockedTool: event.toolName,
			};
			try {
				atomicWriteJson(workerEntry.ackPath, ack);
			} catch {
				// best effort
			}
			writeWorkerHeartbeat("cancelled", event.toolName);
			if (!shutdownTriggered) {
				shutdownTriggered = true;
				setTimeout(() => {
					try {
						ctx.shutdown();
					} catch {
						// ignore
					}
				}, 20);
			}
			return {
				block: true,
				terminate: true,
				reason: `Cancelled by orca-dev-workflow coordinator (${sentinel?.reason ?? "interrupt"})`,
			};
		}

		workerToolCount += 1;
		writeWorkerHeartbeat("tool_start", event.toolName);
		return undefined;
	});

	pi.on("tool_execution_end", async (event) => {
		if (role === "worker" && workerEntry && !shutdownTriggered) {
			writeWorkerHeartbeat("tool_end", event.toolName);
		}
	});

	pi.on("agent_end", async () => {
		if (role === "worker" && workerEntry) {
			writeWorkerHeartbeat(shutdownTriggered ? "cancelled" : "ended");
		}
	});

	pi.on("agent_settled", async (_event, ctx) => {
		if (role !== "coordinator" || !activeRun) return;
		if (["completed", "cancelled", "failed"].includes(activeRun.stage)) return;
		if ((activeRun.mode ?? "full") === "direct" && activeRun.directModeEdited && ctx.hasUI) {
			const backMode = activeRun.previousNonDirectMode ?? "full";
			ctx.ui.notify(
				`Direct mode active (repo edited) — run /dev-flow-mode ${backMode} to resume Orca delegation.`,
				"warning",
			);
			notifyWidgetDirty();
		}
	});

	// Structured Concurrency unified shutdown cleanup
	pi.on("session_shutdown", async (_event, ctx) => {
		stopPolling();
		clearWidget(ctx);
		if (role === "coordinator" && activeRun && !activeRun.cleanedUp && hasActiveWorkers(activeRun)) {
			try {
				await cleanupRun(activeRun, { reason: "session_shutdown" });
			} catch {
				// Best-effort cleanup on shutdown
			}
		}
	});

	// ---- Coordinator control-plane LLM tool, commands & optional shortcut ----
	// Skipped completely when already detected as a managed child worker at load time.
	if (role === "worker") return;

	pi.registerTool({
		name: "dev_flow_control",
		label: "Orca Dev Workflow Control",
		description:
			"Control-plane guardrails for orca-dev-workflow: create runs, launch/interrupt/resume workers with WIP checkpointing, hard-fence squash merges by contract_rev and writeScope, and run unified cleanup.",
		promptSnippet: "Manage Orca dev-workflow runs, partial worker interrupts, WIP resume, fenced merges, and cleanup",
		parameters: ControlParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (role === "worker") {
				return {
					content: [{ type: "text", text: "Blocked: dev_flow_control is restricted to coordinator sessions." }],
					isError: true,
					details: { blocked: true },
				};
			}
			lastCtx = ctx;

			try {
				if (params.action === "create_run") {
					const objective = params.objective?.trim();
					if (!objective) throw new Error("create_run requires 'objective'");
					const initialMode: WorkflowMode =
						(params.mode as WorkflowMode | undefined) ?? pendingMode ?? config.defaultWorkflowMode ?? "full";
					pendingMode = undefined;
					activeRun = await createWorkflowRun({
						objective,
						repoPath: params.repoPath ?? ctx.cwd,
						mode: initialMode,
					});
					mountWidget(ctx);
					notifyWidgetDirty();
					return {
						content: [
							{
								type: "text",
								text: JSON.stringify(
									{
										runId: activeRun.runId,
										mode: activeRun.mode,
										stage: activeRun.stage,
										repoId: activeRun.repoId,
										baseBranch: activeRun.baseBranch,
										baseSha: activeRun.baseSha,
										contractRev: activeRun.contractRev,
										tmpDir: activeRun.tmpDir,
									},
									null,
									2,
								),
							},
						],
						details: { runId: activeRun.runId, mode: activeRun.mode },
					};
				}

				const run = ensureRun(params.runId);

				if (params.action === "set_stage") {
					if (!params.stage) throw new Error("set_stage requires 'stage'");
					const nextStage = params.stage as RunStage;
					const advisory = getFullModeStageAdvisory(run, nextStage);
					setRunStage(run, nextStage);
					notifyWidgetDirty();
					syncTimers(ctx);
					const text = advisory ? `Run ${run.runId} stage -> ${run.stage}\n${advisory}` : `Run ${run.runId} stage -> ${run.stage}`;
					return {
						content: [{ type: "text", text }],
						details: { stage: run.stage, advisory: advisory ?? undefined },
					};
				}

				if (params.action === "launch_wave") {
					const specs = params.workers as WaveWorkerSpec[] | undefined;
					if (!specs?.length) {
						throw new Error("launch_wave requires non-empty 'workers' array");
					}
					const res = await launchWave(run, specs, {
						defaultAgentMode: (params.agentMode as AgentMode | undefined) ?? config.defaultWorkerMode,
						maxConcurrency: params.maxConcurrency,
					});
					mountWidget(ctx);
					notifyWidgetDirty();
					syncTimers(ctx);
					return {
						content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
						isError: Boolean(res.conflicts?.length) || (res.launched.length === 0 && res.failed.length > 0),
						details: res,
					};
				}

				if (params.action === "launch_worker") {
					if (!params.name || !params.specContent || !params.writeScope?.length) {
						throw new Error("launch_worker requires name, specContent, and non-empty writeScope");
					}
					const worker = await launchWorker(run, {
						name: params.name,
						specContent: params.specContent,
						writeScope: params.writeScope,
						agentMode: (params.agentMode as AgentMode | undefined) ?? config.defaultWorkerMode,
						model: params.model,
						effort: params.effort,
					});
					mountWidget(ctx);
					notifyWidgetDirty();
					syncTimers(ctx);
					return {
						content: [{ type: "text", text: JSON.stringify(worker, null, 2) }],
						details: { workerId: worker.id, dispatchId: worker.dispatchId },
					};
				}

				if (params.action === "status") {
					const syncRes = await syncOrcaTelemetry(run, config);
					telemetryMeta = { lastOrcaPollMs: syncRes.durationMs, lastOrcaPollAt: Date.now(), lastPollError: syncRes.error };
					notifyWidgetDirty();
					syncTimers(ctx);
					const snapshot = {
						runId: run.runId,
						mode: run.mode ?? "full",
						stage: run.stage,
						contractRev: run.contractRev,
						globalMinContractRev: run.globalMinContractRev,
						workerMinRev: run.workerMinRev,
						pollDurationMs: syncRes.durationMs,
						workers: Object.values(run.workers).map((w) => ({
							id: w.id,
							name: w.name,
							status: w.status,
							contractRev: w.contractRev,
							dispatchId: w.dispatchId,
							branch: w.branch,
							wipSha: w.wipSha,
							lastTool: w.lastHeartbeat?.lastTool,
							writeScope: w.writeScope,
						})),
					};
					return {
						content: [{ type: "text", text: JSON.stringify(snapshot, null, 2) }],
						details: snapshot,
					};
				}

				if (params.action === "interrupt_worker") {
					if (!params.workerId) throw new Error("interrupt_worker requires workerId");
					const effectiveWip = (params.wipPolicy as WipPolicy | undefined) ?? config.wipPolicy;
					const ok = await confirmWorkerInterrupt(ctx, run, params.workerId, effectiveWip, {
						reason: params.reason,
					});
					if (!ok) {
						return {
							content: [{ type: "text", text: `Interrupt cancelled by user for worker '${params.workerId}'.` }],
							details: { cancelled: true, workerId: params.workerId },
						};
					}
					const res = await interruptWorker(run, params.workerId, {
						reason: params.reason ?? "coordinator interrupt",
						wipPolicy: effectiveWip,
						graceMs: config.gracefulInterruptMs,
					});
					notifyWidgetDirty();
					syncTimers(ctx);
					return {
						content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
						details: res,
					};
				}

				if (params.action === "resume_worker") {
					if (!params.workerId || !params.newRequirement) {
						throw new Error("resume_worker requires workerId and newRequirement");
					}
					const resumed = await resumeWorker(run, params.workerId, {
						newRequirement: params.newRequirement,
						previousRequirement: params.previousRequirement,
						keepGuidance: params.keepGuidance ?? "Keep non-conflicting WIP changes.",
						revertGuidance: params.revertGuidance ?? "Remove conflicting or failing WIP changes.",
						writeScope: params.writeScope,
						resumeMode: (params.resumeMode as ResumeMode | undefined) ?? "inplace",
						agentMode: params.agentMode as AgentMode | undefined,
						model: params.model,
						effort: params.effort,
					});
					mountWidget(ctx);
					notifyWidgetDirty();
					syncTimers(ctx);
					return {
						content: [{ type: "text", text: JSON.stringify(resumed, null, 2) }],
						details: { workerId: resumed.id, dispatchId: resumed.dispatchId, contractRev: resumed.contractRev },
					};
				}

				if (params.action === "merge_worker") {
					if (!params.workerId) throw new Error("merge_worker requires workerId");
					const res = await verifyAndMergeWorker(run, params.workerId, {
						commitMessage: params.commitMessage,
						dryRun: params.dryRun,
					});
					notifyWidgetDirty();
					return {
						content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
						isError: !res.guard.ok,
						details: res,
					};
				}

				if (params.action === "cleanup_run") {
					const summary = await cleanupRun(run, { reason: params.reason ?? "normal" });
					stopPolling();
					clearWidget(ctx);
					return {
						content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
						details: summary,
					};
				}

				throw new Error(`Unknown action: ${String(params.action)}`);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return {
					content: [{ type: "text", text: `dev_flow_control error: ${msg}` }],
					isError: true,
					details: { error: msg },
				};
			}
		},
	});

	// ---- Coordinator slash commands ----

	pi.registerCommand("dev-flow-mode", {
		description: "Switch workflow mode explicitly: /dev-flow-mode <full|quick|direct>",
		handler: async (args, ctx) => {
			if (role === "worker") return;
			lastCtx = ctx;
			const target = args.trim().toLowerCase();
			if (target !== "full" && target !== "quick" && target !== "direct") {
				const current = activeRun ? (activeRun.mode ?? "full") : (pendingMode ?? config.defaultWorkflowMode);
				ctx.ui.notify(`Current mode: ${current}. Usage: /dev-flow-mode <full|quick|direct>`, "info");
				return;
			}
			if (activeRun && !["completed", "cancelled", "failed"].includes(activeRun.stage)) {
				const prevMode: WorkflowMode = activeRun.mode ?? "full";
				const changed = setRunMode(activeRun, target, "user /dev-flow-mode");
				mountWidget(ctx);
				notifyWidgetDirty();
				if (changed) {
					// Append a non-triggering custom message to the conversation timeline so providers
					// without mid-conversation system messages (e.g. Gemini) immediately see the switch.
					pi.sendMessage(
						{
							customType: "orca-dev-workflow-mode",
							content: buildModeSwitchMessage({
								runId: activeRun.runId,
								stage: activeRun.stage,
								prevMode,
								nextMode: target,
							}),
							display: false,
							details: { runId: activeRun.runId, prevMode, nextMode: target },
						},
						{ triggerTurn: false },
					);
					ctx.ui.notify(
						`Orca workflow mode -> ${target.toUpperCase()} (run ${activeRun.runId})`,
						target === "direct" ? "warning" : "info",
					);
				} else {
					ctx.ui.notify(`Orca workflow mode is already ${target.toUpperCase()} (run ${activeRun.runId}).`, "info");
				}
			} else {
				const prevPending = pendingMode ?? config.defaultWorkflowMode;
				pendingMode = target;
				if (prevPending !== target) {
					pi.sendMessage(
						{
							customType: "orca-dev-workflow-mode",
							content: buildModeSwitchMessage({ prevMode: prevPending, nextMode: target }),
							display: false,
							details: { prevMode: prevPending, nextMode: target, pending: true },
						},
						{ triggerTurn: false },
					);
				}
				ctx.ui.notify(
					`Next Orca workflow run will start in ${target.toUpperCase()} mode.`,
					target === "direct" ? "warning" : "info",
				);
			}
		},
	});

	pi.registerCommand("dev-flow-panel", {
		description: "Open interactive Orca Dev Workflow dashboard overlay (workers, traces, events, controls)",
		handler: async (_args, ctx) => {
			if (role === "worker") return;
			lastCtx = ctx;
			await openPanel(ctx);
		},
	});

	pi.registerCommand("dev-flow-status", {
		description: "Show current Orca Dev Workflow status",
		handler: async (_args, ctx) => {
			if (role === "worker") return;
			lastCtx = ctx;
			if (!activeRun) {
				ctx.ui.notify("Orca Dev Workflow: idle (no active run, 0 timers, 0 widget rows).", "info");
				return;
			}
			const res = await syncOrcaTelemetry(activeRun, config);
			telemetryMeta = { lastOrcaPollMs: res.durationMs, lastOrcaPollAt: Date.now(), lastPollError: res.error };
			notifyWidgetDirty();
			const summary = Object.values(activeRun.workers)
				.map((w) => `${w.id}:${w.status}(r${w.contractRev})`)
				.join(", ");
			ctx.ui.notify(`Run ${activeRun.runId} [${activeRun.stage}] rev:${activeRun.contractRev} — ${summary || "no workers"}`, "info");
		},
	});

	pi.registerCommand("dev-flow-interrupt", {
		description: "Interrupt a single worker (one_for_one): /dev-flow-interrupt <workerId> [reason]",
		handler: async (args, ctx) => {
			if (role === "worker") return;
			lastCtx = ctx;
			if (!activeRun) {
				ctx.ui.notify("No active run to interrupt.", "warning");
				return;
			}
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const workerId = parts[0];
			const reason = parts.slice(1).join(" ") || "user command interrupt";
			if (!workerId || !activeRun.workers[workerId]) {
				ctx.ui.notify(`Usage: /dev-flow-interrupt <workerId> [reason]. Available: ${Object.keys(activeRun.workers).join(", ")}`, "warning");
				return;
			}
			const ok = await confirmWorkerInterrupt(ctx, activeRun, workerId, config.wipPolicy, { reason });
			if (!ok) return;
			const res = await interruptWorker(activeRun, workerId, { reason, wipPolicy: config.wipPolicy });
			notifyWidgetDirty();
			syncTimers(ctx);
			ctx.ui.notify(`Interrupted ${res.workerId} (${res.stopMethod}, wip:${res.wipSha?.slice(0, 7) ?? "none"})`, "info");
		},
	});

	pi.registerCommand("dev-flow-cancel", {
		description: "Cancel active Orca Dev Workflow run and execute unified cleanup",
		handler: async (_args, ctx) => {
			if (role === "worker") return;
			lastCtx = ctx;
			if (!activeRun) {
				ctx.ui.notify("No active run to cancel.", "info");
				return;
			}
			const ok = await ctx.ui.confirm(
				"确认取消当前工作流？",
				"将停止所有运行中的子任务，并清理临时工作区和临时分支（已合入主分支的代码不受影响）。",
			);
			if (!ok) return;
			const summary = await cleanupRun(activeRun, { reason: "cancel" });
			stopPolling();
			clearWidget(ctx);
			ctx.ui.notify(
				`Run cancelled: stopped=${summary.stoppedDispatches.length}, released=${summary.releasedDispatches.length}, worktrees=${summary.removedWorktrees.length}`,
				"warning",
			);
		},
	});

	pi.registerCommand("dev-flow-config", {
		description: "Configure preferences: /dev-flow-config [placement|wip|confirm|worker-mode|shortcut] [value]",
		handler: async (args, ctx) => {
			if (role === "worker") return;
			lastCtx = ctx;
			const [key, value] = args.trim().split(/\s+/);
			if (!key) {
				ctx.ui.notify(`Config: ${JSON.stringify(config)}`, "info");
				return;
			}
			if (key === "placement" && (value === "aboveEditor" || value === "belowEditor")) {
				config = saveConfig({ widgetPlacement: value });
				if (activeRun) mountWidget(ctx);
			} else if (key === "wip" && (value === "commit" || value === "unstaged" || value === "auto")) {
				config = saveConfig({ wipPolicy: value });
			} else if (key === "confirm" && (value === "true" || value === "false")) {
				config = saveConfig({ confirmBeforeInterrupt: value === "true" });
			} else if (key === "worker-mode" && (value === "pi" || value === "slim-pi")) {
				config = saveConfig({ defaultWorkerMode: value });
			} else if (key === "shortcut") {
				config = saveConfig({ shortcut: value === "none" ? undefined : value });
				ctx.ui.notify("Shortcut saved (takes effect on next session reload).", "info");
				return;
			} else {
				ctx.ui.notify("Usage: /dev-flow-config placement|wip|confirm|worker-mode|shortcut <value>", "warning");
				return;
			}
			ctx.ui.notify(`Updated config: ${key} = ${value}`, "info");
		},
	});

	// Optional keyboard shortcut — only registered if explicitly configured in config.json
	if (config.shortcut) {
		pi.registerShortcut(config.shortcut as KeyId, {
			description: "Open Orca Dev Workflow panel",
			handler: async (ctx) => {
				if (role === "worker") return;
				lastCtx = ctx;
				await openPanel(ctx);
			},
		});
	}
}
