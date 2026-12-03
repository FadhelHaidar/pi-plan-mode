import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import { isPlanDocumentPath } from "./plan-path.ts";

describe("plan document containment", () => {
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

});
