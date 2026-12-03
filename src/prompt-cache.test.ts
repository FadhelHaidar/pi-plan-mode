import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import planModeExtension from "./index.ts";

/**
 * These tests exercise Pi's own prompt-section builder and differ, not a reimplementation,
 * so they fail if a future Pi changes how sections are wrapped or patched.
 *
 * `dist/core/system-prompt.js` is not in the package's `exports` map, so resolve the file
 * through the installed package instead of importing a subpath.
 */
const require = createRequire(import.meta.url);
const piPackageJson = require.resolve("@earendil-works/pi-coding-agent/package.json");
const systemPromptPath = join(dirname(piPackageJson), "dist", "core", "system-prompt.js");

type Sections = Record<string, string>;

const { buildSystemPromptSections, diffSystemPromptSections } = (await import(systemPromptPath)) as {
	buildSystemPromptSections: (options: unknown) => Sections;
	diffSystemPromptSections: (previous: Sections, current: Sections) => Record<string, string | null> | undefined;
};

/** Prompt inputs resembling a real session, with tool declarations the prefix depends on. */
function baseOptions(): Record<string, unknown> {
	return {
		selectedTools: ["read", "bash", "edit", "write"],
		toolSnippets: { read: "read files", bash: "run commands", edit: "edit files", write: "write files" },
		cwd: "/proj",
	};
}

type Harness = {
	fireBeforeAgentStart: (options: Record<string, unknown>) => Promise<void>;
	toggle: () => Promise<void>;
};

function setup(): Harness {
	const handlers = new Map<string, ((event: never, ctx: ExtensionContext) => unknown)[]>();
	const commands = new Map<string, (args: string, ctx: ExtensionContext) => unknown>();

	const pi = {
		registerCommand(name: string, options: { handler: (args: string, ctx: ExtensionContext) => unknown }) {
			commands.set(name, options.handler);
		},
		registerShortcut() {},
		on(event: string, handler: (event: never, ctx: ExtensionContext) => unknown) {
			const existing = handlers.get(event) ?? [];
			existing.push(handler);
			handlers.set(event, existing);
		},
		appendEntry() {},
	};

	planModeExtension(pi as never);

	const ctx = {
		cwd: "/proj",
		hasUI: true,
		ui: { setStatus() {}, theme: { fg: (_color: string, text: string) => text } },
		sessionManager: { getBranch: () => [] },
	} as unknown as ExtensionContext;

	return {
		async fireBeforeAgentStart(options) {
			for (const handler of handlers.get("before_agent_start") ?? []) {
				await handler({ systemPromptOptions: options } as never, ctx);
			}
		},
		async toggle() {
			await commands.get("plan")?.("", ctx);
		},
	};
}

describe("prompt cache: the cached prefix survives toggling on every provider", () => {
	// Pi collapses mid-conversation system messages into the leading prompt, or lifts that
	// prompt into a provider-specific field (Google systemInstruction, Bedrock system). So
	// the only safe invariant is that toggling changes NO system prompt content whatsoever.
	test("enabling and disabling emit no system prompt patch at all", async () => {
		const harness = setup();
		const installedOptions = baseOptions();
		await harness.fireBeforeAgentStart(installedOptions);
		const installed = buildSystemPromptSections(installedOptions);

		for (let i = 0; i < 3; i++) {
			await harness.toggle();
			const options = baseOptions();
			await harness.fireBeforeAgentStart(options);
			const sections = buildSystemPromptSections(options);

			// undefined means Pi emits no system message and the head is untouched.
			expect(diffSystemPromptSections(installed, sections)).toBeUndefined();
			expect(Object.values(sections).join("\n")).toBe(Object.values(installed).join("\n"));
		}
	});

	test("the first turn installs the protocol, and it is identical across sessions", () => {
		const first = buildSystemPromptSections(baseOptions());
		const second = buildSystemPromptSections(baseOptions());
		expect(diffSystemPromptSections(first, second)).toBeUndefined();
	});

	test("steady-state turns never change the prompt", async () => {
		const harness = setup();
		await harness.toggle();

		const first = baseOptions();
		await harness.fireBeforeAgentStart(first);
		const firstSections = buildSystemPromptSections(first);

		const second = baseOptions();
		await harness.fireBeforeAgentStart(second);
		const secondSections = buildSystemPromptSections(second);

		expect(diffSystemPromptSections(firstSections, secondSections)).toBeUndefined();
	});

	test("tool declarations are never modified by a toggle", async () => {
		const harness = setup();
		await harness.toggle();

		const options = baseOptions();
		await harness.fireBeforeAgentStart(options);

		expect(options.selectedTools).toEqual(["read", "bash", "edit", "write"]);
		expect(options.forceSystemPrompt).toBeUndefined();
	});
});
