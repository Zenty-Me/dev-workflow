import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const EXT_DIR = fileURLToPath(new URL("../extensions/orca-dev-workflow", import.meta.url));

function resolveHostModules() {
	const tsconfigPath = path.join(os.homedir(), ".pi", "agent", "extensions", "tsconfig.json");
	if (fs.existsSync(tsconfigPath)) {
		const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, "utf8"));
		const pathsMap = tsconfig.compilerOptions?.paths ?? {};
		const codingEntry = Object.entries(pathsMap).find(([, v]) => v[0].endsWith("/dist/index.d.ts") && (v[0].match(/\/node_modules\//g) || []).length === 1);
		const tuiEntry = Object.entries(pathsMap).find(([k, v]) => codingEntry && k !== codingEntry[0] && v[0].endsWith("/dist/index.d.ts"));
		const tbEntry = Object.entries(pathsMap).find(([k]) => k.includes("typebox"));
		if (codingEntry && tuiEntry && tbEntry) {
			return {
				piRoot: path.dirname(path.dirname(codingEntry[1][0])),
				alias: {
					[codingEntry[0]]: codingEntry[1][0].replace(/\.d\.ts$/, ".js"),
					[tuiEntry[0]]: tuiEntry[1][0].replace(/\.d\.ts$/, ".js"),
					[tbEntry[0]]: tbEntry[1][0].replace(/\.d\.mts$/, ".mjs").replace(/\.d\.ts$/, ".js"),
				},
				tuiJs: tuiEntry[1][0].replace(/\.d\.ts$/, ".js"),
			};
		}
	}
	const npmRoot = execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["root", "-g"], { encoding: "utf8" }).trim();
	const piRoot = path.join(npmRoot, "@earendil-works", "pi-coding-agent");
	const req = createRequire(path.join(piRoot, "package.json"));
	const tuiJs = req.resolve("@earendil-works/pi-tui");
	return {
		piRoot,
		tuiJs,
		alias: {
			"@earendil-works/pi-coding-agent": req.resolve("@earendil-works/pi-coding-agent"),
			"@earendil-works/pi-tui": tuiJs,
			typebox: req.resolve("typebox"),
		},
	};
}

const { piRoot: PI_ROOT, tuiJs: TUI_JS, alias } = resolveHostModules();
const require = createRequire(path.join(PI_ROOT, "package.json"));
const { createJiti } = require("jiti");
const piTui = require(TUI_JS);
const { visibleWidth } = piTui;

const jiti = createJiti(import.meta.url, {
	interopDefault: true,
	alias,
});

const uiMod = await jiti.import(path.join(EXT_DIR, "ui.ts"));
const extMod = await jiti.import(path.join(EXT_DIR, "index.ts"));
const coreMod = await jiti.import(path.join(EXT_DIR, "core.ts"));

const fakeTheme = {
	fg: (_color, text) => `\x1b[36m${text}\x1b[0m`,
	bold: (text) => `\x1b[1m${text}\x1b[0m`,
};

const sampleState = {
	version: 1,
	runId: "run_ui_bench_0123456789",
	mode: "full",
	previousNonDirectMode: "full",
	objective: "测试窄分屏 80-120 列终端内嵌面板与多 Worker 遥测展示",
	repoPath: "C:/tmp/repo",
	repoId: "repo_ui",
	baseBranch: "main",
	baseSha: "d935371f65bd0e1ec42908b04ecb3120c45930ec",
	contractRev: 2,
	globalMinContractRev: 1,
	workerMinRev: { beta: 2 },
	stage: "implement",
	tmpDir: "C:/tmp/orca-ui-test",
	startedAt: Date.now() - 45_000,
	updatedAt: Date.now(),
	workers: {
		"alpha-r1-a1": {
			id: "alpha-r1-a1",
			name: "alpha",
			taskId: "task_alpha",
			dispatchId: "ctx_alpha",
			worktreePath: "C:/tmp/wt/alpha",
			branch: "feat/alpha-extremely-long-branch-name-for-narrow-screen-test",
			agentMode: "pi",
			contractRev: 1,
			status: "running",
			writeScope: ["src/alpha.js", "test/alpha.test.js"],
			attempt: 1,
			startedAt: Date.now() - 30_000,
			lastHeartbeat: { ts: Date.now() - 1000, pid: 1001, cwd: "C:/tmp/wt/alpha", phase: "tool_start", lastTool: "edit", toolCount: 5 },
			cancelSentinelPath: "C:/tmp/c1.json",
			ackPath: "C:/tmp/a1.json",
			heartbeatPath: "C:/tmp/h1.json",
		},
		"beta-r2-a2": {
			id: "beta-r2-a2",
			name: "beta",
			taskId: "task_beta2",
			dispatchId: "ctx_beta2",
			worktreePath: "C:/tmp/wt/beta",
			branch: "feat/beta-resumed",
			agentMode: "pi",
			contractRev: 2,
			status: "stalled",
			writeScope: ["src/beta.js", "test/beta.test.js"],
			attempt: 2,
			startedAt: Date.now() - 120_000,
			wipSha: "1b4ee503468ee35a9b9af2e845cb01ebfeea8d2f",
			cancelSentinelPath: "C:/tmp/c2.json",
			ackPath: "C:/tmp/a2.json",
			heartbeatPath: "C:/tmp/h2.json",
		},
		"gamma-r1-a1": {
			id: "gamma-r1-a1",
			name: "gamma",
			taskId: "task_gamma",
			dispatchId: "ctx_gamma",
			worktreePath: "C:/tmp/wt/gamma",
			branch: "feat/gamma",
			agentMode: "slim-pi",
			contractRev: 1,
			status: "merged",
			writeScope: ["src/gamma.js"],
			attempt: 1,
			startedAt: Date.now() - 90_000,
			endedAt: Date.now() - 20_000,
			cancelSentinelPath: "C:/tmp/c3.json",
			ackPath: "C:/tmp/a3.json",
			heartbeatPath: "C:/tmp/h3.json",
		},
		"delta-r1-a1": {
			id: "delta-r1-a1",
			name: "delta",
			taskId: "task_delta",
			dispatchId: "ctx_delta",
			worktreePath: "C:/tmp/wt/delta",
			branch: "feat/delta",
			agentMode: "pi",
			contractRev: 1,
			status: "interrupted",
			writeScope: ["src/delta.js"],
			attempt: 1,
			startedAt: Date.now() - 60_000,
			endedAt: Date.now() - 15_000,
			wipSha: "998877665544332211",
			cancelSentinelPath: "C:/tmp/c4.json",
			ackPath: "C:/tmp/a4.json",
			heartbeatPath: "C:/tmp/h4.json",
		},
	},
	spans: [
		{ id: "span_run", name: "run:test", kind: "run", startedAt: Date.now() - 45_000, status: "running" },
		{ id: "span_w1", parentId: "span_run", name: "worker:alpha-r1-a1", kind: "worker", workerId: "alpha-r1-a1", startedAt: Date.now() - 30_000, status: "running" },
		{ id: "span_int", parentId: "span_run", name: "interrupt:beta-r1-a1", kind: "interrupt", workerId: "beta-r1-a1", startedAt: Date.now() - 25_000, endedAt: Date.now() - 22_500, status: "ok", detail: "wip=1b4ee50" },
	],
	events: [
		{ ts: Date.now() - 45_000, level: "info", type: "run_created", message: "Created run run_ui_bench_0123456789" },
		{ ts: Date.now() - 25_000, level: "warn", type: "worker_interrupted", workerId: "beta-r1-a1", contractRev: 2, message: "Interrupted beta-r1-a1 cleanly with wip_sha=1b4ee50" },
		{ ts: Date.now() - 20_000, level: "info", type: "worker_merged", workerId: "gamma-r1-a1", contractRev: 1, message: "Squash-merged gamma-r1-a1 into main" },
	],
};

const config = {
	widgetPlacement: "aboveEditor",
	enableDefaultShortcut: false,
	wipPolicy: "wip_commit",
	confirmInterrupt: true,
	defaultAgentMode: "pi",
	orcaPollIntervalMs: 6000,
	heartbeatPollIntervalMs: 1000,
	stallThresholdMs: 90000,
};

// 1. Narrow screen 80 / 100 / 120 col check for Widget (all 3 modes + spinner animation) + Panel across all 3 tabs
for (const mode of ["full", "quick", "direct"]) {
	sampleState.mode = mode;
	for (const width of [80, 100, 120]) {
		const f0 = uiMod.renderWidgetLines(sampleState, config, width, { lastOrcaPollMs: 855, spinnerFrame: 0 });
		const f1 = uiMod.renderWidgetLines(sampleState, config, width, { lastOrcaPollMs: 855, spinnerFrame: 1 });
		assert.ok(f0.length >= 2 && f0.length <= 5, `widget lines=${f0.length}`);
		assert.ok(f0[0].includes(`[${mode.toUpperCase()}]`), `Header must include [${mode.toUpperCase()}]: ${f0[0]}`);
		assert.notEqual(f0[0], f1[0], "Spinner frame increment must advance animation glyph while workers are running");
		for (const line of f0) {
			const vw = visibleWidth(line);
			assert.ok(vw <= width, `Widget overflow at mode=${mode} width=${width}: got ${vw} for "${line}"`);
		}
	}
}
sampleState.mode = "full";
for (const width of [80, 100, 120]) {
	// Verify widget caching avoids re-render work on unchanged version+width
	const comp = uiMod.createWidgetComponent(() => sampleState, () => config, () => ({ lastOrcaPollMs: 855, spinnerFrame: 2 }), fakeTheme);
	const r1 = comp.render(width);
	const r2 = comp.render(width);
	assert.strictEqual(r1, r2, "Widget render must return cached array when width and version unchanged");
	for (const line of r1) {
		assert.ok(visibleWidth(line) <= width, `Styled widget overflow at width=${width}`);
	}

	// Interactive overlay panel across all 3 tabs
	let lastAction = null;
	let renderReqs = 0;
	const panel = new uiMod.WorkflowPanelComponent(
		() => sampleState,
		() => config,
		() => ({ lastOrcaPollMs: 855, spinnerFrame: 2 }),
		fakeTheme,
		(a) => { lastAction = a; },
		() => { renderReqs += 1; },
	);

	for (const tabKey of ["1", "2", "3"]) {
		panel.handleInput(tabKey);
		const lines = panel.render(width);
		assert.ok(lines.length > 6, `Panel tab ${tabKey} produced too few lines`);
		for (const line of lines) {
			const vw = visibleWidth(line);
			assert.ok(vw <= width, `Panel tab ${tabKey} overflow at width=${width}: got ${vw}`);
		}
	}
	panel.handleInput("q");
	assert.deepEqual(lastAction, { type: "close" });
	assert.ok(renderReqs >= 3);
}
console.log("PASS: UI widget (Full/Quick/Direct + Braille spinner) + 3-tab overlay verified at 80/100/120 cols with 0 overflow & render caching");

// 2. Coordinator extension boot check: never calls setFooter, 0 timers & 0 widget lines when idle
{
	const handlers = new Map();
	const commands = new Map();
	const tools = new Map();
	const uiCalls = { setFooter: 0, setWidget: [], notifications: [] };
	const sentMessages = [];

	const fakePi = {
		on(event, fn) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
		},
		registerCommand(name, def) { commands.set(name, def); },
		registerTool(def) { tools.set(def.name, def); },
		registerShortcut() {},
		sendMessage(msg, opts) { sentMessages.push({ msg, opts }); },
		exec: async () => ({ stdout: "", stderr: "", code: 0, killed: false }),
	};

	const origRole = process.env.ORCA_DEV_FLOW_ROLE;
	process.env.ORCA_DEV_FLOW_ROLE = "coordinator";
	try {
		extMod.default(fakePi);
		const fakeCtx = {
			hasUI: true,
			cwd: process.cwd(),
			ui: {
				setFooter() { uiCalls.setFooter += 1; },
				setWidget(key, val, opts) { uiCalls.setWidget.push({ key, val, opts }); },
				notify(text, level) { uiCalls.notifications.push({ text, level }); },
				custom: async () => ({ type: "close" }),
				confirm: async () => true,
				input: async () => "",
			},
			shutdown() {},
		};
		for (const fn of handlers.get("session_start") ?? []) {
			await fn({}, fakeCtx);
		}
		assert.equal(uiCalls.setFooter, 0, "Extension MUST NOT touch ctx.ui.setFooter (compact-status.ts coexistence)");
		assert.ok(uiCalls.setWidget.every((c) => c.val === undefined), "Idle state must mount 0 widget lines");
		assert.ok(tools.has("dev_flow_control"), "Coordinator must register dev_flow_control tool");
		assert.ok(commands.has("dev-flow-panel"), "Coordinator must register /dev-flow-panel command");
		assert.ok(commands.has("dev-flow-mode"), "Coordinator must register /dev-flow-mode command");
		assert.ok((handlers.get("before_agent_start") ?? []).length >= 1, "Coordinator must register before_agent_start hook");
		assert.ok((handlers.get("agent_settled") ?? []).length >= 1, "Coordinator must register agent_settled hook");

		// Idle before_agent_start must NOT inject orca_workflow section
		const idleEv = { systemPromptOptions: { sections: { orca_workflow: "stale" } } };
		for (const fn of handlers.get("before_agent_start") ?? []) {
			await fn(idleEv, fakeCtx);
		}
		assert.equal("orca_workflow" in idleEv.systemPromptOptions.sections, false, "Idle coordinator must clear stale orca_workflow section");

		// /dev-flow-mode injects a non-triggering custom message into conversation history on change (deduped on repeat)
		const modeCmd = commands.get("dev-flow-mode");
		await modeCmd.handler("direct", fakeCtx);
		assert.equal(sentMessages.length, 1, "/dev-flow-mode switch must send a custom message to the LLM timeline");
		assert.equal(sentMessages[0].msg.customType, "orca-dev-workflow-mode");
		assert.equal(sentMessages[0].msg.display, false);
		assert.equal(sentMessages[0].opts.triggerTurn, false);
		assert.match(sentMessages[0].msg.content, /DIRECT/);
		await modeCmd.handler("direct", fakeCtx);
		assert.equal(sentMessages.length, 1, "Repeated /dev-flow-mode with same target must not duplicate messages");
		await modeCmd.handler("full", fakeCtx);
		assert.equal(sentMessages.length, 2, "Switching back to full must send updated mode message");
		assert.match(sentMessages[1].msg.content, /DIRECT -> FULL/);

		for (const fn of handlers.get("session_shutdown") ?? []) {
			await fn({}, fakeCtx);
		}
	} finally {
		if (origRole === undefined) delete process.env.ORCA_DEV_FLOW_ROLE;
		else process.env.ORCA_DEV_FLOW_ROLE = origRole;
	}
}
console.log("PASS: Coordinator mode verified (setFooter=0, idle setWidget=undefined, tool/commands registered)");

// 3. Worker role isolation + cooperative tool_call sentinel check
{
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "orca-ext-worker-test-"));
	const wtDir = path.join(tmpRoot, "wt-worker");
	fs.mkdirSync(wtDir, { recursive: true });
	const cancelPath = path.join(tmpRoot, "cancel.json");
	const ackPath = path.join(tmpRoot, "ack.json");
	const hbPath = path.join(tmpRoot, "hb.json");

	const fakeTerm = `term_unit_test_${Date.now()}`;
	coreMod.upsertRegistryEntry({
		runId: "run_unit_worker",
		workerId: "w-unit-1",
		dispatchId: "ctx_unit_1",
		contractRev: 1,
		terminalHandle: fakeTerm,
		worktreePath: wtDir,
		cancelSentinelPath: cancelPath,
		ackPath,
		heartbeatPath: hbPath,
		coordinatorTerminalHandle: "term_other_coord",
		coordinatorPid: 9999999,
		registeredAt: Date.now(),
	});

	const prevTerm = process.env.ORCA_TERMINAL_HANDLE;
	const prevRole = process.env.ORCA_DEV_FLOW_ROLE;
	process.env.ORCA_TERMINAL_HANDLE = fakeTerm;
	delete process.env.ORCA_DEV_FLOW_ROLE;

	try {
		const handlers = new Map();
		const commands = new Map();
		const tools = new Map();
		let uiTouched = 0;
		let shutdownCalled = false;

		const fakePi = {
			on(event, fn) {
				if (!handlers.has(event)) handlers.set(event, []);
				handlers.get(event).push(fn);
			},
			registerCommand(name, def) { commands.set(name, def); },
			registerTool(def) { tools.set(def.name, def); },
			registerShortcut() {},
		};

		extMod.default(fakePi);
		assert.equal(tools.size, 0, "Worker role must NOT register coordinator tools");
		assert.equal(commands.size, 0, "Worker role must NOT register coordinator commands");

		const fakeCtx = {
			hasUI: true,
			cwd: wtDir,
			ui: {
				setFooter() { uiTouched += 1; },
				setWidget() { uiTouched += 1; },
				custom() { uiTouched += 1; },
			},
			shutdown() { shutdownCalled = true; },
		};

		for (const fn of handlers.get("session_start") ?? []) {
			await fn({}, fakeCtx);
		}
		assert.equal(uiTouched, 0, "Worker role must be completely UI-silent");
		assert.ok(fs.existsSync(hbPath), "Worker must write heartbeat file on session_start");

		// Without sentinel -> tool_call passes through
		const tcHandler = (handlers.get("tool_call") ?? [])[0];
		const allowRes = await tcHandler({ toolName: "bash", toolCallId: "tc_1" }, fakeCtx);
		assert.equal(allowRes, undefined);

		// Write cancel sentinel -> tool_call blocks & terminates cooperatively
		fs.writeFileSync(cancelPath, JSON.stringify({ runId: "run_unit_worker", workerId: "w-unit-1", dispatchId: "ctx_unit_1", contractRev: 2, reason: "unit_interrupt", requestedAt: Date.now() }));
		const blockRes = await tcHandler({ toolName: "edit", toolCallId: "tc_2" }, fakeCtx);
		assert.equal(blockRes.block, true);
		assert.equal(blockRes.terminate, true);
		assert.ok(fs.existsSync(ackPath), "Worker must write cancel ack JSON");
		await new Promise((r) => setTimeout(r, 80));
		assert.equal(shutdownCalled, true, "Worker must call ctx.shutdown() after cooperative block");
	} finally {
		if (prevTerm === undefined) delete process.env.ORCA_TERMINAL_HANDLE;
		else process.env.ORCA_TERMINAL_HANDLE = prevTerm;
		if (prevRole === undefined) delete process.env.ORCA_DEV_FLOW_ROLE;
		else process.env.ORCA_DEV_FLOW_ROLE = prevRole;
		coreMod.removeRegistryEntries((e) => e.runId === "run_unit_worker");
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}
}
console.log("PASS: Worker role isolation & cooperative tool_call sentinel verified");
