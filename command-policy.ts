/**
 * Plan Mode bash policy.
 *
 * Plan Mode exists to stop the agent from changing files, not to supervise commands
 * the user would approve anyway: Pi's own approval mode already covers execution risk.
 * So there are exactly two verdicts. `block` is for commands that write to the
 * filesystem—file-writing redirections and known mutating commands—and `allow` is for
 * everything else, including commands this parser does not recognize.
 *
 * The scanner is quote-aware for two reasons: `rg "a > b" src` must not look like a
 * redirect, and only top-level shell operators split a chain into segments. Shell
 * constructs whose body is data, such as heredocs, are skipped rather than scanned.
 */

type Verdict = "allow" | "block";

type Scan = {
	/** Top-level command segments, each a list of de-quoted words. */
	segments: string[][];
	/** Set when a redirection writes to a real file path. */
	blocked: string | undefined;
};

const BLOCKED_COMMANDS = new Set([
	"rm",
	"mv",
	"cp",
	"chmod",
	"chown",
	"chgrp",
	"tee",
	"dd",
	"truncate",
	"shred",
	"mkfs",
	"mount",
	"umount",
	"ln",
	"mkdir",
	"rmdir",
	"touch",
	"install",
	"patch",
]);

/** Git subcommands that change the working tree, the index, refs, or config. */
const BLOCKED_GIT_SUBCOMMANDS = new Set([
	"add",
	"am",
	"apply",
	"bisect",
	"checkout",
	"cherry-pick",
	"clean",
	"clone",
	"commit",
	"config",
	"fetch",
	"gc",
	"init",
	"merge",
	"mv",
	"pull",
	"push",
	"rebase",
	"reflog",
	"reset",
	"restore",
	"revert",
	"rm",
	"stash",
	"switch",
	"tag",
	"update-index",
	"worktree",
]);

const MUTATING_BRANCH_FLAGS = new Set(["-d", "-D", "-m", "-M", "-c", "-C", "-f"]);

function isSedInPlaceFlag(flag: string): boolean {
	if (flag.startsWith("--")) return flag === "--in-place" || flag.startsWith("--in-place=");
	return /^-[a-zA-Z]*i/.test(flag);
}

function isFindMutationFlag(flag: string): boolean {
	return (
		flag === "-delete" ||
		flag === "-fls" ||
		flag.startsWith("-exec") ||
		flag.startsWith("-ok") ||
		flag.startsWith("-fprint")
	);
}

function isFdExecFlag(flag: string): boolean {
	return flag === "-x" || flag === "-X" || flag === "--exec" || flag === "--exec-batch" || flag.startsWith("--exec=");
}

function isRgPreFlag(flag: string): boolean {
	return (
		flag === "--pre" ||
		flag === "--pre-glob" ||
		flag.startsWith("--pre=") ||
		flag.startsWith("--pre-glob=")
	);
}

/** `-c` may carry an arbitrary config override; `--output` writes a file. */
function isWritingGitFlag(flag: string): boolean {
	if (flag === "--output" || flag.startsWith("--output=")) return true;
	if (flag === "--exec-path" || flag.startsWith("--exec-path=")) return true;
	return flag.startsWith("-c");
}

function classifyGit(args: string[]): Verdict {
	// `git <subcommand> --help` only opens documentation.
	if (args.some((arg) => arg === "--help" || arg === "-h")) return "allow";
	if (args.some(isWritingGitFlag)) return "block";

	const subcommandIndex = args.findIndex((arg) => !arg.startsWith("-"));
	if (subcommandIndex === -1) return "allow";
	const subcommand = args[subcommandIndex];
	if (BLOCKED_GIT_SUBCOMMANDS.has(subcommand)) return "block";

	if (subcommand === "branch") {
		const branchArgs = args.slice(subcommandIndex + 1);
		if (branchArgs.some((arg) => MUTATING_BRANCH_FLAGS.has(arg))) return "block";
		// `-l`/`--list` only lists; any other positional argument creates a branch.
		const positional = branchArgs.filter((arg) => !arg.startsWith("-"));
		const listing = branchArgs.some((arg) => arg === "-l" || arg === "--list");
		if (!listing && positional.length > 0) return "block";
	}

	if (subcommand === "remote") {
		const action = args.slice(subcommandIndex + 1).find((arg) => !arg.startsWith("-"));
		// Bare `remote` and `remote -v` list; add/remove/rename/set-url mutate config.
		if (action !== undefined) return "block";
	}

	return "allow";
}

function classifySegment(words: string[]): Verdict {
	const name = words[0];
	if (name === undefined) return "allow";

	const args = words.slice(1);
	if (BLOCKED_COMMANDS.has(name)) return "block";
	if (name === "git") return classifyGit(args);
	if (name === "sed") return args.some(isSedInPlaceFlag) ? "block" : "allow";
	if (name === "find" && args.some(isFindMutationFlag)) return "block";
	if (name === "fd" && args.some(isFdExecFlag)) return "block";
	if (name === "rg" && args.some(isRgPreFlag)) return "block";

	return "allow";
}

/**
 * Split shell text into top-level segments, tracking quotes, escapes, and redirections
 * in one pass. Quoted operators stay inside their word.
 */
function scanCommand(command: string): Scan {
	const segments: string[][] = [];
	let words: string[] = [];
	let word: string | null = null;
	let quote: "'" | '"' | null = null;
	let blocked: string | undefined;

	function startWord(): void {
		if (word === null) word = "";
	}

	function pushChar(char: string): void {
		startWord();
		word += char;
	}

	function endWord(): void {
		if (word !== null) {
			words.push(word);
			word = null;
		}
	}

	function endSegment(): void {
		endWord();
		if (words.length > 0) {
			segments.push(words);
			words = [];
		}
	}

	/** Read one quote-aware word starting at `from`; stops at whitespace and shell operators. */
	function readWord(from: number): { text: string; end: number } | null {
		let cursor = from;
		let text = "";
		let started = false;

		while (cursor < command.length) {
			const char = command[cursor];

			if (char === "'") {
				started = true;
				cursor += 1;
				while (cursor < command.length && command[cursor] !== "'") {
					text += command[cursor];
					cursor += 1;
				}
				if (command[cursor] === "'") cursor += 1;
				continue;
			}

			if (char === '"') {
				started = true;
				cursor += 1;
				while (cursor < command.length && command[cursor] !== '"') {
					if (command[cursor] === "\\" && cursor + 1 < command.length) {
						text += command[cursor + 1];
						cursor += 2;
						continue;
					}
					text += command[cursor];
					cursor += 1;
				}
				if (command[cursor] === '"') cursor += 1;
				continue;
			}

			if (char === "\\" && cursor + 1 < command.length) {
				started = true;
				text += command[cursor + 1];
				cursor += 2;
				continue;
			}

			if (
				char === " " ||
				char === "\t" ||
				char === "\r" ||
				char === "\n" ||
				char === ">" ||
				char === "<" ||
				char === "|" ||
				char === "&" ||
				char === ";" ||
				char === "(" ||
				char === ")"
			) {
				break;
			}

			started = true;
			text += char;
			cursor += 1;
		}

		return started ? { text, end: cursor } : null;
	}

	function skipSpaces(from: number): number {
		let cursor = from;
		while (cursor < command.length && (command[cursor] === " " || command[cursor] === "\t" || command[cursor] === "\r")) {
			cursor += 1;
		}
		return cursor;
	}

	/**
	 * Skip a heredoc body. The body is data, not commands: it must not be scanned for
	 * redirections or mutating commands.
	 */
	function skipHeredocBody(delimiter: string, from: number): number {
		let cursor = from;
		while (cursor < command.length) {
			const lineEnd = command.indexOf("\n", cursor);
			const end = lineEnd === -1 ? command.length : lineEnd;
			const line = command.slice(cursor, end).replace(/^\t+/, "");
			if (line === delimiter) return end;
			cursor = lineEnd === -1 ? command.length : lineEnd + 1;
		}
		return command.length;
	}

	/** Consume a file-writing redirection; `/dev/null` discards output instead of creating a file. */
	function readWriteTarget(operator: string, from: number): number {
		const target = readWord(skipSpaces(from));
		if (target === null) return skipSpaces(from);
		if (target.text !== "/dev/null") blocked = `redirection "${operator}" writes to "${target.text}"`;
		return target.end;
	}

	// A numeric word directly in front of a redirection is that redirection's fd, not an argument.
	function dropFdPrefix(): void {
		if (word !== null && /^\d+$/.test(word)) word = null;
		endWord();
	}

	let index = 0;
	while (index < command.length) {
		const char = command[index];

		if (quote === "'") {
			if (char === "'") quote = null;
			else pushChar(char);
			index += 1;
			continue;
		}

		if (quote === '"') {
			if (char === '"') {
				quote = null;
				index += 1;
				continue;
			}
			if (char === "\\" && index + 1 < command.length) {
				pushChar(command[index + 1]);
				index += 2;
				continue;
			}
			pushChar(char);
			index += 1;
			continue;
		}

		if (char === "\\") {
			if (index + 1 < command.length) {
				pushChar(command[index + 1]);
				index += 2;
				continue;
			}
			index += 1;
			continue;
		}

		if (char === "'" || char === '"') {
			startWord();
			quote = char;
			index += 1;
			continue;
		}

		if (char === "\n" || char === ";") {
			endSegment();
			index += 1;
			continue;
		}

		if (char === " " || char === "\t" || char === "\r") {
			endWord();
			index += 1;
			continue;
		}

		if (char === "|") {
			endSegment();
			index += command[index + 1] === "|" ? 2 : 1;
			continue;
		}

		if (char === "&") {
			if (command[index + 1] === ">") {
				let cursor = index + 2;
				if (command[cursor] === ">") cursor += 1;
				dropFdPrefix();
				index = readWriteTarget("&>", cursor);
				continue;
			}
			endSegment();
			index += command[index + 1] === "&" ? 2 : 1;
			continue;
		}

		if (char === ">") {
			dropFdPrefix();

			if (command[index + 1] === "&") {
				// fd-to-fd duplication (`2>&1`, `>&2`, `>&-`) writes to a stream, not a file.
				let cursor = index + 2;
				while (cursor < command.length && /[0-9-]/.test(command[cursor])) cursor += 1;
				index = cursor;
				continue;
			}

			let operator = ">";
			let cursor = index + 1;
			if (command[cursor] === ">") {
				operator = ">>";
				cursor += 1;
			} else if (command[cursor] === "|") {
				operator = ">|";
				cursor += 1;
			}
			index = readWriteTarget(operator, cursor);
			continue;
		}

		if (char === "<") {
			dropFdPrefix();

			let cursor = index + 1;
			let heredoc = false;
			if (command[cursor] === "<") {
				heredoc = command[cursor + 1] !== "<";
				cursor += 1;
				if (command[cursor] === "<") cursor += 1;
			} else if (command[cursor] === ">") {
				// `<>` opens a file for reading and writing.
				cursor += 1;
				index = readWriteTarget("<>", cursor);
				continue;
			}
			const target = readWord(skipSpaces(cursor));
			index = target === null ? skipSpaces(cursor) : target.end;
			if (heredoc && target !== null) {
				// `<<-` strips leading tabs from body lines and the delimiter.
				index = skipHeredocBody(target.text, command[index] === "\n" ? index + 1 : index);
			}
			continue;
		}

		pushChar(char);
		index += 1;
	}

	endSegment();
	return { segments, blocked };
}

/**
 * Classify a bash command for Plan Mode.
 *
 * Only filesystem writes are blocked. Anything unrecognized is allowed: the user has
 * already chosen Pi's approval mode, so asking again here would add friction without
 * adding safety. Unknown syntax is never a reason to block.
 */
export function classifyCommand(cmd: string): Verdict {
	const { segments, blocked } = scanCommand(cmd);
	if (blocked !== undefined) return "block";

	for (const words of segments) {
		if (classifySegment(words) === "block") return "block";
	}

	return "allow";
}
