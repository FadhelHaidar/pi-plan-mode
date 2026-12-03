/**
 * The Plan Mode shortcut: where the choice is stored, and which chords are safe to offer.
 *
 * Pi's own keybinding ids win over extension shortcuts, so a chord that Pi reserves is not
 * merely risky — registering it is skipped outright. The vetted list below holds chords that
 * are no Pi default on any platform, that the key matcher resolves without the Kitty protocol,
 * and that are not a `ctrl+alt` chord (AltGr on Windows), and that no known installed extension
 * claims — `alt+w` is left out because pi-btw's width toggle owns it. `shift+tab` is on the list
 * only for the machines where the thinking cycle moved off it; `occupiedChords` keeps it
 * unofferable otherwise. Anything outside the list is never registered: the picker makes a bad
 * chord unrepresentable instead of validating it later.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const VETTED_SHORTCUTS = ["alt+p", "alt+o", "alt+n", "shift+tab"];

/** Pi binds alt+p to the backward model cycle on Windows and WSL, where it is also reserved. */
const WINDOWS_RESERVED = "alt+p";
/** Pi binds shift+tab to the thinking cycle everywhere, where it is also reserved. */
const THINKING_RESERVED = "shift+tab";

export type Choice = string | null;

/** Pi's own platform rule: Windows shells and WSL both get the Windows keybindings. */
export function usesWindowsKeys(platform = process.platform, env = process.env): boolean {
	if (platform === "win32") return true;
	if (platform !== "linux") return false;
	if (env.WSL_DISTRO_NAME || env.WSL_INTEROP || env.WSLENV) return true;
	try {
		return /microsoft|wsl/i.test(readFileSync("/proc/version", "utf-8"));
	} catch {
		return false;
	}
}

function agentDirPath(env: NodeJS.ProcessEnv): string {
	return env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
	return agentDirPath(env);
}

function configPath(dir: string): string {
	return join(dir, "pi-plan-mode.json");
}

function chordsOf(value: unknown): string[] {
	const list = Array.isArray(value) ? value : [value];
	return list.filter((key): key is string => typeof key === "string").map((key) => key.toLowerCase());
}

/** The user's own keybindings, for the chords they occupy. Unreadable means empty. */
export function readUserKeybindings(dir: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(dir, "keybindings.json"), "utf-8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
		return parsed as Record<string, unknown>;
	} catch {
		return {};
	}
}

/** Chords another binding already holds here: Pi's reserved default, or anything the user bound. */
export function occupiedChords(windowsKeys: boolean, userKeybindings: Record<string, unknown>): Set<string> {
	const occupied = new Set(Object.values(userKeybindings).flatMap(chordsOf));
	// Each chord is free only where the user moved Pi's own binding away from it.
	if (windowsKeys && !("app.model.cycleBackward" in userKeybindings)) occupied.add(WINDOWS_RESERVED);
	if (!("app.thinking.cycle" in userKeybindings)) occupied.add(THINKING_RESERVED);
	return occupied;
}

/** What the picker may offer here: vetted chords minus the ones another binding holds. */
export function availableChords(windowsKeys: boolean, userKeybindings: Record<string, unknown>): string[] {
	const occupied = occupiedChords(windowsKeys, userKeybindings);
	return VETTED_SHORTCUTS.filter((chord) => !occupied.has(chord));
}

/** The stored choice; `undefined` when the user never chose. */
export function readChoice(dir: string): Choice | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(configPath(dir), "utf-8"));
		const value = (parsed as { shortcut?: unknown } | null)?.shortcut;
		if (value === null) return null;
		if (typeof value === "string" && VETTED_SHORTCUTS.includes(value)) return value;
		return undefined;
	} catch {
		return undefined;
	}
}

export function writeChoice(dir: string, choice: Choice): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(configPath(dir), `${JSON.stringify({ shortcut: choice }, null, 2)}\n`);
}

/**
 * The chord to register: the user's choice when it is still free, otherwise alt+p wherever no
 * binding holds it — Pi keeps alt+p for the model cycle on Windows and WSL until it is moved.
 */
export function resolveShortcut(dir: string, windowsKeys: boolean): string | null {
	const occupied = occupiedChords(windowsKeys, readUserKeybindings(dir));
	const chosen = readChoice(dir);
	const chord = chosen === undefined ? (occupied.has(WINDOWS_RESERVED) ? null : WINDOWS_RESERVED) : chosen;
	if (chord === null) return null;
	return occupied.has(chord) ? null : chord;
}
