import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	ActiveWorkerEntry,
	ActiveWorkerRegistry,
	GuardrailDecision,
	HandoffPacketInput,
	MergeGuardResult,
	RunStage,
	RunState,
	WaveWorkerSpec,
	WorkflowConfig,
	WorkflowEvent,
	WorkflowMode,
	WorkerHeartbeat,
	WorkerRecord,
} from "./types.ts";
import { DEFAULT_WORKFLOW_CONFIG } from "./types.ts";

export function getControlRoot(baseTmpDir?: string): string {
	const root = baseTmpDir ?? path.join(os.tmpdir(), "orca-dev-workflow");
	return normalizeFsPath(root, false);
}

export function getRegistryPath(baseTmpDir?: string): string {
	return path.join(getControlRoot(baseTmpDir), "active-workers.json");
}

export function getConfigPath(baseTmpDir?: string): string {
	return path.join(getControlRoot(baseTmpDir), "config.json");
}

export function getRunDir(runId: string, baseTmpDir?: string): string {
	const safe = runId.replace(/[^a-zA-Z0-9._-]/g, "_");
	return path.join(getControlRoot(baseTmpDir), "runs", safe);
}

export function getRunStatePath(runId: string, baseTmpDir?: string): string {
	return path.join(getRunDir(runId, baseTmpDir), "run-state.json");
}

export function getRunEventsPath(runId: string, baseTmpDir?: string): string {
	return path.join(getRunDir(runId, baseTmpDir), "events.jsonl");
}

/**
 * Normalize filesystem paths across Windows 8.3 short paths (ZHANGZ~1) vs long paths
 * and slash/case differences so coordinator & child worker paths always match.
 */
export function normalizeFsPath(input: string, tryRealpath = true): string {
	if (!input) return "";
	let resolved = path.resolve(input);
	if (tryRealpath) {
		try {
			resolved = fs.realpathSync.native(resolved);
		} catch {
			// Walk up to nearest existing ancestor so Windows 8.3 short prefixes still resolve
			const tail: string[] = [];
			let cur = resolved;
			while (true) {
				const parent = path.dirname(cur);
				if (parent === cur) break;
				tail.unshift(path.basename(cur));
				cur = parent;
				try {
					resolved = path.join(fs.realpathSync.native(cur), ...tail);
					break;
				} catch {
					// keep walking up
				}
			}
		}
	}
	const slashed = resolved.replace(/\\/g, "/").replace(/\/+$/, "");
	return process.platform === "win32" ? slashed.toLowerCase() : slashed;
}

export function atomicWriteJson(filePath: string, data: unknown): void {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
	try {
		fs.renameSync(tmp, filePath);
	} catch {
		// Windows fallback when target is briefly locked by reader
		fs.copyFileSync(tmp, filePath);
		try {
			fs.unlinkSync(tmp);
		} catch {
			// ignore
		}
	}
}

export function safeReadJson<T>(filePath: string): T | null {
	try {
		if (!fs.existsSync(filePath)) return null;
		return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
	} catch {
		return null;
	}
}

export function loadConfig(baseTmpDir?: string): WorkflowConfig {
	const saved = safeReadJson<Partial<WorkflowConfig>>(getConfigPath(baseTmpDir));
	return { ...DEFAULT_WORKFLOW_CONFIG, ...(saved ?? {}) };
}

export function saveConfig(patch: Partial<WorkflowConfig>, baseTmpDir?: string): WorkflowConfig {
	const merged = { ...loadConfig(baseTmpDir), ...patch };
	atomicWriteJson(getConfigPath(baseTmpDir), merged);
	return merged;
}

export function loadRegistry(baseTmpDir?: string): ActiveWorkerRegistry {
	const reg = safeReadJson<ActiveWorkerRegistry>(getRegistryPath(baseTmpDir));
	if (reg && reg.version === 1 && Array.isArray(reg.entries)) return reg;
	return { version: 1, updatedAt: Date.now(), entries: [] };
}

export function upsertRegistryEntry(entry: ActiveWorkerEntry, baseTmpDir?: string): ActiveWorkerRegistry {
	const reg = loadRegistry(baseTmpDir);
	const normWt = normalizeFsPath(entry.worktreePath);
	const normalized: ActiveWorkerEntry = { ...entry, worktreePath: normWt };
	const filtered = reg.entries.filter(
		(e) =>
			e.dispatchId !== normalized.dispatchId &&
			!(normalized.terminalHandle && e.terminalHandle === normalized.terminalHandle),
	);
	filtered.push(normalized);
	const next: ActiveWorkerRegistry = { version: 1, updatedAt: Date.now(), entries: filtered };
	atomicWriteJson(getRegistryPath(baseTmpDir), next);
	return next;
}

export function removeRegistryEntries(predicate: (e: ActiveWorkerEntry) => boolean, baseTmpDir?: string): ActiveWorkerRegistry {
	const reg = loadRegistry(baseTmpDir);
	const next: ActiveWorkerRegistry = {
		version: 1,
		updatedAt: Date.now(),
		entries: reg.entries.filter((e) => !predicate(e)),
	};
	atomicWriteJson(getRegistryPath(baseTmpDir), next);
	return next;
}

export interface RoleDetectionResult {
	role: "coordinator" | "worker";
	matchedBy?: "env" | "terminalHandle" | "worktreePath";
	entry?: ActiveWorkerEntry;
}

/**
 * Detect whether the current Pi process is a coordinator or a managed Orca worker.
 * Never misclassifies the coordinator process as a worker.
 */
export function detectRole(
	env: NodeJS.ProcessEnv,
	cwd: string,
	registry: ActiveWorkerRegistry,
	currentPid = process.pid,
): RoleDetectionResult {
	const explicit = (env.ORCA_DEV_FLOW_ROLE ?? "").trim().toLowerCase();
	if (explicit === "coordinator") return { role: "coordinator", matchedBy: "env" };

	const termHandle = env.ORCA_TERMINAL_HANDLE?.trim();
	const normCwd = normalizeFsPath(cwd);

	const candidates = registry.entries.filter((e) => {
		if (e.coordinatorPid === currentPid) return false;
		if (termHandle && e.coordinatorTerminalHandle && e.coordinatorTerminalHandle === termHandle) return false;
		return true;
	});

	if (termHandle) {
		const byTerm = candidates.find((e) => e.terminalHandle && e.terminalHandle === termHandle);
		if (byTerm) return { role: "worker", matchedBy: "terminalHandle", entry: byTerm };
	}

	if (normCwd) {
		const byPath = candidates.find((e) => {
			const wt = normalizeFsPath(e.worktreePath);
			return wt && (normCwd === wt || normCwd.startsWith(`${wt}/`));
		});
		if (byPath) return { role: "worker", matchedBy: "worktreePath", entry: byPath };
	}

	if (explicit === "worker") return { role: "worker", matchedBy: "env" };
	return { role: "coordinator" };
}

export function normalizeRepoRelPath(filePath: string): string {
	return filePath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function globToRegex(pattern: string): RegExp {
	const norm = normalizeRepoRelPath(pattern);
	let regex = "^";
	for (let i = 0; i < norm.length; i++) {
		const ch = norm[i];
		if (ch === "*") {
			if (norm[i + 1] === "*") {
				if (norm[i + 2] === "/") {
					regex += "(?:.*/)?";
					i += 2;
				} else {
					regex += ".*";
					i += 1;
				}
			} else {
				regex += "[^/]*";
			}
		} else if (ch === "?") {
			regex += "[^/]";
		} else if ("+.^$|()[]{}\\".includes(ch)) {
			regex += `\\${ch}`;
		} else {
			regex += ch;
		}
	}
	regex += "$";
	return new RegExp(regex);
}

export function matchesScopePattern(filePath: string, pattern: string): boolean {
	const file = normalizeRepoRelPath(filePath);
	if (!file || file.startsWith("../") || file.includes("/../") || file === "..") return false;
	const pat = normalizeRepoRelPath(pattern);
	if (!pat) return false;
	if (pat === "*" || pat === "**") return true;
	if (pattern.endsWith("/") || pattern.endsWith("\\")) {
		return file === pat || file.startsWith(`${pat}/`);
	}
	if (pat.includes("*") || pat.includes("?")) {
		return globToRegex(pat).test(file);
	}
	return file === pat || file.startsWith(`${pat}/`);
}

export function checkWriteScope(
	changedFiles: string[],
	allowedPatterns: string[],
): { ok: boolean; outOfScopeFiles: string[] } {
	if (!allowedPatterns.length) {
		return { ok: false, outOfScopeFiles: changedFiles.map(normalizeRepoRelPath) };
	}
	const outOfScopeFiles: string[] = [];
	for (const raw of changedFiles) {
		const file = normalizeRepoRelPath(raw);
		if (!file) continue;
		const allowed = allowedPatterns.some((pat) => matchesScopePattern(file, pat));
		if (!allowed) outOfScopeFiles.push(file);
	}
	return { ok: outOfScopeFiles.length === 0, outOfScopeFiles };
}

export function appendEvent(state: RunState, event: Omit<WorkflowEvent, "ts" | "runId" | "contractRev">): WorkflowEvent {
	const full: WorkflowEvent = {
		ts: Date.now(),
		runId: state.runId,
		contractRev: state.contractRev,
		...event,
	};
	state.events.push(full);
	if (state.events.length > 200) {
		state.events = state.events.slice(-200);
	}
	state.updatedAt = full.ts;
	return full;
}

export function persistRunState(state: RunState, baseTmpDir?: string, newEvent?: WorkflowEvent): void {
	const statePath = getRunStatePath(state.runId, baseTmpDir);
	atomicWriteJson(statePath, state);
	if (newEvent) {
		const eventsPath = getRunEventsPath(state.runId, baseTmpDir);
		fs.mkdirSync(path.dirname(eventsPath), { recursive: true });
		fs.appendFileSync(eventsPath, `${JSON.stringify(newEvent)}\n`, "utf8");
	}
}

export function loadRunState(runId: string, baseTmpDir?: string): RunState | null {
	return safeReadJson<RunState>(getRunStatePath(runId, baseTmpDir));
}

/**
 * Monotonic generation bump.
 * - scope "global": invalidates every worker launched at an earlier contractRev.
 * - scope "worker": invalidates only the named logical worker (one_for_one), letting unaffected siblings finish & merge.
 */
export function bumpContractRev(
	state: RunState,
	reason: string,
	opts?: { scope?: "global" | "worker"; workerName?: string; workerId?: string },
): number {
	state.contractRev += 1;
	const scope = opts?.scope ?? "global";
	if (scope === "global") {
		state.globalMinContractRev = state.contractRev;
	} else if (opts?.workerName) {
		state.workerMinRev[opts.workerName] = state.contractRev;
	}
	appendEvent(state, {
		type: "contract_rev_bumped",
		workerId: opts?.workerId,
		detail: `contract_rev -> ${state.contractRev} (${scope}${opts?.workerName ? `:${opts.workerName}` : ""}): ${reason}`,
	});
	return state.contractRev;
}

/**
 * Code-level hard fence before squash-merging a worker branch into the target repo.
 * Enforces:
 *  1. Monotonic contract_rev check (global fence + per-worker fence + superseded sibling check)
 *  2. Worker status check
 *  3. Deterministic write-set boundary check
 *  4. Cross-worker write-scope overlap check (against active/running siblings)
 */
export function assertMergeAllowed(
	state: RunState,
	workerId: string,
	changedFiles: string[],
	opts?: { expectedContractRev?: number },
): MergeGuardResult {
	const worker = state.workers[workerId];
	if (!worker) {
		return { ok: false, code: "WORKER_NOT_FOUND", reason: `Worker '${workerId}' not found in run ${state.runId}.` };
	}

	const requiredRev = Math.max(
		state.globalMinContractRev ?? 1,
		state.workerMinRev?.[worker.name] ?? 1,
		opts?.expectedContractRev ?? 1,
	);
	if (worker.contractRev < requiredRev) {
		return {
			ok: false,
			code: "STALE_CONTRACT_REV",
			reason: `Worker '${worker.id}' (contract_rev=${worker.contractRev}) rejected by monotonic fence (required >= ${requiredRev}).`,
		};
	}

	const newerSibling = Object.values(state.workers).find(
		(w) => w.name === worker.name && w.id !== worker.id && w.contractRev > worker.contractRev,
	);
	if (newerSibling) {
		return {
			ok: false,
			code: "STALE_CONTRACT_REV",
			reason: `Worker '${worker.id}' (contract_rev=${worker.contractRev}) is superseded by '${newerSibling.id}' (contract_rev=${newerSibling.contractRev}).`,
		};
	}

	if (worker.status !== "succeeded") {
		return {
			ok: false,
			code: "WORKER_NOT_SUCCEEDED",
			reason: `Worker '${worker.id}' status is '${worker.status}', expected 'succeeded'.`,
		};
	}

	const scopeCheck = checkWriteScope(changedFiles, worker.writeScope);
	if (!scopeCheck.ok) {
		return {
			ok: false,
			code: "WRITE_SCOPE_VIOLATION",
			reason: `Worker '${worker.id}' modified files outside allowed writeScope [${worker.writeScope.join(", ")}]: ${scopeCheck.outOfScopeFiles.join(", ")}`,
			outOfScopeFiles: scopeCheck.outOfScopeFiles,
		};
	}

	// Cross-worker overlap check against other active (non-cancelled, non-interrupted) workers with distinct names
	const activeOthers = Object.values(state.workers).filter(
		(w) =>
			w.id !== worker.id &&
			w.name !== worker.name &&
			["starting", "running", "stalled"].includes(w.status),
	);
	const overlappingFiles: string[] = [];
	for (const file of changedFiles.map(normalizeRepoRelPath)) {
		if (activeOthers.some((other) => other.writeScope.some((pat) => matchesScopePattern(file, pat)))) {
			overlappingFiles.push(file);
		}
	}
	if (overlappingFiles.length > 0) {
		return {
			ok: false,
			code: "SCOPE_OVERLAP",
			reason: `Changed files overlap active sibling worker write scopes: ${overlappingFiles.join(", ")}`,
			overlappingFiles,
		};
	}

	return { ok: true };
}

/**
 * One-for-one partial interrupt planner: only selected workers are interrupted;
 * all other active workers continue uninterrupted.
 */
export function planPartialInterrupt(
	state: RunState,
	targetWorkerIds: string[],
): { affected: WorkerRecord[]; unaffected: WorkerRecord[]; missing: string[] } {
	const targetSet = new Set(targetWorkerIds);
	const affected: WorkerRecord[] = [];
	const unaffected: WorkerRecord[] = [];
	const missing: string[] = [];

	for (const id of targetSet) {
		if (!state.workers[id]) missing.push(id);
	}
	for (const worker of Object.values(state.workers)) {
		if (targetSet.has(worker.id)) {
			affected.push(worker);
		} else if (["pending", "starting", "running", "stalled"].includes(worker.status)) {
			unaffected.push(worker);
		}
	}
	return { affected, unaffected, missing };
}

/**
 * Evaluate whether a running worker is stalled using local heartbeat (sub-second)
 * with Orca lastActivity fallback.
 */
export function evaluateWorkerHealth(
	worker: WorkerRecord,
	heartbeat: WorkerHeartbeat | null,
	nowMs: number,
	stallThresholdMs: number,
): { status: WorkerRecord["status"]; silentMs: number; source: "heartbeat" | "orca" | "start" } {
	if (!["starting", "running", "stalled"].includes(worker.status)) {
		return { status: worker.status, silentMs: 0, source: "start" };
	}

	let lastTs = worker.startedAt;
	let source: "heartbeat" | "orca" | "start" = "start";

	if (worker.lastOrcaActivityAt && worker.lastOrcaActivityAt > lastTs) {
		lastTs = worker.lastOrcaActivityAt;
		source = "orca";
	}
	if (heartbeat && heartbeat.ts > lastTs) {
		lastTs = heartbeat.ts;
		source = "heartbeat";
	}

	const silentMs = Math.max(0, nowMs - lastTs);
	if (silentMs >= stallThresholdMs) {
		return { status: "stalled", silentMs, source };
	}
	return { status: worker.status === "stalled" ? "running" : worker.status, silentMs, source };
}

/**
 * Build deterministic structured handoff packet for resumed workers so DS continues
 * from wip_sha without rewriting from scratch or keeping conflicting WIP code.
 */
export function buildResumeHandoffPacket(input: HandoffPacketInput): string {
	const lines = [
		`# Resume Handoff Packet: ${input.workerName}`,
		`- contract_rev: ${input.newRev} (previous: ${input.previousRev})`,
		`- resume_mode: ${input.resumeMode}`,
		`- base_sha: ${input.baseSha}`,
		`- wip_sha: ${input.wipSha ?? "none (working tree preserved)"}`,
		`- allowed_write_scope: ${input.writeScope.join(", ")}`,
		"",
		"## 1. Existing WIP Snapshot (`git diff --stat` vs base)",
		"```",
		input.diffStat.trim() || "(no file changes before interrupt)",
		"```",
		"",
		"## 2. Previous Attempt Tail Output",
		"```",
		input.tailOutput.trim() || "(no tail captured)",
		"```",
		"",
		"## 3. Requirement Delta",
		`### Previous (contract_rev=${input.previousRev})`,
		input.previousRequirement.trim(),
		"",
		`### Updated (contract_rev=${input.newRev})`,
		input.newRequirement.trim(),
		"",
		"## 4. Keep vs Revert Guidance (Mandatory)",
		`- **KEEP (do NOT rewrite from scratch):** ${input.keepGuidance.trim()}`,
		`- **REVERT / REMOVE (do NOT leave conflicting WIP):** ${input.revertGuidance.trim()}`,
		"",
		"## 5. Completion Contract",
		"1. Modify ONLY files inside `allowed_write_scope`.",
		"2. Run the required verification tests and confirm exit code 0.",
		"3. Commit your final changes cleanly on this worktree branch (`git status` must be clean).",
		"4. Report completion via `orca orchestration worker-done`.",
	];
	return `${lines.join("\n")}\n`;
}

export function formatDuration(ms: number): string {
	const sec = Math.max(0, Math.floor(ms / 1000));
	if (sec < 60) return `${sec}s`;
	const m = Math.floor(sec / 60);
	const s = sec % 60;
	return `${m}m${String(s).padStart(2, "0")}s`;
}

/**
 * Check whether two writeScope glob/prefix patterns may overlap so launch_wave
 * can reject conflicting parallel worker specs before spawning any worktree.
 */
export function scopePatternsOverlap(a: string, b: string): boolean {
	const na = normalizeRepoRelPath(a);
	const nb = normalizeRepoRelPath(b);
	if (!na || !nb) return false;
	if (na === nb) return true;
	if (na === "*" || na === "**" || nb === "*" || nb === "**") return true;
	if (matchesScopePattern(na, b) || matchesScopePattern(nb, a)) return true;
	// Prefix overlap for globs like "src/**" vs "src/a/*"
	const pa = na.split(/[*?]/)[0].replace(/\/+$/, "");
	const pb = nb.split(/[*?]/)[0].replace(/\/+$/, "");
	if (!pa || !pb) return true;
	return pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`);
}

export function detectWaveScopeConflicts(
	specs: Array<Pick<WaveWorkerSpec, "name" | "writeScope">>,
	activeWorkers: WorkerRecord[] = [],
): Array<{ left: string; right: string; pattern: string }> {
	const conflicts: Array<{ left: string; right: string; pattern: string }> = [];
	const seenNames = new Set<string>();
	for (const s of specs) {
		if (seenNames.has(s.name)) {
			conflicts.push({ left: s.name, right: s.name, pattern: "(duplicate worker name in wave)" });
		}
		seenNames.add(s.name);
	}
	for (let i = 0; i < specs.length; i++) {
		for (let j = i + 1; j < specs.length; j++) {
			for (const pa of specs[i].writeScope) {
				for (const pb of specs[j].writeScope) {
					if (scopePatternsOverlap(pa, pb)) {
						conflicts.push({ left: specs[i].name, right: specs[j].name, pattern: `${pa} <-> ${pb}` });
					}
				}
			}
		}
	}
	const running = activeWorkers.filter((w) => ["pending", "starting", "running", "stalled"].includes(w.status));
	for (const s of specs) {
		for (const w of running) {
			for (const pa of s.writeScope) {
				for (const pb of w.writeScope) {
					if (scopePatternsOverlap(pa, pb)) {
						conflicts.push({ left: s.name, right: w.id, pattern: `${pa} <-> ${pb}` });
					}
				}
			}
		}
	}
	return conflicts;
}

export function isPathInsideRepo(targetPath: string, repoPath: string, cwd: string): boolean {
	if (!targetPath || !repoPath) return false;
	const absTarget = path.isAbsolute(targetPath) ? targetPath : path.resolve(cwd, targetPath);
	const normTarget = normalizeFsPath(absTarget);
	const normRepo = normalizeFsPath(repoPath);
	if (!normTarget || !normRepo) return false;
	return normTarget === normRepo || normTarget.startsWith(`${normRepo}/`);
}

const TEMP_PATH_MARKERS = [
	"$temp",
	"%temp%",
	"$env:temp",
	"/tmp/",
	"appdata/local/temp",
	"appdata\\local\\temp",
	"orca-dev-workflow/runs",
	"orca-dev-workflow\\runs",
];

function stripBenignRedirects(cmd: string): string {
	return cmd
		.replace(/\b[012]?>&\d+/g, "")
		.replace(/(?:^|[\s;(&|])[012]?>\s*\/dev\/null\b/g, " ");
}

/**
 * Strategy C+ bash repo-mutation detector (empirically verified on real degraded session:
 * 0% FN on 7 repo mutations + 10 synthetic adversarial cases, 0% FP on 190 benign calls).
 * shortcut: heuristic static check — intentionally allows read-only interpreters and explicit
 * temp-dir scripts; upgrade to a shell AST parser only if obfuscated env-var evasion becomes an issue.
 */
export function isBashRepoMutation(command: string, repoPath: string): boolean {
	if (!command || !command.trim()) return false;
	const cleaned = stripBenignRedirects(command);
	const header = cleaned.split(/<<-?\s*['"]?\w+['"]?/)[0] ?? cleaned;
	const headerNoArrow = header.replace(/[-=]>/g, "");
	const headerNoInline = headerNoArrow.replace(/(-c|-e|-Command)\s+(['"])[\s\S]*?\2/gi, "$1 ''");

	const hasWritePrimitive =
		/(^|[\s;(&|])>>?\s*[^\s&|;><]/.test(headerNoInline) ||
		/(^|[\s;&|(])(tee|rm|mv|cp|touch|truncate|dd|patch|chmod|chown|install)\b/.test(headerNoInline) ||
		/(^|[\s;&|(])(sed|perl)\b[^\n;&|]*\s-i\b/.test(headerNoInline) ||
		/\bgit\s+(-C\s+\S+\s+)?(checkout|restore|reset|clean|apply|am|cherry-pick|revert|commit|add|rm|mv|stash|merge|rebase)\b/.test(
			headerNoInline,
		) ||
		(/\b(python3?|py)\b/i.test(command) &&
			/(\.open\([^)]*['"][wax+]|open\([^)]*,\s*['"][wax+]|\bwrite_text\b|\bwrite_bytes\b|\bshutil\.(copy|move|rmtree)|\bos\.(remove|unlink|rename|replace)|\b\.write\()/.test(
				command,
			)) ||
		(/\bnode\b/i.test(command) &&
			/\b(writeFileSync|writeFile|appendFileSync|appendFile|rmSync|unlinkSync|renameSync|copyFileSync|mkdirSync)\b/.test(
				command,
			)) ||
		(/\b(powershell|pwsh)\b/i.test(command) &&
			/\b(Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Copy-Item|Rename-Item|WriteAllText|WriteAllBytes)\b/i.test(
				command,
			));

	if (!hasWritePrimitive) return false;

	// Temp-only exemption: commands whose working dir or write targets are explicitly in temp dirs
	// and never reference the target repository path (ignoring a harmless leading `cd <repo> &&`).
	const normRepo = normalizeFsPath(repoPath, false);
	const repoSlash = normRepo.replace(/\\/g, "/").toLowerCase();
	const repoBack = repoSlash.replace(/\//g, "\\");
	const repoMsys = repoSlash.replace(/^([a-z]):\//, "/$1/");
	const firstLine = command.split(/\r?\n/)[0] ?? "";
	const bodyAfterLeadingCd = command.replace(/^\s*cd\s+(['"]?)[^;&|\n]+?\1\s*(?:&&|;)\s*/, "");
	const bodyLower = bodyAfterLeadingCd.toLowerCase();
	const refsRepoPath =
		(repoSlash.length > 3 && bodyLower.includes(repoSlash)) ||
		(repoBack.length > 3 && bodyLower.includes(repoBack)) ||
		(repoMsys.length > 3 && bodyLower.includes(repoMsys));

	const cdMatch = firstLine.match(/^\s*cd\s+(['"]?)([^;&|\n]+?)\1\s*(&&|;)/);
	if (cdMatch) {
		const cdTarget = cdMatch[2].trim().toLowerCase();
		if (TEMP_PATH_MARKERS.some((t) => cdTarget.includes(t)) && !refsRepoPath && !command.includes("../")) {
			return false;
		}
	}

	// Shell variable assignment pointing to a temp dir (e.g. TMPDIR=".../Temp/..." && cat <<'EOF' > "$TMPDIR/x.md")
	const tempVars = new Set<string>();
	for (const vm of header.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)=['"]?([^'"\s;&|]+)['"]?/g)) {
		if (TEMP_PATH_MARKERS.some((t) => vm[2].toLowerCase().includes(t))) {
			tempVars.add(vm[1].toLowerCase());
		}
	}
	const isTempTarget = (tgt: string): boolean => {
		const low = tgt.toLowerCase();
		if (TEMP_PATH_MARKERS.some((t) => low.includes(t))) return true;
		for (const v of tempVars) {
			if (low.startsWith(`$${v}/`) || low.startsWith(`\${${v}}/`)) return true;
		}
		return false;
	};

	const redirTargets: string[] = [];
	const redirRe = />>?\s*(['"]?)([^\s;&|'"]+)\1/g;
	let m: RegExpExecArray | null;
	while ((m = redirRe.exec(header)) !== null) {
		if (m[2]) redirTargets.push(m[2].toLowerCase());
	}
	if (
		redirTargets.length > 0 &&
		redirTargets.every((tgt) => isTempTarget(tgt)) &&
		!/\b(git\s+(checkout|restore|reset|clean|apply|commit|add|rm|mv)|sed\s+-i|rm|mv|cp)\b/.test(header) &&
		!/\b(python3?|node|powershell|pwsh)\b/i.test(header)
	) {
		return false;
	}

	if (/\b(python3?|py)\b/i.test(firstLine)) {
		const pyPaths: string[] = [];
		const pyRe = /(?:\b(?:p|path|src|dst|out|out_path|target|file|filepath)\s*=\s*r?|open\(\s*r?)(['"])([^'"]+)\1/gi;
		while ((m = pyRe.exec(bodyAfterLeadingCd)) !== null) {
			if (m[2]) pyPaths.push(m[2].toLowerCase());
		}
		if (pyPaths.length > 0 && pyPaths.every((p) => isTempTarget(p)) && !refsRepoPath) {
			return false;
		}
	}

	return true;
}

/**
 * Coordinator tool_call guardrail.
 * Enforced in "full" and "quick" modes while a non-terminal run is active;
 * completely bypassed in "direct" mode.
 */
export function evaluateCoordinatorGuardrail(params: {
	state: RunState | null;
	toolName: string;
	input: Record<string, unknown>;
	cwd: string;
}): GuardrailDecision {
	const { state, toolName, input, cwd } = params;
	if (!state) return { blocked: false };
	if (["completed", "cancelled", "failed"].includes(state.stage)) return { blocked: false };
	if ((state.mode ?? "full") === "direct") return { blocked: false };

	if (toolName === "edit" || toolName === "write") {
		const target = typeof input.path === "string" ? input.path : "";
		if (isPathInsideRepo(target, state.repoPath, cwd)) {
			return {
				blocked: true,
				category: "edit_write_repo",
				reason: `[orca-dev-workflow] Blocked direct ${toolName} on repo file '${target}' in ${state.mode.toUpperCase()} mode. As coordinator, dispatch parallel Orca workers via dev_flow_control(action="launch_wave" | "launch_worker"), or ask the user to run /dev-flow-mode direct.`,
			};
		}
		return { blocked: false };
	}

	if (toolName === "bash") {
		const cmd = typeof input.command === "string" ? input.command : "";
		if (isBashRepoMutation(cmd, state.repoPath)) {
			return {
				blocked: true,
				category: "bash_repo_mutation",
				reason: `[orca-dev-workflow] Blocked repo-mutating bash command in ${state.mode.toUpperCase()} mode. Coordinator may run read-only checks/tests/benchmarks or write to temp dirs, but repo code changes must be dispatched via dev_flow_control(action="launch_wave" | "launch_worker") or require user /dev-flow-mode direct.`,
			};
		}
	}

	return { blocked: false };
}

/**
 * Compact milestone-only role & state section injected via before_agent_start
 * into event.systemPromptOptions.sections.orca_workflow.
 * Intentionally excludes volatile timestamps/elapsed/heartbeats so Pi's section diff
 * stays empty across turns (0 extra tokens, 100% prompt-cache hit) unless mode/stage/rev/counts change.
 */
export function buildCoordinatorSystemSection(state: RunState): string {
	const mode: WorkflowMode = state.mode ?? "full";
	const workers = Object.values(state.workers);
	const running = workers.filter((w) => ["pending", "starting", "running", "stalled", "interrupting"].includes(w.status)).length;
	const done = workers.filter((w) => w.status === "succeeded" || w.status === "merged").length;
	const failed = workers.filter((w) => w.status === "failed").length;

	const header = `[orca-dev-workflow] run=${state.runId} mode=${mode} stage=${state.stage} rev=${state.contractRev} workers=${running}run/${done}done${failed ? `/${failed}fail` : ""}`;

	if (mode === "direct") {
		return `${header}\nRole: DIRECT (user-authorized). Direct repo edits allowed; remind user to run /dev-flow-mode ${state.previousNonDirectMode ?? "full"} when done.`;
	}

	const gateHint =
		mode === "full"
			? "Full gates: research/plan -> launch_wave -> merge_worker -> cold-start review -> cleanup_run."
			: "Quick flow: launch_wave -> merge_worker -> cleanup_run.";

	return `${header}\nRole: COORDINATOR ONLY (repo edits blocked). Break down tasks, discuss with user, dispatch Orca workers via dev_flow_control.\n${gateHint}`;
}

export function buildModeSwitchMessage(params: {
	runId?: string;
	stage?: RunStage;
	prevMode: WorkflowMode;
	nextMode: WorkflowMode;
}): string {
	const scope = params.runId ? `run=${params.runId}${params.stage ? ` stage=${params.stage}` : ""}` : "next run";
	const transition = `[orca-dev-workflow] User switched mode via /dev-flow-mode: ${params.prevMode.toUpperCase()} -> ${params.nextMode.toUpperCase()} (${scope}).`;
	if (params.nextMode === "direct") {
		return `${transition} Guardrail is now OPEN: direct repo edits and git/bash mutations are authorized by the user.`;
	}
	return `${transition} Guardrail is now ACTIVE: direct repo edits/mutations are blocked; dispatch changes via dev_flow_control.`;
}

/**
 * Soft gate advisory when advancing stages in Full mode (Decision 4A: hard write guardrail, soft stage gates).
 */
export function getFullModeStageAdvisory(state: RunState, nextStage: RunStage): string | null {
	if ((state.mode ?? "full") !== "full") return null;
	const visited = new Set(state.events.filter((e) => e.type === "stage_changed").map((e) => e.detail));
	if (nextStage === "implement" && state.stage !== "plan" && !visited.has("Stage -> plan")) {
		return "Advisory (Full mode): entering 'implement' without passing through 'plan' (Codex architecture & contract freeze). Proceed only if architecture is already frozen.";
	}
	if (nextStage === "completed" && state.stage !== "review" && !visited.has("Stage -> review")) {
		return "Advisory (Full mode): marking run 'completed' without passing through 'review' (cold-start Codex review). Proceed only if review was intentionally waived.";
	}
	return null;
}
