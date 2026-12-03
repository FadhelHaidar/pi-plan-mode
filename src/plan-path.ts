/**
 * The write boundary of Plan Mode: which paths may be written while planning.
 *
 * This module has no dependency on Pi. It is a pure rule over a project root and a tool
 * argument, which makes the security property testable without an extension host.
 */

import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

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

/**
 * A plan document is the one file the agent may write while planning. The check is done on
 * the resolved path, not the raw argument, so `plans/../src/x.ts`, an absolute path outside
 * the project, or a `plans` symlink pointing elsewhere cannot escape it.
 */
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
