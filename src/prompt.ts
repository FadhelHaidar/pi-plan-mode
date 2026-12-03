/**
 * The text this extension puts in the model's prompt.
 *
 * This is the tuning surface: change wording here, not in the wiring. The only hard rule is
 * that `PLAN_MODE_TEXT` stays byte-identical while a session runs (see the cache rationale
 * below), because the cached prefix is matched exactly.
 */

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
export function planModeStatusMessage(enabled: boolean): string {
	return `<plan_mode_status>${enabled ? "ACTIVE" : "INACTIVE"}</plan_mode_status>`;
}
