/**
 * Plan Mode bash policy.
 *
 * Plan Mode exists to stop the agent from changing files, not to supervise commands
 * the user would approve anyway: Pi's own approval mode already covers execution risk.
 * So there are exactly two verdicts. `block` is for commands that write to the
 * filesystem—file-writing redirections and known mutating commands—and `allow` is for
 * everything else, including commands this parser does not recognize.
 *
 * Two consequences shape the scanner. Because unknown commands are allowed, anything that
 * *hides* a command from it is a bypass: command substitution, backticks, process
 * substitution, subshells, and wrapper programs (`sudo rm`) all execute something the
 * outer word list does not name. Those are unwrapped and their inner text is classified
 * recursively, with a depth cap. Because a heredoc body is data, it is skipped—but only
 * from the next line, so a redirect on the delimiter's own line is still seen.
 */

type Verdict = "allow" | "block";

type Scan = {
	/** Top-level command segments, each a list of de-quoted words. */
	segments: string[][];
	/** Set when a redirection writes to a real file path. */
	blocked: string | undefined;
	/** Set when the text nests deeper than the parser follows. */
	unparseable: boolean;
};

/** Recursion limit for nested substitution and subshell text. */
const MAX_DEPTH = 6;

/** Programs that run the command that follows them. */
const WRAPPERS = new Set([
	"sudo",
	"doas",
	"env",
	"nohup",
	"xargs",
	"command",
	"time",
	"nice",
	"exec",
	"stdbuf",
	"timeout",
	"builtin",
]);

/** Flags of those wrappers that consume the next word, so it is not mistaken for the command. */
const WRAPPER_VALUE_FLAGS = new Set([
	"-u",
	"--user",
	"-g",
	"--group",
	"-p",
	"--prompt",
	"-C",
	"--chdir",
	"-S",
	"--split-string",
	"-n",
	"--max-args",
	"-I",
	"--replace",
	"-P",
	"--max-procs",
	"-L",
	"--max-lines",
	"-s",
	"--max-chars",
	"-E",
	"--eof",
	"-d",
	"--delimiter",
	"-a",
	"--arg-file",
]);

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

/** `/usr/bin/rm` must classify as `rm`; a wrapper's absolute path must not hide it. */
function commandName(word: string): string {
	const base = word.split("/").pop() ?? word;
	return base;
}

/**
 * Drop leading `VAR=value` assignments and wrapper programs, so `sudo -u root rm` and
 * `FOO=1 rm` classify as `rm`. Returns whether a wrapper was removed, in which case the
 * remaining words are also scanned for a blocked command name: `sudo -u root rm` leaves
 * `root` first, and only the scan finds the `rm` that actually runs.
 */
function stripPrefixes(words: string[]): { words: string[]; unwrapped: boolean } {
	let rest = [...words];
	let unwrapped = false;

	for (;;) {
		const head = rest[0];
		if (head === undefined) break;

		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
			rest = rest.slice(1);
			continue;
		}

		if (!WRAPPERS.has(commandName(head))) break;
		unwrapped = true;
		rest = rest.slice(1);

		// Skip the wrapper's own flags, including flags that take a value.
		while (rest[0] !== undefined && rest[0].startsWith("-")) {
			const flag = rest[0];
			rest = rest.slice(1);
			if (WRAPPER_VALUE_FLAGS.has(flag) && rest[0] !== undefined) rest = rest.slice(1);
		}

		// `env VAR=val cmd` and `timeout 5 cmd` put a non-flag before the command.
		while (rest[0] !== undefined && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0]) || /^[\d.]+[smhd]?$/.test(rest[0]))) {
			rest = rest.slice(1);
		}
	}

	return { words: rest, unwrapped };
}

function classifySegment(words: string[]): Verdict {
	const { words: stripped, unwrapped } = stripPrefixes(words);

	// A wrapper runs its trailing command, but its arguments may not start with it
	// (`sudo -u root rm`), so look for a blocked name anywhere in the remainder.
	if (unwrapped && stripped.some((word) => BLOCKED_COMMANDS.has(commandName(word)))) return "block";

	const name = stripped[0];
	if (name === undefined) return "allow";

	const args = stripped.slice(1);
	const command = commandName(name);
	if (BLOCKED_COMMANDS.has(command)) return "block";
	if (command === "git") return classifyGit(args);
	if (command === "sed") return args.some(isSedInPlaceFlag) ? "block" : "allow";
	if (command === "find" && args.some(isFindMutationFlag)) return "block";
	if (command === "fd" && args.some(isFdExecFlag)) return "block";
	if (command === "rg" && args.some(isRgPreFlag)) return "block";

	return "allow";
}

/**
 * Read a balanced `(...)` starting at `start`, respecting quotes and nesting.
 * Returns null when the group never closes, which the caller treats as unparseable.
 */
function extractParens(command: string, start: number): { inner: string; end: number } | null {
	let depth = 0;
	let index = start;
	let quote: "'" | '"' | null = null;

	while (index < command.length) {
		const char = command[index];

		if (quote !== null) {
			if (char === "\\") {
				index += 2;
				continue;
			}
			if (char === quote) quote = null;
			index += 1;
			continue;
		}

		if (char === "'" || char === '"') {
			quote = char;
			index += 1;
			continue;
		}

		if (char === "(") {
			depth += 1;
			index += 1;
			continue;
		}

		if (char === ")") {
			depth -= 1;
			if (depth === 0) return { inner: command.slice(start + 1, index), end: index + 1 };
			index += 1;
			continue;
		}

		index += 1;
	}

	return null;
}

/** Read text between a pair of backticks starting at `start`. */
function extractBackticks(command: string, start: number): { inner: string; end: number } | null {
	let index = start + 1;
	while (index < command.length) {
		if (command[index] === "\\") {
			index += 2;
			continue;
		}
		if (command[index] === "`") return { inner: command.slice(start + 1, index), end: index + 1 };
		index += 1;
	}
	return null;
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
	let unparseable = false;
	/** Heredoc delimiters seen on the current line, whose bodies start at the next newline. */
	const pendingHeredocs: string[] = [];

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

	/**
	 * Classify text that runs as its own command — inside `$( )`, backticks, `<( )`, `>( )`,
	 * or a subshell. Depth-capped: text nested deeper than the cap, or a group that never
	 * closes, makes the whole command unparseable rather than silently allowed.
	 */
	function classifyHidden(inner: string, depth: number): void {
		if (inner.trim() === "") return;
		if (depth >= MAX_DEPTH) {
			unparseable = true;
			return;
		}
		const verdict = classifyCommandAtDepth(inner, depth + 1);
		if (verdict === "block") blocked = `hidden command "${inner.trim()}" writes to the filesystem`;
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
			// Command and process substitution still run inside a double-quoted string.
			if (char === "$" && command[index + 1] === "(" && command[index + 2] !== "(") {
				const group = extractParens(command, index + 1);
				if (group === null) {
					unparseable = true;
					index = command.length;
					continue;
				}
				classifyHidden(group.inner, 0);
				index = group.end;
				continue;
			}
			if (char === "`") {
				const tick = extractBackticks(command, index);
				if (tick === null) {
					unparseable = true;
					index = command.length;
					continue;
				}
				classifyHidden(tick.inner, 0);
				index = tick.end;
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

		// `$((...))` is arithmetic: consume it without classifying, since it names no command.
		if (char === "$" && command[index + 1] === "(" && command[index + 2] === "(") {
			const group = extractParens(command, index + 2);
			if (group === null) {
				unparseable = true;
				index = command.length;
				continue;
			}
			index = group.end;
			continue;
		}

		if (char === "$" && command[index + 1] === "(") {
			const group = extractParens(command, index + 1);
			if (group === null) {
				unparseable = true;
				index = command.length;
				continue;
			}
			classifyHidden(group.inner, 0);
			index = group.end;
			continue;
		}

		if (char === "`") {
			const tick = extractBackticks(command, index);
			if (tick === null) {
				unparseable = true;
				index = command.length;
				continue;
			}
			classifyHidden(tick.inner, 0);
			index = tick.end;
			continue;
		}

		// A subshell runs its contents; treat the parentheses as segment boundaries so
		// `(rm -rf /)` classifies as `rm -rf /` and `(cd sub && ls)` as its two commands.
		if (char === "(" || char === ")" || char === "{" || char === "}") {
			endSegment();
			index += 1;
			continue;
		}

		if (char === "'" || char === '"') {
			startWord();
			quote = char;
			index += 1;
			continue;
		}

		if (char === "\n") {
			endSegment();
			index += 1;
			const delimiter = pendingHeredocs.shift();
			if (delimiter !== undefined) index = skipHeredocBody(delimiter, index);
			continue;
		}

		if (char === ";") {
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
			// `>(cmd)` is process substitution: it runs a command, not a redirect.
			if (command[index + 1] === "(") {
				const group = extractParens(command, index + 1);
				if (group === null) {
					unparseable = true;
					index = command.length;
					continue;
				}
				classifyHidden(group.inner, 0);
				index = group.end;
				continue;
			}

			dropFdPrefix();

			if (command[index + 1] === "&") {
				// `2>&1`, `>&2`, `>&-` duplicate a descriptor. `>& file` redirects both
				// streams into a file, so it is a write unless a descriptor follows the `&`.
				let cursor = index + 2;
				const descriptor = command[cursor];
				if (descriptor === undefined || !/[0-9-]/.test(descriptor)) {
					index = readWriteTarget(">&", cursor);
					continue;
				}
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
			// `<(cmd)` is process substitution: it runs a command, not an input redirect.
			if (command[index + 1] === "(") {
				const group = extractParens(command, index + 1);
				if (group === null) {
					unparseable = true;
					index = command.length;
					continue;
				}
				classifyHidden(group.inner, 0);
				index = group.end;
				continue;
			}

			dropFdPrefix();

			let cursor = index + 1;
			let heredoc = false;
			if (command[cursor] === "<") {
				heredoc = command[cursor + 1] !== "<";
				cursor += 1;
				if (command[cursor] === "<") cursor += 1;
				// `<<-EOF` strips leading tabs; the delimiter is `EOF`, not `-EOF`.
				if (heredoc && command[cursor] === "-") cursor += 1;
			} else if (command[cursor] === ">") {
				// `<>` opens a file for reading and writing.
				cursor += 1;
				index = readWriteTarget("<>", cursor);
				continue;
			}
			const target = readWord(skipSpaces(cursor));
			index = target === null ? skipSpaces(cursor) : target.end;
			if (heredoc && target !== null) {
				// The body starts on the next line, so a redirect on this line is still scanned.
				pendingHeredocs.push(target.text);
			}
			continue;
		}

		pushChar(char);
		index += 1;
	}

	endSegment();
	return { segments, blocked, unparseable };
}

/**
 * Classify a bash command for Plan Mode.
 *
 * Only filesystem writes are blocked. Anything unrecognized is allowed: the user has
 * already chosen Pi's approval mode, so asking again here would add friction without
 * adding safety. Unknown syntax is never a reason to block.
 */
function classifyCommandAtDepth(cmd: string, depth: number): Verdict {
	const { segments, blocked, unparseable } = scanCommand(cmd);
	if (blocked !== undefined) return "block";
	if (unparseable) return "block";

	for (const words of segments) {
		if (classifySegment(words) === "block") return "block";
	}

	return "allow";
}

export function classifyCommand(cmd: string): Verdict {
	return classifyCommandAtDepth(cmd, 0);
}
