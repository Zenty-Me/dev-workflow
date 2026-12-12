import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import devModeExtension, {
	buildDevModeSystemBlock,
	DEV_MODE_SKILL_PATH,
	PACKAGE_ROOT,
	PI_ADAPTER_PATH,
	PSTACK_ROOT,
} from "../extensions/dev-mode/index.ts";

test("package.json pi manifest paths exist on disk", () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"));
	assert.equal(pkg.name, "dev-mode");
	assert.equal(pkg.pi.extensions.length, 1);
	for (const extRel of pkg.pi.extensions) {
		assert.ok(fs.existsSync(path.resolve(PACKAGE_ROOT, extRel)), `missing extension: ${extRel}`);
	}
	assert.equal(pkg.pi.skills.length, 13);
	for (const skillRel of pkg.pi.skills) {
		const skillFile = path.resolve(PACKAGE_ROOT, skillRel, "SKILL.md");
		assert.ok(fs.existsSync(skillFile), `missing skill: ${skillFile}`);
	}
	assert.ok(fs.existsSync(PI_ADAPTER_PATH), "missing Pi adapter doc");
	assert.ok(fs.existsSync(DEV_MODE_SKILL_PATH), "missing dev-mode SKILL.md");

	const initAgentsRefs = path.join(PACKAGE_ROOT, "skills", "init-agents", "references");
	for (const refFile of ["communication.md", "engineering.md", "testing.md", "workflow.md"]) {
		assert.ok(fs.existsSync(path.join(initAgentsRefs, refFile)), `missing init-agents reference: ${refFile}`);
	}
});

test("curated skills, principles, and playbooks match expected scope", () => {
	const skillsDir = path.join(PSTACK_ROOT, "skills");
	const entries = fs.readdirSync(skillsDir);
	const principles = entries.filter((e) => e.startsWith("principle-"));
	assert.equal(principles.length, 24);

	for (const dropped of [
		"make-bot-ui",
		"ketchup-video",
		"statechart",
		"automate-me",
		"no-prose",
		"bro",
		"create-formal-verification-skill",
		"maintain-formal-verification-skill",
	]) {
		assert.ok(!entries.includes(dropped), `dropped skill should not exist: ${dropped}`);
	}

	const playbooksDir = path.join(skillsDir, "dev-mode", "playbooks");
	const playbooks = fs.readdirSync(playbooksDir).filter((f) => f.endsWith(".md"));
	assert.equal(playbooks.length, 17);
	for (const droppedPb of ["autopilot-full.md", "autopilot-stack.md", "babysit.md", "shipping.md", "worktree-cleanup.md"]) {
		assert.ok(!playbooks.includes(droppedPb), `dropped playbook should not exist: ${droppedPb}`);
	}
});

test("buildDevModeSystemBlock includes models and dev-mode sections conditionally", () => {
	const onlyModels = buildDevModeSystemBlock({ devModeActive: false, modelsConfig: "swarm workers: inherit-parent" });
	assert.match(onlyModels, /<pstack_models>[\s\S]*swarm workers: inherit-parent/);
	assert.doesNotMatch(onlyModels, /<dev_mode active/);

	const active = buildDevModeSystemBlock({ devModeActive: true, modelsConfig: null });
	assert.doesNotMatch(active, /<pstack_models>/);
	assert.match(active, /<dev_mode active="true">/);
	assert.match(active, /docs[/\\]harness[/\\]pi\.md/);
});

test("devModeExtension toggles /dev-mode and injects systemPrompt on before_agent_start", async () => {
	const handlers = new Map<string, (...args: any[]) => any>();
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	const entries: any[] = [];
	const sent: string[] = [];
	const notifications: string[] = [];
	const statuses: Array<string | undefined> = [];

	const fakePi: any = {
		on: (event: string, fn: any) => handlers.set(event, fn),
		registerCommand: (name: string, def: any) => commands.set(name, def),
		appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
		sendUserMessage: (msg: string) => sent.push(msg),
	};

	const fakeCtx: any = {
		hasUI: true,
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setStatus: (_key: string, text: string | undefined) => statuses.push(text),
			notify: (msg: string) => notifications.push(msg),
		},
		sessionManager: { getBranch: () => entries },
	};

	devModeExtension(fakePi);
	const cmd = commands.get("dev-mode");
	assert.ok(cmd, "/dev-mode command should be registered");

	await cmd.handler("on", fakeCtx);
	assert.equal(statuses.at(-1), "dev-mode: ON");

	const beforeStart = handlers.get("before_agent_start");
	assert.ok(beforeStart);
	const res = await beforeStart({ systemPrompt: "BASE" }, fakeCtx);
	assert.ok(res?.systemPrompt.includes("BASE"));
	assert.ok(res?.systemPrompt.includes('<dev_mode active="true">'));

	await cmd.handler("fix the flaky test", fakeCtx);
	assert.deepEqual(sent, ["fix the flaky test"]);

	await cmd.handler("off", fakeCtx);
	assert.equal(statuses.at(-1), undefined);
	assert.equal(notifications.at(-1), "dev-mode: OFF");
});
