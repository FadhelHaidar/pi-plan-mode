# @fadhelhaidar/pi-plan-mode

[![npm](https://img.shields.io/npm/v/@fadhelhaidar/pi-plan-mode.svg)](https://www.npmjs.com/package/@fadhelhaidar/pi-plan-mode)

A compact read-only Plan Mode extension for the [Pi coding agent](https://github.com/earendil-works/pi-mono).

Plan Mode lets the agent explore and plan with read-only safeguards. Turn it off and Pi behaves exactly as before: no browser UI, no plan review flow, no task tracker, no custom tools, no model switching.

## Usage

- `/plan` — toggle Plan Mode.
- `alt+p` — the same toggle as a shortcut.

`shift+tab` is deliberately left alone: it keeps cycling Pi's thinking effort.

**Testing alongside Plannotator:** disable `@fadhelhaidar/pi-plannotator-compact` first. It registers its own plan mode, badge, and tool guard, so both loaded at once will fight over the same state:

```bash
pi remove npm:@fadhelhaidar/pi-plannotator-compact   # or comment it out of settings.json packages
```

Reinstall it afterwards if you want it back.

While Plan Mode is on, the footer shows `⏸ plan` in the warning color; the badge is cleared when the mode is off. A toggle pressed during a run shows the pending intent first (`⏸ plan → off`, or `plan → on` when the mode is off) and snaps to the applied state when the run ends.

## What Plan Mode does

- Adds a `plan_mode` section to the system prompt that asks the model to inspect the codebase, ask clarifying questions, and produce a concrete implementation plan instead of changing files. The section is removed again when the mode is turned off, and the active tool list is never touched, so the prompt cache prefix stays intact.
- Blocks the `write` and `edit` tools everywhere except Markdown plan documents directly inside `plans/`. The path is resolved before checking, so `plans/../src/x.md`, absolute paths outside the project, nested subdirectories, and non-`.md` files are all refused. Blocked calls tell the model to save the plan in `plans/` or ask you to run `/plan`.
- Saves the plan as `plans/<topic>.md`: the model writes it during planning, presents it to you, and asks whether it is correct and complete before expecting to implement. Approval is a conversation, not a dialog.
- Blocks the `write` and `edit` tools everywhere except Markdown plan documents directly inside `plans/`. The path is resolved before checking, so `plans/../src/x.md`, absolute paths outside the project, nested subdirectories, and non-`.md` files are all refused. Blocked calls tell the model to save the plan in `plans/` or ask you to run `/plan`.
- Saves the plan as `plans/<topic>.md`: the model writes it during planning, presents it to you, and asks whether it is correct and complete before expecting to implement. Approval is a conversation, not a dialog.
- Blocks `bash` commands that write to the filesystem:
  - **block** — file-writing redirections (`>`, `>>`, `>|`, `>&` to a file, `<>`) and known mutating commands: `rm`, `mv`, `cp`, `chmod`, `chown`, `tee`, `dd`, `mkdir`, `touch`, `ln`, `truncate`, `sed -i`, mutating `git` subcommands (`add`, `commit`, `push`, `reset`, `checkout`, `clean`, `config`, …), `git --output`/`-c`, `find -delete/-exec`, `fd --exec`, `rg --pre`. Commands hidden inside `$( )`, backticks, `<()`, `>()`, or a subshell are classified too, and wrapper programs (`sudo`, `env`, `nohup`, `xargs`, `command`, `time`, `nice`, …) are unwrapped, so `sudo rm` still blocks. No dialog, just a refusal.
  - **allow** — everything else, including commands the classifier does not recognize. Quoted operators, fd-to-fd redirects (`2>&1`), `/dev/null` redirects, and heredoc bodies are understood.

There is no confirmation tier. Plan Mode's job is to stop file changes; Pi's own approval mode already governs whether a command may execute, so asking again here would add friction without adding safety. `bun test`, `cd src && rg foo`, and `sed -n '1,50p' f` run exactly as they do in regular Pi.

Toggling during a run is queued: the guard, badge, and prompt keep their current state until the run ends, then the requested state applies.

## Non-goals

- No browser-based plan review or approval UI; the plan is a Markdown file in `plans/` and approval happens in chat.
- No todo extraction, progress markers, or task tracker.
- No custom tools, model switching, or tool-list changes.
- No interception of MCP or other extension tools; only Pi's built-in `write`, `edit`, and `bash` are guarded.
- No automatic exit: only `/plan` or `alt+p` leaves Plan Mode. The model is instructed to ask you to toggle, never to toggle for you.
- No bash exception for `plans/`: use the `write` tool to save a plan. Shell redirection to `plans/x.md` is still refused, since exempting it would mean relaxing redirect checks.
- The bash guard is a speed bump, not a sandbox: an interpreter can still write files (`python -c 'open("f","w")'`, `tar -xf`, `curl -o`). It reliably stops the ordinary shell paths, not arbitrary code execution.
- No takeover of `shift+tab`; thinking-effort cycling stays Pi's.

## Install

```bash
pi install ./pi-plan-mode
```

## Development

```bash
bun install
bun test           # unit tests for the extension and the bash classifier
bun run typecheck  # tsc --noEmit
```
