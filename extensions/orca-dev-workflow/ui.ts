import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatDuration } from "./core.ts";
import type { RunState, WorkflowConfig, WorkflowMode, WorkerRecord } from "./types.ts";

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export interface TelemetryMeta {
	lastOrcaPollMs?: number;
	lastOrcaPollAt?: number;
	lastPollError?: string;
	spinnerFrame?: number;
}

export type PanelAction =
	| { type: "close" }
	| { type: "refresh" }
	| { type: "interrupt"; workerId: string }
	| { type: "resume"; workerId: string }
	| { type: "cancel_run" }
	| { type: "toggle_placement" };

function spinnerGlyph(frame = 0): string {
	return SPINNER_FRAMES[Math.abs(frame) % SPINNER_FRAMES.length];
}

function statusGlyph(status: WorkerRecord["status"], spinnerFrame = 0): string {
	switch (status) {
		case "running":
		case "starting":
			return spinnerGlyph(spinnerFrame);
		case "pending":
			return "◌";
		case "stalled":
			return "!";
		case "interrupting":
			return "‖";
		case "interrupted":
			return "⊘";
		case "succeeded":
			return "✓";
		case "merged":
			return "★";
		case "failed":
			return "✗";
		case "cancelled":
			return "×";
	}
}

function modeBadge(mode: WorkflowMode | undefined): string {
	const m = mode ?? "full";
	return `[${m.toUpperCase()}]`;
}

function stageLabel(stage: RunState["stage"]): string {
	return stage.toUpperCase();
}

function fitLine(text: string, width: number): string {
	const safeWidth = Math.max(10, width);
	return truncateToWidth(text.replace(/[\r\n\t]+/g, " "), safeWidth);
}

function padRight(text: string, width: number): string {
	const clipped = fitLine(text, width);
	const gap = Math.max(0, width - visibleWidth(clipped));
	return clipped + " ".repeat(gap);
}

function joinLR(left: string, right: string, width: number): string {
	const safeWidth = Math.max(10, width);
	const rw = visibleWidth(right);
	if (rw >= safeWidth - 2) return fitLine(right, safeWidth);
	const avail = safeWidth - rw - 1;
	const l = truncateToWidth(left, avail);
	const gap = Math.max(1, safeWidth - visibleWidth(l) - rw);
	return l + " ".repeat(gap) + right;
}

/**
 * Render compact English status widget lines (1-5 lines max, safe at 80-120 columns).
 * Pure function so it can be unit-tested across narrow widths without a live TTY.
 */
export function renderWidgetLines(
	state: RunState,
	config: WorkflowConfig,
	width: number,
	meta?: TelemetryMeta,
	nowMs = Date.now(),
): string[] {
	const workers = Object.values(state.workers);
	const running = workers.filter((w) => w.status === "running" || w.status === "starting").length;
	const stalled = workers.filter((w) => w.status === "stalled").length;
	const done = workers.filter((w) => w.status === "succeeded" || w.status === "merged").length;
	const failed = workers.filter((w) => w.status === "failed").length;
	const interrupted = workers.filter((w) => w.status === "interrupted").length;
	const frame = meta?.spinnerFrame ?? 0;
	const mode: WorkflowMode = state.mode ?? "full";

	const leadGlyph = running > 0 ? spinnerGlyph(frame) : stalled > 0 ? "!" : mode === "direct" ? "◆" : "●";
	const headerLeft = `${leadGlyph} ORCA ${modeBadge(mode)} · ${stageLabel(state.stage)} · rev ${state.contractRev}`;

	const parts: string[] = [];
	if (running > 0) parts.push(`${running} running`);
	if (done > 0) parts.push(`${done} done`);
	if (stalled > 0) parts.push(`${stalled} stalled`);
	if (failed > 0) parts.push(`${failed} failed`);
	if (interrupted > 0) parts.push(`${interrupted} paused`);
	if (parts.length === 0) {
		parts.push(mode === "direct" ? (state.directModeEdited ? "edited · /dev-flow-mode full" : "direct edits enabled") : "ready");
	}
	const hint = config.shortcut ? config.shortcut : "/dev-flow-panel";
	const headerRight = `${parts.join(", ")} · ${hint}`;

	const lines: string[] = [joinLR(headerLeft, headerRight, width)];

	const sorted = [...workers].sort((a, b) => {
		const rank = (s: WorkerRecord["status"]): number => {
			if (s === "stalled") return 0;
			if (s === "interrupting" || s === "running" || s === "starting") return 1;
			if (s === "interrupted") return 2;
			if (s === "failed") return 3;
			return 4;
		};
		return rank(a.status) - rank(b.status) || b.startedAt - a.startedAt;
	});

	const maxRows = 3;
	const visible = sorted.slice(0, maxRows);
	for (const w of visible) {
		const elapsed = formatDuration((w.endedAt ?? nowMs) - w.startedAt);
		const hbTool = w.lastHeartbeat?.lastTool ? ` (${w.lastHeartbeat.lastTool})` : "";
		const wip = w.wipSha ? ` wip:${w.wipSha.slice(0, 7)}` : "";
		const left = `  ${statusGlyph(w.status, frame)} ${w.id}  ${w.status}${hbTool}${wip}`;
		const right = `${elapsed} · ${w.branch}`;
		lines.push(joinLR(left, right, width));
	}

	if (sorted.length > maxRows) {
		lines.push(fitLine(`  + ${sorted.length - maxRows} more workers (/dev-flow-panel)`, width));
	}

	return lines.map((l) => fitLine(l, width));
}

export function createWidgetComponent(
	getState: () => RunState | null,
	getConfig: () => WorkflowConfig,
	getMeta: () => TelemetryMeta,
	theme: Theme,
): Component & { markDirty(): void; dispose(): void } {
	let cachedWidth = -1;
	let cachedVersion = -1;
	let version = 0;
	let cachedLines: string[] = [];

	return {
		markDirty() {
			version += 1;
		},
		invalidate() {
			cachedWidth = -1;
		},
		dispose() {
			cachedLines = [];
		},
		render(width: number): string[] {
			const state = getState();
			if (!state) return [];
			if (cachedWidth === width && cachedVersion === version) {
				return cachedLines;
			}
			const raw = renderWidgetLines(state, getConfig(), width, getMeta());
			const mode: WorkflowMode = state.mode ?? "full";
			const headerColor = mode === "direct" ? "warning" : mode === "quick" ? "success" : "accent";
			cachedLines = raw.map((line, idx) => {
				if (idx === 0) return theme.fg(headerColor, line);
				if (line.includes(" stalled") || line.startsWith("  !")) return theme.fg("warning", line);
				if (line.includes(" failed") || line.startsWith("  ✗")) return theme.fg("error", line);
				if (line.startsWith("  ✓") || line.startsWith("  ★")) return theme.fg("success", line);
				if (line.includes(" running") || line.includes(" starting")) return theme.fg("accent", line);
				return theme.fg("muted", line);
			});
			cachedWidth = width;
			cachedVersion = version;
			return cachedLines;
		},
	};
}

export type PanelTab = "workers" | "spans" | "events";

export class WorkflowPanelComponent implements Component {
	private tab: PanelTab = "workers";
	private selectedIdx = 0;
	private cachedWidth = -1;
	private cachedVersion = -1;
	private version = 0;
	private cachedLines: string[] = [];

	constructor(
		private readonly getState: () => RunState | null,
		private readonly getConfig: () => WorkflowConfig,
		private readonly getMeta: () => TelemetryMeta,
		private readonly theme: Theme,
		private readonly done: (action: PanelAction) => void,
		private readonly requestRender: () => void,
	) {}

	public refresh(): void {
		this.version += 1;
		this.requestRender();
	}

	public invalidate(): void {
		this.cachedWidth = -1;
	}

	private getWorkers(): WorkerRecord[] {
		const state = this.getState();
		if (!state) return [];
		return Object.values(state.workers).sort((a, b) => b.startedAt - a.startedAt);
	}

	public handleInput(data: string): void {
		if (matchesKey(data, "escape") || data === "q" || data === "Q") {
			this.done({ type: "close" });
			return;
		}
		if (data === "1") {
			this.tab = "workers";
			this.refresh();
			return;
		}
		if (data === "2") {
			this.tab = "spans";
			this.refresh();
			return;
		}
		if (data === "3") {
			this.tab = "events";
			this.refresh();
			return;
		}
		if (matchesKey(data, "tab")) {
			this.tab = this.tab === "workers" ? "spans" : this.tab === "spans" ? "events" : "workers";
			this.refresh();
			return;
		}

		const workers = this.getWorkers();
		if (matchesKey(data, "up") || data === "k") {
			if (workers.length > 0) {
				this.selectedIdx = (this.selectedIdx - 1 + workers.length) % workers.length;
				this.refresh();
			}
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			if (workers.length > 0) {
				this.selectedIdx = (this.selectedIdx + 1) % workers.length;
				this.refresh();
			}
			return;
		}

		if (data === "r" || data === "R") {
			this.done({ type: "refresh" });
			return;
		}
		if (data === "p" || data === "P") {
			this.done({ type: "toggle_placement" });
			return;
		}
		if (data === "x" || data === "X") {
			this.done({ type: "cancel_run" });
			return;
		}

		const selected = workers[this.selectedIdx];
		if (selected && (data === "i" || data === "I")) {
			this.done({ type: "interrupt", workerId: selected.id });
			return;
		}
		if (selected && (data === "u" || data === "U")) {
			this.done({ type: "resume", workerId: selected.id });
			return;
		}
	}

	public render(width: number): string[] {
		if (this.cachedWidth === width && this.cachedVersion === this.version) {
			return this.cachedLines;
		}
		const safeWidth = Math.max(40, width);
		const inner = safeWidth - 4;
		const th = this.theme;
		const state = this.getState();
		const config = this.getConfig();
		const meta = this.getMeta();
		const now = Date.now();

		const borderTop = th.fg("border", `╭${"─".repeat(safeWidth - 2)}╮`);
		const borderBot = th.fg("border", `╰${"─".repeat(safeWidth - 2)}╯`);
		const boxLine = (content: string) =>
			th.fg("border", "│ ") + padRight(content, inner) + th.fg("border", " │");
		const sep = th.fg("border", `├${"─".repeat(safeWidth - 2)}┤`);

		const out: string[] = [borderTop];

		if (!state) {
			out.push(boxLine(th.fg("accent", th.bold("Orca Dev Workflow Panel"))));
			out.push(sep);
			out.push(boxLine(th.fg("muted", "No active workflow run. Use /dev-flow or dev_flow_control to start.")));
			out.push(sep);
			out.push(boxLine(th.fg("dim", "[q/Esc] close")));
			out.push(borderBot);
			this.cachedLines = out.map((l) => truncateToWidth(l, safeWidth));
			this.cachedWidth = width;
			this.cachedVersion = this.version;
			return this.cachedLines;
		}

		const mode: WorkflowMode = state.mode ?? "full";
		const modeColor = mode === "direct" ? "warning" : mode === "quick" ? "success" : "accent";
		const titleLeft =
			th.fg(modeColor, th.bold(`ORCA ${modeBadge(mode)}`)) +
			` ${state.runId} · ${stageLabel(state.stage)} · rev ${state.contractRev}`;
		const titleRight = `elapsed ${formatDuration((state.endedAt ?? now) - state.startedAt)}${meta.lastOrcaPollMs ? ` · poll ${meta.lastOrcaPollMs}ms` : ""}`;
		out.push(boxLine(joinLR(titleLeft, titleRight, inner)));
		out.push(
			boxLine(
				th.fg(
					"muted",
					`Goal: ${state.objective} | base ${state.baseBranch}@${state.baseSha.slice(0, 7)} | mode:${mode} | placement:${config.widgetPlacement}`,
				),
			),
		);

		const tabs = [
			this.tab === "workers" ? th.fg("accent", th.bold("[1] Workers")) : th.fg("dim", " 1  Workers"),
			this.tab === "spans" ? th.fg("accent", th.bold("[2] Trace/Spans")) : th.fg("dim", " 2  Trace/Spans"),
			this.tab === "events" ? th.fg("accent", th.bold("[3] Event History")) : th.fg("dim", " 3  Event History"),
		].join("   ");
		out.push(sep);
		out.push(boxLine(tabs));
		out.push(sep);

		if (this.tab === "workers") {
			const workers = this.getWorkers();
			if (workers.length === 0) {
				out.push(boxLine(th.fg("muted", "No workers launched yet.")));
			} else {
				if (this.selectedIdx >= workers.length) this.selectedIdx = workers.length - 1;
				for (let idx = 0; idx < Math.min(workers.length, 10); idx++) {
					const w = workers[idx];
					const sel = idx === this.selectedIdx;
					const prefix = sel ? th.fg("accent", "▸ ") : "  ";
					const elapsed = formatDuration((w.endedAt ?? now) - w.startedAt);
					const toolInfo = w.lastHeartbeat?.lastTool ? ` tool:${w.lastHeartbeat.lastTool}(${w.lastHeartbeat.toolCount})` : "";
					const wipInfo = w.wipSha ? ` wip:${w.wipSha.slice(0, 7)}` : "";
					const line = `${prefix}${statusGlyph(w.status, meta.spinnerFrame ?? 0)} ${w.id} [${w.status}] r${w.contractRev} ${w.agentMode} ${elapsed}${toolInfo}${wipInfo}`;
					out.push(boxLine(sel ? th.bold(line) : line));
				}

				const cur = workers[this.selectedIdx];
				if (cur) {
					out.push(sep);
					out.push(boxLine(th.fg("muted", `Selected: ${cur.id} | dispatch:${cur.dispatchId} | branch:${cur.branch}`)));
					out.push(boxLine(th.fg("muted", `WriteScope: ${cur.writeScope.join(", ") || "(none)"}`)));
					if (cur.lastError) {
						out.push(boxLine(th.fg("error", `Error: ${cur.lastError}`)));
					}
				}
			}
		} else if (this.tab === "spans") {
			const spans = state.spans.slice(-14);
			for (const s of spans) {
				const indent = s.parentId ? "  ├─ " : "";
				const dur = formatDuration((s.endedAt ?? now) - s.startedAt);
				const line = `${indent}[${s.kind}] ${s.name} (${s.status}) ${dur}`;
				out.push(boxLine(s.status === "error" ? th.fg("error", line) : s.status === "ok" ? th.fg("success", line) : line));
			}
		} else {
			const events = [...state.events].reverse().slice(0, 14);
			if (events.length === 0) {
				out.push(boxLine(th.fg("muted", "No events recorded yet.")));
			} else {
				for (const ev of events) {
					const t = new Date(ev.ts).toISOString().slice(11, 19);
					const line = `${t} r${ev.contractRev} [${ev.type}] ${ev.detail}`;
					const color =
						ev.type === "merge_rejected" || ev.type === "error"
							? "error"
							: ev.type === "guardrail_blocked" || ev.type === "mode_changed"
								? "warning"
								: undefined;
					out.push(boxLine(color ? th.fg(color, line) : line));
				}
			}
		}

		out.push(sep);
		out.push(
			boxLine(
				th.fg(
					"dim",
					"[↑↓] select  [Tab/1-3] view  [r] refresh  [i] interrupt  [u] resume  [p] placement  [x] cancel run  [q/Esc] close",
				),
			),
		);
		out.push(borderBot);

		this.cachedLines = out.map((l) => truncateToWidth(l, safeWidth));
		this.cachedWidth = width;
		this.cachedVersion = this.version;
		return this.cachedLines;
	}
}
