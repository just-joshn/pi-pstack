# Verification report

The rebuild preserves the pstack workflows that Pi can expose through public APIs. The [contract](CONTRACT.md) records the expected behavior and how to check it. Upstream is `cursor/plugins@c6a1d764ee9eb0308ee099e17c04e566c76128b9`. The supported Pi release is `@earendil-works/pi-coding-agent@1.10.0`, tagged at `23b38e60d3506a7fefc2b31db65e680f4d7a8350`.

## Prototype results

Rerun `node test/prototypes.mjs` after `npm ci --ignore-scripts`. The script creates temporary packages and installs each with `pi install`. Both use the same fixture skill and loopback provider.

| Decision | Test and observation | Choice |
| --- | --- | --- |
| How to discover skills | `get_commands` listed `skill:probe` with both the manifest and `resources_discover`. After setting the package filter to `skills: []`, the manifest removed the command. The event version still exposed it. | Declare `pi.skills` in the manifest so Pi's filters apply. |
| How to invoke a skill | With Pi `--print`, `/skill:probe ARG_TOKEN` sent the hidden skill body, its installed location, reference directory, and the argument. The `/alias ARG_TOKEN` template with `$ARGUMENTS` sent the same body and argument. It added a second command and omitted the skill location and reference directory. | Use `/skill:name`. Shared workflows read other skills and principles in place. |
| How to delegate | The worker used `fixture/worker` and `high` effort in both variants. The in-process `Agent` had a fresh prompt and received `PARENT_GATE` when it tried to read a blocked file through `ctx.executeTool`. The CLI child started with its own `read` tool and got `READ_BYPASSED_GATE`. | Use the documented Pi Agent API with the parent's provider registry and nested tool API. Do not give workers their own tool grants. |

## Content changes

`scripts/generate.mjs` uses the commit-pinned archive, SHA-256 `c652dc57682658e701930646d270b9979e30b0e0af619a39d79f4cfdd0e1f52d`. Like the upstream Claude Code package, the Pi package ships one host guide. Links to the Claude Code guide and other omitted files point to the pinned upstream tree. The Pi notice uses the same 23 skill headings as the Claude notice. Other shared bytes and executable flags match the canonical input. The Pi guide and npm manifest are handwritten host files.

An independent comparison of the npm tarball accounted for all 626 canonical files. Of those, 600 were byte-identical. The only changes to the shared content were the 23 notices and seven link redirects, with some files receiving both. Every executable bit matched. The Pi guide retains all six upstream sections and all 30 Cursor rows in order. It adds one row to map the names of Pi's built-in file and shell tools.

## Implementation choices

- The manifest advertises native skill directories. The extension adds four Pi tools and one prompt hook. It has no third-party runtime dependencies, private Pi imports, command aliases, or automatic package downloads.
- `pstack_delegate` gives each worker its own in-memory conversation and sends its model requests through the parent's configured model registry. Child tool calls use the parent's registered tools and gates. The parent's other model-request lifecycle hooks are not copied into child runs.
- `pstack_question` uses Pi's `select` dialog in the terminal and RPC. Print and JSON mode return a text fallback without waiting. The todo list uses the upstream reply fallback.
- `pstack_models` shows the Pi catalog and rule location. Setup writes the confirmed choices through the normal file tools. `before_agent_start` validates and reads the rule just before each prompt. It does not edit user settings or silently change the main model.
- `pstack_session` reports the current transcript. Pi owns session persistence, branch history, and `/resume`. The adaptor does not scan neighboring projects.
- TypeScript checks the extension in strict mode with `skipLibCheck`, as Pi's own build does. The pinned third-party declarations have JSON import-attribute and DOM type diagnostics when checked with NodeNext.

## Checks passed

On macOS arm64 with Node 22.19.0 and 26.14.0, `PSTACK_TUI=1 npm test` passed all six packaged checks. Each run used `npm pack --ignore-scripts`, extracted the result, installed it with `pi install <extracted-directory>`, and started a fresh Pi 1.10.0 process with an isolated agent directory.

| Contract | What the checks observed |
| --- | --- |
| P1–P3 | Pi discovered all 60 skills. A hidden skill was absent from automatic advertising but expanded with arguments when invoked. The model fixture read the installed Pi guide, another skill, and a principle through Pi's `read` tool. Both RPC-triggered reload and the terminal `/reload` retained skill access. An unknown invocation did not expand. |
| P4 | RPC returned the selected option and reported a dismissal separately. Duplicate options failed without a dialog. JSON mode returned a plain-text fallback. Workers used Pi's built-in `grep` and `read`. |
| P5–P6 | The alternate worker model received the requested reasoning level. The parent retained its original model and history. Parallel workers returned separate results. The parent gate blocked a read. A read-only worker had only native inspection tools. Bad roles, unsupported effort, out-of-scope models, provider failure, and cancellation were observed. Fresh and existing sessions read role configuration, rejected malformed content, and stopped injecting a removed file. |
| P7 | Pi wrote a JSONL transcript for a persisted run. Reopening it with `--session` restored the fixture message and reported the same path. `--no-session` reported no transcript. |
| P8 | The guide documents the skip line, the placeholder rule, and forge CLI use. No external forge scenario ran. |

`npm ci --ignore-scripts`, `npm run check`, and the fresh generation and drift checks in [README.md](README.md) passed. A scope-limited Gitleaks scan passed for `src`, `scripts`, `test`, and `bundle` with `gitleaks dir --no-banner --redact --ignore-gitleaks-allow --log-level error <directory>`.

`PSTACK_TUI=1 npm run test:coverage` also passed. It measures the extension code Pi loads from the tarball and counts any unexecuted runtime file as uncovered. CI runs the package test matrix on Linux, macOS, and Windows. The native terminal check runs on Linux and macOS.

`npm audit --audit-level=high` exited successfully. It reported two low-severity entries tied to Pi 1.10.0's `minimatch` dependency under [GHSA-3924-r96c-gp9w](https://github.com/advisories/GHSA-3924-r96c-gp9w). The rebuild leaves the host pin intact. No performance benchmark ran.

## Known limits

- Workers run in the parent turn and workspace. There are no detached workers, worker resume handles, independent child transcripts, worker-specific project grants, or cloud worker provisioning.
- The model rule belongs to pstack and does not change Pi's active parent model. Worker model selection uses the configured Pi catalog. A missing family or vendor is a workflow decision, not a reason to guess a model.
- The package does not supply Cursor Automations, Bugbot configuration, or the separate `cursor-team-kit` skills. PR workflows require an installed forge CLI and user authorization. No live forge action or paid provider was used for verification.
- The packaged integration tests drive deterministic model responses. They prove the installed resources, Pi behavior and extension boundaries. They do not measure how often a live model follows the shared instructions.
