# pstack in Pi

Read this file once before following a pstack workflow. Use these mappings wherever a skill names a Cursor or Claude Code tool, field, model, or path. `<pstack>` is the package's `bundle/` directory. `<agentDir>` is Pi's active agent directory. It defaults to `~/.pi/agent`, with overrides from `PI_CODING_AGENT_DIR` and `--agent-dir`. The parent prompt shows the exact model rule path.

## Tools

| Upstream instruction | Pi |
| --- | --- |
| `Task` or `Agent` | Use `pstack_delegate` for one worker. Use independent tool calls in the same assistant message for a panel or swarm. |
| `AskQuestion` or `AskUserQuestion` | Use `pstack_ask` with `question` and `options`. In print or JSON mode, ask in ordinary chat. |
| Todo list | Keep a checklist in the conversation and update it as phases complete. |
| Run another pstack skill | Read `<pstack>/skills/<name>/SKILL.md` and follow it. Tell the user to type `/skill:<name>`, including for a skill hidden from model invocation. |
| `Read`, `Write`, `Edit`, `Bash`, `Grep`, `Glob` | Use Pi's `read`, `write`, `edit`, `bash`, `grep`, and `find`, when exposed. Use `rg` via `bash` if `grep` or `find` is unavailable. |

## Delegation

| Upstream field | Pi behavior |
| --- | --- |
| `subagent_type` | Set `agent` to `general-purpose`, `explore`, `poteto-agent`, or `comment-sicko`. Workers start with tools active in the parent and available in the child. `explore` limits those to `read,grep,find,ls`; `comment-sicko` limits them to `read,grep`. Nested pstack dispatch is disabled. |
| Worker brief | Put the goal, scope, and verification in `task`. The package prepends the absolute `worker.md` pointer, and gives `poteto-agent` the installed Poteto Mode path. |
| `environment: "local"` | Leave `cwd` out. The child explicitly starts in the parent Pi session's working directory. Its conversation is fresh. |
| `environment: "cloud"` and `cloud_base_branch` | Create an isolated local Git worktree at the intended ref and give `pstack_delegate` its absolute `cwd`. Give each writer a separate checkout. The extension verifies worktree membership and leaves checkout creation, branches, and cleanup to the parent. |
| `run_in_background: true` | Use `background: true` in TUI or RPC. The parent receives the worker ID immediately and can proceed. Pi delivers completion as a follow-up on the originating branch. In print or JSON, use `background: false` and collect all parallel calls before continuing. |
| `resume` | Start a fresh worker and give it the prior result and artifact paths. |
| `file_attachments` | Include absolute paths in the brief. |

Use `pstack_workers` to list worker IDs and states, inspect one result with `id`, or cancel one with `id` and `cancel: true`. Continue independent work while workers run. If a phase needs results and no independent work remains, end the turn and wait for the completion messages. Do not poll. The eight-worker limit applies to active workers in one parent. Each worker has a ten-minute deadline. Outstanding jobs end on parent shutdown, reload, or tree navigation.

Workers run on this machine with normal Pi permissions. The child uses the same agent directory. It can use saved configuration and environment-based credentials. Session-only providers and CLI key overrides are unavailable unless the child can resolve them through saved configuration. Dialog requests from the child are declined. Project trust is forwarded only when the child uses the same trusted workspace. For a different worktree, project-local dynamic configuration stays disabled. Tool profiles do not sandbox the filesystem or trusted extensions. If a worker needs an MCP tool, activate it in the parent first.

## Models and setup

Use `pstack_models` with an optional `query` to see exact `provider/id` strings and available thinking levels. Launch a worker with `model: "provider/id"` and, when the role has a thinking target, set `thinking` separately. For example:

```json
{
  "agent": "explore",
  "task": "Read the specified files and report the relevant behavior.",
  "model": "google/example-model",
  "thinking": "medium"
}
```

Use a selector verified in the active Pi catalogue. The example selector above is illustrative. A Claude Cursor slug names an upstream role target. Confirm the actual family, version, and available thinking in Pi. Drop the Cursor `-fast` suffix as an option. Use a distinct fast model only if the catalogue or provider confirms that exact model. For Gemini or any other non-Claude target, use the same process. A provider prefix alone does not identify the underlying vendor.

Use `auto`, `inherit-parent`, or omit `model` to take the parent's active model and thinking at dispatch. Do not pass `thinking` with inheritance. Keep the requested worker profile. An inherited seat may count toward panel size, but never call it an override or count it as evidence of another vendor. If an explicit selector or thinking level fails, report it and use a verified replacement or skip the seat as the workflow directs. Inheritance is a separate, explicit choice.

If an inherited Pi router names physical response models other than its selection, the result reports both. Use physical model selectors for overrides that need a verified response identity.

Run `/skill:setup-pstack` to configure `pstack-models.md`. Keep the upstream role names, budget line, and panel list order. Each role value is an exact selector, optionally followed by a space and thinking level, or one alias. Separate panel entries with commas. Preserve `# defaults: 3`. For example:

```text
# defaults: 3
# budget: medium (high)
feature, refactoring: inherit-parent
swarm workers: auto
```

## Paths and gaps

- Put project skills under `.pi/skills/` or `.agents/skills/`. Put personal skills under `<agentDir>/skills/`.
- Use `AGENTS.md` for project instructions. For a known Pi transcript, use its session file path from `/session` or RPC `get_state`. Stay in the current workspace. Worker conversations in this package are temporary; save artifacts and completion messages when the workflow needs evidence later.
- Read the shipped copy of pstack skills, supporting scripts, and the guide under `<pstack>` instead of fetching another version. Use the forge CLI for pull requests and existing review threads.
- Skipped in Pi: Cursor Automations, webhooks, and routine wakes have no equivalent in this package.
- Skipped in Pi: Cursor cloud agent dashboards and remote machines have no Pi equivalent. Use a local worktree for checkout isolation.
- Skipped in Pi: starting or awaiting Bugbot requires Bugbot on the forge.
- Skipped in Pi: `deslop`, `control-cli`, `control-ui`, and other separately shipped skills require an installed Pi-compatible copy or an available project driver.
