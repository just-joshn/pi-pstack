# pstack in Pi

pstack skills use Cursor names. In Pi, read this file once per session, then map each Cursor name in a skill with the tables below. `<pstack>` means the installed `@justjoshn/pstack-pi-adaptor` package folder that holds `skills/`, `agents/`, and `docs/`. The pstack extension puts `<pstack>` and this file's path in a `<pstack>` system prompt section on every turn. If a Cursor field has no row, drop it and say so. Never pass a field or value a tool schema rejects.

## Tools

| Cursor | Pi (`pstack`) |
| --- | --- |
| `Task` | `pstack_task`. Runs a subagent as a child Pi process (`pi --mode json -p`) on the parent's own Pi build, in its own session. The child loads your installed extensions, MCP servers, and skills, but never gets `pstack_task`, so subagents cannot delegate further. Use `pstack_task_status` to list tasks, or to get, wait for, or stop one. At most 8 tasks run at once, and a task stops after `timeoutSeconds` (default 4 hours, maximum 24 hours). `/reload`, `/new`, `/resume`, and a fork stop running tasks. Continue a stopped task with `resume`. |
| `AskQuestion` | `pstack_ask`, which prompts through `ctx.ui` in the TUI and in RPC clients. In print (`-p`) and JSON mode there is no UI and it says so, so ask in plain text. |
| Open a todolist, or copy steps into the todolist tool | `pstack_todo`. The list lives on the active session branch, survives reload and resume, follows `/tree` navigation, and shows in the footer and a widget. `/pstack-todos` shows it. |
| Run another pstack skill (`/name` or "the **name** skill") | `read` `<pstack>/skills/<name>/SKILL.md` and follow it. When you tell the user to type it, write `/skill:<name>`. A principle cited as "the **Title** principle skill" is `principle-<title in kebab case>`, so **Sequence Work into Verifiable Units** is `principle-sequence-verifiable-units`. |
| `Read`, `Write`, `Edit`, `Bash` | `read`, `write`, `edit`, `bash`. |
| `Grep`, `Glob` | `grep` and `find` when the session has them (Pi's defaults are `read`, `bash`, `edit`, `write`), otherwise `bash` with `rg`. |

## Subagent fields

| Cursor | Pi (`pstack`) |
| --- | --- |
| `subagent_type: generalPurpose` | `agent: "general"` (the default). |
| `poteto-agent`, `comment-sicko` | `agent: "poteto-agent"` and `agent: "comment-sicko"`. pstack appends the body of `<pstack>/agents/<name>.md` to the child's system prompt. A `poteto-agent` brief must open with poteto-mode's `worker.md` line. pstack adds that line when the brief has none. |
| The `model:` line in `poteto-agent`'s file | pstack drops it, so the Cursor slug never reaches Pi. Pass `model` (and `thinking` when the role names an effort) on every `pstack_task` call, mapped with the Models table. |
| `readonly: true` | `readonly: true`. The child gets `read`, `grep`, `find`, `ls`, and `bash`, with MCP off, plus a gate that blocks every other tool and any bash command it cannot prove read-only. It allows one read-only pipeline of commands such as `git log`, `git diff`, `rg`, and `cat`, with no redirection, `;`, `&&`, `$`, braces, line breaks, or `cd` (use `git -C <dir>`). Its brief says "do not edit files". Two things can still get around the gate: a trusted extension that rewrites tool calls in its own hooks, and the repository's own git config, such as a diff driver or `core.fsmonitor`, which git runs. Still check `git status` afterward. |
| `readonly: false` | `readonly: false` (the default). The child keeps Pi's default tools and your extensions and MCP servers. |
| `environment: "cloud"` | `isolation: "worktree"`. The child works in a new Git worktree on branch `pstack/<taskId>`, under `<agent-dir>/pstack/worktrees/` (normally `~/.pi/agent`). When it finishes, a worktree with no changes, no commits, and no new ignored files is removed with its branch. Otherwise pstack keeps it and reports its path, branch, commits, and uncommitted files. Removal never forces. |
| `environment: "local"` | Omit `isolation`. |
| `cloud_base_branch: <b>` | `baseBranch: "<b>"`, the branch or commit the worktree starts from. |
| `run_in_background: true` | `background: true`. `pstack_task` returns a `taskId` at once, and when the child finishes pstack posts its result to the session, which starts your next turn. Omitting `background` uses the agent file's `is_background` (true for `poteto-agent`). In print and JSON mode the process ends with the prompt, so a background task runs in the foreground and its result says so. |
| `resume` | `resume: "<taskId>"`. The new task continues the earlier task's conversation from its transcript (also after reload or resume). It keeps the earlier task's `readonly` and `isolation` unless you pass them, and runs in its kept worktree when it has one, or in a new worktree when the old one was removed. Resume only in the cases poteto-mode allows. Otherwise start a fresh task. |
| `file_attachments` | `fileAttachments: ["path", ...]`. pstack checks that each path exists and lists the absolute paths in the brief. |

## Models

Call `pstack_models` with `action: "list"` for the authenticated Pi models in this session's model scope (`--models` or `enabledModels`, when set) as `provider/id` and each one's real thinking levels (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`).

| Cursor | Pi (`pstack`) |
| --- | --- |
| `claude-<family>-<version>-<effort>[-fast]`, such as `claude-opus-5-5-xhigh` | Pass the slug itself, or the `provider/id` it maps to, as `model`. pstack drops `-fast`, takes the effort as the thinking level, and picks the catalog model whose id is `claude-<family>-<version>` (or a dated build of it). If that version is missing, it runs the newest model of the same family (`opus`, `sonnet`, `haiku`, `fable`), as Claude Code's family aliases do, and says so. An effort the model lacks is lowered to the highest level it supports below the requested one, and the result says so. |
| A `gemini-*` or other non-Claude slug | Includes `grok-*` and `gpt-*`. pstack runs the catalog model with that exact id when one exists. Otherwise the child runs on the parent's model, and the result says so. |
| `auto` or `inherit-parent` | Omit `model`, or pass either alias. The child runs on the parent session's current model and thinking level. |
| The `pstack-models.mdc` rule, `~/.cursor/rules/pstack-models.mdc` | `~/.pi/agent/rules/pstack-models.md` (under `--agent-dir` or `$PI_CODING_AGENT_DIR` when set). pstack reads it before every turn and puts it in the `<pstack>` system prompt section, so its role lines are already in context. If the file or the role's line is missing, use the skill's default slug. |
| A role value `<model> <effort>`, such as `anthropic/claude-opus-5-5 high` | Pass it as `model` unchanged. pstack splits off the effort. |

## setup-pstack

pstack reads `~/.pi/agent/rules/pstack-models.md` into the system prompt before every turn, so `setup-pstack` writes its rule there. Follow its steps with these changes:

- Detect. Call `pstack_models` with `action: "list"`. A real model is written `<provider/id> <effort>`, such as `anthropic/claude-opus-5-5 xhigh`. The effort is the last token, so the budget step works as written. The family is the `provider/id`. Never write `-fast`.
- Defaults. Map each default slug with the Models table to a listed model: `claude-opus-5-5-xhigh-fast` is the listed `claude-opus-5-5` at `xhigh`, `claude-opus-5-5-high-fast` is it at `high`, `claude-fable-5-2-high` is the listed `claude-fable-5-2` at `high`, and `gemini-4-neon-xhigh` is the listed `gemini-4-neon` at `xhigh`. When a default's model is not listed, recommend `inherit-parent` for that role or seat.
- Write. Call `pstack_models` with `action: "write"`, the `budget`, and one `roles` entry per role from step 5 (a list for panel roles). It rejects unknown roles, models that were not listed, efforts the model lacks, and anything above `xhigh`, then writes the whole file atomically with no frontmatter, the comment lines, `# defaults: 3`, and the `# budget` line. Re-running it with the same choices writes the same file. Never put role lines in `AGENTS.md` or `CLAUDE.md`. The rule applies from the next turn.

## Paths

| Cursor | Pi (`pstack`) |
| --- | --- |
| `.cursor/skills/`, `~/.cursor/skills/` | `.pi/skills/` or `.agents/skills/` in the project, `~/.pi/agent/skills/` or `~/.agents/skills/` for the user. |
| `~/.cursor/plugins/`, `.cursor-plugin/plugin.json` | Pi packages, installed with `pi install` and declared by `package.json`'s `pi` key (`extensions`, `skills`). `<pstack>` is the installed `@justjoshn/pstack-pi-adaptor` folder. |
| `.cursor/rules/*.mdc`, always-applied rules | `AGENTS.md` or `CLAUDE.md`, which Pi loads natively. Pi never reads `.mdc` files. The model rule is the exception. See Models. |
| `https://github.com/cursor/plugins/blob/main/pstack/<path>` | `<pstack>/<path>` when that file exists (`<pstack>/PSTACK-README.md` for `pstack/README.md`). The package ships the skills, agents, `docs/guide/`, and `PSTACK-README.md`. Read the local copy and never fetch it. Give the user the URL when they need a link. |
| Transcripts in `~/.cursor/projects/<slug>/agent-transcripts/` | `~/.pi/agent/sessions/<slug>/<timestamp>_<session>.jsonl`. The slug is the workspace path without its leading `/`, with each other `/`, `\`, and `:` changed to `-`, wrapped in `--`, so `/Users/you/proj` is `--Users-you-proj--`. The newest `.jsonl` directly in that folder is the current session, and `$PI_SESSION_FILE` names it in `bash`. Its `<timestamp>_<session>/subagents/` folder holds the transcripts of its `pstack_task` children, which `pstack_task` also returns as `session`. Read only this workspace's folder. |

## Cursor-only features

Pi has no Cursor Automations, Bugbot, Cursor cloud agents, or built-in PR tool. When a step needs one, put one line in your reply, `Skipped in Pi: <step>. <reason>.`, then go on to the next step. Do not stop, ask, or retry. When a later step needs what the skipped step made, such as a URL or a key, leave a placeholder and name it in the line.

| Cursor | Pi (`pstack`) |
| --- | --- |
| Cursor Automations: routines, `update_state` routine calls, `api2.cursor.sh/automations` webhooks, routine wakes, and `SendToUser` secret requests | Skip with the line. |
| Bugbot | Bugbot comments on a GitHub PR are ordinary review threads, so triage them with the forge command that the step gives. Skip a step that starts, waits for, or configures Bugbot when the PR has no Bugbot check or comment. |
| Cursor cloud agents | `environment: "cloud"` maps to `isolation: "worktree"`, as in Subagent fields. Skip a step that needs the cloud agent itself, such as its dashboard status or its own machine. |
| A built-in PR tool | Use the forge command that the step gives, such as `gh pr create`. That is not a skip, so write no line. |

## Other Cursor names

| Cursor | Pi (`pstack`) |
| --- | --- |
| `/loop` | pstack registers `/loop`. `/loop <interval> [maxRuns] [prompt]` (interval `90s`, `30m`, `1h`, or `1d`) sends the prompt on that heartbeat, skipping a beat while the agent is busy. With no prompt, as in `/loop 1h`, it asks the agent to re-check the current task. `/loop <prompt>`, such as `/loop until done`, re-sends the prompt after each run until a reply's last line reads `LOOP DONE`, or a run is aborted. The heartbeat form stops after `maxRuns` (default 20), and the self-paced form after 20 runs. The prompt may be a command or skill, such as `/skill:ketchup`. `/loop stop` ends it. Only the user can start a loop, so tell them once what to send. |
| Custom Mode | `/poteto-mode --on` keeps poteto-mode in the system prompt on every turn of the current session branch, and `/poteto-mode --off` ends it. `/poteto-mode <task>` runs one task in poteto-mode. |
| `/add-plugin` | `pi install npm:@justjoshn/pstack-pi-adaptor` (or `pi -e <path>` for one run). |
| Project worker | `pstack_task` with `agent: "poteto-agent"`, its kickoff opening with poteto-mode's `worker.md` line. |
| `/in-cloud` | `pstack_task` with `isolation: "worktree"`. Skip a step that needs the cloud machine itself. |
| `.cursor/worktrees/` | Worktrees that `pstack_task` creates live in `<agent-dir>/pstack/worktrees/` on branches `pstack/<taskId>`. |
| `/visualize` | A Mermaid diagram in your reply. |
| `/create-skill` | Write `.pi/skills/<name>/SKILL.md` or `.agents/skills/<name>/SKILL.md`. |
| `deslop`, `control-cli`, `control-ui` from `cursor-team-kit` | Bundled in `<pstack>/skills/`. Run them as `/skill:deslop`, `/skill:control-cli`, and `/skill:control-ui`, or read `<pstack>/skills/<name>/SKILL.md`. |
| `make-bot-ui` | Needs Cursor Automations, so skip it with `Skipped in Pi: make-bot-ui. Pi has no Cursor Automations.` |
