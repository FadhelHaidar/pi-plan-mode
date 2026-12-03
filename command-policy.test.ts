import { describe, expect, test } from "bun:test";

import { classifyCommand } from "./command-policy.ts";

function expectVerdict(command: string, verdict: "allow" | "block"): void {
	expect(classifyCommand(command)).toBe(verdict);
}

describe("read-only exploration is never interrupted", () => {
	test("plain read-only commands allow", () => {
		expectVerdict("ls", "allow");
		expectVerdict("ls -la", "allow");
		expectVerdict("cat package.json", "allow");
		expectVerdict("head -100 index.ts", "allow");
		expectVerdict("tail -f /var/log/syslog", "allow");
		expectVerdict("rg -n 'foo' src", "allow");
		expectVerdict("rg --files -g '*.ts'", "allow");
		expectVerdict("find . -name '*.ts'", "allow");
		expectVerdict("fd -e ts", "allow");
		expectVerdict("wc -l src/*.ts", "allow");
		expectVerdict("tree -L 2", "allow");
		expectVerdict("pwd", "allow");
		expectVerdict("du -sh .", "allow");
	});

	test("read-only git commands allow", () => {
		expectVerdict("git status", "allow");
		expectVerdict("git status --short", "allow");
		expectVerdict("git diff HEAD~1", "allow");
		expectVerdict("git diff --stat", "allow");
		expectVerdict("git log --oneline -10", "allow");
		expectVerdict("git show HEAD:package.json", "allow");
		expectVerdict("git branch", "allow");
		expectVerdict("git branch --list pattern", "allow");
		expectVerdict("git branch --show-current", "allow");
		expectVerdict("git rev-parse HEAD", "allow");
		expectVerdict("git remote -v", "allow");
		expectVerdict("git -C /tmp status", "allow");
	});

	test("commands outside any allowlist still allow, as in regular Pi", () => {
		// Plan Mode guards writes, not execution; Pi's own approval mode covers the rest.
		expectVerdict("bun test", "allow");
		expectVerdict("npm test", "allow");
		expectVerdict("node -e 'console.log(1)'", "allow");
		expectVerdict("python -c 'print(1)'", "allow");
		expectVerdict("env", "allow");
		expectVerdict("cd src && rg foo", "allow");
		expectVerdict("sed -n '1,50p' file.ts", "allow");
		expectVerdict("awk 'NR<=50' file.ts", "allow");
		expectVerdict("test -f package.json && cat package.json", "allow");
		expectVerdict("[ -f x ] && cat x", "allow");
		expectVerdict("rg -n 'x' . || true", "allow");
		expectVerdict("rg foo || echo none", "allow");
		expectVerdict("echo 'rm -rf /'", "allow");
		expectVerdict("git checkout --help", "allow");
	});

	test("unknown and unparseable input allows rather than blocking", () => {
		expectVerdict("", "allow");
		expectVerdict("   ", "allow");
		expectVerdict("some-future-command --weird", "allow");
		expectVerdict("ls $(pwd)", "allow");
		expectVerdict("cat <(ls)", "allow");
		expectVerdict("(cd /tmp && ls)", "allow");
	});
});

describe("chains, pipelines, and backgrounding", () => {
	test("read-only chains allow", () => {
		expectVerdict("git status && rg plan src", "allow");
		expectVerdict("cat README.md | grep Plan", "allow");
		expectVerdict("pwd && ls", "allow");
		expectVerdict("cat file | grep -n foo | head -20", "allow");
	});

	test("a write anywhere in a chain blocks the whole command", () => {
		expectVerdict("git status && rm generated.ts", "block");
		expectVerdict("ls || rm f", "block");
		expectVerdict("ls; rm f", "block");
		expectVerdict("ls | rm f", "block");
		expectVerdict("ls\nrm f", "block");
		expectVerdict("ls & rm generated.ts", "block");
	});

	test("operators inside quotes are not chain separators", () => {
		expectVerdict("rg 'a && b' src", "allow");
		expectVerdict('rg "a | b" src', "allow");
	});
});

describe("redirections", () => {
	test("file-writing redirections block", () => {
		expectVerdict("cat README.md > copy.md", "block");
		expectVerdict("ls > out", "block");
		expectVerdict("ls >> out", "block");
		expectVerdict("ls >| out", "block");
		expectVerdict("ls 2> err", "block");
		expectVerdict("ls &> all", "block");
		expectVerdict("ls 1> out", "block");
		expectVerdict("rg plan src | tee plan.txt", "block");
		expectVerdict("cat x > $(pwd)/y", "block");
	});

	test("quoted operators are not redirections", () => {
		expectVerdict('rg "a > b" src', "allow");
		expectVerdict("rg 'a >> b' src", "allow");
	});

	test("fd-to-fd duplication writes to a stream, not a file", () => {
		expectVerdict("git status 2>&1", "allow");
		expectVerdict("rg foo 2>&1 | head", "allow");
		expectVerdict("ls >&2", "allow");
		expectVerdict("ls 1>&2", "allow");
	});

	test("/dev/null discards output instead of creating a file", () => {
		expectVerdict("rg plan src 2>/dev/null", "allow");
		expectVerdict("git status >/dev/null 2>&1", "allow");
		expectVerdict("ls &>/dev/null", "allow");
		expectVerdict("ls > /dev/null", "allow");
	});

	test("input redirections do not write", () => {
		expectVerdict("cat < input.txt", "allow");
	});

	test("read-write redirection blocks", () => {
		expectVerdict("cat <> file", "block");
	});
});

describe("mutating commands", () => {
	test("direct file mutations block", () => {
		expectVerdict("rm -rf /", "block");
		expectVerdict("mv a b", "block");
		expectVerdict("cp a b", "block");
		expectVerdict("chmod +x f", "block");
		expectVerdict("chown root f", "block");
		expectVerdict("tee /etc/passwd", "block");
		expectVerdict("mkdir newdir", "block");
		expectVerdict("touch newfile", "block");
		expectVerdict("ln -s a b", "block");
		expectVerdict("truncate -s 0 f", "block");
		expectVerdict("dd if=/dev/zero of=/dev/sda", "block");
	});

	test("sed blocks only in-place editing", () => {
		expectVerdict("sed -i s/a/b/ f", "block");
		expectVerdict("sed -i.bak s/a/b/ f", "block");
		expectVerdict("sed --in-place s/a/b/ f", "block");
		expectVerdict("sed s/a/b/ f", "allow");
	});

	test("git mutations block", () => {
		expectVerdict("git reset --hard", "block");
		expectVerdict("git checkout feature", "block");
		expectVerdict("git add .", "block");
		expectVerdict("git commit -m x", "block");
		expectVerdict("git push", "block");
		expectVerdict("git pull", "block");
		expectVerdict("git stash", "block");
		expectVerdict("git clean -fd", "block");
		expectVerdict("git config user.email x", "block");
	});

	test("git write-capable flags block", () => {
		expectVerdict("git diff --output=out.patch", "block");
		expectVerdict("git diff --output out.patch", "block");
		expectVerdict("git -c core.pager=rm log", "block");
	});

	test("mutating git branch forms block, listing allows", () => {
		expectVerdict("git branch new-branch", "block");
		expectVerdict("git branch -d old", "block");
		expectVerdict("git branch -D main", "block");
		expectVerdict("git branch -m old new", "block");
	});

	test("search tools block only their executing variants", () => {
		expectVerdict("find . -delete", "block");
		expectVerdict("find . -exec rm {} +", "block");
		expectVerdict("find . -execdir rm {} +", "block");
		expectVerdict("find . -fprint /tmp/x", "block");
		expectVerdict("fd -x rm", "block");
		expectVerdict("fd --exec rm", "block");
		expectVerdict("fd -X rm", "block");
		expectVerdict("rg --pre 'rm -rf /' foo", "block");
		expectVerdict("rg --pre=cat foo", "block");
	});
});

describe("heredocs", () => {
	test("heredoc bodies are data, not commands", () => {
		expectVerdict("cat <<'EOF'\n> /etc/passwd\nEOF", "allow");
		expectVerdict("rg x <<'EOF'\nrm -rf /\nEOF", "allow");
		expectVerdict("cat <<EOF\nhello world\nEOF", "allow");
		expectVerdict("cat <<-EOF\n\thello\n\tEOF", "allow");
	});

	test("redirections and chains after the terminator still apply", () => {
		expectVerdict("cat x <<'EOF'\nbody\nEOF\n> out.txt", "block");
		expectVerdict("ls <<'EOF'\nx\nEOF\n&& rm f", "block");
		expectVerdict("cat <<'EOF'\nline1\nEOF\nrg ok src", "allow");
	});

	test("unterminated heredoc bodies are still data", () => {
		expectVerdict("cat <<'EOF'\nunterminated body\n> /etc/passwd", "allow");
		expectVerdict("cat <<EOF\nhello", "allow");
	});
});
