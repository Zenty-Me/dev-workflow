// Generate SVG terminal previews from the real widget and panel renderers using Pi's built-in dark theme.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const EXT_DIR = path.join(ROOT_DIR, "extensions", "orca-dev-workflow");
const OUT_DIR = path.join(ROOT_DIR, "docs", "screenshots");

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
				tuiJs: tuiEntry[1][0].replace(/\.d\.ts$/, ".js"),
				alias: {
					[codingEntry[0]]: codingEntry[1][0].replace(/\.d\.ts$/, ".js"),
					[tuiEntry[0]]: tuiEntry[1][0].replace(/\.d\.ts$/, ".js"),
					[tbEntry[0]]: tbEntry[1][0].replace(/\.d\.mts$/, ".mjs").replace(/\.d\.ts$/, ".js"),
				},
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

const { piRoot, tuiJs, alias } = resolveHostModules();
const require = createRequire(path.join(piRoot, "package.json"));
const { createJiti } = require("jiti");
const { visibleWidth } = require(tuiJs);
const hostThemeDir = path.join(piRoot, "dist", "modes", "interactive", "theme");
const { loadThemeFromPath, getResolvedThemeColors } = await import(pathToFileURL(path.join(hostThemeDir, "theme.js")).href);

const jiti = createJiti(import.meta.url, { interopDefault: true, alias });
const { createWidgetComponent, WorkflowPanelComponent } = await jiti.import(path.join(EXT_DIR, "ui.ts"));

const theme = loadThemeFromPath(path.join(hostThemeDir, "dark.json"), "truecolor");
const colors = getResolvedThemeColors("dark");
const escapeXml = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function renderSvg(lines, width, ariaLabel, background = "#1e1f26") {
	const segmenter = new Intl.Segmenter("zh", { granularity: "grapheme" });
	const cw = 8.4;
	const ch = 22;
	const padX = 20;
	const padY = 18;
	const svgW = Math.ceil(width * cw + padX * 2);
	const svgH = Math.ceil(lines.length * ch + padY * 2);
	const out = [
		`<svg xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges" role="img" aria-label="${escapeXml(ariaLabel)}" width="${svgW}" height="${svgH}">`,
		`<rect width="100%" height="100%" rx="8" fill="${background}"/>`,
	];
	lines.forEach((line, y) => {
		const st = { fg: colors.text ?? "#e6e6eb", bg: undefined, bold: false };
		let x = 0;
		for (const part of line.replace(/\x1b_[\s\S]*?\x07/g, "").split(/(\x1b\[[\d;]*m)/)) {
			if (part.startsWith("\x1b[")) {
				const codes = part.slice(2, -1).split(";").map(Number);
				for (let i = 0; i < codes.length; i++) {
					const code = codes[i];
					if (code === 0) {
						st.fg = colors.text ?? "#e6e6eb";
						st.bg = undefined;
						st.bold = false;
					} else if (code === 1) st.bold = true;
					else if (code === 22) st.bold = false;
					else if (code === 39) st.fg = colors.text ?? "#e6e6eb";
					else if (code === 49) st.bg = undefined;
					else if ((code === 38 || code === 48) && codes[i + 1] === 2) {
						st[code === 38 ? "fg" : "bg"] = `rgb(${codes.slice(i + 2, i + 5).join(",")})`;
						i += 4;
					}
				}
				continue;
			}
			for (const { segment } of segmenter.segment(part)) {
				const cols = visibleWidth(segment);
				if (st.bg) {
					out.push(`<rect x="${padX + x * cw}" y="${padY + y * ch}" width="${cols * cw}" height="${ch}" fill="${st.bg}"/>`);
				}
				if (segment.trim()) {
					out.push(
						`<text x="${padX + x * cw}" y="${padY + y * ch + 16}" fill="${st.fg}" font-weight="${st.bold ? "700" : "400"}" font-family="Cascadia Mono, Consolas, Microsoft YaHei, monospace" font-size="14">${escapeXml(segment)}</text>`,
					);
				}
				x += cols;
			}
		}
	});
	out.push("</svg>");
	return out.join("");
}

const now = Date.now();
const sampleState = {
	version: 1,
	runId: "run_20261205_auth_refactor",
	mode: "full",
	previousNonDirectMode: "full",
	objective: "Refactor OAuth2 token refresh & session middleware with zero-downtime migration",
	repoPath: "D:/projects/api-gateway",
	repoId: "repo_gateway",
	baseBranch: "main",
	baseSha: "a91c4e28b51d0f2210ab7789",
	contractRev: 2,
	globalMinContractRev: 1,
	workerMinRev: { "token-store": 2 },
	stage: "implement",
	tmpDir: "/tmp/orca-dev-workflow/runs/run_20261205_auth_refactor",
	startedAt: now - 168_000,
	updatedAt: now - 2_000,
	workers: {
		"token-store-r2-a2": {
			id: "token-store-r2-a2",
			name: "token-store",
			taskId: "task_ts_2",
			dispatchId: "ctx_ts_2",
			worktreePath: "/tmp/wt/token-store",
			branch: "wt/token-store-r2",
			agentMode: "pi",
			contractRev: 2,
			status: "running",
			writeScope: ["src/auth/token-store.ts", "tests/token-store.test.ts"],
			attempt: 2,
			startedAt: now - 42_000,
			wipSha: "c83f10a91e",
			cancelSentinelPath: "/tmp/cancel_ts2.json",
			ackPath: "/tmp/ack_ts2.json",
			heartbeatPath: "/tmp/hb_ts2.json",
			lastHeartbeat: { ts: now - 1_500, lastTool: "edit", phase: "tool_start" },
		},
		"session-mw-r1-a1": {
			id: "session-mw-r1-a1",
			name: "session-mw",
			taskId: "task_mw_1",
			dispatchId: "ctx_mw_1",
			worktreePath: "/tmp/wt/session-mw",
			branch: "wt/session-mw-r1",
			agentMode: "pi",
			contractRev: 1,
			status: "running",
			writeScope: ["src/middleware/session.ts", "tests/session.test.ts"],
			attempt: 1,
			startedAt: now - 95_000,
			cancelSentinelPath: "/tmp/cancel_mw1.json",
			ackPath: "/tmp/ack_mw1.json",
			heartbeatPath: "/tmp/hb_mw1.json",
			lastHeartbeat: { ts: now - 3_000, lastTool: "bash", phase: "tool_end" },
		},
		"jwt-codec-r1-a1": {
			id: "jwt-codec-r1-a1",
			name: "jwt-codec",
			taskId: "task_jwt_1",
			dispatchId: "ctx_jwt_1",
			worktreePath: "/tmp/wt/jwt-codec",
			branch: "wt/jwt-codec-r1",
			agentMode: "slim-pi",
			contractRev: 1,
			status: "merged",
			writeScope: ["src/auth/jwt-codec.ts", "tests/jwt-codec.test.ts"],
			attempt: 1,
			startedAt: now - 150_000,
			endedAt: now - 64_000,
			cancelSentinelPath: "/tmp/cancel_jwt1.json",
			ackPath: "/tmp/ack_jwt1.json",
			heartbeatPath: "/tmp/hb_jwt1.json",
		},
		"token-store-r1-a1": {
			id: "token-store-r1-a1",
			name: "token-store",
			taskId: "task_ts_1",
			dispatchId: "ctx_ts_1",
			worktreePath: "/tmp/wt/token-store",
			branch: "wt/token-store-r1",
			agentMode: "pi",
			contractRev: 1,
			status: "interrupted",
			writeScope: ["src/auth/token-store.ts"],
			attempt: 1,
			startedAt: now - 145_000,
			endedAt: now - 52_000,
			wipSha: "c83f10a91e",
			cancelSentinelPath: "/tmp/cancel_ts1.json",
			ackPath: "/tmp/ack_ts1.json",
			heartbeatPath: "/tmp/hb_ts1.json",
		},
	},
	spans: [
		{ id: "sp_1", name: "stage:preflight", status: "ok", startedAt: now - 168_000, endedAt: now - 162_000 },
		{ id: "sp_2", name: "stage:plan (codex architect)", status: "ok", startedAt: now - 162_000, endedAt: now - 151_000 },
		{ id: "sp_3", name: "worker:jwt-codec-r1-a1", status: "ok", startedAt: now - 150_000, endedAt: now - 64_000 },
		{ id: "sp_4", name: "worker:token-store-r1-a1", status: "interrupted", startedAt: now - 145_000, endedAt: now - 52_000 },
		{ id: "sp_5", name: "worker:session-mw-r1-a1", status: "running", startedAt: now - 95_000 },
		{ id: "sp_6", name: "worker:token-store-r2-a2", status: "running", startedAt: now - 42_000 },
	],
	events: [
		{ ts: now - 168_000, type: "run_created", message: "Run created in FULL mode (base main@a91c4e2)" },
		{ ts: now - 150_000, type: "wave_launched", message: "Launched 3 disjoint workers (jwt-codec, token-store, session-mw)" },
		{ ts: now - 64_000, type: "worker_merged", message: "Merged jwt-codec-r1-a1 via git merge --squash (2 files verified)" },
		{ ts: now - 52_000, type: "worker_interrupted", message: "Interrupted token-store-r1-a1 (one_for_one), WIP checkpoint c83f10a, rev -> 2" },
		{ ts: now - 42_000, type: "worker_resumed", message: "Resumed token-store-r2-a2 inplace with structured handoff packet" },
	],
};

const sampleConfig = {
	widgetPlacement: "aboveEditor",
	defaultWipPolicy: "commit",
	confirmBeforeInterrupt: true,
	defaultAgentMode: "pi",
	shortcut: "ctrl+shift+o",
};

const sampleMeta = { lastOrcaPollMs: 48, lastOrcaPollAt: now - 2_000, spinnerFrame: 2 };

fs.mkdirSync(OUT_DIR, { recursive: true });

// 1. Compact live status widget
const widget = createWidgetComponent(
	() => sampleState,
	() => sampleConfig,
	() => sampleMeta,
	theme,
);
const widgetLines = widget.render(104);
fs.writeFileSync(path.join(OUT_DIR, "widget.svg"), renderSvg(widgetLines, 104, "Dev Workflow 顶部实时状态栏"), "utf8");

// 2-4. Interactive panel tabs: Workers / Trace-Spans / Event History
const panel = new WorkflowPanelComponent(
	() => sampleState,
	() => sampleConfig,
	() => sampleMeta,
	theme,
	() => {},
	() => {},
);

const panelShots = [
	{ key: "1", file: "panel-workers.svg", label: "Dev Workflow 交互式面板 · Workers 标签页" },
	{ key: "2", file: "panel-spans.svg", label: "Dev Workflow 交互式面板 · Trace/Spans 标签页" },
	{ key: "3", file: "panel-events.svg", label: "Dev Workflow 交互式面板 · Event History 标签页" },
];

for (const shot of panelShots) {
	panel.handleInput(shot.key);
	const lines = panel.render(112);
	fs.writeFileSync(path.join(OUT_DIR, shot.file), renderSvg(lines, 112, shot.label), "utf8");
}

console.log(`Generated 4 SVG previews in ${OUT_DIR}`);
