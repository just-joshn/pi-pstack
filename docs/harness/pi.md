# pstack in Pi

pstack skills use Cursor names. In Pi, read this file once per session, then map each Cursor name in a skill with the tables below. `<pstack>` means the installed `pstack-pi-adaptor` package folder that holds `skills/`, `agents/`, and `docs/`. The `pstack-pi-adaptor` extension injects `<pstack>` into your system prompt on every turn. If a Cursor field has no row, drop it and say so. Never pass a field or value a tool schema rejects.

## Tools

| Cursor | Pi (`pstack-pi-adaptor`) |
| --- | --- |
| `Task` | `pstack_task`. Runs an isolated `pi --mode json` subagent with streaming output, abort propagation, worktree isolation, read-only tool restriction, background execution, and resume. Use `pstack_task_status` to check, wait on, or stop a background task. |
| `AskQuestion` | `pstack_ask`. Prompts the user via `ctx.ui.select` and `ctx.ui.input` in interactive TUI and RPC modes. In headless `-p` or JSON mode (`!ctx.hasUI`) it returns a non-interactive notice, so ask in plain text. |
| Open a todolist, or copy steps into the todolist tool | `pstack_todo`. Persists the checklist on the active session branch via `pi.appendEntry`, restores it across resume and `/tree` navigation, and displays live progress in the footer and widget. Users can inspect it with `/pstack-todos`. |
| Run another pstack skill (`/name` or "the **name** skill") | `read` `<pstack>/skills/<name>/SKILL.md` and follow it. When you tell the user to type it, write `/skill:<name>`. |
| `Read`, `Write`, `Edit`, `Bash` | `read`, `write`, `edit`, `bash`. |
| `Grep`, `Glob` | `grep`, `find`, `ls`, or `bash` with `rg`. |

## Subagent fields

| Cursor | Pi (`pstack-pi-adaptor`) |
| --- | --- |
| `subagent_type: generalPurpose` | `agent: "general"`. Runs a child Pi process with default tools and inherits the parent's working directory. |
| `poteto-agent`, `comment-sicko` | `agent: "poteto-agent"` and `agent: "comment-sicko"`. `pstack-pi-adaptor` loads `<pstack>/agents/<name>.md` as child system instructions. |
| The `model:` line in `poteto-agent`'s file | `pstack-pi-adaptor` strips the Cursor `model:` frontmatter line before starting the child so the Cursor slug never reaches Pi's API. Pass `model` and `thinking` on `pstack_task`, mapped with the Models table. |
| `readonly: true` | `readonly: true` on `pstack_task`. Restricts the child Pi process to read-only built-in tools (`read,grep,find,ls`) and adds a "do not edit files" instruction to its brief. |
| `readonly: false` | `readonly: false` (default). |
| `environment: "cloud"` | `isolation: "worktree"` on `pstack_task`. Creates a detached Git worktree in a temporary directory and returns its path and diff summary. |
| `environment: "local"` | Omit `isolation` (defaults to `"local"`). |
| `cloud_base_branch: <b>` | `baseBranch: "<b>"` on `pstack_task`. Checks out `<b>` in the isolated worktree. |
| `run_in_background: true` | `background: true` on `pstack_task`. Returns a `taskId` immediately; poll, wait, or stop it with `pstack_task_status`. Note: `is_background: true` in `agents/poteto-agent.md` is ignored; pass `background: true` explicitly when you want asynchronous execution. |
| `resume` | `resume: "<taskId>"` on `pstack_task`. Reuses the child's saved Pi session file via `--session`. |
| `file_attachments` | `fileAttachments: ["path1", ...]` on `pstack_task`. Appends the validated paths to the child prompt. |

## Models

Call `pstack_models` to enumerate the authenticated Pi models from `ctx.modelRegistry.getAvailable()`, each with its `provider/id` and supported thinking levels (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`).

| Cursor | Pi (`pstack-pi-adaptor`) |
| --- | --- |
| `claude-<family>-<version>-<effort>[-fast]`, such as `claude-opus-5-5-xhigh` | Pass the matching Pi `provider/id` from `pstack_models` in `model` and the effort (`xhigh`, `high`, `medium`, `low`) in `thinking`. Drop `-fast`. If Fable or the requested model is unavailable, omit `model` to inherit the parent and say so. |
| A `gemini-*`, `grok-*`, `gpt-*`, or other non-Claude slug | Pass the matching Pi `provider/id` from `pstack_models` in `model` and the effort in `thinking`. If unavailable, omit `model` to inherit the parent and say so. |
| `auto` or `inherit-parent` | Omit `model` and `thinking` on `pstack_task` so the child inherits the parent session's model and thinking level. |
| The `pstack-models.mdc` rule, `~/.cursor/rules/pstack-models.mdc` | `~/.pi/agent/rules/pstack-models.md` (or `$PI_CODING_AGENT_DIR/rules/pstack-models.md`). `pstack-pi-adaptor` reads this file in `before_agent_start` and injects it into the system prompt on every turn. If the file or a role's line is missing, use the skill's default slug. |
| A role value `<provider/model> <effort>`, such as `anthropic/claude-opus-4-6 high` | Pass `model: "anthropic/claude-opus-4-6"` and `thinking: "high"` to `pstack_task`. |

## setup-pstack

`pstack-pi-adaptor` loads `~/.pi/agent/rules/pstack-models.md` (respecting `$PI_CODING_AGENT_DIR`) into the system prompt on every turn via `before_agent_start`, so `setup-pstack` writes its rule there. Follow its steps with these changes:

- Detect. Call `pstack_models` to enumerate available Pi models and their supported thinking levels. Write each real model as `<provider/model> <effort>`, such as `anthropic/claude-opus-4-6 xhigh`. The effort is the last token, so the budget step works as written. Never write `-fast`.
- Defaults. Map each default slug to a detected model from `pstack_models` using the Models table above, or `inherit-parent` when no matching provider model is available.
- Write. Write `~/.pi/agent/rules/pstack-models.md` (or `$PI_CODING_AGENT_DIR/rules/pstack-models.md`) with no frontmatter, then the comment lines, `# defaults: 3`, the `# budget` line, and one line per role from step 5. Overwrite the whole file. Never put the role lines in `AGENTS.md` or `CLAUDE.md`. `pstack-pi-adaptor` rereads the file on the next turn.

## Paths

| Cursor | Pi (`pstack-pi-adaptor`) |
| --- | --- |
| `.cursor/skills/`, `~/.cursor/skills/` | `.agents/skills/`, `.pi/skills/`, `~/.agents/skills/`, `~/.pi/agent/skills/` |
| `~/.cursor/plugins/`, `.cursor-plugin/plugin.json` | Pi packages installed via `pi install` (`package.json` with `"pi": { "extensions": [...], "skills": [...] }`). `<pstack>` is the installed `pstack-pi-adaptor` package directory. |
| `.cursor/rules/*.mdc`, always-applied rules | `AGENTS.md` or `CLAUDE.md` (loaded natively by Pi). Pi never reads `.mdc` files. The model rule `~/.pi/agent/rules/pstack-models.md` is the exception, loaded by `pstack-pi-adaptor`. |
| `https://github.com/cursor/plugins/blob/main/pstack/<path>` | `<pstack>/<path>` when that file exists (`<pstack>/PSTACK-README.md` for upstream `pstack/README.md`). The package ships all skills, agents, `docs/guide/`, `PSTACK-README.md`, and `docs/harness/pi.md`. Read the local copy and never fetch it. Give the user the URL when they need a link. |
| Transcripts in `~/.cursor/projects/<slug>/agent-transcripts/` | `~/.pi/agent/sessions/<slug>/<session>.jsonl` (native Pi JSONL session transcripts). Subagent transcripts live at the `sessionFile` path returned by `pstack_task`. Read only this workspace's session folder. |

## Cursor-only features

Pi has no Cursor Automations, Bugbot, Cursor cloud agents, or built-in PR tool. When a step needs one, put one line in your reply, `Skipped in Pi: <step>. <reason>.`, then go on to the next step. Do not stop, ask, or retry. When a later step needs what the skipped step made, such as a URL or a key, leave a placeholder and name it in the line.

| Cursor | Pi (`pstack-pi-adaptor`) |
| --- | --- |
| Cursor Automations: routines, `update_state` routine calls, `api2.cursor.sh/automations` webhooks, routine wakes, and `SendToUser` secret requests | Skip with the line. |
| Bugbot | Bugbot comments on a GitHub PR are ordinary review threads, so triage them with the forge command that the step gives. Skip a step that starts, waits for, or configures Bugbot when the PR has no Bugbot check or comment. |
| Cursor cloud agents | `environment: "cloud"` maps to `isolation: "worktree"`, as in Subagent fields. Skip a step that needs the cloud agent itself, such as its dashboard status or its own machine. |
| A built-in PR tool | Use the forge command that the step gives, such as `gh pr create`. That is not a skip, so write no line. |

## Other Cursor names

| Cursor | Pi (`pstack-pi-adaptor`) |
| --- | --- |
| `/loop` | `/loop <intervalSeconds> [maxRuns] <prompt>` and `/loop stop`, registered natively by `pstack-pi-adaptor`. |
| Custom Mode | `/poteto-mode --on`, `/poteto-mode --off`, and `/poteto-mode <task>`, registered natively by `pstack-pi-adaptor`. Keeps poteto-mode instructions active in the system prompt on every turn for the active session branch. |
| `/add-plugin` | `pi install npm:@justjoshn/pstack-pi-adaptor` (or `pi -e ./extensions/pstack-pi-adaptor.ts` for one run). |
| Project worker | `pstack_task` with `agent: "poteto-agent"`. Its kickoff opens with the `worker.md` line from poteto-mode. |
| `/visualize` | A Mermaid diagram in your reply. |
| `/create-skill` | Write `.agents/skills/<name>/SKILL.md` or `.pi/skills/<name>/SKILL.md`. |
| `deslop`, `control-cli`, `control-ui` from `cursor-team-kit` | Bundled directly in `pstack-pi-adaptor/skills/`. Run them as `/skill:deslop`, `/skill:control-cli`, and `/skill:control-ui`, or read `<pstack>/skills/<name>/SKILL.md`. |
| `make-bot-ui` | Needs Cursor Automations, so skip it with `Skipped in Pi: make-bot-ui. Pi has no Cursor Automations.` |
