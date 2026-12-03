/**
 * Plan Mode extension for Pi.
 *
 * A compact read-only planning mode: a footer badge, a `/plan` command plus a
 * `shift+tab` shortcut, a `plan_mode` system-prompt section, and a two-layer tool guard
 * (write/edit blocked, bash classified). Toggling never changes the active tool list, so
 * the prompt cache is preserved; leaving the mode removes the section again and leaves
 * ordinary Pi untouched.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { classifyCommand } from "./command-policy.ts";

/** Footer status key; also the custom session entry type that persists the mode. */
const PLAN_MODE_KEY = "plan-mode";

const BADGE = "⏸ PLAN";

export const PLAN_MODE_TEXT = `Plan Mode is active. You are planning, not implementing.

- Inspect and analyze the codebase: read files, search, and run read-only commands.
- Ask clarifying questions when the request is ambiguous or a decision changes the design.
- Produce a concrete, actionable implementation plan: name the files, functions, and order of changes.
- Do not modify files and do not execute the plan until the user leaves Plan Mode with /plan.
- The write and edit tools are blocked. Bash is restricted by a read-only policy: a short allowlist runs without asking, commands that can modify files are blocked, and anything unrecognized needs the user's confirmation.`;

export default function planModeExtension(pi: ExtensionAPI): void {
	let enabled = false;
	let agentActive = false;
	let queuedEnabled: boolean | undefined;

	function refreshBadge(ctx: ExtensionContext): void {
		ctx.ui.setStatus(PLAN_MODE_KEY, enabled ? BADGE : undefined);
	}

	/** Apply an enabled state: it is the only persisted fact about the mode. */
	function applyEnabled(ctx: ExtensionContext, next: boolean): void {
		enabled = next;
		pi.appendEntry(PLAN_MODE_KEY, { enabled });
		refreshBadge(ctx);
	}

	/**
	 * Restore from the active branch only. `getBranch()` follows `/tree` navigation, so an
	 * abandoned branch's toggle cannot leak into the current one.
	 */
	function readPersistedEnabled(ctx: ExtensionContext): boolean {
		const branch = ctx.sessionManager.getBranch();
		for (let index = branch.length - 1; index >= 0; index -= 1) {
			const entry = branch[index];
			if (entry.type !== "custom" || entry.customType !== PLAN_MODE_KEY) continue;
			const persisted = (entry.data as { enabled?: unknown } | undefined)?.enabled;
			return typeof persisted === "boolean" ? persisted : false;
		}
		return false;
	}

	function restore(ctx: ExtensionContext): void {
		agentActive = false;
		queuedEnabled = undefined;
		enabled = readPersistedEnabled(ctx);
		refreshBadge(ctx);
	}

	function toggle(ctx: ExtensionContext): void {
		if (agentActive) {
			// Mid-run toggles stay silent: no guard, badge, or prompt change until agent_end.
			const next = !(queuedEnabled ?? enabled);
			queuedEnabled = next === enabled ? undefined : next;
			return;
		}
		applyEnabled(ctx, !enabled);
	}

	pi.registerCommand("plan", {
		description: "Toggle Plan Mode (read-only exploration)",
		handler: async (_args, ctx) => {
			toggle(ctx);
		},
	});

	pi.registerShortcut("shift+tab", {
		description: "Toggle Plan Mode",
		handler: (ctx) => {
			toggle(ctx);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		restore(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		restore(ctx);
	});

	pi.on("agent_start", async () => {
		agentActive = true;
	});

	pi.on("agent_end", async (_event, ctx) => {
		agentActive = false;
		if (queuedEnabled === undefined) return;
		const next = queuedEnabled;
		queuedEnabled = undefined;
		applyEnabled(ctx, next);
	});

	pi.on("before_agent_start", async (event) => {
		const sections = event.systemPromptOptions.sections ?? (event.systemPromptOptions.sections = {});
		if (enabled) {
			sections.plan_mode = PLAN_MODE_TEXT;
			return;
		}
		delete sections.plan_mode;
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!enabled) return;

		if (event.toolName === "write" || event.toolName === "edit") {
			return {
				block: true,
				reason: `Plan Mode is active: the ${event.toolName} tool is blocked. Run /plan to leave Plan Mode before changing files.`,
			};
		}

		if (event.toolName !== "bash") return;

		const { command } = event.input as { command?: unknown };
		const text = typeof command === "string" ? command : "";
		const verdict = classifyCommand(text);

		if (verdict === "allow") return;

		if (verdict === "block") {
			return {
				block: true,
				reason: `Plan Mode blocked this command because it can modify files. Run /plan to leave Plan Mode first.\nCommand: ${text}`,
			};
		}

		if (!ctx.hasUI) {
			return {
				block: true,
				reason: `Plan Mode cannot ask for confirmation because no UI is available. Run /plan to leave Plan Mode first.\nCommand: ${text}`,
			};
		}

		const approved = await ctx.ui.confirm("Plan Mode: Allow command?", text);
		if (approved) return;

		return {
			block: true,
			reason: `Plan Mode blocked this command: the user did not approve it.\nCommand: ${text}`,
		};
	});
}
