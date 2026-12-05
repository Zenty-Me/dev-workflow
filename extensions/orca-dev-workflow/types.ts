export type AgentMode = "pi" | "slim-pi";
export type WorkflowMode = "full" | "quick" | "direct";
export type ResumeMode = "inplace" | "fork";
export type WipPolicy = "commit" | "unstaged" | "auto";
export type WidgetPlacementMode = "aboveEditor" | "belowEditor";

export type RunStage =
	| "preflight"
	| "research"
	| "plan"
	| "implement"
	| "merge"
	| "review"
	| "cleanup"
	| "completed"
	| "cancelled"
	| "failed";

export type WorkerStatus =
	| "pending"
	| "starting"
	| "running"
	| "stalled"
	| "interrupting"
	| "interrupted"
	| "succeeded"
	| "failed"
	| "merged"
	| "cancelled";

export interface WorkflowConfig {
	widgetPlacement: WidgetPlacementMode;
	shortcut?: string;
	wipPolicy: WipPolicy;
	confirmBeforeInterrupt: boolean;
	defaultWorkerMode: AgentMode;
	defaultWorkflowMode: WorkflowMode;
	stallThresholdMs: number;
	gracefulInterruptMs: number;
	orcaPollIntervalMs: number;
	localPollIntervalMs: number;
	animationIntervalMs: number;
}

export const DEFAULT_WORKFLOW_CONFIG: WorkflowConfig = {
	widgetPlacement: "aboveEditor",
	shortcut: undefined,
	wipPolicy: "commit",
	confirmBeforeInterrupt: true,
	defaultWorkerMode: "pi",
	defaultWorkflowMode: "full",
	stallThresholdMs: 90_000,
	gracefulInterruptMs: 4_000,
	orcaPollIntervalMs: 6_000,
	localPollIntervalMs: 1_000,
	animationIntervalMs: 120,
};

export interface WorkerHeartbeat {
	ts: number;
	pid: number;
	terminalHandle?: string;
	cwd: string;
	phase: "starting" | "tool_start" | "tool_end" | "idle" | "cancelled" | "ended";
	lastTool?: string;
	toolCount: number;
}

export interface CancelSentinel {
	runId: string;
	workerId: string;
	dispatchId: string;
	contractRev: number;
	reason: string;
	requestedAt: number;
}

export interface CancelAck {
	runId: string;
	workerId: string;
	dispatchId: string;
	pid: number;
	ackedAt: number;
	blockedTool?: string;
}

export interface SpanRecord {
	id: string;
	parentId?: string;
	name: string;
	kind: "run" | "stage" | "worker" | "attempt";
	status: "running" | "ok" | "interrupted" | "error" | "cancelled";
	startedAt: number;
	endedAt?: number;
	meta?: Record<string, string | number | boolean | undefined>;
}

export interface WorkerRecord {
	id: string;
	name: string;
	taskId: string;
	dispatchId: string;
	terminalHandle?: string;
	worktreeId?: string;
	worktreePath: string;
	branch: string;
	agentMode: AgentMode;
	contractRev: number;
	status: WorkerStatus;
	writeScope: string[];
	promptSummary?: string;
	wipSha?: string;
	wipBranch?: string;
	resumedFromDispatchId?: string;
	attempt: number;
	startedAt: number;
	endedAt?: number;
	lastOrcaActivityAt?: number;
	lastHeartbeat?: WorkerHeartbeat;
	lastTail?: string;
	lastError?: string;
	cancelSentinelPath: string;
	ackPath: string;
	heartbeatPath: string;
	released?: boolean;
	worktreeRemoved?: boolean;
}

export interface WorkflowEvent {
	ts: number;
	type:
		| "run_created"
		| "mode_changed"
		| "stage_changed"
		| "guardrail_blocked"
		| "contract_rev_bumped"
		| "worker_launched"
		| "wave_launched"
		| "worker_synced"
		| "worker_stalled"
		| "worker_interrupt_requested"
		| "worker_interrupted"
		| "worker_wip_saved"
		| "worker_resumed"
		| "merge_rejected"
		| "merge_succeeded"
		| "cleanup_started"
		| "cleanup_completed"
		| "error";
	runId: string;
	contractRev: number;
	workerId?: string;
	dispatchId?: string;
	detail: string;
}

export interface RunState {
	version: 1;
	runId: string;
	mode: WorkflowMode;
	previousNonDirectMode?: "full" | "quick";
	directModeEdited?: boolean;
	objective: string;
	repoPath: string;
	repoId: string;
	baseBranch: string;
	baseSha: string;
	contractRev: number;
	globalMinContractRev: number;
	workerMinRev: Record<string, number>;
	stage: RunStage;
	tmpDir: string;
	startedAt: number;
	updatedAt: number;
	endedAt?: number;
	workers: Record<string, WorkerRecord>;
	spans: SpanRecord[];
	events: WorkflowEvent[];
	cleanedUp?: boolean;
}

export interface GuardrailDecision {
	blocked: boolean;
	reason?: string;
	category?: "edit_write_repo" | "bash_repo_mutation";
}

export interface WaveWorkerSpec {
	name: string;
	specContent: string;
	writeScope: string[];
	agentMode?: AgentMode;
	model?: string;
	effort?: string;
	baseBranch?: string;
	promptSummary?: string;
}

export interface WaveLaunchResult {
	launched: WorkerRecord[];
	failed: Array<{ name: string; error: string }>;
	conflicts?: Array<{ left: string; right: string; pattern: string }>;
}

export interface ActiveWorkerEntry {
	runId: string;
	workerId: string;
	dispatchId: string;
	contractRev: number;
	terminalHandle?: string;
	worktreePath: string;
	cancelSentinelPath: string;
	ackPath: string;
	heartbeatPath: string;
	coordinatorTerminalHandle?: string;
	coordinatorPid: number;
	registeredAt: number;
}

export interface ActiveWorkerRegistry {
	version: 1;
	updatedAt: number;
	entries: ActiveWorkerEntry[];
}

export interface MergeGuardResult {
	ok: boolean;
	code?: "WORKER_NOT_FOUND" | "STALE_CONTRACT_REV" | "WORKER_NOT_SUCCEEDED" | "WRITE_SCOPE_VIOLATION" | "SCOPE_OVERLAP";
	reason?: string;
	outOfScopeFiles?: string[];
	overlappingFiles?: string[];
}

export interface HandoffPacketInput {
	workerName: string;
	previousRev: number;
	newRev: number;
	wipSha?: string;
	baseSha: string;
	diffStat: string;
	tailOutput: string;
	previousRequirement: string;
	newRequirement: string;
	keepGuidance: string;
	revertGuidance: string;
	writeScope: string[];
	resumeMode: ResumeMode;
}
