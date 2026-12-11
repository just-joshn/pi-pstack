# Reference notes

## Source revisions

- Atlas: `pstack_flowchart.html`, SHA-256 `4009baf1364ce5d11c60ce8b1e8aeb5b21504e09af84d9c9cf422075cb1cd42d`. The extraction inspected every SVG node and labeled branch, chart note, table, and source section.
- Pstack: [`cursor/plugins@8b41f6814e68`](https://github.com/cursor/plugins/commit/8b41f6814e682e6c9614ab8537724a0dc72bdc3a), version 0.15.51. `git ls-remote` resolved the supplied `main` guide to the same commit on 2026-12-10. At this revision the [Claude Code skill tree](https://github.com/cursor/plugins/tree/8b41f6814e682e6c9614ab8537724a0dc72bdc3a/harness/pstack/claude-code/skills) differs from `pstack/skills` in 23 files. Each difference adds two lines directing the model to the host guide. Playbooks, watcher implementation and tests, and agent briefs are byte-identical.
- Pi: 1.9.0, [documentation and examples at `1a6ac0bd5f43`](https://github.com/earendil-works/pi/tree/1a6ac0bd5f435e21e35f1f9314ac24765664820d/packages/coding-agent). `v1.9.0` and `main` resolved separately. The installed `extensions.md` matches the tag's SHA-256 `7b0749f408b350f4583bcacea9defa1128503f011c08a420972b662ac75161db`. The extension uses that release's `extensions`, `packages`, `skills`, `sdk`, `sessions`, `rpc`, and `rpc-extension-ui` contracts, and the installed `ExtensionAPI`, `ModelRegistry`, `SessionManager`, and SDK declarations. The official examples used were `plan-mode`, `input-transform`, `send-user-message`, and SDK `06-extensions`, `11-sessions`, and `13-session-runtime`.
- Current Pi `main` documentation at [`7cf495dd7a90`](https://github.com/earendil-works/pi/tree/7cf495dd7a90b837afe3ca5eaf35180f561e4b8f/packages/coding-agent/docs) matched the installed 1.9.0 copies byte for byte for those seven files.
- Claude Code: 2.1.337 is installed. The pinned Claude Code watcher suite ran under Bun 1.4.5 and returned 54 passes. These assertions test its command-line interface, GitHub adapter, and watcher decisions with fixture inputs. They do not exercise Claude Code agent behavior.

## Where the references differ

| Atlas | Pinned source and reference behavior |
| --- | --- |
| `overview`, `opening-a-pr` show explicit read-only and plan-only exits. | `opening-a-pr.md` says "Invoked at the end of every other playbook." `investigation.md`, the forensics routes and `multi-phase-plan.md` define their own handoff and exit. The atlas reconciles the broad sentence with those narrower routes. |
| `setup-pstack` summarizes older-default migration and one target per budget. | `setup-pstack/SKILL.md` steps 2–3 prescribe exact obsolete-role and Grok/Gemini transformations. Gemini Neon has its own panel effort target. The Claude Code guide **Models** and **setup-pstack** map other vendors to inheritance and Opus `-fast` to native Opus. Pi uses native availability rather than treating Cursor slugs as Pi IDs. |
| `delegation` distinguishes costly-state resume and default cloud work. | The Claude Code guide **Subagent fields** maps cloud to a local `isolation: "worktree"`. Its resume operation starts a new agent with prior output in the brief. It also maps read-only to Explore, which retains Bash. Those are differences from Cursor at the same revision. |
| `no-comments` says the delegate deletes comments and returns flags. | `skills/no-comments/SKILL.md` starts the scoped worker. `agents/comment-sicko.md` forbids application edits and names the exception list. Claude Code maps the same specialist role. A report-only substitute needs separate approval if it cannot apply scoped deletions. |
| `autonomous-run`, `shipping` and autopilot use Cursor `/loop` and watchers; `worktree-cleanup` refers to pinned chats. | The playbooks are instructions. Neither the pinned Claude Code skill tree nor Pi's extension docs expose the Cursor cloud dashboard, remote wake protocol, or pinned-chat inventory. Claude Code substitutes local worktrees and reports skipped host-only actions per the guide. |

## Pi probes

The probes used the actual Pi 1.9.0 loader and CLI, a clean agent directory, and a loopback OpenAI-compatible stream. The same skill marker, goal, or file read was used on both sides of each comparison.

| Choice | Observed result | Decision |
| --- | --- | --- |
| Transform explicit input to `/skill:probe` vs a `before_agent_start` system-prompt patch | Both delivered the marker and goal on turn one. Only native skill expansion kept the marker in the follow-up transcript. | Invoke one-shot skills by expansion. For explicitly toggled persistent mode use Pi's structured prompt options on each run. |
| `createAgentSession` child vs a `modelRegistry.streamSimple` call | The SDK child took a `read` tool call and returned the real file marker on its second request. The direct model call only made one request and never delivered the file. | Use SDK sessions for delegates that need tools and persisted history. |
| Local continuation after settling vs external wake | `sendMessage` with `triggerTurn: true` delivered a second turn in an open Pi process. Process-independent external wake has no equivalent in the tested Pi API. | Local heartbeat is viable. Remote wake and cloud ownership remain blocked pending equivalent evidence or an approved difference. |

The scratch probe was `pstack-reference.cqYOwy/probe.mjs` under this run's OpenCode temporary directory. The package checks exercise the chosen APIs again without needing the probe.

## Replay evidence

- Packed Pi 1.9.0 and 1.8.0 executed all 22 playbook read calls through Pi's normal loader. The kit includes the pinned watcher implementation; its 54 fixture tests passed in both source trees.
- The direct comparison ran `/pstack:bro`, `/pstack:in-your-own-words`, and `/pstack:poteto-mode` in Claude Code 2.1.337 and their native skill commands in Pi. The loopback server observed the selected instructions and the same goal, and both hosts returned the fixture result. The Poteto case also read the same file through each host and left it unchanged.
- The SDK worker tests exercised unavailable configuration, provider rejection and fallback, fresh and resumed reads, bounded results, two concurrently active child sessions, worktree approval, and denial of paths outside the configured read scope. The packed replay also aborted a waiting worker and verified the parent never acquired an approved worker's write.
- Setup tests used fixture copies of the earlier Pi Markdown and JSON formats. When both are present, the Markdown table takes precedence over legacy JSON; after confirmation the new file takes precedence and both old files retain their original contents. This is a Pi data import, separate from reproducing Cursor's defaults migration.
- `python3 scripts/smoke-tui.py` checked real terminal command dispatch, branch mode status, setup cancellation without a settings write, and clean exit. Linux and Windows remained unverified locally.
- The documentation above does not assert model-guided route or approval parity from the deterministic comparison. The coverage table records those open paths.

On macOS arm64, the clean tarball replay passed on Pi 1.9.0 with Node 26.14.0 and 24.22.3, and on Pi 1.8.0 with Node 22.23.5. `npm run verify` passed with 23 tests and 96.81% line and 85.18% branch coverage, including all configured per-file thresholds. The dependency audit reported zero vulnerabilities; Gitleaks reported no findings in the worktree and in 43 commits of history. The atlas validator returned 4 verified, 0 approved differences, and 42 blocked. `README.md` gives the replay commands. Local logs are in `reports/native-rebuild-*.log`.

- `npm run replay` drove 156 scripted branches across 36 atlas rows through the packed extension on Pi 1.9.0 and through Claude Code 2.1.337 with `--plugin-dir harness/pstack/claude-code`. The loopback fixture served both. Claude Code ran with `--dangerously-skip-permissions` in `-p` mode, so it had no `AskUserQuestion` or `TodoWrite` tool, which matches the guide's plain-text and in-reply fallbacks.
- `scripts/compare-instructions.mjs` invoked all 60 pinned skills on both hosts. Claude Code also loaded `cursor-team-kit` so that `deslop`, `control-cli`, and `control-ui` were present, as Pi bundles them.
- Claude Code's own shell traits do not come from the adaptor, so the scenarios avoid depending on them: zsh glob errors on unquoted brackets, `grep` file order across runs, refusal of compound Git commands in an isolated worktree, and line numbers on `Read` output.

## Startup sample

`node scripts/bench-startup.mjs` compared fresh CLI processes with and without extension and skill loading. Both sides completed one fixture request with the correct result. The script alternated after one warm-up per side on macOS arm64 with Node 26.14.0 and Pi 1.9.0. The final run measured medians of 213 ms disabled (209–231 ms) and 248 ms enabled (240–254 ms) across seven samples per side, a 35 ms difference (16%). Earlier runs measured 221/256 ms and 227/259 ms. Separate CPU profiles had their largest samples in Pi's bundled startup chunk and `setupCli` on both sides. This workload includes subprocess startup, package discovery, and a model round trip to localhost. The profiles did not isolate the added cost.

## Evidence review

An independent Sonnet review found that the initial evidence supported resource delivery much more often than it supported workflow decisions. It also identified missing replay definitions, ambiguous timestamps, and an unversioned compatibility break. The coverage table now labels partial checks and states what remains untested. `docs/rebuild-decisions.tsv` records the timestamp correction and the first development build, `3.0.0-dev.0`. This review did not approve any parity differences.
