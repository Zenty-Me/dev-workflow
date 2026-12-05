import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	appendEvent,
	assertMergeAllowed,
	atomicWriteJson,
	buildResumeHandoffPacket,
	bumpContractRev,
	detectWaveScopeConflicts,
	evaluateWorkerHealth,
	getRunDir,
	normalizeFsPath,
	persistRunState,
	planPartialInterrupt,
	removeRegistryEntries,
	safeReadJson,
	upsertRegistryEntry,
} from "./core.ts";
import type {
	AgentMode,
	CancelAck,
	CancelSentinel,
	MergeGuardResult,
	ResumeMode,
	RunStage,
	RunState,
	WaveLaunchResult,
	WaveWorkerSpec,
	WipPolicy,
	WorkflowConfig,
	WorkflowMode,
	WorkerHeartbeat,
	WorkerRecord,
} from "./types.ts";

const execFileAsync = promisify(execFile);

export interface CmdResult {
	ok: boolean;
	code: number;
	stdout: string;
	stderr: string;
}

export async function runCmd(
	cmd: string,
	args: string[],
	opts?: { cwd?: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<CmdResult> {
	try {
		const { stdout, stderr } = await execFileAsync(cmd, args, {
			cwd: opts?.cwd,
			timeout: opts?.timeoutMs ?? 60_000,
			signal: opts?.signal,
			windowsHide: true,
			maxBuffer: 8 * 1024 * 1024,
		});
		return { ok: true, code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
	} catch (err: unknown) {
		const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
		const numericCode = typeof e.code === "number" ? e.code : 1;
		return {
			ok: false,
			code: numericCode,
			stdout: String(e.stdout ?? ""),
			stderr: String(e.stderr ?? e.message ?? ""),
		};
	}
}

export async function runOrcaJson<T = Record<string, unknown>>(
	args: string[],
	opts?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<{ ok: boolean; code: number; data?: T; raw: string; error?: string }> {
	const res = await runCmd("orca", [...args, "--json"], opts);
	const raw = (res.stdout || res.stderr).trim();
	const parseCandidate = (text: string): { ok?: boolean; result?: T; error?: { code?: string; message?: string } } | null => {
		try {
			return JSON.parse(text) as { ok?: boolean; result?: T; error?: { code?: string; message?: string } };
		} catch {
			return null;
		}
	};
	let parsed = parseCandidate(raw);
	if (!parsed) {
		const firstBrace = raw.indexOf("{");
		const lastBrace = raw.lastIndexOf("}");
		if (firstBrace >= 0 && lastBrace > firstBrace) {
			parsed = parseCandidate(raw.slice(firstBrace, lastBrace + 1));
		}
	}
	if (!parsed) {
		const jsonLine = raw.split(/\r?\n/).find((line) => line.trim().startsWith("{"));
		if (jsonLine) parsed = parseCandidate(jsonLine);
	}
	if (!parsed) {
		return { ok: false, code: res.code || 1, raw, error: res.stderr || res.stdout || "Invalid JSON from orca" };
	}
	if (parsed.ok === false) {
		return {
			ok: false,
			code: res.code || 1,
			data: parsed.result,
			raw,
			error: parsed.error?.message || parsed.error?.code || raw,
		};
	}
	return { ok: res.ok, code: res.code, data: parsed.result, raw };
}

function defaultExtensionPaths(): { agentStatus: string; devWorkflow: string } {
	const extRoot = path.join(os.homedir(), ".pi", "agent", "extensions");
	const selfEntry = fileURLToPath(new URL("./index.ts", import.meta.url)).replace(/\\/g, "/");
	return {
		agentStatus: path.join(extRoot, "orca-agent-status.ts").replace(/\\/g, "/"),
		devWorkflow: selfEntry,
	};
}

export async function resolveRepoInfo(repoPath: string): Promise<{
	repoPath: string;
	repoId: string;
	baseBranch: string;
	baseSha: string;
}> {
	const normPath = normalizeFsPath(repoPath);
	const branchRes = await runCmd("git", ["-C", repoPath, "rev-parse", "--abbrev-ref", "HEAD"]);
	const shaRes = await runCmd("git", ["-C", repoPath, "rev-parse", "HEAD"]);
	if (!branchRes.ok || !shaRes.ok) {
		throw new Error(`Not a valid git repository at ${repoPath}: ${branchRes.stderr || shaRes.stderr}`);
	}
	const baseBranch = branchRes.stdout.trim();
	const baseSha = shaRes.stdout.trim();

	const listRes = await runOrcaJson<{ repos?: Array<{ id: string; path: string }> }>(["repo", "list"]);
	let repoId = listRes.data?.repos?.find((r) => normalizeFsPath(r.path) === normPath)?.id;
	if (!repoId) {
		const addRes = await runOrcaJson<{ repo?: { id: string }; id?: string }>(["repo", "add", "--path", path.resolve(repoPath)]);
		repoId = addRes.data?.repo?.id ?? addRes.data?.id;
		if (!repoId) {
			// Re-query repo list in case Orca registered it with a slightly different response wrapper
			const retryList = await runOrcaJson<{ repos?: Array<{ id: string; path: string }> }>(["repo", "list"]);
			repoId = retryList.data?.repos?.find((r) => normalizeFsPath(r.path) === normPath)?.id;
		}
		if (!repoId) {
			throw new Error(`Failed to resolve or register Orca repo for ${repoPath}: ${addRes.error ?? addRes.raw}`);
		}
	}
	return { repoPath: path.resolve(repoPath), repoId, baseBranch, baseSha };
}

export async function createWorkflowRun(params: {
	objective: string;
	repoPath: string;
	mode?: WorkflowMode;
	baseTmpDir?: string;
}): Promise<RunState> {
	const repo = await resolveRepoInfo(params.repoPath);
	const created = await runOrcaJson<{ runId?: string }>(["orchestration", "run-create", "--objective", params.objective]);
	const runId = created.data?.runId;
	if (!created.ok || !runId) {
		throw new Error(`orca orchestration run-create failed: ${created.error ?? created.raw}`);
	}

	const tmpDir = getRunDir(runId, params.baseTmpDir);
	fs.mkdirSync(tmpDir, { recursive: true });
	const now = Date.now();
	const mode: WorkflowMode = params.mode ?? "full";
	const initialStage: RunStage = mode === "full" ? "preflight" : "implement";
	const state: RunState = {
		version: 1,
		runId,
		mode,
		previousNonDirectMode: mode === "direct" ? "full" : mode,
		directModeEdited: false,
		objective: params.objective,
		repoPath: repo.repoPath,
		repoId: repo.repoId,
		baseBranch: repo.baseBranch,
		baseSha: repo.baseSha,
		contractRev: 1,
		globalMinContractRev: 1,
		workerMinRev: {},
		stage: initialStage,
		tmpDir,
		startedAt: now,
		updatedAt: now,
		workers: {},
		spans: [
			{
				id: `run:${runId}`,
				name: params.objective.slice(0, 60),
				kind: "run",
				status: "running",
				startedAt: now,
				meta: { repo: path.basename(repo.repoPath), baseBranch: repo.baseBranch, mode },
			},
		],
		events: [],
	};
	const ev = appendEvent(state, {
		type: "run_created",
		detail: `Run ${runId} created [${mode}] on ${repo.baseBranch}@${repo.baseSha.slice(0, 7)}`,
	});
	persistRunState(state, params.baseTmpDir, ev);
	return state;
}

export function setRunMode(state: RunState, nextMode: WorkflowMode, reason?: string, baseTmpDir?: string): boolean {
	const prevMode: WorkflowMode = state.mode ?? "full";
	if (prevMode === nextMode) return false;
	if (prevMode === "full" || prevMode === "quick") {
		state.previousNonDirectMode = prevMode;
	}
	state.mode = nextMode;
	if (nextMode !== "direct") {
		state.directModeEdited = false;
	}
	const ev = appendEvent(state, {
		type: "mode_changed",
		detail: `Mode ${prevMode} -> ${nextMode}${reason ? ` (${reason})` : ""}`,
	});
	persistRunState(state, baseTmpDir, ev);
	return true;
}

export function setRunStage(state: RunState, stage: RunStage, baseTmpDir?: string): void {
	if (state.stage === stage) return;
	const now = Date.now();
	for (const span of state.spans) {
		if (span.kind === "stage" && span.status === "running") {
			span.status = "ok";
			span.endedAt = now;
		}
	}
	state.stage = stage;
	if (["completed", "cancelled", "failed"].includes(stage)) {
		state.endedAt = now;
		const rootSpan = state.spans.find((s) => s.kind === "run");
		if (rootSpan && !rootSpan.endedAt) {
			rootSpan.endedAt = now;
			rootSpan.status = stage === "completed" ? "ok" : stage === "cancelled" ? "cancelled" : "error";
		}
	} else {
		state.spans.push({
			id: `stage:${stage}:${now}`,
			parentId: `run:${state.runId}`,
			name: `stage:${stage}`,
			kind: "stage",
			status: "running",
			startedAt: now,
		});
	}
	const ev = appendEvent(state, { type: "stage_changed", detail: `Stage -> ${stage}` });
	persistRunState(state, baseTmpDir, ev);
}

function makeWorkerPaths(tmpDir: string, workerId: string): {
	cancelSentinelPath: string;
	ackPath: string;
	heartbeatPath: string;
	specPath: string;
} {
	const safe = workerId.replace(/[^a-zA-Z0-9._-]/g, "_");
	const dir = path.join(tmpDir, "workers", safe);
	fs.mkdirSync(dir, { recursive: true });
	return {
		cancelSentinelPath: path.join(dir, "cancel.sentinel.json"),
		ackPath: path.join(dir, "cancel.ack.json"),
		heartbeatPath: path.join(dir, "heartbeat.json"),
		specPath: path.join(dir, "spec.md"),
	};
}

export async function launchWorker(
	state: RunState,
	params: {
		name: string;
		specContent: string;
		writeScope: string[];
		agentMode?: AgentMode;
		model?: string;
		effort?: string;
		baseBranch?: string;
		existingWorktreeId?: string;
		existingWorktreePath?: string;
		existingBranch?: string;
		attempt?: number;
		resumedFromDispatchId?: string;
		promptSummary?: string;
		baseTmpDir?: string;
	},
): Promise<WorkerRecord> {
	const attempt = params.attempt ?? 1;
	const workerId = `${params.name}-r${state.contractRev}-a${attempt}`;
	const paths = makeWorkerPaths(state.tmpDir, workerId);
	fs.writeFileSync(paths.specPath, params.specContent, "utf8");

	const agentMode = params.agentMode ?? "pi";
	const model = params.model ?? "aigocode-copy/deepseek-v4.1-flash";
	const effort = params.effort ?? "high";
	const now = Date.now();

	let dispatchId = "";
	let taskId = "";
	let terminalHandle: string | undefined;
	let worktreeId = params.existingWorktreeId;
	let worktreePath = params.existingWorktreePath ?? "";
	let branch = params.existingBranch ?? `${params.name}${attempt > 1 ? `-r${state.contractRev}` : ""}`;

	if (agentMode === "slim-pi") {
		if (!worktreeId) {
			const wtRes = await runOrcaJson<{ worktree?: { id: string; path: string; branch?: string } }>([
				"worktree",
				"create",
				"--repo",
				state.repoId,
				"--name",
				branch,
				"--base-branch",
				params.baseBranch ?? state.baseBranch,
			]);
			if (!wtRes.ok || !wtRes.data?.worktree) {
				throw new Error(`Slim Pi worktree create failed: ${wtRes.error ?? wtRes.raw}`);
			}
			worktreeId = wtRes.data.worktree.id;
			worktreePath = wtRes.data.worktree.path;
			if (wtRes.data.worktree.branch) branch = wtRes.data.worktree.branch.replace(/^refs\/heads\//, "");
		}

		const ext = defaultExtensionPaths();
		const piCmd = `pi --no-extensions -e "${ext.agentStatus}" -e "${ext.devWorkflow}" --no-mcp --no-skills --model ${model} --thinking ${effort}`;
		const termRes = await runOrcaJson<{ terminal?: { handle?: string }; handle?: string }>([
			"terminal",
			"create",
			"--worktree",
			worktreeId,
			"--command",
			piCmd,
		]);
		terminalHandle = termRes.data?.terminal?.handle ?? termRes.data?.handle;
		if (!termRes.ok || !terminalHandle) {
			throw new Error(`Slim Pi terminal create failed: ${termRes.error ?? termRes.raw}`);
		}

		// Register BEFORE Pi finishes booting so dual-role isolation takes effect immediately.
		upsertRegistryEntry(
			{
				runId: state.runId,
				workerId,
				dispatchId: `pending:${workerId}`,
				contractRev: state.contractRev,
				terminalHandle,
				worktreePath,
				cancelSentinelPath: paths.cancelSentinelPath,
				ackPath: paths.ackPath,
				heartbeatPath: paths.heartbeatPath,
				coordinatorTerminalHandle: process.env.ORCA_TERMINAL_HANDLE,
				coordinatorPid: process.pid,
				registeredAt: now,
			},
			params.baseTmpDir,
		);

		await runCmd("orca", ["terminal", "wait", "--terminal", terminalHandle, "--for", "tui-idle", "--timeout-ms", "30000"]);
		const startRes = await runOrcaJson<{ dispatchId?: string; taskId?: string; workspace?: string }>([
			"orchestration",
			"worker-start",
			"--environment",
			"local",
			"--run",
			state.runId,
			"--spec-file",
			paths.specPath,
			"--terminal",
			terminalHandle,
		]);
		if (!startRes.ok || !startRes.data?.dispatchId) {
			throw new Error(`Slim Pi worker-start failed: ${startRes.error ?? startRes.raw}`);
		}
		dispatchId = startRes.data.dispatchId;
		taskId = startRes.data.taskId ?? "";
	} else {
		const args = [
			"orchestration",
			"worker-start",
			"--environment",
			"local",
			"--run",
			state.runId,
			"--spec-file",
			paths.specPath,
			"--agent",
			"pi",
			"--model",
			model,
			"--effort",
			effort,
		];
		if (worktreeId) {
			// Prototype 2 finding: --repo / --base-branch / --name are rejected when targeting an existing worktree.
			args.push("--worktree", worktreeId);
		} else {
			args.push(
				"--worktree",
				"new-child",
				"--repo",
				state.repoId,
				"--base-branch",
				params.baseBranch ?? state.baseBranch,
				"--name",
				branch,
			);
		}

		const startRes = await runOrcaJson<{
			dispatchId?: string;
			taskId?: string;
			terminal?: string;
			workspace?: string;
		}>(args, { timeoutMs: 90_000 });
		if (!startRes.ok || !startRes.data?.dispatchId) {
			throw new Error(`worker-start failed: ${startRes.error ?? startRes.raw}`);
		}
		dispatchId = startRes.data.dispatchId;
		taskId = startRes.data.taskId ?? "";
		terminalHandle = startRes.data.terminal;
		worktreeId = startRes.data.workspace ?? worktreeId;
		if (worktreeId && !worktreePath) {
			const sep = worktreeId.indexOf("::");
			worktreePath = sep >= 0 ? worktreeId.slice(sep + 2) : worktreeId;
		}
		if (worktreePath && !params.existingBranch) {
			const br = await runCmd("git", ["-C", worktreePath, "rev-parse", "--abbrev-ref", "HEAD"]);
			if (br.ok && br.stdout.trim()) branch = br.stdout.trim();
		}
	}

	upsertRegistryEntry(
		{
			runId: state.runId,
			workerId,
			dispatchId,
			contractRev: state.contractRev,
			terminalHandle,
			worktreePath,
			cancelSentinelPath: paths.cancelSentinelPath,
			ackPath: paths.ackPath,
			heartbeatPath: paths.heartbeatPath,
			coordinatorTerminalHandle: process.env.ORCA_TERMINAL_HANDLE,
			coordinatorPid: process.pid,
			registeredAt: now,
		},
		params.baseTmpDir,
	);

	const record: WorkerRecord = {
		id: workerId,
		name: params.name,
		taskId,
		dispatchId,
		terminalHandle,
		worktreeId,
		worktreePath,
		branch,
		agentMode,
		contractRev: state.contractRev,
		status: "running",
		writeScope: params.writeScope,
		promptSummary: params.promptSummary ?? params.specContent.slice(0, 160),
		resumedFromDispatchId: params.resumedFromDispatchId,
		attempt,
		startedAt: now,
		cancelSentinelPath: paths.cancelSentinelPath,
		ackPath: paths.ackPath,
		heartbeatPath: paths.heartbeatPath,
	};

	state.workers[workerId] = record;
	state.spans.push({
		id: `worker:${workerId}`,
		parentId: `run:${state.runId}`,
		name: `${params.name} (rev:${state.contractRev} a:${attempt})`,
		kind: "worker",
		status: "running",
		startedAt: now,
		meta: { dispatchId, agentMode, branch },
	});
	const ev = appendEvent(state, {
		type: "worker_launched",
		workerId,
		dispatchId,
		detail: `Launched ${agentMode} worker ${workerId} on ${branch} (scope: ${params.writeScope.join(", ")})`,
	});
	persistRunState(state, params.baseTmpDir, ev);
	return record;
}

/**
 * Concurrently launch a wave of mutually exclusive workers (up to maxConcurrency=4).
 * Pre-validates writeScope disjointness across the wave and active siblings before spawning anything.
 */
export async function launchWave(
	state: RunState,
	workers: WaveWorkerSpec[],
	opts?: {
		defaultAgentMode?: AgentMode;
		maxConcurrency?: number;
		baseTmpDir?: string;
		launcher?: (
			st: RunState,
			spec: WaveWorkerSpec & { agentMode: AgentMode; baseTmpDir?: string },
		) => Promise<WorkerRecord>;
	},
): Promise<WaveLaunchResult> {
	if (!workers.length) {
		throw new Error("launch_wave requires at least one worker spec.");
	}
	const conflicts = detectWaveScopeConflicts(workers, Object.values(state.workers));
	if (conflicts.length > 0) {
		return { launched: [], failed: [], conflicts };
	}

	const maxConcurrency = Math.max(1, Math.min(4, opts?.maxConcurrency ?? 4));
	const launcher = opts?.launcher ?? ((st, spec) => launchWorker(st, spec));
	const launched: WorkerRecord[] = [];
	const failed: Array<{ name: string; error: string }> = [];

	let cursor = 0;
	const runNext = async (): Promise<void> => {
		while (cursor < workers.length) {
			const spec = workers[cursor++];
			try {
				const rec = await launcher(state, {
					...spec,
					agentMode: spec.agentMode ?? opts?.defaultAgentMode ?? "pi",
					baseTmpDir: opts?.baseTmpDir,
				});
				launched.push(rec);
			} catch (err) {
				failed.push({
					name: spec.name,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	};

	const poolSize = Math.min(maxConcurrency, workers.length);
	await Promise.allSettled(Array.from({ length: poolSize }, () => runNext()));

	const ev = appendEvent(state, {
		type: "wave_launched",
		detail: `Wave dispatched: ${launched.length} launched (${launched.map((w) => w.id).join(", ") || "none"}), ${failed.length} failed`,
	});
	persistRunState(state, opts?.baseTmpDir, ev);
	return { launched, failed };
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sanitizeWorktreeLocks(worktreePath: string): Promise<string[]> {
	const removed: string[] = [];
	if (!worktreePath || !fs.existsSync(worktreePath)) return removed;
	const gitDirRes = await runCmd("git", ["-C", worktreePath, "rev-parse", "--git-dir"]);
	if (!gitDirRes.ok) return removed;
	const rawGitDir = gitDirRes.stdout.trim();
	const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(worktreePath, rawGitDir);
	for (const lockName of ["index.lock", "HEAD.lock", "shallow.lock"]) {
		const lockPath = path.join(gitDir, lockName);
		if (fs.existsSync(lockPath)) {
			try {
				fs.unlinkSync(lockPath);
				removed.push(lockName);
			} catch {
				// ignore if still locked
			}
		}
	}
	return removed;
}

export interface InterruptResult {
	workerId: string;
	dispatchId: string;
	cooperativeAck: boolean;
	cooperativeMs?: number;
	stopMethod: "cooperative+worker-stop" | "cooperative+terminal-close" | "worker-stop" | "terminal-close";
	ptyKilled: boolean;
	stopUnknown: boolean;
	removedLocks: string[];
	wipSha?: string;
	wipBranch?: string;
	diffStat: string;
	tailOutput: string;
	unaffectedWorkers: string[];
}

/**
 * Interrupt ONLY the specified worker (one_for_one), never disturbing healthy sibling workers.
 * Path:
 *   1. Write cooperative cancel sentinel (triggers tool_call { block: true, terminate: true } + ctx.shutdown())
 *   2. Wait up to graceMs for ack.json
 *   3. Close PTY cleanly: worker-stop (--agent pi) OR terminal close + worker-abandon (slim-pi / stop_unknown)
 *   4. Sanitize git locks, snapshot WIP commit (according to wipPolicy), capture bounded tail
 */
export async function interruptWorker(
	state: RunState,
	workerId: string,
	opts: {
		reason: string;
		wipPolicy?: WipPolicy;
		graceMs?: number;
		bumpScope?: "worker" | "none";
		baseTmpDir?: string;
	},
): Promise<InterruptResult> {
	const plan = planPartialInterrupt(state, [workerId]);
	if (plan.missing.length > 0 || plan.affected.length === 0) {
		throw new Error(`Worker '${workerId}' not found in run ${state.runId}`);
	}
	const worker = plan.affected[0];
	const graceMs = opts.graceMs ?? 4_000;
	const wipPolicy = opts.wipPolicy ?? "commit";
	const t0 = Date.now();

	worker.status = "interrupting";
	// Immediately fence off this worker's old contract_rev so any late arrival is rejected even before resume launches.
	if (opts.bumpScope !== "none") {
		bumpContractRev(state, `interrupt ${worker.name}: ${opts.reason}`, {
			scope: "worker",
			workerName: worker.name,
			workerId: worker.id,
		});
	}
	const reqEv = appendEvent(state, {
		type: "worker_interrupt_requested",
		workerId: worker.id,
		dispatchId: worker.dispatchId,
		detail: `Interrupt requested (${opts.reason}); unaffected siblings: ${plan.unaffected.map((w) => w.id).join(", ") || "none"}`,
	});
	persistRunState(state, opts.baseTmpDir, reqEv);

	// Step 1: Write cooperative cancel sentinel
	const sentinel: CancelSentinel = {
		runId: state.runId,
		workerId: worker.id,
		dispatchId: worker.dispatchId,
		contractRev: worker.contractRev,
		reason: opts.reason,
		requestedAt: t0,
	};
	atomicWriteJson(worker.cancelSentinelPath, sentinel);

	// Step 2: Poll for cooperative ack up to graceMs
	let cooperativeAck = false;
	let cooperativeMs: number | undefined;
	const deadline = t0 + graceMs;
	while (Date.now() < deadline) {
		const ack = safeReadJson<CancelAck>(worker.ackPath);
		if (ack && ack.ackedAt >= t0 - 500) {
			cooperativeAck = true;
			cooperativeMs = Math.max(0, ack.ackedAt - t0);
			await sleep(250); // allow ctx.shutdown() to flush cleanly
			break;
		}
		await sleep(150);
	}

	// Step 3: Close PTY / fence Orca dispatch
	let ptyKilled = false;
	let stopUnknown = false;
	let stopMethod: InterruptResult["stopMethod"] = cooperativeAck ? "cooperative+worker-stop" : "worker-stop";

	if (worker.agentMode === "slim-pi") {
		stopMethod = cooperativeAck ? "cooperative+terminal-close" : "terminal-close";
		if (worker.terminalHandle) {
			const closeRes = await runOrcaJson<{ close?: { ptyKilled?: boolean } }>([
				"terminal",
				"close",
				"--terminal",
				worker.terminalHandle,
			]);
			ptyKilled = Boolean(closeRes.data?.close?.ptyKilled || closeRes.ok);
		}
		await runOrcaJson(["orchestration", "worker-abandon", "--environment", "local", "--dispatch", worker.dispatchId]);
	} else {
		const stopRes = await runOrcaJson<{ state?: string; ptyKilled?: boolean; processAction?: string }>([
			"orchestration",
			"worker-stop",
			"--environment",
			"local",
			"--dispatch",
			worker.dispatchId,
		]);
		const st = stopRes.data?.state;
		if (stopRes.ok && (st === "stopped" || stopRes.data?.ptyKilled)) {
			ptyKilled = true;
		} else {
			stopUnknown = true;
			stopMethod = cooperativeAck ? "cooperative+terminal-close" : "terminal-close";
			if (worker.terminalHandle) {
				const closeRes = await runOrcaJson<{ close?: { ptyKilled?: boolean } }>([
					"terminal",
					"close",
					"--terminal",
					worker.terminalHandle,
				]);
				ptyKilled = Boolean(closeRes.data?.close?.ptyKilled || closeRes.ok);
			}
			await runOrcaJson(["orchestration", "worker-abandon", "--environment", "local", "--dispatch", worker.dispatchId]);
		}
	}

	if (worker.taskId) {
		await runOrcaJson([
			"orchestration",
			"task-update",
			"--environment",
			"local",
			"--run",
			state.runId,
			"--id",
			worker.taskId,
			"--status",
			"failed",
			"--result",
			`interrupted: ${opts.reason}`,
		]);
	}

	// Unregister old dispatch from active worker registry
	removeRegistryEntries((e) => e.dispatchId === worker.dispatchId, opts.baseTmpDir);

	// Step 4: Sanitize git locks + WIP checkpoint
	const removedLocks = await sanitizeWorktreeLocks(worker.worktreePath);
	let wipSha: string | undefined;
	let wipBranch: string | undefined;
	let diffStat = "";

	if (worker.worktreePath && fs.existsSync(worker.worktreePath)) {
		const stRes = await runCmd("git", ["-C", worker.worktreePath, "status", "--porcelain=v1", "-uall"]);
		const hasDirty = stRes.ok && stRes.stdout.trim().length > 0;
		const shouldCommit =
			wipPolicy === "commit" || (wipPolicy === "auto" && !/rewrite|discard|abort/i.test(opts.reason));

		if (hasDirty && shouldCommit) {
			await runCmd("git", ["-C", worker.worktreePath, "add", "-A"]);
			const commitRes = await runCmd("git", [
				"-C",
				worker.worktreePath,
				"commit",
				"--no-verify",
				"-m",
				`wip(checkpoint): ${worker.name} interrupted at contract_rev=${worker.contractRev}`,
			]);
			if (!commitRes.ok) {
				worker.lastError = `WIP commit warning: ${commitRes.stderr.trim()}`;
			}
		}

		const headRes = await runCmd("git", ["-C", worker.worktreePath, "rev-parse", "HEAD"]);
		if (headRes.ok && headRes.stdout.trim()) {
			wipSha = headRes.stdout.trim();
			wipBranch = `wip-${worker.name}-rev${worker.contractRev}`;
			await runCmd("git", ["-C", state.repoPath, "branch", "-f", wipBranch, wipSha]);
		}

		const statRes = await runCmd("git", [
			"-C",
			worker.worktreePath,
			"diff",
			"--stat",
			`${state.baseBranch || state.baseSha}...HEAD`,
		]);
		diffStat = statRes.stdout.trim();
		if (!diffStat && hasDirty) {
			const dirtyStat = await runCmd("git", ["-C", worker.worktreePath, "status", "--short"]);
			diffStat = dirtyStat.stdout.trim();
		}
	}

	// Step 5: Bounded tail output
	let tailOutput = "";
	const readRes = await runOrcaJson<{ terminal?: { tail?: string[] }; text?: string }>([
		"orchestration",
		"worker-read",
		"--environment",
		"local",
		"--dispatch",
		worker.dispatchId,
	]);
	if (readRes.data?.terminal?.tail && Array.isArray(readRes.data.terminal.tail)) {
		tailOutput = readRes.data.terminal.tail.slice(-30).join("\n");
	} else if (typeof readRes.data?.text === "string") {
		tailOutput = readRes.data.text.slice(-1500);
	}

	worker.status = "interrupted";
	worker.endedAt = Date.now();
	worker.wipSha = wipSha;
	worker.wipBranch = wipBranch;
	worker.lastTail = tailOutput;

	const wSpan = state.spans.find((s) => s.id === `worker:${worker.id}`);
	if (wSpan && !wSpan.endedAt) {
		wSpan.status = "interrupted";
		wSpan.endedAt = worker.endedAt;
	}

	const doneEv = appendEvent(state, {
		type: "worker_interrupted",
		workerId: worker.id,
		dispatchId: worker.dispatchId,
		detail: `Interrupted via ${stopMethod} (coopAck=${cooperativeAck}, ptyKilled=${ptyKilled}, wipSha=${wipSha?.slice(0, 7) ?? "none"})`,
	});
	persistRunState(state, opts.baseTmpDir, doneEv);

	return {
		workerId: worker.id,
		dispatchId: worker.dispatchId,
		cooperativeAck,
		cooperativeMs,
		stopMethod,
		ptyKilled,
		stopUnknown,
		removedLocks,
		wipSha,
		wipBranch,
		diffStat,
		tailOutput,
		unaffectedWorkers: plan.unaffected.map((w) => w.id),
	};
}

/**
 * Resume an interrupted worker using structured WIP handoff packet.
 * Default mode: "inplace" on proven-exited worktree; automatically upgrades to "fork" if stopUnknown or requested.
 */
export async function resumeWorker(
	state: RunState,
	interruptedWorkerId: string,
	opts: {
		newRequirement: string;
		keepGuidance: string;
		revertGuidance: string;
		previousRequirement?: string;
		writeScope?: string[];
		resumeMode?: ResumeMode;
		agentMode?: AgentMode;
		model?: string;
		effort?: string;
		forceFork?: boolean;
		baseTmpDir?: string;
	},
): Promise<WorkerRecord> {
	const old = state.workers[interruptedWorkerId];
	if (!old) throw new Error(`Worker '${interruptedWorkerId}' not found`);

	// Ensure monotonic contract_rev > old.contractRev
	if (state.contractRev <= old.contractRev) {
		bumpContractRev(state, `resume ${old.name}`, {
			scope: "worker",
			workerName: old.name,
			workerId: old.id,
		});
	}

	let diffStat = "";
	if (old.worktreePath && fs.existsSync(old.worktreePath)) {
		const d = await runCmd("git", ["-C", old.worktreePath, "diff", "--stat", `${state.baseBranch || state.baseSha}...HEAD`]);
		diffStat = d.stdout.trim();
	}

	const useMode: ResumeMode = opts.forceFork ? "fork" : opts.resumeMode ?? "inplace";
	const scope = opts.writeScope ?? old.writeScope;
	const handoffSpec = buildResumeHandoffPacket({
		workerName: old.name,
		previousRev: old.contractRev,
		newRev: state.contractRev,
		wipSha: old.wipSha,
		baseSha: state.baseSha,
		diffStat,
		tailOutput: old.lastTail ?? "",
		previousRequirement: opts.previousRequirement ?? old.promptSummary ?? "(see prior spec)",
		newRequirement: opts.newRequirement,
		keepGuidance: opts.keepGuidance,
		revertGuidance: opts.revertGuidance,
		writeScope: scope,
		resumeMode: useMode,
	});

	const next = await launchWorker(state, {
		name: old.name,
		specContent: handoffSpec,
		writeScope: scope,
		agentMode: opts.agentMode ?? old.agentMode,
		model: opts.model,
		effort: opts.effort,
		attempt: old.attempt + 1,
		resumedFromDispatchId: old.dispatchId,
		promptSummary: opts.newRequirement.slice(0, 160),
		existingWorktreeId: useMode === "inplace" ? old.worktreeId : undefined,
		existingWorktreePath: useMode === "inplace" ? old.worktreePath : undefined,
		existingBranch: useMode === "inplace" ? old.branch : undefined,
		baseBranch: useMode === "fork" ? (old.wipBranch ?? old.branch) : state.baseBranch,
		baseTmpDir: opts.baseTmpDir,
	});

	next.wipSha = old.wipSha;
	next.wipBranch = old.wipBranch;
	const ev = appendEvent(state, {
		type: "worker_resumed",
		workerId: next.id,
		dispatchId: next.dispatchId,
		detail: `Resumed ${old.id} -> ${next.id} via ${useMode} from wip=${old.wipSha?.slice(0, 7) ?? "none"}`,
	});
	persistRunState(state, opts.baseTmpDir, ev);
	return next;
}

export async function getWorkerChangedFiles(
	repoPath: string,
	baseRef: string,
	branch: string,
	worktreePath?: string,
): Promise<{ files: string[]; hasUncommitted: boolean }> {
	const files = new Set<string>();
	const committed = await runCmd("git", ["-C", repoPath, "diff", "--name-only", `${baseRef}...${branch}`]);
	if (!committed.ok) throw new Error(`git diff --name-only failed for ${branch}: ${committed.stderr}`);
	for (const line of committed.stdout.split(/\r?\n/)) {
		const f = line.trim();
		if (f) files.add(f);
	}

	let hasUncommitted = false;
	if (worktreePath && fs.existsSync(worktreePath)) {
		for (const args of [
			["-C", worktreePath, "diff", "--name-only", "--cached"],
			["-C", worktreePath, "diff", "--name-only"],
			["-C", worktreePath, "ls-files", "--others", "--exclude-standard"],
		]) {
			const res = await runCmd("git", args);
			if (res.ok) {
				for (const line of res.stdout.split(/\r?\n/)) {
					const f = line.trim();
					if (f) {
						files.add(f);
						hasUncommitted = true;
					}
				}
			}
		}
	}
	return { files: [...files].sort(), hasUncommitted };
}

/**
 * Hard-fenced merge: verifies contract_rev + status + clean worktree + writeScope before `git merge --squash`.
 */
export async function verifyAndMergeWorker(
	state: RunState,
	workerId: string,
	opts?: { commitMessage?: string; dryRun?: boolean; baseTmpDir?: string },
): Promise<{ guard: MergeGuardResult; changedFiles: string[]; mergedCommit?: string }> {
	const worker = state.workers[workerId];
	if (!worker) {
		return {
			guard: { ok: false, code: "WORKER_NOT_FOUND", reason: `Worker '${workerId}' not found.` },
			changedFiles: [],
		};
	}

	const { files: changedFiles, hasUncommitted } = await getWorkerChangedFiles(
		state.repoPath,
		state.baseBranch || state.baseSha,
		worker.branch,
		worker.worktreePath,
	);
	const guard = assertMergeAllowed(state, workerId, changedFiles);
	if (!guard.ok) {
		const ev = appendEvent(state, {
			type: "merge_rejected",
			workerId: worker.id,
			dispatchId: worker.dispatchId,
			detail: `REJECTED [${guard.code}]: ${guard.reason}`,
		});
		persistRunState(state, opts?.baseTmpDir, ev);
		return { guard, changedFiles };
	}
	if (hasUncommitted) {
		const dirtyGuard: MergeGuardResult = {
			ok: false,
			code: "WORKER_NOT_SUCCEEDED",
			reason: `Worker '${worker.id}' worktree has uncommitted/untracked changes; commit or sanitize before merge.`,
		};
		const ev = appendEvent(state, {
			type: "merge_rejected",
			workerId: worker.id,
			dispatchId: worker.dispatchId,
			detail: `REJECTED [${dirtyGuard.code}]: ${dirtyGuard.reason}`,
		});
		persistRunState(state, opts?.baseTmpDir, ev);
		return { guard: dirtyGuard, changedFiles };
	}

	if (opts?.dryRun) {
		return { guard, changedFiles };
	}

	const mergeRes = await runCmd("git", ["-C", state.repoPath, "merge", "--squash", worker.branch]);
	if (!mergeRes.ok) {
		await runCmd("git", ["-C", state.repoPath, "merge", "--abort"]);
		throw new Error(`git merge --squash ${worker.branch} failed: ${mergeRes.stderr || mergeRes.stdout}`);
	}

	const msg =
		opts?.commitMessage ??
		`feat(${worker.name}): squash merge ${worker.branch} (contract_rev=${worker.contractRev})`;
	const commitRes = await runCmd("git", ["-C", state.repoPath, "commit", "-m", msg]);
	if (!commitRes.ok) {
		throw new Error(`git commit after squash merge failed: ${commitRes.stderr || commitRes.stdout}`);
	}
	const shaRes = await runCmd("git", ["-C", state.repoPath, "rev-parse", "HEAD"]);
	const mergedCommit = shaRes.stdout.trim();

	worker.status = "merged";
	const ev = appendEvent(state, {
		type: "merge_succeeded",
		workerId: worker.id,
		dispatchId: worker.dispatchId,
		detail: `Squash-merged ${worker.branch} (${changedFiles.length} files) -> ${mergedCommit.slice(0, 7)}`,
	});
	persistRunState(state, opts?.baseTmpDir, ev);
	return { guard, changedFiles, mergedCommit };
}

/**
 * Single-flight async telemetry sync:
 *  - Local pass (<1ms): reads worker heartbeat.json files and evaluates stall status
 *  - Orca pass (~850ms): calls worker-list --json asynchronously to sync worker states
 */
export function syncLocalHeartbeats(state: RunState, config: WorkflowConfig): boolean {
	let changed = false;
	const now = Date.now();
	for (const worker of Object.values(state.workers)) {
		const hb = safeReadJson<WorkerHeartbeat>(worker.heartbeatPath);
		if (hb && (!worker.lastHeartbeat || hb.ts > worker.lastHeartbeat.ts)) {
			worker.lastHeartbeat = hb;
			changed = true;
		}
		const health = evaluateWorkerHealth(worker, worker.lastHeartbeat ?? null, now, config.stallThresholdMs);
		if (health.status !== worker.status) {
			worker.status = health.status;
			changed = true;
			if (health.status === "stalled") {
				appendEvent(state, {
					type: "worker_stalled",
					workerId: worker.id,
					dispatchId: worker.dispatchId,
					detail: `Worker ${worker.id} stalled (${Math.round(health.silentMs / 1000)}s since ${health.source})`,
				});
			}
		}
	}
	return changed;
}

export async function syncOrcaTelemetry(
	state: RunState,
	config: WorkflowConfig,
	opts?: { signal?: AbortSignal; baseTmpDir?: string },
): Promise<{ changed: boolean; durationMs: number; error?: string }> {
	const t0 = Date.now();
	const res = await runOrcaJson<{
		workers?: Array<{
			dispatchId: string;
			state?: string;
			liveness?: string;
			terminalState?: string;
		}>;
	}>(["orchestration", "worker-list", "--environment", "local", "--run", state.runId], {
		timeoutMs: 15_000,
		signal: opts?.signal,
	});
	const durationMs = Date.now() - t0;
	if (!res.ok || !res.data?.workers) {
		return { changed: false, durationMs, error: res.error };
	}

	let changed = false;
	const byDispatch = new Map(res.data.workers.map((w) => [w.dispatchId, w]));
	for (const worker of Object.values(state.workers)) {
		const remote = byDispatch.get(worker.dispatchId);
		if (!remote) continue;
		const now = Date.now();
		if (remote.terminalState === "released" && !worker.released) {
			worker.released = true;
			changed = true;
		}
		if (["merged", "interrupted", "cancelled"].includes(worker.status)) continue;

		let nextStatus = worker.status;
		if (remote.state === "succeeded") nextStatus = "succeeded";
		else if (remote.state === "failed") nextStatus = "failed";
		else if (remote.state === "stopped") nextStatus = "interrupted";
		else if (remote.state === "running" || remote.state === "ready") {
			worker.lastOrcaActivityAt = worker.lastOrcaActivityAt ?? now;
			if (worker.status === "pending" || worker.status === "starting") nextStatus = "running";
		}

		if (nextStatus !== worker.status) {
			worker.status = nextStatus;
			if (["succeeded", "failed", "interrupted"].includes(nextStatus)) {
				worker.endedAt = worker.endedAt ?? now;
				const span = state.spans.find((s) => s.id === `worker:${worker.id}`);
				if (span && !span.endedAt) {
					span.endedAt = worker.endedAt;
					span.status = nextStatus === "succeeded" ? "ok" : nextStatus === "interrupted" ? "interrupted" : "error";
				}
			}
			changed = true;
		}
	}

	if (syncLocalHeartbeats(state, config)) changed = true;
	if (changed) {
		persistRunState(state, opts?.baseTmpDir);
	}
	return { changed, durationMs };
}

/**
 * Structured Concurrency unified cleanup hook.
 * Idempotent: safe on normal completion, failure, explicit cancel, or session_shutdown.
 * Leaves target repository 100% clean (zero untracked files, zero child worktrees, zero temporary branches).
 */
export async function cleanupRun(
	state: RunState,
	opts?: { reason?: string; deleteBranches?: boolean; baseTmpDir?: string },
): Promise<{
	stoppedDispatches: string[];
	releasedDispatches: string[];
	removedWorktrees: string[];
	deletedBranches: string[];
	errors: string[];
}> {
	const summary = {
		stoppedDispatches: [] as string[],
		releasedDispatches: [] as string[],
		removedWorktrees: [] as string[],
		deletedBranches: [] as string[],
		errors: [] as string[],
	};

	const startEv = appendEvent(state, {
		type: "cleanup_started",
		detail: `Unified cleanup started (${opts?.reason ?? "normal"})`,
	});
	persistRunState(state, opts?.baseTmpDir, startEv);

	const seenWorktrees = new Set<string>();
	const branchesToDelete = new Set<string>();

	for (const worker of Object.values(state.workers)) {
		// 1. Stop any active worker
		if (["starting", "running", "stalled", "interrupting"].includes(worker.status)) {
			try {
				await interruptWorker(state, worker.id, {
					reason: opts?.reason ?? "run cleanup",
					wipPolicy: "unstaged",
					graceMs: 1_500,
					bumpScope: "none",
					baseTmpDir: opts?.baseTmpDir,
				});
				worker.status = "cancelled";
				summary.stoppedDispatches.push(worker.dispatchId);
			} catch (err) {
				summary.errors.push(`stop ${worker.id}: ${String(err)}`);
			}
		}

		// 2. Release Orca worker terminal (idempotent) + close external Slim Pi terminal
		if (worker.dispatchId && !worker.released) {
			const rel = await runOrcaJson([
				"orchestration",
				"worker-release",
				"--environment",
				"local",
				"--dispatch",
				worker.dispatchId,
			]);
			if (rel.ok) {
				worker.released = true;
				summary.releasedDispatches.push(worker.dispatchId);
			}
			if (worker.agentMode === "slim-pi" && worker.terminalHandle) {
				await runOrcaJson(["terminal", "close", "--terminal", worker.terminalHandle]);
			}
		}

		if (worker.worktreeId) seenWorktrees.add(worker.worktreeId);
		if (worker.branch && worker.branch !== state.baseBranch) branchesToDelete.add(worker.branch);
		if (worker.wipBranch && worker.wipBranch !== state.baseBranch) branchesToDelete.add(worker.wipBranch);
	}

	// 3. Remove all child worktrees
	for (const wtId of seenWorktrees) {
		const rm = await runOrcaJson(["worktree", "rm", "--worktree", wtId, "--force"]);
		if (rm.ok) {
			summary.removedWorktrees.push(wtId);
		} else if (!/not found/i.test(rm.error ?? rm.raw)) {
			summary.errors.push(`worktree rm ${wtId}: ${rm.error ?? rm.raw}`);
		}
	}

	// 4. Prune git worktrees and force-delete squash/wip branches (git branch -D)
	if (fs.existsSync(state.repoPath)) {
		await runCmd("git", ["-C", state.repoPath, "worktree", "prune"]);
		if (opts?.deleteBranches !== false) {
			for (const br of branchesToDelete) {
				const del = await runCmd("git", ["-C", state.repoPath, "branch", "-D", br]);
				if (del.ok) summary.deletedBranches.push(br);
			}
		}
	}

	// 5. Remove registry entries for this run
	removeRegistryEntries((e) => e.runId === state.runId, opts?.baseTmpDir);

	state.cleanedUp = true;
	if (!["completed", "cancelled", "failed"].includes(state.stage)) {
		setRunStage(state, opts?.reason === "cancel" ? "cancelled" : "completed", opts?.baseTmpDir);
	}
	const endEv = appendEvent(state, {
		type: "cleanup_completed",
		detail: `Cleaned ${summary.releasedDispatches.length} dispatches, ${summary.removedWorktrees.length} worktrees, ${summary.deletedBranches.length} branches`,
	});
	persistRunState(state, opts?.baseTmpDir, endEv);
	return summary;
}
