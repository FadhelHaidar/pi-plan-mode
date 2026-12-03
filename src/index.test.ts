import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import planModeExtension from "./index.ts";
import { PLAN_MODE_TEXT } from "./prompt.ts";

/** The extension reads its shortcut from the agent dir at load; keep it out of the real one. */
const agentDir = mkdtempSync(join(tmpdir(), "pi-plan-mode-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const shortcutConfig = join(agentDir, "pi-plan-mode.json");
const bindingsPath = join(agentDir, "keybindings.json");

/** Freeing the model cycle is what makes alt+p available on Windows and WSL. */
function bindUser(config: Record<string, unknown>): void {
	writeFileSync(bindingsPath, JSON.stringify(config));
}

function choose(value: unknown): void {
	writeFileSync(shortcutConfig, JSON.stringify({ shortcut: value }));
}

bindUser({ "app.model.cycleBackward": "alt+m" });
choose("alt+p");

// biome-ignore lint/suspicious/noExplicitAny: the mock receives Pi's event/handler union shapes.
type AnyHandler = (event: any, ctx: any) => any;
type CommandHandler = (args: string, ctx: any) => any;
type ShortcutHandler = (ctx: any) => any;

type BranchEntry = Record<string, unknown>;

type Status = { key: string; text: string | undefined };

type HarnessState = {
	branch: BranchEntry[];
	confirmAnswer: boolean;
	selectAnswer: string | undefined;
	hasUI: boolean;
	branchReads: number;
	entryReads: number;
	getActiveToolsCalls: number;
	setActiveToolsCalls: number;
};

/** The subset of Pi's theme the badge uses. */
type MockTheme = { fg: (color: string, text: string) => string };

/** Colors are dropped so status assertions stay readable; the color tests record `fg` instead. */
const PLAIN_THEME: MockTheme = { fg: (_color, text) => text };

function recordingTheme(): { theme: MockTheme; calls: Array<[string, string]> } {
	const calls: Array<[string, string]> = [];
	return {
		theme: {
			fg: (color, text) => {
				calls.push([color, text]);
				return text;
			},
		},
		calls,
	};
}

function planEntry(enabled: unknown): BranchEntry {
	return { type: "custom", customType: "plan-mode", data: { enabled } };
}

function createHarness(theme: MockTheme = PLAIN_THEME) {
	const handlers = new Map<string, AnyHandler>();
	const commands = new Map<string, CommandHandler>();
	const shortcuts = new Map<string, ShortcutHandler>();
	const appended: Array<{ customType: string; data: unknown }> = [];
	const statuses: Status[] = [];
	const confirmCalls: Array<{ title: string; message: string }> = [];
	const selectCalls: Array<{ title: string; options: string[] }> = [];
	const notifications: Array<{ message: string; type?: string }> = [];

	const state: HarnessState = {
		branch: [],
		confirmAnswer: true,
		selectAnswer: undefined,
		hasUI: true,
		branchReads: 0,
		entryReads: 0,
		getActiveToolsCalls: 0,
		setActiveToolsCalls: 0,
	};

	const pi = {
		on(event: string, handler: AnyHandler) {
			handlers.set(event, handler);
			return () => handlers.delete(event);
		},
		registerCommand(name: string, options: { handler: CommandHandler }) {
			commands.set(name, options.handler);
		},
		registerShortcut(shortcut: string, options: { handler: ShortcutHandler }) {
			shortcuts.set(shortcut, options.handler);
		},
		appendEntry(customType: string, data?: unknown) {
			appended.push({ customType, data });
		},
		getActiveTools() {
			state.getActiveToolsCalls += 1;
			return [];
		},
		setActiveTools() {
			state.setActiveToolsCalls += 1;
		},
	} as unknown as ExtensionAPI;

	function createContext(overrides: { hasUI?: boolean } = {}): ExtensionContext {
		return {
			cwd: "/proj",
			ui: {
				theme,
				setStatus(key: string, text: string | undefined) {
					statuses.push({ key, text });
				},
				confirm(title: string, message: string) {
					confirmCalls.push({ title, message });
					return Promise.resolve(state.confirmAnswer);
				},
				select(title: string, options: string[]) {
					selectCalls.push({ title, options });
					return Promise.resolve(state.selectAnswer);
				},
				notify(message: string, type?: string) {
					notifications.push({ message, type });
				},
			},
			hasUI: overrides.hasUI ?? state.hasUI,
			sessionManager: {
				getBranch() {
					state.branchReads += 1;
					return state.branch;
				},
				getEntries() {
					state.entryReads += 1;
					return state.branch;
				},
			},
		} as unknown as ExtensionContext;
	}

	async function fire(
		event: string,
		payload: Record<string, unknown> = {},
		options: { hasUI?: boolean } = {},
	): Promise<unknown> {
		const handler = handlers.get(event);
		if (handler === undefined) throw new Error(`no handler registered for ${event}`);
		return await handler({ type: event, ...payload }, createContext(options));
	}

	async function runCommand(name = "plan"): Promise<unknown> {
		const handler = commands.get(name);
		if (handler === undefined) throw new Error(`no command registered: ${name}`);
		return await handler("", createContext());
	}

	async function runShortcut(shortcut = "alt+p"): Promise<unknown> {
		const handler = shortcuts.get(shortcut);
		if (handler === undefined) throw new Error(`no shortcut registered: ${shortcut}`);
		return await handler(createContext());
	}

	return {
		pi,
		state,
		appended,
		statuses,
		confirmCalls,
		selectCalls,
		notifications,
		commandNames: () => [...commands.keys()],
		shortcutNames: () => [...shortcuts.keys()],
		lastStatus: () => statuses.at(-1),
		fire,
		runCommand,
		runShortcut,
	};
}

type Harness = ReturnType<typeof createHarness>;

/** Build a started extension plus the contexts it needs. */
function setup(branch: BranchEntry[] = [], theme: MockTheme = PLAIN_THEME): Harness {
	const harness = createHarness(theme);
	harness.state.branch = branch;
	planModeExtension(harness.pi);
	return harness;
}

async function startEnabled(): Promise<Harness> {
	const harness = setup([planEntry(true)]);
	await harness.fire("session_start");
	expect(harness.lastStatus()).toEqual({ key: "plan-mode", text: "⏸ plan" });
	return harness;
}

function toolCall(harness: Harness, toolName: string, input: Record<string, unknown> = {}, options = {}) {
	return harness.fire("tool_call", { toolName, input }, options);
}

describe("registration", () => {
	test("registers both commands and the resolved shortcut", () => {
		choose("alt+p");
		const harness = setup();
		expect(harness.commandNames()).toEqual(["plan", "plan-mode-keybind"]);
		expect(harness.shortcutNames()).toEqual(["alt+p"]);
	});

	test("registers no shortcut when the user chose none", () => {
		choose(null);
		expect(setup().shortcutNames()).toEqual([]);
		choose("alt+p");
	});

	test("registers no shortcut for a chord another binding already holds", () => {
		choose("alt+o");
		bindUser({ "app.model.cycleBackward": "alt+m", "app.editor.external": "alt+o" });
		expect(setup().shortcutNames()).toEqual([]);
		bindUser({ "app.model.cycleBackward": "alt+m" });
		choose("alt+p");
	});

	test("does not claim shift+tab, which cycles thinking effort", () => {
		choose("alt+p");
		const harness = setup();
		expect(harness.shortcutNames()).not.toContain("shift+tab");
	});

	test("/plan and alt+p drive the same toggle", async () => {
		choose("alt+p");
		const harness = setup();

		await harness.runCommand();
		expect(harness.lastStatus()).toEqual({ key: "plan-mode", text: "⏸ plan" });

		await harness.runShortcut();
		expect(harness.lastStatus()).toEqual({ key: "plan-mode", text: undefined });

		expect(harness.appended).toEqual([
			{ customType: "plan-mode", data: { enabled: true } },
			{ customType: "plan-mode", data: { enabled: false } },
		]);
	});
});

describe("/plan-mode-keybind", () => {
	test("stores the picked chord and asks for a reload", async () => {
		choose("alt+p");
		const harness = setup();
		harness.state.selectAnswer = "alt+o";
		await harness.runCommand("plan-mode-keybind");

		expect(JSON.parse(readFileSync(shortcutConfig, "utf-8"))).toEqual({ shortcut: "alt+o" });
		expect(harness.notifications.at(-1)?.message).toContain("alt+o");
		expect(harness.notifications.at(-1)?.message).toContain("/reload");
	});

	test("offers a way back to /plan only, and stores that", async () => {
		choose("alt+o");
		const harness = setup();
		harness.state.selectAnswer = "none — use /plan only";
		await harness.runCommand("plan-mode-keybind");

		expect(JSON.parse(readFileSync(shortcutConfig, "utf-8"))).toEqual({ shortcut: null });
		expect(harness.notifications.at(-1)?.message).toContain("/plan");
		choose("alt+p");
	});

	test("offers only chords nothing else holds, and marks the current one", async () => {
		choose("alt+p");
		bindUser({ "app.model.cycleBackward": "alt+m", "app.editor.external": "alt+o" });
		const harness = setup();
		await harness.runCommand("plan-mode-keybind");

		const options = harness.selectCalls.at(-1)?.options ?? [];
		expect(options).toContain("alt+p (current)");
		expect(options).not.toContain("alt+o");
		expect(options.at(-1)).toBe("none — use /plan only");
		bindUser({ "app.model.cycleBackward": "alt+m" });
	});

	test("keeps the stored chord when the picker is cancelled", async () => {
		choose("alt+n");
		const harness = setup();
		harness.state.selectAnswer = undefined;
		await harness.runCommand("plan-mode-keybind");

		expect(JSON.parse(readFileSync(shortcutConfig, "utf-8"))).toEqual({ shortcut: "alt+n" });
		choose("alt+p");
	});
});

describe("idle toggles", () => {
	test("enabling applies at once and persists only { enabled }", async () => {
		const harness = setup();

		await harness.runCommand();

		expect(harness.statuses).toEqual([{ key: "plan-mode", text: "⏸ plan" }]);
		expect(harness.appended).toEqual([{ customType: "plan-mode", data: { enabled: true } }]);
	});

	test("disabling clears the badge and persists { enabled: false }", async () => {
		const harness = await startEnabled();
		harness.appended.length = 0;

		await harness.runCommand();

		expect(harness.lastStatus()).toEqual({ key: "plan-mode", text: undefined });
		expect(harness.appended).toEqual([{ customType: "plan-mode", data: { enabled: false } }]);
	});
});

describe("restore", () => {
	test("session_start restores the latest plan-mode entry from getBranch()", async () => {
		const harness = setup([
			{ type: "message" },
			{ type: "custom", customType: "someone-else", data: { enabled: false } },
			planEntry(false),
			planEntry(true),
		]);

		await harness.fire("session_start");

		expect(harness.lastStatus()).toEqual({ key: "plan-mode", text: "⏸ plan" });
		expect(harness.state.branchReads).toBe(1);
		expect(harness.state.entryReads).toBe(0);
	});

	test("session_start falls back to off without entries", async () => {
		const harness = setup();

		await harness.fire("session_start");

		expect(harness.lastStatus()).toEqual({ key: "plan-mode", text: undefined });
	});

	test("invalid or missing enabled data falls back to off", async () => {
		const invalid = setup([{ type: "custom", customType: "plan-mode", data: { enabled: "yes" } }]);
		await invalid.fire("session_start");
		expect(invalid.lastStatus()).toEqual({ key: "plan-mode", text: undefined });

		const missing = setup([{ type: "custom", customType: "plan-mode" }]);
		await missing.fire("session_start");
		expect(missing.lastStatus()).toEqual({ key: "plan-mode", text: undefined });
	});

	test("session_tree re-reads the active branch and drops transient state", async () => {
		const harness = await startEnabled();

		await harness.fire("agent_start");
		await harness.runCommand(); // queued disable, not applied
		expect(harness.appended).toEqual([]);

		harness.state.branch = []; // the new branch has no plan-mode entry
		await harness.fire("session_tree");

		expect(harness.lastStatus()).toEqual({ key: "plan-mode", text: undefined });

		await harness.fire("agent_end");
		expect(harness.appended).toEqual([]);
		expect(harness.lastStatus()).toEqual({ key: "plan-mode", text: undefined });
	});

	test("a branch that never toggled does not inherit an abandoned branch", async () => {
		const harness = await startEnabled();

		harness.state.branch = [{ type: "message" }];
		await harness.fire("session_tree");

		expect(harness.lastStatus()).toEqual({ key: "plan-mode", text: undefined });
		expect(await toolCall(harness, "write")).toBeUndefined();
	});
});

describe("mid-run toggles", () => {
	test("a toggle during a run stays queued until agent_end", async () => {
		const harness = setup();

		await harness.fire("agent_start");
		await harness.runCommand();

		expect(harness.appended).toEqual([]);
		expect(harness.lastStatus()).toEqual({ key: "plan-mode", text: "plan → on" });

		await harness.fire("agent_end");

		expect(harness.appended).toEqual([{ customType: "plan-mode", data: { enabled: true } }]);
		expect(harness.lastStatus()).toEqual({ key: "plan-mode", text: "⏸ plan" });
	});

	test("a queued disable applies at agent_end", async () => {
		const harness = await startEnabled();

		await harness.fire("agent_start");
		await harness.runCommand();
		expect(harness.lastStatus()).toEqual({ key: "plan-mode", text: "⏸ plan → off" });

		await harness.fire("agent_end");

		expect(harness.appended).toEqual([{ customType: "plan-mode", data: { enabled: false } }]);
		expect(harness.lastStatus()).toEqual({ key: "plan-mode", text: undefined });
	});

	test("two cancelling toggles reset the queue and persist nothing", async () => {
		const harness = setup();

		await harness.fire("agent_start");
		await harness.runCommand();
		await harness.runShortcut();
		await harness.fire("agent_end");

		expect(harness.appended).toEqual([]);
		expect(harness.statuses.map((status) => status.text)).toEqual([undefined, "plan → on", undefined]);
	});

	test("a queued toggle shows the pending intent at once", async () => {
		const harness = await startEnabled();

		await harness.fire("agent_start");
		await harness.runCommand();

		// The guard keeps blocking until the run ends; only the badge shows the intent.
		expect(await toolCall(harness, "write")).toMatchObject({ block: true });
		expect(harness.appended).toEqual([]);
		expect(harness.lastStatus()?.text).toBe("⏸ plan → off");
	});

	test("the guard keeps its current value for the rest of the run", async () => {
		const harness = setup();

		await harness.fire("agent_start");
		await harness.runCommand(); // queue enable
		const blocked = await toolCall(harness, "write");

		expect(blocked).toBeUndefined();
		expect(harness.appended).toEqual([]);
	});
});

describe("footer badge", () => {
	test("paints the active badge with the warning color", async () => {
		const { theme, calls } = recordingTheme();
		const harness = setup([planEntry(true)], theme);

		await harness.fire("session_start");

		expect(harness.lastStatus()).toEqual({ key: "plan-mode", text: "⏸ plan" });
		expect(calls).toContainEqual(["warning", "⏸ plan"]);
	});

	test("paints a queued toggle as a dim arrow", async () => {
		const { theme, calls } = recordingTheme();
		const harness = setup([planEntry(true)], theme);

		await harness.fire("session_start");
		await harness.fire("agent_start");
		await harness.runCommand(); // queued disable

		expect(harness.lastStatus()?.text).toBe("⏸ plan → off");
		expect(calls).toContainEqual(["dim", " → off"]);
	});

	test("keeps the glyph off a queued enable and mutes the word", async () => {
		const { theme, calls } = recordingTheme();
		const harness = setup([], theme);

		await harness.fire("session_start");
		await harness.fire("agent_start");
		await harness.runCommand(); // queued enable

		expect(harness.lastStatus()?.text).toBe("plan → on");
		expect(calls).toContainEqual(["muted", "plan"]);
		expect(calls).toContainEqual(["dim", " → on"]);
	});

	test("cancelling a queued enable clears the badge again", async () => {
		const harness = setup();

		await harness.fire("agent_start");
		await harness.runCommand();
		await harness.runShortcut();

		expect(harness.lastStatus()).toEqual({ key: "plan-mode", text: undefined });
	});
});

describe("system prompt", () => {
	test("installs the static protocol once and announces state as an appended message", async () => {
		const harness = await startEnabled();
		const event = { systemPromptOptions: { sections: {} as Record<string, string> } };

		const result = (await harness.fire("before_agent_start", event)) as {
			message: { content: string; display: boolean };
		};

		expect(event.systemPromptOptions.sections).toEqual({ plan_mode: PLAN_MODE_TEXT });
		expect(result.message.content).toBe("<plan_mode_status>ACTIVE</plan_mode_status>");
		expect(result.message.display).toBe(false);
	});

	test("the section is never removed, even when Plan Mode is off", async () => {
		const harness = setup();
		const event = {
			systemPromptOptions: { sections: { plan_mode: "stale", rules: "keep me" } as Record<string, string> },
		};

		await harness.fire("before_agent_start", event);

		expect(event.systemPromptOptions.sections.rules).toBe("keep me");
		expect(event.systemPromptOptions.sections.plan_mode).toBe(PLAN_MODE_TEXT);
	});

	test("toggling changes no system prompt content at all", async () => {
		const harness = setup();
		const event = { systemPromptOptions: { sections: {} as Record<string, string> } };

		await harness.fire("before_agent_start", event);
		const beforeToggle = JSON.stringify(event.systemPromptOptions);

		await harness.runCommand();
		await harness.fire("before_agent_start", event);
		expect(JSON.stringify(event.systemPromptOptions)).toBe(beforeToggle);

		await harness.runCommand();
		await harness.fire("before_agent_start", event);
		expect(JSON.stringify(event.systemPromptOptions)).toBe(beforeToggle);
	});

	test("steady-state turns append nothing", async () => {
		const harness = await startEnabled();
		const event = { systemPromptOptions: { sections: {} as Record<string, string> } };

		await harness.fire("before_agent_start", event);
		expect(await harness.fire("before_agent_start", event)).toBeUndefined();
		expect(await harness.fire("before_agent_start", event)).toBeUndefined();
	});

	test("disabling announces INACTIVE at the tail", async () => {
		const harness = await startEnabled();
		const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
		await harness.fire("before_agent_start", event);

		await harness.runCommand();
		const result = (await harness.fire("before_agent_start", event)) as { message: { content: string } };

		expect(result.message.content).toBe("<plan_mode_status>INACTIVE</plan_mode_status>");
	});

	test("restore re-announces state after a session or branch change", async () => {
		const harness = await startEnabled();
		const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
		await harness.fire("before_agent_start", event);
		expect(await harness.fire("before_agent_start", event)).toBeUndefined();

		await harness.fire("session_tree");
		const result = (await harness.fire("before_agent_start", event)) as { message: { content: string } };
		expect(result.message.content).toBe("<plan_mode_status>ACTIVE</plan_mode_status>");
	});

	test("creates a missing sections object instead of throwing", async () => {
		const harness = await startEnabled();
		const event: { systemPromptOptions: { sections?: Record<string, string> } } = { systemPromptOptions: {} };

		await harness.fire("before_agent_start", event);

		expect(event.systemPromptOptions.sections).toEqual({ plan_mode: PLAN_MODE_TEXT });
	});
});

describe("tool guard", () => {
	test("blocks write and edit only while enabled", async () => {
		const harness = setup();

		expect(await toolCall(harness, "write")).toBeUndefined();
		expect(await toolCall(harness, "edit")).toBeUndefined();

		await harness.runCommand();

		const write = (await toolCall(harness, "write")) as { block: boolean; reason: string; terminate?: boolean };
		expect(write.block).toBe(true);
		expect(write.reason).toContain("Plan Mode");
		expect(write.reason).toContain("/plan");
		expect(write.terminate).toBeUndefined();

		const edit = (await toolCall(harness, "edit")) as { block: boolean; reason: string };
		expect(edit.block).toBe(true);
		expect(edit.reason).toContain("/plan");
	});

	test("allows writing Markdown plan documents directly inside plans/", async () => {
		const harness = await startEnabled();

		for (const path of ["plans/add-caching.md", "./plans/x.md"]) {
			expect(await toolCall(harness, "write", { path })).toBeUndefined();
			expect(await toolCall(harness, "edit", { path })).toBeUndefined();
		}
	});

	test("blocks writes outside plans/, and non-Markdown or nested paths inside it", async () => {
		const harness = await startEnabled();

		for (const path of [
			"src/index.ts",
			"plans/../src/x.md",
			"plans/../../etc/x.md",
			"/etc/x.md",
			"plans/sub/x.md",
			"plans/x.txt",
			"plans/x.md.bak",
			"plansx/x.md",
			"x.md",
		]) {
			const result = (await toolCall(harness, "write", { path })) as { block: boolean; reason: string };
			expect(result.block).toBe(true);
			expect(result.reason).toContain("plans/");
		}
	});

	test("leaves other tools untouched", async () => {
		const harness = await startEnabled();

		expect(await toolCall(harness, "read", { path: "README.md" })).toBeUndefined();
		expect(await toolCall(harness, "grep", { pattern: "plan" })).toBeUndefined();
		expect(await toolCall(harness, "find", { pattern: "*.ts" })).toBeUndefined();
	});

	test("allows read-only bash without asking", async () => {
		const harness = await startEnabled();

		expect(await toolCall(harness, "bash", { command: 'git status && rg "plan" src' })).toBeUndefined();
		expect(harness.confirmCalls).toEqual([]);
	});

	test("blocks file mutations without asking", async () => {
		const harness = await startEnabled();

		const blocked = (await toolCall(harness, "bash", { command: "git status && rm generated.ts" })) as {
			block: boolean;
			reason: string;
		};

		expect(blocked.block).toBe(true);
		expect(blocked.reason).toContain("Plan Mode");
		expect(blocked.reason).toContain("/plan");
		expect(harness.confirmCalls).toEqual([]);
	});

	test("never asks for confirmation, even for unrecognized commands", async () => {
		const harness = await startEnabled();

		for (const command of ["npm test", "bun test", "cd src && rg foo", "sed -n '1,50p' f", "env"]) {
			expect(await toolCall(harness, "bash", { command })).toBeUndefined();
		}
		expect(harness.confirmCalls).toEqual([]);
	});

	test("blocked commands never ask either, with or without a UI", async () => {
		const harness = await startEnabled();

		for (const options of [{}, { hasUI: false }]) {
			const blocked = (await toolCall(harness, "bash", { command: "rm -rf /" }, options)) as {
				block: boolean;
				reason: string;
			};
			expect(blocked.block).toBe(true);
			expect(blocked.reason).toContain("/plan");
		}
		expect(harness.confirmCalls).toEqual([]);
	});

	test("bash is unguarded while Plan Mode is off", async () => {
		const harness = setup();

		expect(await toolCall(harness, "bash", { command: "rm generated.ts" })).toBeUndefined();
		expect(harness.confirmCalls).toEqual([]);
	});
});

describe("prompt cache preservation", () => {
	test("no transition touches the active tool list", async () => {
		const harness = setup();

		await harness.runCommand();
		await harness.fire("before_agent_start", { systemPromptOptions: { sections: {} } });
		await toolCall(harness, "bash", { command: "ls" });
		await harness.fire("agent_start");
		await harness.runCommand();
		await harness.fire("agent_end");
		await harness.fire("session_tree");
		await harness.fire("session_start");

		expect(harness.state.getActiveToolsCalls).toBe(0);
		expect(harness.state.setActiveToolsCalls).toBe(0);
	});
});
