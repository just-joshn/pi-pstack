# Dual-host scenario replays

The Claude Code reference adaptor is the pstack skills plus a mapping guide. It has no runtime of its own, so a playbook's branches are model decisions on both hosts. A replay holds the model constant and compares the adaptors.

`npm run replay -- <plugins> [row ...]` installs the packed extension in a clean Pi agent directory, then runs each scenario twice against a deterministic model fixture:

1. Pi, through RPC with `/skill:<skill> <goal>`.
2. Claude Code with `--plugin-dir harness/pstack/claude-code` from the pinned checkout, through `claude -p /pstack:<skill> <goal>`.

The same script answers both hosts. Each abstract action becomes the host's own tool call. Each host starts from an identical new workspace. A scenario passes when all of these hold:

- Both hosts took the same steps for each owner, and every step returned the expected result.
- Every playbook `read` returned the same bytes on both hosts. Claude Code's line-number prefixes are ignored.
- Both hosts left identical files, commit subjects, `git status`, and forge calls.
- The scenario's own `expect` assertions hold for the outcome the atlas row names.

Scenarios run four at a time. Set `REPLAY_JOBS` to change that. Pass row names to run only those modules, such as `npm run replay -- <plugins> bug-fix swarm/coverage`. Set `REPLAY_DEBUG=1` to print each scripted decision. Set `REPLAY_DEBUG_FILE=<path>` to write each request's full tool results as JSON lines.

## Scenario shape

Put one module per atlas row at `scripts/scenarios/<row>.mjs`. Its default export is one scenario or an array of scenarios, one per meaningful branch.

| Field | Meaning |
| --- | --- |
| `row`, `branch` | The atlas anchor and a short branch name. |
| `skill`, `goal` | The command is `/skill:<skill> <goal>` on Pi and `/pstack:<skill> <goal>` on Claude Code. The goal must be unique text. |
| `setup(cwd, git)` | Builds the workspace. `git(...args)` runs Git in it with a fixed identity. |
| `script` | The parent's steps for the first turn. |
| `followUps` | Optional `{ prompt, script, fresh, skill, projectSkill }` turns. `projectSkill` invokes a workspace skill as `/skill:<name>` on Pi and `/<name>` on Claude Code. `fresh: true` starts a new session: `new_session` on Pi, and Claude Code without `--continue`. |
| `workers` | Scripts for workers, keyed by the lowercase name after `WORKER_` in the brief. |
| `forge` | Optional `{ match, stdout, stderr, code, cli, replies }` entries for fake CLIs on `PATH`, `gh` by default. `replies` answer successive matching calls in order. Every call is logged and compared, in order unless `forgeOrder: 'any'`. |
| `dialog(request)` | Optional Pi dialog answer. The default confirms. |
| `expect(state)` | Asserts `state.files`, `state.commits`, `state.status`, and `state.forge`. |
| `outcome` | One sentence printed on success. |

A step is an object with one action, an optional `label`, and an optional `expect` regular expression for its result. A step can also be a function `(ctx, results)` that returns a step. `ctx` holds `host`, `cwd`, `skillDir`, and `brief`, the worker's first message. Use `host` only where the reference guide assigns a step to the model and Pi's extension does it, such as the `worker.md` kickoff line. `results` holds the earlier results in this turn. A `{ text }` step ends the turn with that reply.

| Action | Pi | Claude Code |
| --- | --- | --- |
| `read: { path }` | `read` | `Read` |
| `bash: { command }` | `bash` | `Bash` |
| `edit: { path, old, replacement }` | `edit` | `Edit` |
| `write: { path, content }` | `write` | `Write` |
| `plan: { items }` | `pstack_plan` | No call. The guide keeps the checklist in the reply. Not compared. |
| `delegate: { brief, access, kind, role, model }` | `pstack_delegate`, then `pstack_workers` `wait` | `Agent` with `pstack:<kind>` for plugin agents, a Claude `model` and `effort` when one applies, and `isolation: "worktree"` when `access` is `worktree` |
| `transcript: { pattern }` | `pstack_session`, then `grep` the session folder it names | `grep` this workspace's `~/.claude/projects` folder |
| `workerTranscript: { pattern }` | `pstack_workers` `list`, then `grep` the transcripts it names | `grep` the session's `subagents/` transcripts |
| `loop: { interval, condition }` | `pstack_loop_start` | No call. The guide has no `/loop` row. Not compared. |
| `fanout: { workers: [...] }` | One `pstack_delegate` per worker, then one `wait` | One response with one `Agent` call per worker |

## Writing a scenario

- Read the playbook or skill first, for example with ``read: { path: `${ctx.skillDir}/playbooks/<row>.md` }``. Expect one of its headings.
- Script the branch the atlas row names. Cover each trigger, meaningful branch, and failure or stop condition listed in its row in `docs/atlas-coverage.md`.
- Assert the observable result in `expect`. For a stop or no-write branch, assert unchanged commits and a clean status.
- Ask an operator question as the last `text` of a turn. Answer it in a `followUps` prompt. Claude Code in `-p` mode has no question tool, and the reference guide says to ask in plain text.
- Use absolute paths from `ctx.cwd` for file actions.
- A worktree worker on Claude Code refuses compound Git commands. Run each Git command as its own step.
- Read-only Pi workers have only `read`. Give a read-only worker read steps only.
- Keep results deterministic. Do not print times, temporary paths, or random IDs into files you compare.
