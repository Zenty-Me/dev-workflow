import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATE_ENTRY_TYPE = "dev-mode-state";
const STATUS_KEY = "dev-mode";

const EXT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(EXT_DIR, "..", "..");
export const PSTACK_ROOT = path.join(PACKAGE_ROOT, "resources", "pstack");
export const PI_ADAPTER_PATH = path.join(PACKAGE_ROOT, "docs", "harness", "pi.md");
export const DEV_MODE_SKILL_PATH = path.join(PSTACK_ROOT, "skills", "dev-mode", "SKILL.md");

export function getModelsConfigPath(homedir: string = os.homedir()): string {
	return path.join(homedir, ".pi", "agent", "pstack-models.md");
}

export function readOptionalFile(filePath: string): string | null {
	try {
		const raw = fs.readFileSync(filePath, "utf8").trim();
		return raw.length > 0 ? raw : null;
	} catch {
		return null;
	}
}

export function buildDevModeSystemBlock(options: {
	devModeActive: boolean;
	modelsConfig: string | null;
	pstackRoot?: string;
	adapterPath?: string;
	devModeSkillPath?: string;
}): string {
	const pstackRoot = options.pstackRoot ?? PSTACK_ROOT;
	const adapterPath = options.adapterPath ?? PI_ADAPTER_PATH;
	const devModeSkillPath = options.devModeSkillPath ?? DEV_MODE_SKILL_PATH;

	const lines: string[] = [
		"<dev_mode_runtime>",
		`pstack_root: ${pstackRoot}`,
		`pi_adapter: ${adapterPath}`,
		"When executing any dev-mode / pstack skill or playbook, read `pi_adapter` once per session to map Cursor tool/model names to Pi (`subagent`, `~/.pi/agent/pstack-models.md`).",
		"Internal principles (`principle-*`) and non-registered skills live under `<pstack_root>/skills/<name>/SKILL.md` and are read on demand.",
	];

	if (options.modelsConfig) {
		lines.push("", "<pstack_models>", options.modelsConfig, "</pstack_models>");
	}

	if (options.devModeActive) {
		lines.push(
			"",
			"<dev_mode active=\"true\">",
			`Persistent dev-mode is ACTIVE for this session. Read \`${devModeSkillPath}\` (and \`${adapterPath}\`) if not yet read in this session, match the user's task to a playbook under \`${path.join(pstackRoot, "skills", "dev-mode", "playbooks")}\`, and follow dev-mode rules until the user runs \`/dev-mode off\`.`,
			"</dev_mode>",
		);
	}

	lines.push("</dev_mode_runtime>");
	return lines.join("\n");
}

function restoreModeFromSession(ctx: ExtensionContext): boolean {
	let active = false;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === STATE_ENTRY_TYPE) {
			const data = entry.data as { active?: unknown } | undefined;
			if (typeof data?.active === "boolean") active = data.active;
		}
	}
	return active;
}

export default function devModeExtension(pi: ExtensionAPI) {
	let devModeActive = false;

	const updateStatus = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus(STATUS_KEY, devModeActive ? ctx.ui.theme.fg("accent", "dev-mode: ON") : undefined);
	};

	const setMode = (active: boolean, ctx: ExtensionContext) => {
		devModeActive = active;
		pi.appendEntry(STATE_ENTRY_TYPE, { active });
		updateStatus(ctx);
	};

	pi.on("session_start", async (_event, ctx) => {
		devModeActive = restoreModeFromSession(ctx);
		updateStatus(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		devModeActive = restoreModeFromSession(ctx);
		updateStatus(ctx);
	});

	pi.on("before_agent_start", async (event) => {
		const modelsConfig = readOptionalFile(getModelsConfigPath());
		if (!devModeActive && !modelsConfig) return;
		const block = buildDevModeSystemBlock({ devModeActive, modelsConfig });
		return { systemPrompt: `${event.systemPrompt}\n\n${block}` };
	});

	pi.registerCommand("dev-mode", {
		description: "Toggle persistent dev-mode: /dev-mode [on|off|status|<task>]",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const lower = trimmed.toLowerCase();

			if (lower === "status") {
				ctx.ui.notify(`dev-mode is ${devModeActive ? "ON" : "OFF"}`, "info");
				return;
			}
			if (lower === "off") {
				setMode(false, ctx);
				ctx.ui.notify("dev-mode: OFF", "info");
				return;
			}
			if (lower === "on" || trimmed === "") {
				const next = lower === "on" ? true : !devModeActive;
				setMode(next, ctx);
				ctx.ui.notify(`dev-mode: ${next ? "ON" : "OFF"}`, "info");
				return;
			}

			// `/dev-mode <task>`: enable mode and dispatch the task immediately.
			setMode(true, ctx);
			pi.sendUserMessage(trimmed);
		},
	});
}
