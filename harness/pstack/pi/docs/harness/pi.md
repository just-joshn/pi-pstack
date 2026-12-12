# pstack in Pi

pstack skills use Cursor names. In Pi, read this file once per session, then map each Cursor name in a skill with the tables below. `<pstack>` means the installed `harness/pstack/pi/` directory that holds `skills/`, `agents/`, and `docs/`. If a Cursor field has no row, drop it and say so. Never pass a field or value the tool schema rejects.

## Tools

| Cursor | Pi |
| --- | --- |
| `Task` | `pstack_delegate`. Use one call per worker. Pi can run calls in the same turn concurrently. Each call returns one worker's report. |
| `AskQuestion` | `pstack_question` with `question` and two to eight distinct `options`. In print or JSON mode, or if the tool is unavailable, ask in plain text. A dismissal is no answer. |
| Open a todolist, or copy steps into the todolist tool | Use a todo tool if the session offers it. Otherwise keep the list in your reply and update it at each phase. |
| Run another pstack skill (`/name` or "the **name** skill") | Use `read` on `<pstack>/skills/<name>/SKILL.md` and follow it. Resolve references from the file that contains them. Leaf principles use `principle-<name>`. When you tell the user to type it, write `/skill:<name>`. `disable-model-invocation: true` hides the skill from automatic selection. The native command still works. |
| `Grep`, `Glob` | Use `grep` and `find` if enabled, or `bash` with `rg` if available. |
| `Read`, `Write`, `Edit`, `Bash` | Use Pi's `read`, `write`, `edit`, and `bash` if enabled. |

## Subagent fields

| Cursor | Pi |
| --- | --- |
| `subagent_type: generalPurpose` | `role: "general-purpose"`. Put the brief in `task`. |
| `poteto-agent`, `comment-sicko` | `role: "poteto-agent"` or `role: "comment-sicko"`. Pi loads the bundled agent definition. |
| The `model:` line in `poteto-agent`'s file | It holds a Cursor slug. Map it using the Models table before passing `model` and `thinking` to `pstack_delegate`. |
| `readonly: true` | Pass `readonly: true`. `role: "explore"` is always read-only. A read-only worker gets only the parent's active built-in inspection tools. This is a tool restriction, not an OS sandbox. |
| `readonly: false` | The worker can use eligible tools the parent has enabled, subject to the parent's tool hooks. Keep independent write scopes disjoint. |
| `environment: "cloud"` | Omit. Workers use the parent's workspace and tool context. If the task only needs a separate local checkout, prepare the worktree first and put explicit paths in the brief. Skip a step that needs a cloud worker. |
| `environment: "local"` | Omit. |
| `cloud_base_branch: <b>` | Omit the field. Use `<b>` when preparing the local worktree. |
| `run_in_background: true` | Omit. Workers complete within the parent turn. Pi does not provide a detached worker handle. |
| `resume` | Start a fresh worker and include the earlier result in its brief. |
| `file_attachments` | List the paths in `task`. The worker starts with fresh conversation context. |

The adaptor runs up to four workers in parallel. For a larger fan-out, send batches. Each worker has a three-minute deadline, a 12-turn budget, and a 24-tool-call budget. Workers cannot call `pstack_delegate` themselves.

## Models

| Cursor | Pi |
| --- | --- |
| `claude-<family>-<version>-<effort>[-fast]`, such as `claude-opus-5-5-xhigh` | Use a matching `provider/model-id` and the supported `thinking` level from `pstack_models`. A Cursor slug or its `-fast` suffix is not a Pi selector. |
| A `gemini-*` or other non-Claude slug | Use the same catalog lookup. If no match can be verified, inherit the parent model and say so. |
| `auto` or `inherit-parent` | Omit `model` and `thinking` to inherit both. |
| The `pstack-models.mdc` rule, `~/.cursor/rules/pstack-models.mdc` | Use `pstack-models.md` in Pi's agent directory. `pstack_models` reports the path. The adaptor reads it before each prompt. If a role is missing, use a verified workflow default or inherit. |
| A role value `<model> <effort>`, such as `opus high` | Write `<provider/model-id> <thinking>` in the rule. Pass the two values as `model` and `thinking` to `pstack_delegate`. |

## setup-pstack

Pi reads the pstack model rule from its agent directory. Run `/skill:setup-pstack` and follow its steps with these changes:

- Detect. Use `pstack_models` for available Pi models, supported thinking levels, and the rule path. Use `filter` to narrow the list. Keep confirmed choices, drop retired roles, and resolve old Cursor or Claude Code values against the Pi catalog.
- Defaults. Use the verified model in the requested family and the closest supported thinking level at or below the role's target, up to `xhigh`. Use `inherit-parent` when no default can be verified. Ask the user if a requested family or vendor is unavailable. Compare actual model vendors when a panel needs independent vendors.
- Write. Show the role table and wait for confirmation. Write `pstack-models.md` at the reported path with no frontmatter. Keep `# defaults: 3`, the `# budget` line, and one line per role. Use `<role>: <provider/model-id> <thinking>` or `<role>: inherit-parent`, with comma-space separators for panel entries. Never put the role lines in `AGENTS.md` or change Pi's parent model.
- Confirm. The rule takes effect before the next prompt. For either optional project verification skill, use `.pi/skills/`.

## Paths

| Cursor | Pi |
| --- | --- |
| `.cursor/skills/`, `~/.cursor/skills/` | `.pi/skills/` and the Pi agent directory's `skills/` (by default, `~/.pi/agent/skills/`). |
| `~/.cursor/plugins/`, `.cursor-plugin/plugin.json` | Use `pi install` and the `pi` field in the package's `package.json`. |
| `.cursor/rules/*.mdc`, always-applied rules | `AGENTS.md` for general instructions. Use the separate pstack model rule for role preferences. |
| `https://github.com/cursor/plugins/blob/main/pstack/<path>` | `<pstack>/<path>` when that file exists. Read the bundled copy first. Shared links to omitted files point to the pinned upstream tree. |
| Transcripts in `~/.cursor/projects/<slug>/agent-transcripts/` | Use `pstack_session` for the current Pi session file, or `/resume` to select an earlier session. Before reading a JSONL transcript, check its `cwd` and use the relevant branch. A `--no-session` run has no transcript. Workers have no separate transcript. |

## Cursor-only features

Pi has no built-in equivalent for Cursor Automations, Bugbot configuration, or Cursor cloud agents. Pi does not have Cursor's `/loop` wake mechanism or Custom Modes. Use `/skill:poteto-mode` to load the skill and invoke it again to reload it. Write project skills using Pi's `SKILL.md` format under `.pi/skills/`. When a step needs an unavailable feature, put one line in your reply, `Skipped in Pi: <step>. <reason>.`, then go on to the next step. When a later step needs what the skipped step made, such as a URL or a key, leave a placeholder and name it in the line.

| Cursor | Pi |
| --- | --- |
| Cursor Automations: routines, `update_state` routine calls, `api2.cursor.sh/automations` webhooks, routine wakes, and `SendToUser` secret requests | Skip with the line. |
| Bugbot | Treat existing Bugbot comments as ordinary review comments and triage them with the forge CLI. Skip a step that requires a missing Bugbot check or configuration. |
| Cursor cloud agents | Use a local worktree only for steps that need a separate checkout. Skip steps that need the cloud agent, its dashboard, or its machine. |
| A built-in PR tool | Use the forge CLI named in the workflow, such as `gh pr create`, when installed and authorized. |
