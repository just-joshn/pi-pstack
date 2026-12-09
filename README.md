# @justjoshn/pstack-pi-adaptor

Native [Pi](https://pi.dev/) extension and harness adapter for Cursor's [pstack](https://github.com/cursor/plugins/tree/main/pstack) plugin and its [cursor-team-kit](https://github.com/cursor/plugins/tree/main/cursor-team-kit) dependencies (`deslop`, `control-cli`, `control-ui`).

`pstack-pi-adaptor` mirrors the architecture of [`cursor/plugins/harness/pstack/claude-code`](https://github.com/cursor/plugins/blob/main/harness/pstack/claude-code/docs/harness/claude-code.md): upstream pstack skills, agents, and guides are generated verbatim with a deterministic Pi adapter header pointing to [`docs/harness/pi.md`](docs/harness/pi.md), paired with a minimal native Pi extension (`extensions/pstack-pi-adaptor.ts`) that supplies the capabilities Cursor and Claude Code have built in (`Task`, `AskQuestion`, todolist, always-loaded `pstack-models.md`, `/poteto-mode`, and `/loop`).

## Requirements

- Pi `1.7.0` (or compatible `@earendil-works/pi-coding-agent`)
- Node.js `22.23.5+`, `24.22.3+`, or `26.13.1+`
- Git (for `isolation: "worktree"` subagents)

## Install

```sh
pi install npm:@justjoshn/pstack-pi-adaptor
```

Or try it for a single session without installing:

```sh
pi -e ./extensions/pstack-pi-adaptor.ts
```

## What `pstack-pi-adaptor` provides

- **63 skills** discovered natively by Pi (`/skill:<name>`): all 60 upstream `pstack` skills (`0.15.51`) plus the 3 `cursor-team-kit` dependencies (`deslop`, `control-cli`, `control-ui`).
- **2 bundled agents**: `agents/poteto-agent.md` and `agents/comment-sicko.md` (with Cursor `model:` frontmatter slugs stripped automatically before spawning Pi).
- **Pi harness adapter**: [`docs/harness/pi.md`](docs/harness/pi.md), mapping every Cursor tool, subagent field, model slug, path, and Cursor-only feature to Pi.
- **Native Pi tools** registered by `extensions/pstack-pi-adaptor.ts`:
  - `pstack_task` and `pstack_task_status`: isolated `pi --mode json` subagents with streaming progress, `readonly: true` tool restriction, `isolation: "worktree"`, `baseBranch`, `background: true`, `resume`, `fileAttachments`, abort propagation, and bounded output.
  - `pstack_ask`: structured single-select and multi-select user questions via `ctx.ui.select` / `ctx.ui.input`, with non-interactive fallback in print/JSON mode.
  - `pstack_todo`: branch-persisted todolist (`pi.appendEntry`) restored on `session_start` and `session_tree`, rendered in the footer and widget.
  - `pstack_models`: enumerates authenticated Pi models and reasoning levels from `ctx.modelRegistry.getAvailable()`.
- **Native Pi commands & hooks**:
  - `/poteto-mode --on | --off | status | <task>`: branch-persisted Custom Mode equivalent.
  - `/loop <seconds> [maxRuns] <prompt> | stop`: recurring follow-up prompt scheduler with `session_shutdown` cleanup.
  - `/pstack-todos`: displays the active branch todo list.
  - `before_agent_start` hook: injects `<pstack>` root path, `docs/harness/pi.md`, `~/.pi/agent/rules/pstack-models.md` (when present), and active `/poteto-mode` instructions.

## Verify parity and checks

```sh
npm run verify
```

This runs Biome lint/format, `tsc --noEmit`, upstream tree drift check (`npm run generate:check`), full Pi parity verification (`npm run parity:verify`), Vitest unit/integration/e2e tests with V8 coverage, `npm audit`, `npm pack --dry-run`, and a real tarball install + Pi loader smoke test (`npm run test:package`).
