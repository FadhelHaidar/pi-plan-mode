# Plan Mode for Pi

Plan Mode is a read-only mode for the [Pi coding agent](https://github.com/earendil-works/pi-mono). In Plan Mode, the agent studies your code and writes a plan. The agent does not change your files until you leave Plan Mode.

The plan is a Markdown file in your project. You read the plan in the chat, and you tell the agent what to correct. Plan Mode adds no window and no new tools. When Plan Mode is off, Pi works as before.

## Install from GitHub

Requirements:
- Pi is installed.
- Git is installed.

1. Add the package.

   ```bash
   pi install git:github.com/FadhelHaidar/pi-plan-mode
   ```

2. Restart Pi. As an alternative, run `/reload`.

3. Make sure that Pi finds the package.

   ```bash
   pi list
   ```

To install one release, add `@` and the tag name to the source. To get a newer version, run:

```bash
pi update --extensions
```

To remove the package, use the same source string:

```bash
pi remove git:github.com/FadhelHaidar/pi-plan-mode
```

**Note:** You can also install a local copy with `pi install ./pi-plan-mode`.

## Turn Plan Mode on and off

- Run `/plan` to switch the mode.
- Run `/plan-mode-keybind` to choose a shortcut for the mode.

On macOS and Linux the default shortcut is `alt+p`. On Windows and WSL it is unset at first,
because Pi uses `alt+p` there for the previous model and does not let an extension take a key
Pi reserves. Move `app.model.cycleBackward` to another key in `~/.pi/agent/keybindings.json`
and `alt+p` becomes the default, or pick `alt+o`, `alt+n`, or `alt+w`.

The picker also offers `shift+tab` once you move Pi's thinking cycle off it, by setting
`app.thinking.cycle` to another key. Until then Pi reserves that key and the picker hides it.

A chosen shortcut starts working after `/reload` or a restart, because Pi reads its shortcuts
once at load. The choice is saved in `~/.pi/agent/pi-plan-mode.json`. To use no shortcut, pick
`none — use /plan only`; `/plan` always works, including while the agent runs.

When Plan Mode is on, the footer shows `⏸ plan`. When the mode is off, the badge goes away.

## What the agent does

While Plan Mode is on, the agent must:
- read files, search the code, and run commands that do not write
- ask a question when the request is not clear
- write a plan that names the files, the functions, and the order of the changes
- save the plan to `plans/<topic>.md` in your project
- show you the plan and ask if it is correct and complete
- stop and wait until you leave Plan Mode.

The agent does not start the work in Plan Mode. When you agree with the plan, leave Plan Mode. The agent then does the work.

## The plan file

`plans/` is the only directory that the agent can write to. These rules apply:
- The file must end with `.md`.
- The file must be directly in `plans/`. The agent cannot use a subdirectory.
- The path must stay in the project. For example, `plans/../src/x.md` is refused.
- The agent cannot write through a symlink.

Use a name that describes the topic. For example, use `plans/add-cache.md` for a change to the cache. To correct the plan, tell the agent in the chat. The agent writes the plan file again and asks you again.

## What the guard stops

Plan Mode controls the built-in `write`, `edit`, and `bash` tools.

The `write` and `edit` tools can write to a plan file only. Plan Mode refuses all other paths. The reason message tells the agent how to continue.

The `bash` tool cannot write to the filesystem. Plan Mode refuses these forms:
- a redirection to a file, for example `>`, `>>`, `>|`, or `<>`
- a command that writes, for example `rm`, `mv`, `cp`, `mkdir`, `touch`, `tee`, `dd`, `chmod`, `ln`, `truncate`, or `sed -i`
- a Git command that changes the repository, for example `add`, `commit`, `push`, `reset`, `checkout`, `clean`, or `config`
- `find` with `-delete` or `-exec`, `fd --exec`, or `rg --pre`
- a command in `$( )`, in backticks, or in a subshell
- a command after a wrapper, for example `sudo`, `env`, `nohup`, `xargs`, `command`, `time`, or `nice`

Plan Mode allows these forms:
- a command that does not write files, for example `rg`, `ls`, `cat`, `git diff`, `git log`, or `bun test`
- a redirection to `/dev/null` or to a file descriptor, for example `2>&1`
- a heredoc body

Plan Mode shows no dialog. A refused call gives a reason to the agent. The agent continues the turn.

## Stop the mode during a run

You can press the shortcut, or run `/plan`, while the agent works. The badge shows the new intent immediately. For example, the badge shows `⏸ plan → off`. The guard and the prompt change when the run ends.

## Limits

- The `bash` guard is a speed bump, not a sandbox. A program can still write files, for example `python -c 'open("f","w")'` or `curl -o`. The guard stops the usual shell commands only.
- Plan Mode controls the built-in `write`, `edit`, and `bash` tools only. It does not control MCP tools or other extension tools.
- `plans/` has no exception for the `bash` tool. Use the `write` tool to save a plan.
- Plan Mode stops only with `/plan` or the shortcut. The agent cannot stop the mode.
- Plan Mode has no task tracker, no browser window, and no custom tools. It does not change the model.
- Plan Mode never claims a key Pi reserves. `shift+tab` stays the thinking effort until you move that binding, after which the picker can give `shift+tab` to Plan Mode.

## Development

Requirements:
- Bun.
- Node.js, for the release script test.

```bash
bun install
bun test           # unit tests
bun run typecheck  # tsc --noEmit
node --test .github/scripts/bump-version.test.mjs
```

| File | Contains |
|---|---|
| `src/index.ts` | The wiring: commands, shortcut registration, session state, badge, tool guard |
| `src/shortcut.ts` | The shortcut choice: storage, the vetted chords, and what is free on this machine |
| `src/prompt.ts` | The prompt text that tells the agent how to plan |
| `src/plan-path.ts` | The write boundary: which paths Plan Mode permits |
| `src/command-policy.ts` | The classifier for `bash` commands |

## Releases

The `Release` workflow runs on each push to `main`. It reads the Conventional Commits after the last `vX.Y.Z` tag and selects the next version. It tests the code, packs the extension, and writes a GitHub Release with the tarball.

**Note:** The npm publish job is disabled. To enable it, add the package on npmjs.com and register this workflow as a trusted publisher. Then delete the `if: false` line in `.github/workflows/release.yml`.

## License

MIT.
