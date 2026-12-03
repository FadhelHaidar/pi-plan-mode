import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { availableChords, occupiedChords, readChoice, resolveShortcut, usesWindowsKeys, writeChoice } from "./shortcut.ts";

let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-plan-mode-shortcut-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function bindings(config: Record<string, unknown>): void {
	writeFileSync(join(dir, "keybindings.json"), JSON.stringify(config));
}

describe("plan mode shortcut", () => {
	test("defaults to alt+p wherever no binding holds it, and to nothing where Pi does", () => {
		expect(resolveShortcut(dir, false)).toBe("alt+p");
		expect(resolveShortcut(dir, true)).toBeNull();
		// Freeing alt+p is enough to get the default back, without running the command.
		bindings({ "app.model.cycleBackward": "alt+m" });
		expect(resolveShortcut(dir, true)).toBe("alt+p");
	});

	test("a stored choice wins over the default", () => {
		writeChoice(dir, "alt+w");
		expect(resolveShortcut(dir, false)).toBe("alt+w");
		expect(resolveShortcut(dir, true)).toBe("alt+w");
	});

	test("a stored nothing keeps the shortcut unset everywhere", () => {
		writeChoice(dir, null);
		expect(readChoice(dir)).toBeNull();
		expect(resolveShortcut(dir, false)).toBeNull();
	});

	test("an unknown stored value falls back to the default instead of registering junk", () => {
		writeFileSync(join(dir, "pi-plan-mode.json"), JSON.stringify({ shortcut: "shift+p" }));
		expect(readChoice(dir)).toBeUndefined();
		expect(resolveShortcut(dir, false)).toBe("alt+p");
	});

	test("alt+p is offered on Windows only once the user moves the model cycle", () => {
		expect(availableChords(true, {})).toEqual(["alt+o", "alt+n", "alt+w"]);
		bindings({ "app.model.cycleBackward": "alt+m" });
		expect(availableChords(true, { "app.model.cycleBackward": "alt+m" })).toContain("alt+p");
		expect(resolveShortcut(dir, true)).toBe("alt+p");
	});

	test("a chord the user bound elsewhere is never offered or registered", () => {
		bindings({ "app.editor.external": ["alt+o"] });
		expect(availableChords(false, { "app.editor.external": ["alt+o"] })).not.toContain("alt+o");
		expect(occupiedChords(false, { "app.editor.external": ["alt+o"] }).has("alt+o")).toBe(true);

		writeChoice(dir, "alt+o");
		expect(resolveShortcut(dir, false)).toBeNull();
	});

	test("an unreadable keybindings file neither throws nor blocks the default", () => {
		writeFileSync(join(dir, "keybindings.json"), "{ broken");
		expect(availableChords(false, {})).toContain("alt+p");
		expect(resolveShortcut(dir, false)).toBe("alt+p");
	});

	test("writes a file the next load can read back", () => {
		writeChoice(dir, "alt+n");
		expect(JSON.parse(readFileSync(join(dir, "pi-plan-mode.json"), "utf-8"))).toEqual({ shortcut: "alt+n" });
		expect(readChoice(dir)).toBe("alt+n");
	});

	test("shift+tab is offered only once the typing cycle moves off it", () => {
		expect(availableChords(false, {})).not.toContain("shift+tab");
		expect(resolveShortcut(dir, false)).toBe("alt+p");

		bindings({ "app.thinking.cycle": "alt+t" });
		expect(availableChords(false, { "app.thinking.cycle": "alt+t" })).toContain("shift+tab");

		writeChoice(dir, "shift+tab");
		expect(resolveShortcut(dir, false)).toBe("shift+tab");
	});

	test("a stored shift+tab is ignored while Pi still owns the key", () => {
		writeChoice(dir, "shift+tab");
		expect(resolveShortcut(dir, false)).toBeNull();
	});

	test("follows Pi's platform rule for Windows keys", () => {
		expect(usesWindowsKeys("win32", {})).toBe(true);
		expect(usesWindowsKeys("linux", { WSL_DISTRO_NAME: "Ubuntu" })).toBe(true);
		expect(usesWindowsKeys("darwin", { WSL_DISTRO_NAME: "Ubuntu" })).toBe(false);
	});
});
