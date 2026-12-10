# @justjoshn/pstack-pi-adaptor

Native [Pi](https://pi.dev/) extension and harness adapter for Cursor's [pstack](https://github.com/cursor/plugins/tree/main/pstack) plugin and its [cursor-team-kit](https://github.com/cursor/plugins/tree/main/cursor-team-kit) dependencies (`deslop`, `control-cli`, `control-ui`).

It is the Pi counterpart of [`cursor/plugins/harness/pstack/claude-code`](https://github.com/cursor/plugins/blob/main/pstack/docs/harness/claude-code.md). The upstream skills, agents, and guide ship unchanged apart from one adapter line in the 23 skills that use Cursor names, which points at [`docs/harness/pi.md`](docs/harness/pi.md), and links to files the package does not ship, which point at GitHub. A Pi extension supplies what Cursor and Claude Code have built in: subagents, questions, a todolist, the per-role model rule, and `/loop`, plus Cursor's Custom Mode.

Parity with the Claude Code adapter is tracked requirement by requirement in [`parity/PARITY.md`](parity/PARITY.md), and compliance with the Pi extension docs in [`parity/DOC-COMPLIANCE.md`](parity/DOC-COMPLIANCE.md). Both are generated from evidence by `npm run parity:verify`.

## Requirements

- Pi `1.8.0` or later. Tested on `1.8.0` and `1.9.0`. Pi `1.7.0` and earlier lack `pi.appendUsage()` and fail.
- Node.js `22.23.5+`, `24.22.3+`, or `26.13.1+`
- Git, for `isolation: "worktree"` subagents

## Install

```sh
pi install npm:@justjoshn/pstack-pi-adaptor
```

To try it for one session from a checkout, run `pi -e ./extensions/pstack-pi-adaptor.ts`.

Then run `/skill:setup-pstack` once to choose a model per pstack role, and start work with `/skill:poteto-mode <task>` or `/poteto-mode --on`.

## What it provides

- **63 skills** that Pi discovers from the package (`/skill:<name>`): the 60 `pstack` skills (`0.15.51`) and `deslop`, `control-cli`, and `control-ui` from `cursor-team-kit` (`1.2.0`), all from `cursor/plugins@86f7cde`.
- **2 agents**, `agents/poteto-agent.md` and `agents/comment-sicko.md`. Their Cursor `model:` slug is never passed to Pi.
- **The Pi adapter**, [`docs/harness/pi.md`](docs/harness/pi.md), which maps every Cursor tool, subagent field, model slug, path, and Cursor-only feature to Pi.
- **Tools**
  - `pstack_task` runs a subagent as a child Pi process on the parent's own Pi build, in its own session under the parent's `<session>/subagents/` folder. It supports `agent` (`general`, `poteto-agent`, `comment-sicko`) and `readonly` (`read`, `grep`, `find`, `ls`, and a gated read-only `bash`, with no MCP). It also supports `isolation: "worktree"` on branch `pstack/<taskId>` with `baseBranch`, plus `model`/`thinking` mapped from Cursor slugs or role values, and `background` with a completion notice. Finally, it supports `resume` (forks the earlier transcript) and `fileAttachments`. Children inherit the parent's model, extensions, and MCP servers, never get `pstack_task`, are killed on abort, and record their usage in the parent session.
  - `pstack_task_status` lists tasks, or gets, waits for, or stops one.
  - `pstack_ask` asks single- or multi-select questions through Pi's UI (TUI and RPC), and tells the agent to ask in plain text when there is no UI.
  - `pstack_todo` keeps a todolist on the active session branch.
  - `pstack_models` lists authenticated models with their real thinking levels (`action: "list"`), and validates and writes the per-role model rule (`action: "write"`).
- **Commands**
  - `/poteto-mode --on | --off | status | <task>` is Pi's Custom Mode equivalent.
  - `/loop <90s|30m|1h|1d> [maxRuns] [prompt]` sends a heartbeat. `/loop <prompt>` (such as `/loop until done`) re-prompts until a reply's last line reads `LOOP DONE`. `/loop stop` ends either.
  - `/pstack-todos` shows the todolist.
- **Every turn**, a `<pstack>` system prompt section carries the package root, the adapter path, `~/.pi/agent/rules/pstack-models.md` when it exists, and poteto-mode when it is on.

## Configure

`/skill:setup-pstack` detects your models with `pstack_models`, asks for a budget, and writes `~/.pi/agent/rules/pstack-models.md` (under `--agent-dir` or `$PI_CODING_AGENT_DIR` when set). Each line names a role and a value: `<provider/id> <effort>`, `inherit-parent`, or `auto`. The rule applies from the next turn. A missing role falls back to the skill default.

When pstack runs inside an SDK host rather than the `pi` CLI, set `PI_PSTACK_PI_BIN` to the Pi CLI that subagents should run.

## Develop

```sh
npm ci --ignore-scripts
npm run verify
```

`verify` runs Biome and `tsc`, then the upstream tree check (including equivalence with the pinned Claude Code tree), then Vitest with coverage. It then runs parity and doc-compliance verification, `npm audit`, `npm pack --dry-run`, and a tarball smoke test that installs the package with `pi install` and runs a real delegation outside the checkout. The end-to-end tests drive the real Pi CLI in print, JSON, and RPC modes against a scripted model (`test/fixtures/faux-provider.ts`), so they need no credentials and make no network calls.

To regenerate the distribution from a `cursor/plugins` checkout, run:

```sh
node scripts/generate-pstack-pi-adaptor.mjs --source <cursor-plugins>
node scripts/generate-pstack-pi-adaptor.mjs --source <cursor-plugins> --check
node scripts/verify-parity.mjs --write
```

Design decisions are logged in [`parity/DECISIONS.md`](parity/DECISIONS.md).
