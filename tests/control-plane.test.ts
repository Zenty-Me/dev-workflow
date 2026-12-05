import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
	assertMergeAllowed,
	buildCoordinatorSystemSection,
	buildModeSwitchMessage,
	buildResumeHandoffPacket,
	bumpContractRev,
	checkWriteScope,
	detectRole,
	detectWaveScopeConflicts,
	evaluateCoordinatorGuardrail,
	evaluateWorkerHealth,
	getFullModeStageAdvisory,
	isBashRepoMutation,
	loadRegistry,
	normalizeFsPath,
	planPartialInterrupt,
	removeRegistryEntries,
	upsertRegistryEntry,
} from "../extensions/orca-dev-workflow/core.ts";
import { launchWave, setRunMode } from "../extensions/orca-dev-workflow/runtime.ts";
import type { RunState, WorkerRecord } from "../extensions/orca-dev-workflow/types.ts";

function makeWorker(overrides: Partial<WorkerRecord> & { id: string; name: string }): WorkerRecord {
	return {
		taskId: `task_${overrides.id}`,
		dispatchId: `ctx_${overrides.id}`,
		worktreePath: `C:/tmp/wt/${overrides.name}`,
		branch: overrides.name,
		agentMode: "pi",
		contractRev: 1,
		status: "running",
		writeScope: ["src/"],
		attempt: 1,
		startedAt: 1_000,
		cancelSentinelPath: `/tmp/${overrides.id}/cancel.json`,
		ackPath: `/tmp/${overrides.id}/ack.json`,
		heartbeatPath: `/tmp/${overrides.id}/hb.json`,
		...overrides,
	};
}

function makeRunState(workers: WorkerRecord[]): RunState {
	const map: Record<string, WorkerRecord> = {};
	for (const w of workers) map[w.id] = w;
	return {
		version: 1,
		runId: "run_test_001",
		mode: "full",
		previousNonDirectMode: "full",
		objective: "Unit test control plane",
		repoPath: "C:/tmp/repo",
		repoId: "repo_1",
		baseBranch: "main",
		baseSha: "abc1234",
		contractRev: 1,
		globalMinContractRev: 1,
		workerMinRev: {},
		stage: "implement",
		tmpDir: "C:/tmp/run_test_001",
		startedAt: 1_000,
		updatedAt: 1_000,
		workers: map,
		spans: [],
		events: [],
	};
}

test("monotonic contract_rev fence: worker-scoped bump rejects stale attempt while allowing unaffected sibling", () => {
	const wA = makeWorker({ id: "alpha-r1-a1", name: "alpha", status: "succeeded", writeScope: ["src/alpha.js"], contractRev: 1 });
	const wB1 = makeWorker({ id: "beta-r1-a1", name: "beta", status: "succeeded", writeScope: ["src/beta.js"], contractRev: 1 });
	const state = makeRunState([wA, wB1]);

	const newRev = bumpContractRev(state, "partial requirement change for beta", {
		scope: "worker",
		workerName: "beta",
		workerId: "beta-r1-a1",
	});
	assert.equal(newRev, 2);
	assert.equal(state.contractRev, 2);
	assert.equal(state.globalMinContractRev, 1);
	assert.equal(state.workerMinRev.beta, 2);

	// Unaffected sibling alpha (rev 1) MUST still be allowed to merge
	const alphaGuard = assertMergeAllowed(state, "alpha-r1-a1", ["src/alpha.js"]);
	assert.equal(alphaGuard.ok, true);

	// Stale late arrival beta-r1-a1 (rev 1) MUST be hard-rejected
	const staleGuard = assertMergeAllowed(state, "beta-r1-a1", ["src/beta.js"]);
	assert.equal(staleGuard.ok, false);
	assert.equal(staleGuard.code, "STALE_CONTRACT_REV");

	// Resumed beta-r2-a2 (rev 2) MUST pass
	const wB2 = makeWorker({ id: "beta-r2-a2", name: "beta", status: "succeeded", writeScope: ["src/beta.js"], contractRev: 2, attempt: 2 });
	state.workers[wB2.id] = wB2;
	const freshGuard = assertMergeAllowed(state, "beta-r2-a2", ["src/beta.js"]);
	assert.equal(freshGuard.ok, true);
});

test("monotonic contract_rev fence: global bump rejects all older workers", () => {
	const wA = makeWorker({ id: "alpha-r1-a1", name: "alpha", status: "succeeded", writeScope: ["src/alpha.js"], contractRev: 1 });
	const state = makeRunState([wA]);

	bumpContractRev(state, "breaking interface contract change", { scope: "global" });
	const guard = assertMergeAllowed(state, "alpha-r1-a1", ["src/alpha.js"]);
	assert.equal(guard.ok, false);
	assert.equal(guard.code, "STALE_CONTRACT_REV");
});

test("write-set boundary check: enforces whitelist, blocks traversal and out-of-scope files", () => {
	const ok = checkWriteScope(["src/calc.js", "test/calc.test.js"], ["src/calc.js", "test/*.test.js"]);
	assert.equal(ok.ok, true);
	assert.deepEqual(ok.outOfScopeFiles, []);

	const bad = checkWriteScope(["src/calc.js", "package.json", "../secret.txt"], ["src/", "test/**"]);
	assert.equal(bad.ok, false);
	assert.deepEqual(bad.outOfScopeFiles, ["package.json", "../secret.txt"]);

	const emptyScope = checkWriteScope(["src/calc.js"], []);
	assert.equal(emptyScope.ok, false);
});

test("assertMergeAllowed rejects cross-worker active scope overlap", () => {
	const wA = makeWorker({ id: "alpha-r1-a1", name: "alpha", status: "succeeded", writeScope: ["src/**"] });
	const wB = makeWorker({ id: "beta-r1-a1", name: "beta", status: "running", writeScope: ["src/shared.js"] });
	const state = makeRunState([wA, wB]);

	const res = assertMergeAllowed(state, "alpha-r1-a1", ["src/shared.js"]);
	assert.equal(res.ok, false);
	assert.equal(res.code, "SCOPE_OVERLAP");
	assert.deepEqual(res.overlappingFiles, ["src/shared.js"]);
});

test("one_for_one partial interrupt planner isolates target worker without touching siblings", () => {
	const wA = makeWorker({ id: "alpha-r1-a1", name: "alpha", status: "running" });
	const wB = makeWorker({ id: "beta-r1-a1", name: "beta", status: "running" });
	const wC = makeWorker({ id: "gamma-r1-a1", name: "gamma", status: "succeeded" });
	const state = makeRunState([wA, wB, wC]);

	const plan = planPartialInterrupt(state, ["beta-r1-a1"]);
	assert.deepEqual(plan.affected.map((w) => w.id), ["beta-r1-a1"]);
	assert.deepEqual(plan.unaffected.map((w) => w.id), ["alpha-r1-a1"]);
	assert.deepEqual(plan.missing, []);
});

test("structured WIP handoff packet includes wip_sha, diffStat, tail, rev delta, and keep/revert guidance", () => {
	const packet = buildResumeHandoffPacket({
		workerName: "beta",
		previousRev: 1,
		newRev: 2,
		wipSha: "1b4ee503468ee35a9b9af2e845cb01ebfeea8d2f",
		baseSha: "d935371f65bd0e1ec42908b04ecb3120c45930ec",
		diffStat: " src/calc.js | 4 ++++\n 1 file changed, 4 insertions(+)",
		tailOutput: "edited src/calc.js",
		previousRequirement: "Add subtract(a, b)",
		newRequirement: "Keep subtract(a, b) and add multiply(a, b)",
		keepGuidance: "Keep subtract(a, b)",
		revertGuidance: "Delete failing test/wip-fail.test.js",
		writeScope: ["src/calc.js", "test/calc.test.js"],
		resumeMode: "inplace",
	});

	assert.match(packet, /contract_rev: 2 \(previous: 1\)/);
	assert.match(packet, /wip_sha: 1b4ee503468ee35a9b9af2e845cb01ebfeea8d2f/);
	assert.match(packet, /src\/calc\.js \| 4 \+\+\+\+/);
	assert.match(packet, /KEEP \(do NOT rewrite from scratch\):/);
	assert.match(packet, /REVERT \/ REMOVE/);
	assert.match(packet, /allowed_write_scope: src\/calc\.js, test\/calc\.test\.js/);
});

test("dual-role isolation: never misclassifies coordinator, matches worker by terminalHandle or normalized worktreePath", () => {
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "orca-role-test-"));
	try {
		const wtDir = path.join(tmpRoot, "MyWorktree");
		fs.mkdirSync(wtDir, { recursive: true });

		upsertRegistryEntry(
			{
				runId: "run_1",
				workerId: "beta-r1-a1",
				dispatchId: "ctx_beta",
				contractRev: 1,
				terminalHandle: "term_child_1",
				worktreePath: wtDir,
				cancelSentinelPath: path.join(tmpRoot, "cancel.json"),
				ackPath: path.join(tmpRoot, "ack.json"),
				heartbeatPath: path.join(tmpRoot, "hb.json"),
				coordinatorTerminalHandle: "term_coord_1",
				coordinatorPid: 99999,
				registeredAt: Date.now(),
			},
			tmpRoot,
		);

		const reg = loadRegistry(tmpRoot);

		// Coordinator process (same PID or same coordinator terminalHandle) MUST remain coordinator even if cwd overlaps
		const asCoordPid = detectRole({ ORCA_TERMINAL_HANDLE: "term_child_1" }, wtDir, reg, 99999);
		assert.equal(asCoordPid.role, "coordinator");

		const asCoordTerm = detectRole({ ORCA_TERMINAL_HANDLE: "term_coord_1" }, wtDir, reg, 12345);
		assert.equal(asCoordTerm.role, "coordinator");

		// Child worker matched by terminalHandle
		const byTerm = detectRole({ ORCA_TERMINAL_HANDLE: "term_child_1" }, "C:/other/dir", reg, 12345);
		assert.equal(byTerm.role, "worker");
		assert.equal(byTerm.matchedBy, "terminalHandle");
		assert.equal(byTerm.entry?.workerId, "beta-r1-a1");

		// Child worker matched by path normalization (sub-dir + mixed slashes)
		const subDir = path.join(wtDir, "src");
		const byPath = detectRole({}, subDir.replace(/\\/g, "/"), reg, 12345);
		assert.equal(byPath.role, "worker");
		assert.equal(byPath.matchedBy, "worktreePath");
		assert.equal(normalizeFsPath(wtDir), reg.entries[0].worktreePath);

		removeRegistryEntries((e) => e.runId === "run_1", tmpRoot);
		assert.equal(loadRegistry(tmpRoot).entries.length, 0);
	} finally {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("telemetry stall detection uses local heartbeat first and recovers immediately on fresh heartbeat", () => {
	const w = makeWorker({ id: "alpha-r1-a1", name: "alpha", status: "running", startedAt: 10_000 });
	// 95s silence -> stalled
	const stalled = evaluateWorkerHealth(w, null, 105_000, 90_000);
	assert.equal(stalled.status, "stalled");
	assert.equal(stalled.silentMs, 95_000);

	// Fresh heartbeat at 104_000 -> healthy running
	w.status = "stalled";
	const recovered = evaluateWorkerHealth(
		w,
		{ ts: 104_000, pid: 100, cwd: w.worktreePath, phase: "tool_start", lastTool: "bash", toolCount: 3 },
		105_000,
		90_000,
	);
	assert.equal(recovered.status, "running");
	assert.equal(recovered.source, "heartbeat");
	assert.equal(recovered.silentMs, 1_000);
});

test("coordinator guardrail blocks repo edits/writes & bash mutations in Full/Quick, allows temp & Direct", () => {
	const state = makeRunState([]);
	state.repoPath = "D:/code/screendict";
	state.stage = "plan";

	// Full mode blocks repo edit/write
	const blockEdit = evaluateCoordinatorGuardrail({
		state,
		toolName: "edit",
		input: { path: "D:/code/screendict/src/App.cs" },
		cwd: "D:/code/screendict",
	});
	assert.equal(blockEdit.blocked, true);
	assert.equal(blockEdit.category, "edit_write_repo");

	// Full mode allows temp-dir write (design/review packets)
	const allowTmpWrite = evaluateCoordinatorGuardrail({
		state,
		toolName: "write",
		input: { path: path.join(os.tmpdir(), "orca-dev-workflow", "runs", "r1", "design-packet.md").replace(/\\/g, "/") },
		cwd: "D:/code/screendict",
	});
	assert.equal(allowTmpWrite.blocked, false);

	// Full mode blocks repo-mutating bash (python io.open, sed -i, git checkout --, redirection)
	const mutations = [
		`python -c "import io; open('src/App.cs', 'w').write('x')"`,
		`git checkout -- src/App.cs`,
		`sed -i 's/a/b/' src/App.cs`,
		`echo x > src/App.cs`,
		`node -e "require('fs').writeFileSync('src/App.cs','x')"`,
		`pwsh -Command "Set-Content src/App.cs 'x'"`,
	];
	for (const cmd of mutations) {
		assert.equal(isBashRepoMutation(cmd, state.repoPath), true, `Expected mutation block: ${cmd}`);
		const dec = evaluateCoordinatorGuardrail({ state, toolName: "bash", input: { command: cmd }, cwd: state.repoPath });
		assert.equal(dec.blocked, true);
	}

	// Full mode allows benign read/test/temp-write bash commands
	const benign = [
		`rg -n "Fallback" src/ 2>&1`,
		`git status --porcelain`,
		`python -c "print(open('src/App.cs').read())"`,
		`cat << 'EOF' > /tmp/review-packet.md\nhello\nEOF`,
		`cd "$TEMP/sd-out" && ./Bench.exe > out.txt`,
		`powershell -NoProfile -ExecutionPolicy Bypass -File build.ps1`,
	];
	for (const cmd of benign) {
		assert.equal(isBashRepoMutation(cmd, state.repoPath), false, `Expected benign pass: ${cmd}`);
	}

	// Quick mode still blocks repo edits
	state.mode = "quick";
	assert.equal(
		evaluateCoordinatorGuardrail({
			state,
			toolName: "edit",
			input: { path: "src/App.cs" },
			cwd: state.repoPath,
		}).blocked,
		true,
	);

	// Direct mode allows repo edits & bash mutations
	state.mode = "direct";
	assert.equal(
		evaluateCoordinatorGuardrail({
			state,
			toolName: "edit",
			input: { path: "src/App.cs" },
			cwd: state.repoPath,
		}).blocked,
		false,
	);
	assert.equal(
		evaluateCoordinatorGuardrail({
			state,
			toolName: "bash",
			input: { command: "echo x > src/App.cs" },
			cwd: state.repoPath,
		}).blocked,
		false,
	);
});

test("buildCoordinatorSystemSection stays byte-identical across turns until milestone changes (cache-friendly)", () => {
	const state = makeRunState([makeWorker({ id: "w1", name: "alpha", status: "running" })]);
	const s1 = buildCoordinatorSystemSection(state);
	// Volatile timestamp / heartbeat changes must NOT alter the section string
	state.updatedAt += 99_999;
	state.workers.w1.lastHeartbeat = { ts: Date.now(), pid: 1, cwd: "C:/tmp", phase: "tool_start", lastTool: "bash", toolCount: 9 };
	const s2 = buildCoordinatorSystemSection(state);
	assert.equal(s1, s2, "Volatile fields must not churn systemPrompt section");
	assert.ok(s1.length < 400, `Section should stay compact, got ${s1.length} chars`);

	// Milestone change (mode switch) MUST update the section
	state.mode = "direct";
	const s3 = buildCoordinatorSystemSection(state);
	assert.notEqual(s1, s3);
	assert.ok(s3.includes("DIRECT"));
});

test("launchWave rejects overlapping writeScopes up front and launches disjoint specs in parallel", async () => {
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "orca-wave-test-"));
	try {
		const state = makeRunState([]);
		state.tmpDir = tmpRoot;

		const conflicts = detectWaveScopeConflicts([
			{ name: "a", writeScope: ["src/core/**"] },
			{ name: "b", writeScope: ["src/core/parser.ts"] },
		]);
		assert.equal(conflicts.length, 1);

		const badRes = await launchWave(
			state,
			[
				{ name: "a", specContent: "s1", writeScope: ["src/a.ts"] },
				{ name: "b", specContent: "s2", writeScope: ["src/a.ts"] },
			],
			{ baseTmpDir: tmpRoot },
		);
		assert.equal(badRes.launched.length, 0);
		assert.ok((badRes.conflicts?.length ?? 0) > 0);

		let inFlight = 0;
		let maxInFlight = 0;
		const okRes = await launchWave(
			state,
			[
				{ name: "w1", specContent: "s1", writeScope: ["src/a.ts"] },
				{ name: "w2", specContent: "s2", writeScope: ["src/b.ts"] },
				{ name: "w3", specContent: "s3", writeScope: ["src/c.ts"] },
			],
			{
				baseTmpDir: tmpRoot,
				maxConcurrency: 3,
				launcher: async (_st, spec) => {
					inFlight += 1;
					maxInFlight = Math.max(maxInFlight, inFlight);
					await new Promise((r) => setTimeout(r, 40));
					inFlight -= 1;
					return makeWorker({ id: `${spec.name}-r1-a1`, name: spec.name, writeScope: spec.writeScope });
				},
			},
		);
		assert.equal(okRes.launched.length, 3);
		assert.equal(okRes.failed.length, 0);
		assert.ok(maxInFlight >= 2, `Expected concurrent execution, got maxInFlight=${maxInFlight}`);

		// Mode switch persistence + return value + Full-mode soft stage advisory
		assert.equal(setRunMode(state, "quick", "unit test", tmpRoot), true);
		assert.equal(setRunMode(state, "quick", "duplicate", tmpRoot), false);
		assert.equal(state.mode, "quick");
		assert.equal(getFullModeStageAdvisory(state, "implement"), null);
		assert.equal(setRunMode(state, "full", "back to full", tmpRoot), true);
		assert.ok(getFullModeStageAdvisory(state, "implement")?.includes("Advisory (Full mode)"));

		const directMsg = buildModeSwitchMessage({ runId: state.runId, stage: "plan", prevMode: "full", nextMode: "direct" });
		assert.match(directMsg, /FULL -> DIRECT/);
		assert.match(directMsg, /Guardrail is now OPEN/);
		const fullMsg = buildModeSwitchMessage({ runId: state.runId, stage: "plan", prevMode: "direct", nextMode: "full" });
		assert.match(fullMsg, /DIRECT -> FULL/);
		assert.match(fullMsg, /Guardrail is now ACTIVE/);
	} finally {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}
});
