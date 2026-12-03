/**
 * Plan Mode extension for Pi.
 *
 * This file is the wiring only: the `/plan` command, the `/plan-mode-keybind` command, the
 * chosen shortcut, the footer badge, the session state, and the tool guard. The prompt text
 * lives in `prompt.ts` and the write boundary lives in `plan-path.ts`.
 *
 * Toggling never changes the active tool list, so the prompt cache is preserved; leaving
 * the mode removes the section again and leaves ordinary Pi untouched.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";

import { classifyCommand } from "./command-policy.ts";
import { isPlanDocumentPath } from "./plan-path.ts";
import { PLAN_MODE_TEXT, planModeStatusMessage } from "./prompt.ts";
import { agentDir, availableChords, readChoice, readUserKeybindings, resolveShortcut, usesWindowsKeys, writeChoice } from "./shortcut.ts";

/** Footer status key; also the custom session entry type that persists the mode. */
const PLAN_MODE_KEY = "plan-mode";

/** Footer badge word; lowercase to sit with the footer's other labels. */
const BADGE_WORD = "plan";

/**
 * Footer badge. `setStatus` takes a string, so the theme is resolved here and the footer caches
 * the result: a live theme switch only repaints on the next refresh (see the agent_start handler).
 */
function formatBadge(theme: Theme, enabled: boolean, pending: boolean | undefined): string {
	const current = enabled
		? theme.fg("warning", `⏸ ${BADGE_WORD}`) // active
		: theme.fg("muted", BADGE_WORD); // off, a queued enable is pending
	if (pending === undefined) return current;
	return current + theme.fg("dim", ` → ${pending ? "on" : "off"}`);
}

export default function planModeExtension(pi: ExtensionAPI): void {
	let enabled = false;
	let agentActive = false;
	let queuedEnabled: boolean | undefined;
	/** Last state told to the model, so only real transitions append a message. */
	let lastSignalledEnabled: boolean | undefined;

	function refreshBadge(ctx: ExtensionContext): void {
		// Off with nothing queued shows nothing, as before.
		if (!enabled && queuedEnabled === undefined) {
			ctx.ui.setStatus(PLAN_MODE_KEY, undefined);
			return;
		}
		ctx.ui.setStatus(PLAN_MODE_KEY, formatBadge(ctx.ui.theme, enabled, queuedEnabled));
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
		// A new branch or a resumed session may have compacted the status message away, so
		// the next turn re-announces the restored state at the tail.
		lastSignalledEnabled = undefined;
		refreshBadge(ctx);
	}

	function toggle(ctx: ExtensionContext): void {
		if (agentActive) {
			// A mid-run toggle only repaints the badge with the pending intent; the guard, the
			// persisted state, and the prompt still change at agent_end.
			const next = !(queuedEnabled ?? enabled);
			queuedEnabled = next === enabled ? undefined : next;
			refreshBadge(ctx); // show the intent now; agent_end applies it and repaints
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

	const shortcut = resolveShortcut(agentDir(), usesWindowsKeys());
	if (shortcut !== null) {
		pi.registerShortcut(shortcut as Parameters<ExtensionAPI["registerShortcut"]>[0], {
			description: "Toggle Plan Mode",
			handler: (ctx) => {
				toggle(ctx);
			},
		});
	}

	pi.registerCommand("plan-mode-keybind", {
		description: "Choose the Plan Mode shortcut (applies after /reload)",
		handler: async (_args, ctx) => {
			const dir = agentDir();
			const current = readChoice(dir);
			const labels = availableChords(usesWindowsKeys(), readUserKeybindings(dir)).map((chord) =>
				chord === current ? `${chord} (current)` : chord,
			);
			labels.push("none — use /plan only");

			const picked = await ctx.ui.select("Plan Mode shortcut · applies after /reload", labels);
			if (picked === undefined) return;

			const chord = picked === "none — use /plan only" ? null : picked.replace(" (current)", "");
			writeChoice(dir, chord);
			ctx.ui.notify(
				chord === null
					? "Plan Mode shortcut cleared; /plan still toggles. Run /reload to apply."
					: `Plan Mode will use ${chord}. Run /reload to apply — if it does not respond, Pi already holds that key.`,
				"info",
			);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		restore(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		restore(ctx);
	});

	pi.on("agent_start", async (_event, ctx) => {
		agentActive = true;
		refreshBadge(ctx); // repaint in case the theme changed between runs
	});

	pi.on("agent_end", async (_event, ctx) => {
		agentActive = false;
		if (queuedEnabled === undefined) return;
		const next = queuedEnabled;
		queuedEnabled = undefined;
		applyEnabled(ctx, next);
	});

	pi.on("before_agent_start", async (event) => {
		const options = event.systemPromptOptions;
		const sections = options.sections ?? (options.sections = {});

		// Install the protocol once. After that the section is never added, removed, or
		// rewritten, so the leading prompt stays byte-identical across toggles.
		if (sections.plan_mode !== PLAN_MODE_TEXT) sections.plan_mode = PLAN_MODE_TEXT;

		// Signal state at the tail instead. Skipped when nothing changed, so steady-state
		// turns append nothing and the conversation keeps its exact shape.
		if (enabled === lastSignalledEnabled) return;
		lastSignalledEnabled = enabled;

		return {
			message: {
				customType: PLAN_MODE_KEY,
				content: planModeStatusMessage(enabled),
				display: false,
			},
		};
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!enabled) return;

		if (event.toolName === "write" || event.toolName === "edit") {
			if (isPlanDocumentPath(ctx.cwd, (event.input as { path?: unknown }).path)) return;

			return {
				block: true,
				reason: `Plan Mode is active: only Markdown plan documents directly inside plans/ may be written. Save the plan there, or ask the user to run /plan to leave Plan Mode before changing other files.`,
			};
		}

		if (event.toolName !== "bash") return;

		const { command } = event.input as { command?: unknown };
		const text = typeof command === "string" ? command : "";

		if (classifyCommand(text) === "allow") return;

		return {
			block: true,
			reason: `Plan Mode blocked this command because it writes to the filesystem. Run /plan to leave Plan Mode first.\nCommand: ${text}`,
		};
	});
}
