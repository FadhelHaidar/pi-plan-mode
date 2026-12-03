import { describe, expect, test } from "bun:test";

import { classifyCommand } from "./command-policy.ts";

type Verdict = "allow" | "confirm" | "block";

function expectVerdict(command: string, expected: Verdict): void {
	expect(classifyCommand(command)).toBe(expected);
}

describe("spec examples", () => {
	const examples: Array<[string, Verdict]> = [
		['git status && rg "plan" src', "allow"],
		["cat README.md | grep Plan", "allow"],
		['rg "a > b" src', "allow"],
		["rg plan src 2>/dev/null", "allow"],
		["git status >/dev/null 2>&1", "allow"],
		["ls &>/dev/null", "allow"],
		["cat README.md > copy.md", "block"],
		["rg plan src | tee plan.txt", "block"],
		["git status && rm generated.ts", "block"],
		["npm test", "confirm"],
		["env", "confirm"],
		["env rm -rf /", "confirm"],
		["find . -exec rm {} +", "confirm"],
		["git diff --output=out.patch", "confirm"],
		["git branch new-branch", "confirm"],
		["git checkout feature", "confirm"],
		["ls & rm generated.ts", "block"],
	];

	for (const [command, expected] of examples) {
		test(`${JSON.stringify(command)} → ${expected}`, () => {
			expectVerdict(command, expected);
		});
	}
});

describe("chain splitting", () => {
	test("splits on &&, ||, ;, |, bare & and newlines", () => {
		expectVerdict("rg plan src && cat README.md", "allow");
		expectVerdict("cat missing.txt || rg plan src", "allow");
		expectVerdict("pwd; ls", "allow");
		expectVerdict("cat README.md | head -20", "allow");
		expectVerdict("rg plan src & rg mode src", "allow");
		expectVerdict("rg plan src\nrg mode src", "allow");
	});

	test("a mutating segment anywhere in the chain blocks it", () => {
		expectVerdict("rg plan src; tee plan.txt", "block");
		expectVerdict("rg plan src\nrm generated.ts", "block");
		expectVerdict("rg plan src || cp a b", "block");
		expectVerdict("rg plan src & chmod 644 f", "block");
	});

	test("operators inside quotes do not split", () => {
		expectVerdict("rg 'a && b' src", "allow");
		expectVerdict('rg "a | b" src', "allow");
		expectVerdict("rg 'a;b' src", "allow");
		expectVerdict("grep 'a & b' README.md", "allow");
		expectVerdict("rg 'f(x)' src", "allow");
	});
});

describe("allowlist", () => {
	test("every allowlisted read-only command is allowed", () => {
		const commands = [
			"ls",
			"cat README.md",
			"head -20 README.md",
			"tail -f README.md",
			"rg plan src",
			"grep -n plan README.md",
			'find . -name "*.ts"',
			"fd plan",
			"tree -L 2",
			"wc -l README.md",
			"stat README.md",
			"file README.md",
			"pwd",
			"which node",
			"ps aux",
			"df -h",
			"du -sh .",
		];

		for (const command of commands) expectVerdict(command, "allow");
	});

	test("git read subcommands are allowed", () => {
		expectVerdict("git status", "allow");
		expectVerdict("git status --short", "allow");
		expectVerdict("git diff --stat", "allow");
		expectVerdict("git log --oneline -5", "allow");
		expectVerdict("git show --stat", "allow");
		expectVerdict("git branch -a", "allow");
		expectVerdict("git branch", "allow");
	});

	test("commands outside the allowlist confirm", () => {
		expectVerdict("npm test", "confirm");
		expectVerdict("echo hi", "confirm");
		expectVerdict("git checkout feature", "confirm");
		expectVerdict("git reset --hard", "confirm");
		expectVerdict("dd if=/dev/zero of=/tmp/x bs=1 count=1", "confirm");
		expectVerdict("python -c 'print(1)'", "confirm");
		expectVerdict("/bin/ls", "confirm");
	});
});

describe("mutating commands", () => {
	test("block every listed mutating command", () => {
		expectVerdict("rm generated.ts", "block");
		expectVerdict("mv a b", "block");
		expectVerdict("cp a b", "block");
		expectVerdict("chmod 644 f", "block");
		expectVerdict("chown user f", "block");
		expectVerdict("tee plan.txt", "block");
	});

	test("block sed only when it edits in place", () => {
		expectVerdict("sed -i 's/a/b/' f", "block");
		expectVerdict("sed -i.bak 's/a/b/' f", "block");
		expectVerdict("sed -ni 's/a/b/' f", "block");
		expectVerdict("sed --in-place 's/a/b/' f", "block");
		expectVerdict("sed --in-place=.bak 's/a/b/' f", "block");
	});

	test("read-only sed is not allowlisted", () => {
		expectVerdict("sed 's/a/b/' f", "confirm");
	});
});

describe("redirections", () => {
	test("block writes to real file paths", () => {
		expectVerdict("cat README.md > copy.md", "block");
		expectVerdict("cat README.md >> copy.md", "block");
		expectVerdict("cat README.md >| copy.md", "block");
		expectVerdict("cat README.md 1> copy.md", "block");
		expectVerdict("cat README.md 2> err.txt", "block");
		expectVerdict('cat README.md > "out file.txt"', "block");
		expectVerdict("ls &> log.txt", "block");
		expectVerdict("ls &>> log.txt", "block");
	});

	test("a write blocks even when the command is not allowlisted", () => {
		expectVerdict("echo hi > out.txt", "block");
		expectVerdict("npm test > out.txt", "block");
	});

	test("allow quoted operators", () => {
		expectVerdict("rg 'a > b' src", "allow");
		expectVerdict('rg "a >> b" src', "allow");
		expectVerdict("cat 'x>y'", "allow");
		expectVerdict("rg 'a > b' src && cat 'x>>y'", "allow");
	});

	test("allow fd-to-fd duplication", () => {
		expectVerdict("cat README.md 2>&1", "allow");
		expectVerdict("cat README.md >&2", "allow");
		expectVerdict("cat README.md 1>&2", "allow");
		expectVerdict("rg plan src 2>&1 | head -5", "allow");
	});

	test("allow redirects to /dev/null", () => {
		expectVerdict("cat README.md >/dev/null", "allow");
		expectVerdict("cat README.md >>/dev/null", "allow");
		expectVerdict("cat README.md 2>/dev/null", "allow");
		expectVerdict("ls &>/dev/null", "allow");
		expectVerdict("ls &>> /dev/null", "allow");
		expectVerdict("rg plan src > /dev/null 2>&1", "allow");
	});

	test("allow read-only input redirection", () => {
		expectVerdict("cat < README.md", "allow");
	});
});

describe("allowlist holes", () => {
	test("env always confirms", () => {
		expectVerdict("env", "confirm");
		expectVerdict("env ls", "confirm");
		expectVerdict("env rm -rf /", "confirm");
	});

	test("find mutation and exec flags confirm", () => {
		expectVerdict("find . -delete", "confirm");
		expectVerdict("find . -exec rm {} +", "confirm");
		expectVerdict("find . -execdir rm {} +", "confirm");
		expectVerdict("find . -ok rm {} +", "confirm");
		expectVerdict("find . -okdir rm {} +", "confirm");
		expectVerdict("find . -fprint out.txt", "confirm");
		expectVerdict("find . -fprintf out.txt '%p'", "confirm");
		expectVerdict("find . -fls out.txt", "confirm");
	});

	test("fd exec flags confirm", () => {
		expectVerdict("fd -x rm", "confirm");
		expectVerdict("fd --exec rm", "confirm");
		expectVerdict("fd --exec=rm", "confirm");
		expectVerdict("fd -X rm", "confirm");
		expectVerdict("fd --exec-batch rm", "confirm");
	});

	test("rg preprocessor flags confirm", () => {
		expectVerdict("rg --pre cat plan", "confirm");
		expectVerdict("rg --pre=cat plan", "confirm");
		expectVerdict("rg --pre-glob '*.md' plan", "confirm");
		expectVerdict("rg --pre-glob=*.md plan", "confirm");
	});

	test("git global options and output flags confirm", () => {
		expectVerdict("git -c core.pager=cat status", "confirm");
		expectVerdict("git -ccore.pager=cat status", "confirm");
		expectVerdict("git --exec-path=/tmp status", "confirm");
		expectVerdict("git --exec-path /tmp status", "confirm");
		expectVerdict("git diff --output=out.patch", "confirm");
		expectVerdict("git status --output out.patch", "confirm");
		expectVerdict("git log --output out.patch", "confirm");
	});

	test("mutating git branch forms confirm", () => {
		expectVerdict("git branch -d old", "confirm");
		expectVerdict("git branch -D old", "confirm");
		expectVerdict("git branch -m old new", "confirm");
		expectVerdict("git branch -M old new", "confirm");
		expectVerdict("git branch -c old new", "confirm");
		expectVerdict("git branch -C old new", "confirm");
		expectVerdict("git branch new-branch", "confirm");
		expectVerdict("git branch --list pattern", "confirm");
	});

	test("grep with a pattern file that also writes blocks", () => {
		expectVerdict("grep -f patterns.txt src > out.txt", "block");
	});
});

describe("shell syntax", () => {
	test("command substitution confirms", () => {
		expectVerdict("rg $(cat patterns.txt) src", "confirm");
		expectVerdict("rg `cat patterns.txt` src", "confirm");
		expectVerdict('rg "a $(cat b)" src', "confirm");
		expectVerdict("rg 'a $(cat b)' src", "allow");
	});

	test("subshells and process substitution confirm", () => {
		expectVerdict("(cd /tmp && ls)", "confirm");
		expectVerdict("rg <(cat patterns.txt) src", "confirm");
		expectVerdict("cat >(cat)", "confirm");
	});

	test("heredoc bodies are not assumed safe", () => {
		expectVerdict("cat <<EOF", "confirm");
	});

	test("heredoc bodies are data, not commands", () => {
		// A redirection or a mutating command inside the body must not block.
		expectVerdict("cat <<'EOF'\n> /etc/passwd\nEOF", "confirm");
		expectVerdict("rg x <<'EOF'\nrm -rf /\nEOF", "confirm");
		expectVerdict("cat <<EOF\nhello world\nEOF", "confirm");
		expectVerdict("cat <<-EOF\n\thello\n\tEOF", "confirm");
	});

	test("unterminated heredoc bodies never allow", () => {
		expectVerdict("cat <<'EOF'\nunterminated body\n> /etc/passwd", "confirm");
		expectVerdict("cat <<EOF\nhello", "confirm");
	});

	test("redirections and chains after the heredoc terminator still apply", () => {
		expectVerdict("cat x <<'EOF'\nbody\nEOF\n> out.txt", "block");
		expectVerdict("ls <<'EOF'\nx\nEOF\n&& rm f", "block");
		expectVerdict("cat <<'EOF'\nline1\nEOF\nrg ok src", "confirm");
	});
});

describe("unparseable input", () => {
	test("empty and whitespace-only commands confirm", () => {
		expectVerdict("", "confirm");
		expectVerdict("   ", "confirm");
	});
});
