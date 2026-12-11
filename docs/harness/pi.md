# Pstack in Pi

This guide maps Cursor names in the pinned pstack instructions to Pi. The parent still chooses the playbook, makes decisions, and verifies artifacts. Loading a skill gives the model instructions. It does not grant permission to commit, push, merge, or delete data.

## Commands and tools

| Pstack instruction | Pi action |
| --- | --- |
| Attach Poteto mode for this task | `/skill:poteto-mode <goal>` or `/poteto-mode <goal>`. Use `/pstack-mode on` for subsequent tasks in this branch and `/pstack-mode off` to leave it. |
| Run `/name` or read a principle | Use `/skill:name <goal>` for explicit invocation. Inside a workflow, read the bundled `skills/name/SKILL.md` in the same package. Principle leaves are explicit-only. |
| `Read`, `Grep`, `Glob`, `Edit`, `Write`, `Bash` | Pi `read`, `grep`, `find`, `edit`, `write`, `bash` when available. Honor the current tool selection. |
| TodoWrite | `pstack_plan` replaces the checklist on the current branch. Copy the chosen playbook's steps and update status at checkpoints. |
| AskQuestion | `pstack_ask` presents a choice to the operator. If no dialog is available, ask in the conversation and wait. No answer is no approval. |
| Configure role models | Run `/setup-pstack` in TUI or RPC. The native dialog shows the budget and role choices. It writes `$PI_CODING_AGENT_DIR/pstack/role-settings.json` only after confirmation. |
| Create a skill | Write a valid Pi `SKILL.md` with its supporting files. Use `.pi/skills` for project skills or the user's Pi agent directory for personal skills, then reload in Pi. |
| Background Task/Agent | `pstack_delegate` with `brief`, `role`, and optional `model`, `kind`, `seat`, `access`, `base`, `adjustment`, or `resume`. `pstack_workers` lists, waits for, or cancels workers. |
| Export or inspect the transcript | `pstack_session` gives the active Pi trail and path. Pi `/resume`, `/tree`, and `/fork` select a session or branch. Use the active project's session only. `/export` can export a reviewed Pi transcript. |
| `/loop` | Call `pstack_loop_start` with an interval and a checkable exit condition when the playbook arms its wake. Pi re-prompts the session at that interval while it stays open. Call `pstack_loop_stop` when the condition is met. Esc and `/pstack-loop stop` also stop it, and the operator can start one with `/pstack-loop <interval> <exit condition>`. `/pstack-loop resume` re-arms the last schedule on the active branch. For an event, start a background worker that waits on it. Pi reports back when that worker ends. Nothing runs after Pi closes. |
| Ready PR, watch PR, or read review threads | When authorized, use `gh` or `origin` as directed. Run the bundled `skills/poteto-mode/scripts/watch-pr/watch-pr` for the GitHub watcher cases. A missing Bugbot check does not imply approval. |
| Cursor Automation, cloud dashboard, pinned-chat list, or webhook secret request | Report the missing host capability. Continue independent work. For cleanup, treat unknown or potentially active worktrees as held. Do not substitute a blanket cleanup or scan other apps' transcripts. |

## Model roles and workers

Call `pstack_models` to read the role table before choosing panel seats. Use `provider/model-id:effort`, `inherit-parent`, or `auto` in setup. Panel positions are numbered from one, including alias seats, and the cross-judge picks one available model from a different vendor. The judge pool lists models only, never `inherit-parent` or `auto`. An empty pool means the judge lane reports that it cannot run. Use the `swarm workers` role for verification. For non-panel work, `adjustment` moves effort within the supported ladder. Pi accepts the configured catalog and supports effort up to `xhigh` in pstack. Cursor's `-fast` suffix has no generic Pi setting. Do not invent a model ID or attribute an unavailable seat to a vendor.

An exact catalog ID takes precedence over an effort suffix. When `provider/model-id:effort` is itself a model ID, use `provider/model-id effort` to select the base model with that effort. Pstack uses Fable for a non-panel role when the operator configures that role to use it.

Pass `model` to run one worker on a named catalog model, as Claude Code's `Agent` tool accepts `model` and `effort`. Use it when poteto-mode's rules call for a model other than the role's, such as Fable after two failed Opus runs of the same brief. Without an effort, the worker keeps the role's effort. If the model is unavailable, the worker runs on the role's model and the result says so. A named judge from the parent's vendor falls back to the judge pool.

Setup applies the upstream setup-pstack step 2 rules to settings that an older setup wrote. It drops retired role lines and returns older Gemini panel entries to Gemini 4 Neon at `xhigh`. Without `defaults: 3`, it restores a Fable, Opus, and Gemini judge pool to the default. Without `defaults: 2`, it replaces old `grok-*` slugs. Setup names every value it replaced before you confirm the table.

For direct playbook delegates use `kind: "poteto-agent"`. Use `"general"` for routed workflows and `"comment-sicko"` for the scoped reviewer. The extension attaches the worker rules and starts the brief with the required `worker.md` line. Supply the goal, scope, exact SHA when relevant, and paths. For direct and panel lanes, verify what the worker actually produced. Its output is evidence to inspect and does not grant authorization.

The default `access: "read"` exposes the Pi read tool on ordinary files in the current workspace. Use `access: "worktree"` for writing. It requires project trust, a Git repository with at least one commit, and operator confirmation. It creates a detached worktree at the selected commit, starts the worker in the same subdirectory Pi was opened in, and gives that worker ordinary coding tools. Those tools run with Pi's OS permissions. A worktree separates Git working files and does not restrict the shell from accessing other paths. Keep or remove the worktree through an authorized Git workflow after inspecting it. For a Comment Sicko write, pass the exact comment scope and inspect the resulting diff before applying it.

Use `pstack_workers` with `action: "wait"` and the returned IDs to drain a panel or swarm. The tool reports complete, failed, and cancelled workers. Retry failures in a fresh worker with the prior brief and outcome. Use `resume` only for a finished read-only worker visible on the active branch, including after `/clone` or `/fork` in the same workspace. Pi copies the earlier child history so two sessions cannot write to the same transcript. For older records without an origin ID, Pstack looks back through up to eight parent sessions in the same session directory and workspace. A stopped writable worker leaves its worktree for inspection. Its conversation cannot be resumed by this adaptor.

Workers have a 15-minute execution deadline. Use `pstack_workers` with `action: "list"` to find the transcript after a timeout. Workers run in the background, so interrupting a turn or a `wait`, or moving with `/tree`, leaves them running. When a worker you are not waiting on ends, Pi adds its result to the conversation and starts a turn, as Claude Code does for background agents. Only a `cancel` action, the deadline, or the end of the Pi session stops them. Workers use the parent's API key, including a runtime `--api-key`, unless the provider signs in with OAuth.

In print mode, pstack command messages go to stderr, because Pi keeps stdout for the final assistant text. Pi saves a new session at its first message, so a `/pstack-mode` change made before then is kept only if a message follows in the same run.

Local SDK workers do not reproduce a cloud machine, hosted job lifetime, or a terminal tool's TUI. Report any missing lane and do not count a blocked lane as pass.
