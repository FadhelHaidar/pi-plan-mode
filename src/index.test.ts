import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import planModeExtension from "./index.ts";
import { isPlanDocumentPath } from "./plan-path.ts";
import { PLAN_MODE_TEXT } from "./prompt.ts";

// biome-ignore lint/suspicious/noExplicitAny: the mock receives Pi's event/handler union shapes.
type AnyHandler = (event: any, ctx: any) => any;
type CommandHandler = (args: string, ctx: any) => any;
type ShortcutHandler = (ctx: any) => any;

type BranchEntry = Record<string, unknown>;

type Status = { key: string; text: string | undefined };

type HarnessState = {
	branch: BranchEntry[];
	confirmAnswer: boolean;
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

	const state: HarnessState = {
		branch: [],
		confirmAnswer: true,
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
	test("registers the /plan command and the alt+p shortcut", () => {
		const harness = setup();
		expect(harness.commandNames()).toEqual(["plan"]);
		expect(harness.shortcutNames()).toEqual(["alt+p"]);
	});

	test("does not claim shift+tab, which cycles thinking effort", () => {
		const harness = setup();
		expect(harness.shortcutNames()).not.toContain("shift+tab");
	});

	test("/plan and alt+p drive the same toggle", async () => {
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

	test("plan document paths are resolved, not string-matched", () => {
		expect(isPlanDocumentPath("/proj", "plans/x.md")).toBe(true);
		expect(isPlanDocumentPath("/proj", "/proj/plans/x.md")).toBe(true);
		expect(isPlanDocumentPath("/proj", "plans/../plans/x.md")).toBe(true);
		expect(isPlanDocumentPath("/proj", "plans/../src/x.md")).toBe(false);
		expect(isPlanDocumentPath("/proj", "/etc/x.md")).toBe(false);
		expect(isPlanDocumentPath("/proj", "plans/sub/x.md")).toBe(false);
		expect(isPlanDocumentPath("/proj", "")).toBe(false);
		expect(isPlanDocumentPath("/proj", undefined)).toBe(false);
		expect(isPlanDocumentPath("/proj", 42)).toBe(false);
		expect(isPlanDocumentPath("", "plans/x.md")).toBe(false);
	});

	test("plan document containment survives symlinks", () => {
		const root = mkdtempSync(join(tmpdir(), "plan-mode-symlink-"));
		try {
			// plans/ itself is a symlink out of the project.
			symlinkSync("/etc", join(root, "plans"));
			expect(isPlanDocumentPath(root, "plans/x.md")).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("an existing plan file that is a symlink is refused, a real file is allowed", () => {
		const root = mkdtempSync(join(tmpdir(), "plan-mode-symlink-"));
		try {
			mkdirSync(join(root, "plans"));
			symlinkSync("/etc", join(root, "plans", "link.md"));
			expect(isPlanDocumentPath(root, "plans/link.md")).toBe(false);

			// A not-yet-created plan document is the normal case and must stay writable.
			expect(isPlanDocumentPath(root, "plans/new.md")).toBe(true);

			writeFileSync(join(root, "plans", "real.md"), "# plan");
			expect(isPlanDocumentPath(root, "plans/real.md")).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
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
