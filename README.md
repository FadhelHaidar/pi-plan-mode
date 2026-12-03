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

When Plan Mode is on, the footer shows `⏸ PLAN`. The badge disappears when the mode is off.

## What Plan Mode does

- Adds a `plan_mode` section to the system prompt that asks the model to inspect the codebase, ask clarifying questions, and produce a concrete implementation plan instead of changing files. The section is removed again when the mode is turned off, and the active tool list is never touched, so the prompt cache prefix stays intact.
- Blocks the `write` and `edit` tools with a reason that names `/plan`.
- Restricts `bash` with a three-tier policy:
  - **allow** — only when every chained segment is a proven read-only allowlisted command: `ls`, `cat`, `head`, `tail`, `rg`, `grep`, `find`, `fd`, `tree`, `wc`, `stat`, `file`, `pwd`, `which`, `ps`, `df`, `du`, and read-only `git status|diff|log|show|branch`. Quoted operators, fd-to-fd redirects (`2>&1`), and `/dev/null` redirects are understood.
  - **block** — obvious mutations: file-writing redirections (`>`, `>>`, `>|`, fd redirects to real paths) and `sed -i`, `tee`, `rm`, `mv`, `cp`, `chmod`, `chown`. No dialog, just a refusal.
  - **confirm** — everything else, including mutation-capable variants (`find -delete/-exec`, `fd --exec`, `rg --pre`, `git -c`, `git --output`, mutating `git branch` forms), command substitution, subshells, process substitution, and any command the classifier cannot read with confidence. With a UI you get `Plan Mode: Allow command?`; without a UI the command is blocked.

The block list is deliberately short and not exhaustive: `dd`, `python -c`, and `git reset --hard` fall to **confirm**, not **block**. Approvals are per invocation and never persisted.

Toggling during a run is queued: the guard, badge, and prompt keep their current state until the run ends, then the requested state applies.

## Non-goals

- No plan documents, plan review, or approval flow.
- No todo extraction, progress markers, or task tracker.
- No custom tools, model switching, or tool-list changes.
- No interception of MCP or other extension tools; only Pi's built-in `write`, `edit`, and `bash` are guarded.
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
