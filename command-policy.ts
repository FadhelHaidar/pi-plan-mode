/**
 * Plan Mode bash policy.
 *
 * A pure classifier over shell command text with no dependencies and no Pi imports:
 * `allow` only when every chained segment is a proven read-only allowlisted command,
 * `block` for obvious file mutations and file-writing redirections, and `confirm` for
 * everything else (unknown commands, mutation-capable flags, and shell syntax this
 * parser cannot confidently read).
 *
 * The parser is quote-aware for three reasons: `rg "a > b" src` must not look like a
 * redirect, chains/pipelines/backgrounded commands must be split on their top-level
 * operators only, and mutation-capable flags must be matched on real arguments.
 */

type Verdict = "allow" | "confirm" | "block";

type Scan = {
	/** Top-level command segments, each a list of de-quoted words. */
	segments: string[][];
	/** Set when a redirection writes to a real file path. */
	blocked: string | undefined;
	/** Set for shell syntax that must never be auto-allowed. */
	needsConfirm: boolean;
};

const ALLOWED_COMMANDS = new Set([
	"ls",
	"cat",
	"head",
	"tail",
	"rg",
	"grep",
	"find",
	"fd",
	"tree",
	"wc",
	"stat",
	"file",
	"pwd",
	"which",
	"ps",
	"df",
	"du",
]);

const BLOCKED_COMMANDS = new Set(["rm", "mv", "cp", "chmod", "chown", "tee"]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set(["status", "diff", "log", "show"]);

const MUTATING_BRANCH_FLAGS = new Set(["-d", "-D", "-m", "-M", "-c", "-C"]);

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

/** `-c` may carry an arbitrary config override; `--exec-path` and `--output` reach outside the repo. */
function isUnsafeGitFlag(flag: string): boolean {
	if (flag === "--exec-path" || flag.startsWith("--exec-path=")) return true;
	if (flag === "--output" || flag.startsWith("--output=")) return true;
	return flag.startsWith("-c");
}

function classifyGit(args: string[]): Verdict {
	if (args.some(isUnsafeGitFlag)) return "confirm";

	const subcommandIndex = args.findIndex((arg) => !arg.startsWith("-"));
	if (subcommandIndex === -1) return "confirm";
	const subcommand = args[subcommandIndex];

	if (subcommand === "branch") {
		const branchArgs = args.slice(subcommandIndex + 1);
		if (branchArgs.some((arg) => MUTATING_BRANCH_FLAGS.has(arg))) return "confirm";
		// A positional argument creates a branch.
		if (branchArgs.some((arg) => !arg.startsWith("-"))) return "confirm";
		return "allow";
	}

	return READ_ONLY_GIT_SUBCOMMANDS.has(subcommand) ? "allow" : "confirm";
}

function classifySegment(words: string[]): Verdict {
	const name = words[0];
	if (name === undefined) return "confirm";

	const args = words.slice(1);
	if (BLOCKED_COMMANDS.has(name)) return "block";
	if (name === "sed") return args.some(isSedInPlaceFlag) ? "block" : "confirm";
	if (name === "git") return classifyGit(args);
	if (!ALLOWED_COMMANDS.has(name)) return "confirm";

	if (name === "find" && args.some(isFindMutationFlag)) return "confirm";
	if (name === "fd" && args.some(isFdExecFlag)) return "confirm";
	if (name === "rg" && args.some(isRgPreFlag)) return "confirm";

	return "allow";
}

/**
 * Split shell text into top-level segments, tracking quotes, escapes, redirections,
 * and unparseable syntax in one pass. Quoted operators stay inside their word.
 */
function scanCommand(command: string): Scan {
	const segments: string[][] = [];
	let words: string[] = [];
	let word: string | null = null;
	let quote: "'" | '"' | null = null;
	let blocked: string | undefined;
	let needsConfirm = false;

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
					if (command[cursor] === "`" || (command[cursor] === "$" && command[cursor + 1] === "(")) {
						needsConfirm = true;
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

			if (char === "`" || (char === "$" && command[cursor + 1] === "(")) needsConfirm = true;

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

	/**
	 * Skip a heredoc body. The body is data, not commands: it must not be scanned for
	 * redirections, chains, or mutating commands. A missing terminator means the command
	 * is incomplete, so the caller confirms instead of allowing it.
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
		needsConfirm = true;
		return command.length;
	}

	function skipSpaces(from: number): number {
		let cursor = from;
		while (cursor < command.length && (command[cursor] === " " || command[cursor] === "\t" || command[cursor] === "\r")) {
			cursor += 1;
		}
		return cursor;
	}

	/** Consume a file-writing redirection; `/dev/null` discards output instead of creating a file. */
	function readWriteTarget(operator: string, from: number): number {
		const target = readWord(skipSpaces(from));
		if (target === null) {
			needsConfirm = true;
			return skipSpaces(from);
		}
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
			if (char === "`" || (char === "$" && command[index + 1] === "(")) needsConfirm = true;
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

		if (char === "`" || (char === "$" && command[index + 1] === "(")) {
			needsConfirm = true;
			pushChar(char);
			index += 1;
			continue;
		}

		if (char === "(" || char === ")") {
			needsConfirm = true;
			pushChar(char);
			index += 1;
			continue;
		}

		if (char === "\n") {
			endSegment();
			index += 1;
			continue;
		}

		if (char === " " || char === "\t" || char === "\r") {
			endWord();
			index += 1;
			continue;
		}

		if (char === ";") {
			endSegment();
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
			if (command[index + 1] === "(") {
				needsConfirm = true;
				pushChar(">");
				pushChar("(");
				index += 2;
				continue;
			}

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
			if (command[index + 1] === "(") {
				needsConfirm = true;
				pushChar("<");
				pushChar("(");
				index += 2;
				continue;
			}

			dropFdPrefix();

			let cursor = index + 1;
			let heredoc = false;
			if (command[cursor] === "<") {
				// Heredoc/herestring bodies are not parsed by this classifier.
				needsConfirm = true;
				heredoc = command[cursor + 1] !== "<";
				cursor += 1;
				if (command[cursor] === "<") cursor += 1;
			} else if (command[cursor] === ">") {
				// `<>` opens a file for reading and writing.
				needsConfirm = true;
				cursor += 1;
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
	return { segments, blocked, needsConfirm };
}

/**
 * Classify a bash command for Plan Mode.
 *
 * `allow` is returned only when every segment is read-only and allowlisted. Any segment
 * that mutates wins with `block`, and a file-writing redirection blocks the whole command.
 */
export function classifyCommand(cmd: string): Verdict {
	const { segments, blocked, needsConfirm } = scanCommand(cmd);

	if (blocked !== undefined) return "block";

	let confirm = needsConfirm;
	for (const words of segments) {
		const verdict = classifySegment(words);
		if (verdict === "block") return "block";
		if (verdict === "confirm") confirm = true;
	}

	if (segments.length === 0) return "confirm";
	return confirm ? "confirm" : "allow";
}
