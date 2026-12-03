/**
 * Plan Mode extension for Pi.
 *
 * A compact read-only planning mode: a footer badge, a `/plan` command plus a
 * `alt+p` shortcut, a `plan_mode` system-prompt section, and a two-layer tool guard
 * (write/edit blocked, bash classified). Toggling never changes the active tool list, so
 * the prompt cache is preserved; leaving the mode removes the section again and leaves
 * ordinary Pi untouched.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { classifyCommand } from "./command-policy.ts";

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

/**
 * Static plan-mode protocol, installed once and never mutated afterwards.
 *
 * Cache rationale: every provider API Pi supports either collapses mid-conversation system
 * messages back into the leading prompt (`collapseSystemMessages`) or lifts that prompt into
 * a dedicated request field (Google `systemInstruction`, Bedrock `system`). Mutating a system
 * section at toggle time therefore rewrites the head on all of them and invalidates the
 * prefix KV cache — exact-match, so even a one-token change costs the whole tail.
 *
 * So this text stays constant and conditional, and state is signalled by an appended user
 * message instead (see `planModeStatusMessage`), which no provider folds into the head.
 */
export const PLAN_MODE_TEXT = `Plan Mode protocol. This protocol is inert unless a later message says Plan Mode is ACTIVE.

When a message says <plan_mode_status>ACTIVE</plan_mode_status>, you are planning, not implementing:
- Inspect and analyze the codebase: read files, search, and run read-only commands.
- Ask clarifying questions when the request is ambiguous or a decision changes the design.
- Produce a concrete, actionable implementation plan: name the files, functions, and order of changes.
- Save the plan as a Markdown file inside the plans/ directory (for example plans/add-caching.md). That directory is the one place you may write. Do not create or change any other file.
- Present the plan to the user and explicitly ask whether it is correct and complete before expecting to implement it. If the user asks for changes, update the plan file and ask again.
- Do not execute the plan until the user leaves Plan Mode. If the user approves the plan, tell them to run /plan or press alt+p, then stop and wait.
- The write and edit tools are blocked outside plans/. Bash commands that write to the filesystem are blocked too: file-writing redirections and known mutating commands. Everything else runs without asking.

When a message says <plan_mode_status>INACTIVE</plan_mode_status>, or when no status message is present, Plan Mode is off: work normally, with no restrictions from this protocol.`;

/**
 * Appended as a user message at the tail of the conversation, never in the system prompt.
 * `convertToLlm` maps role "custom" to role "user" without touching the head, so this is the
 * only channel that changes plan state without invalidating the cached prefix.
 */
function planModeStatusMessage(enabled: boolean): string {
	return `<plan_mode_status>${enabled ? "ACTIVE" : "INACTIVE"}</plan_mode_status>`;
}

/**
 * A plan document is the one file the agent may write while planning. The check is done on
 * the resolved path, not the raw argument, so `plans/../src/x.ts`, an absolute path outside
 * the project, or a `plans` symlink pointing elsewhere cannot escape it.
 */
/**
 * Resolve symlinks for a path that may not exist yet: canonicalize the deepest existing
 * ancestor and re-append the rest lexically. `realpathSync` alone throws on a missing
 * component, and a lexical fallback would let a dangling symlink pass containment.
 */
function canonicalizeDeepestExisting(path: string): string {
	let current = path;
	const missing: string[] = [];

	for (;;) {
		try {
			return resolve(realpathSync(current), ...missing.reverse());
		} catch {
			const parent = dirname(current);
			if (parent === current) return path;
			missing.push(basename(current));
			current = parent;
		}
	}
}

/** True only for an existing symlink, including a dangling one. */
function isSymlink(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

export function isPlanDocumentPath(cwd: string, inputPath: unknown): boolean {
	if (typeof cwd !== "string" || cwd === "") return false;
	if (typeof inputPath !== "string" || inputPath.trim() === "") return false;
	if (!inputPath.toLowerCase().endsWith(".md")) return false;

	const absolute = isAbsolute(inputPath) ? resolve(inputPath) : resolve(cwd, inputPath);
	const filename = absolute.split(sep).pop() ?? "";

	// No plan document needs to be a symlink, so an existing one—dangling or not—is refused.
	// Checking lstat rather than realpath is what catches a link to a nonexistent target.
	if (isSymlink(absolute)) return false;

	// The project root is the trust anchor. Canonicalize it and plans/ independently, then
	// require plans/ to really be a direct child of the project: canonicalizing both sides
	// of the containment check would make a symlinked plans/ compare equal to its target.
	const projectRoot = canonicalizeDeepestExisting(resolve(cwd));
	const plansRoot = canonicalizeDeepestExisting(resolve(cwd, "plans"));
	if (relative(projectRoot, plansRoot) !== "plans") return false;

	// Resolve the parent, not the file: a new plan document does not exist yet.
	const parent = canonicalizeDeepestExisting(dirname(absolute));
	const rel = relative(plansRoot, resolve(parent, filename));
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
	// Only direct children of plans/, not nested directories.
	if (rel.includes(sep) || rel.includes("/")) return false;

	return true;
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

	pi.registerShortcut("alt+p", {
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
				reason: `Plan Mode is active: only Markdown plan documents directly inside plans/ may be written. Save the plan there, or ask the user to run /plan (alt+p) to leave Plan Mode before changing other files.`,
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
