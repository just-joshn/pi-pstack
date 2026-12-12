# pstack in Pi

Read this guide once per session when a pstack skill points here. It takes precedence over host-specific instructions in the shared skills, guides, agents, and playbooks. `<pstack>` is the installed `bundle/` directory with `skills/`, `agents/`, and `docs/`. Use Pi's tool names and the installed tool schemas.

## Tools and skill routing

| In a shared skill | In Pi |
| --- | --- |
| `Read`, `Write`, `Edit`, `Bash` | Use Pi's `read`, `write`, `edit`, and `bash` if enabled. |
| `Grep`, `Glob` | Use `grep` and `find` if enabled, or `bash` with `rg` if available. |
| Run another pstack skill | Use `read` on `<pstack>/skills/<name>/SKILL.md` and follow it in the current turn. Resolve relative references from the file that contains them. Leaf principles use `principle-<name>`. |
| Ask the user to invoke a skill | Use `/skill:<name>`, followed by arguments if needed. `disable-model-invocation: true` hides automatic advertising. The skill still works by explicit command and direct read. |
| `AskQuestion` | Call `pstack_question` with `question` and two to eight distinct `options`. If there is no UI or the tool is unavailable, ask in a plain-text reply. A dismissal is no answer. |
| Todo list | Keep the checklist in the conversation and update it at each phase unless the current session provides a todo tool. |

`/reload` reloads installed skills and extensions. If the current session has disabled skill discovery, use the appropriate Pi settings to re-enable it. Do not make a substitute command or bypass the user's resource selection.

## Delegation

Use `pstack_delegate` once per independent worker. Pi can execute calls in the same turn concurrently. The tool waits for that worker's result and returns it to the parent. Keep independent writable scopes disjoint.

| Shared field | Pi argument or behavior |
| --- | --- |
| `subagent_type` | `role` is `general-purpose`, `explore`, `poteto-agent`, or `comment-sicko`. The last two use the bundled agent definitions. |
| Prompt and `file_attachments` | Put the brief and path pointers in `task`. Put material the worker needs to know in the brief. The worker starts with fresh conversation context. |
| `readonly: true` | Pass `readonly: true`. `explore` is always read-only. Read-only workers get only the parent's available built-in file inspection tools. This is a tool restriction, not an OS sandbox. |
| `readonly: false` | The worker can use eligible tools the parent has enabled. Calls use the parent's Pi tool hooks. For `comment-sicko`, allow edits when the assignment includes deleting comments. Write tasks need the same user authorization as parent tasks. |
| `model` and `effort` | Pass an available `provider/model-id` as `model` and a supported `thinking` level. Use `pstack_models` to check. Never pass a Cursor slug. |
| `auto` or `inherit-parent` | Omit `model` and `thinking` to inherit both. |
| `environment`, `cloud_base_branch` | A worker stays in the parent's workspace and tool context. For a local Git worktree, prepare it before delegation and put explicit file paths in the brief. Skip tasks that need a separate cloud environment. |
| `run_in_background`, `resume` | Omit these fields. Pi runs bounded in-turn delegates, with no detached workers, resume handles, or nested pstack delegation. Give a fresh worker the earlier result as needed. |

You can run up to four workers in parallel. For a larger fan-out, send batches and wait for each batch to return. Each worker has a three-minute deadline, a 12-turn budget, and a 24-tool-call budget. If `pstack_delegate` is unavailable, report the delegation gap where the workflow depends on independent workers. Do not substitute a role-played single answer and call it independent review.

## Models and setup

Use `/skill:setup-pstack`. Keep the skill's role labels, list lengths, budget ladder, confirmation step, and optional verification-skill offers. The steps below replace the host-specific detection, defaults, migration, and write instructions.

1. Call `pstack_models` to get the session's available `provider/model-id` entries, their supported thinking levels, and the rule path. Use the `filter` argument to narrow a large list. Use provider and model names from the list. Compare vendors, not provider gateway names, when the workflow calls for independent vendors.
2. Read an existing `pstack-models.md` at the reported path. Keep confirmed choices and drop retired roles. Keep `# defaults: 3`. Add `# budget: large (xhigh)`, `# budget: medium (high)`, or `# budget: small (medium)`. If the old file contains Cursor or Claude values, resolve them against the Pi catalog before saving.
3. Apply each role's requested effort down to the nearest available level at or below its target. Preserve the skill's family preferences when the family is available. A role uses `inherit-parent` when no default can be verified. Ask the user to choose if a requested family or vendor is unavailable. `auto` and `inherit-parent` are valid even though they do not appear in the model list. Do not guess a model ID or promise diversity when all selections come from one vendor.
4. Show the full proposed table and obtain confirmation. Write one line per chosen role as `<role>: <provider/model-id> <thinking>`, or `<role>: inherit-parent`. Use comma-space between panel entries. Save a regular text file without frontmatter. Cap effort at `xhigh`. Use Pi's normal file tools to write the confirmed rule. Leave the existing file alone on dismissal or without confirmation.
5. Report where the rule was saved. Pi reads it before the next prompt. If a line is missing, use the workflow default where you can verify it, otherwise inherit. An unavailable explicit model or effort gives a tool error. Revalidate rather than silently changing a confirmed choice.

The pstack rule is separate from `AGENTS.md` and the user's Pi default model. Setting a worker model does not switch the parent model.

## Paths and sessions

| In a shared skill | In Pi |
| --- | --- |
| `.cursor/skills/`, `~/.cursor/skills/` | Use `.pi/skills/` for project-specific skills and the Pi agent directory's `skills/` for personal skills. |
| Plugin manifests and bundled content | Use Pi packages. Read local files in `<pstack>` first. Pinned GitHub links cover omitted upstream assets. |
| `.cursor/rules/*.mdc` | Use Pi's `AGENTS.md` for general instructions. Use the separate pstack model rule for role preferences. |
| `agent-transcripts` or `~/.cursor/projects/` | Use `pstack_session` for the current session file. Use `/resume` to select previous Pi sessions; keep reads within the authorized workspace and verify the JSONL session header `cwd` before reading messages. Pi records a tree; use the relevant branch. A `--no-session` run has no saved transcript. Workers return results to the current session; they have no separate transcript. |

## Features that depend on another host

Use the forge CLI for PR status, checks, reviews, and review threads when installed and authorized. Treat bot feedback as review comments. Cursor Automations, cloud-worker provisioning and dashboards, and Bugbot configuration do not come from this package. The separate `cursor-team-kit` skills are also outside this package. Use an installed equivalent if one exists.

For each unavailable step, write `Skipped in Pi: <step>. <reason>.` on its own line. Name any value a later step expects, and continue with the supported steps.
