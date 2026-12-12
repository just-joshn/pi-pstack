# Pi rebuild handoff

The rebuild uses pstack **0.15.51** at Cursor plugins commit [`c6a1d764ee9eb0308ee099e17c04e566c76128b9`](https://github.com/cursor/plugins/commit/c6a1d764ee9eb0308ee099e17c04e566c76128b9). The tested host is **Pi 1.10.0** with Node.js **26.14.0** on macOS. The package is `@justjoshn/pstack-pi-adaptor` **3.0.0**, packed and installed with npm **12.2.3**.

## What ships

The [upstream generator](https://github.com/cursor/plugins/blob/c6a1d764ee9eb0308ee099e17c04e566c76128b9/scripts/generate-pstack-harness-trees.mjs) copies canonical skills and supporting files, agents, guide, README, license, and the [Claude Code adapter](https://github.com/cursor/plugins/blob/c6a1d764ee9eb0308ee099e17c04e566c76128b9/harness/pstack/claude-code/docs/harness/claude-code.md). It adds the adapter link to affected skill entry points, rewrites relative links to omitted files, and duplicates the Claude manifest. It leaves out Cursor automations, assets outside the selected folders, and Cursor metadata. The Pi generator reads the pinned **shipped** tree. It drops both Claude manifests, rewrites references to the handwritten [Pi adapter](../bundle/docs/harness/pi.md), and pins links to omitted upstream files. The package check verifies the adapter file is present.

## Dispatch decisions

| Claude Code rule and why it exists | What the Pi probe established and what ships |
| --- | --- |
| `subagent_type`, `readonly`, and a worker kickoff bind a persona and tool access. `poteto-mode`, its playbooks, `arena`, and `no-comments` depend on this. | Pi's [subagent example](https://github.com/earendil-works/pi/tree/v1.10.0/packages/coding-agent/examples/extensions/subagent) is an extension. It does not set Pi defaults. The new package binds bundled personas and starts a fresh Pi process with an explicit tool list derived from the parent. |
| Omit `environment: "local"` because Claude Code starts in the local checkout unless asked for worktree isolation. `swarm` reserves local dispatch for access to the user's machine. | An implicit subprocess cwd read the process directory marker. An explicit cwd read the selected workspace marker. The tool omits the public `cwd` field for local callers and passes Pi's active workspace to the subprocess explicitly. `swarm` can pass a registered local worktree for each writer. |
| Omit `run_in_background: true` because the Claude Code adapter relies on completion notifications. `arena` and `swarm` need fan-out and the parent needs to continue while workers run. | Awaiting held the parent until release. Returning a handle and sending a `followUp` with `triggerTurn: true` let the parent answer before release and receive a later completion. The extension uses that path in TUI and RPC. One-shot print and JSON use foreground dispatch. |
| Omit model for a non-Claude slug because Claude Code's agent schema limits explicit overrides to its Claude families. `arena`, `interrogate`, and `setup-pstack` rely on the configured seats. | Pi's exact RPC `set_model` selected the non-Claude fixture model with the requested thinking level. The CLI `--model` also accepts fuzzy patterns, so the package uses RPC and compares the selection and actual response. A failed exact override never triggers inheritance. |
| Omit model for `auto` and `inherit-parent` because these seats intentionally use the active parent. Omit the worker's Cursor slug as well when it would defeat that intent. | Without a selection the worker can use the saved default, which differed from the active parent in the probe. The package passes the active provider, model, and thinking explicitly while keeping the requested persona. It labels the result inherited, including both selected and responding model when Pi routes them differently. |

The [Pi extension](https://docs.pi.dev/latest/extensions), [package](https://docs.pi.dev/latest/packages), and [RPC](https://docs.pi.dev/latest/rpc) docs define the public contracts. Verification also used the declarations and executable in the published Pi 1.10.0 package. The extension speaks documented JSONL RPC to bound output and teardown. The official `RpcClient` was useful for verification. A probe of its rejected prompt left an event collector pending, and it forwards child stderr.

## Rerun

From this checkout:

```sh
npm ci --ignore-scripts
npm run check
node verification/run-probes.mjs
npm run test:coverage
npm run test:package -- --keep
npm run audit
npm run pack:check
```

For generation, check out the pinned upstream commit and run `npm run generate:check -- /path/to/cursor-plugins`. Run `node scripts/generate-pstack-harness-trees.mjs --check` inside the same upstream checkout to verify its shipped input.

The probes run in clean temporary profiles and leave no configuration behind. The package check installs the tarball with npm, registers it with `pi install`, and uses ordinary Pi discovery. A scripted `/skill:no-comments` run verifies that the parent reaches its next RPC model request while the reviewer is blocked and receives the later completion. The standalone probe also verifies that a parent can finish its reply before release. These checks use Pi's deterministic provider fixtures. They do not establish live provider access or vendor diversity.

## Observed results

- Clean dependency install, Biome, TypeScript, both generation checks, the direct probes, and tarball inspection passed.
- The installed package discovered the skills and passed exact override, inherited model and thinking, routed inheritance, local and linked worktree dispatch, parallel workers, cancellation, and one-shot JSON checks. An explicit routed override was rejected before the worker ran.
- The instrumented source install passed with 89.88% line coverage and 75.25% branch coverage. Branch coverage is below the repository's 80% default. The packed checks exercised RPC and one-shot JSON, without a separate TUI run.
- The high-severity audit gate passed. npm reported one low and four moderate findings in the Pi host and development dependency tree. Secret scanning of the resource bundle passed.
- The bundled watch-pr typecheck and its 54 tests passed with Bun 1.4.5. The existing release-writer mock tests passed.

## Gaps

- Cursor cloud services, scheduled automations and wakes, and Bugbot control have no equivalent in this package.
- Worker conversations end with the parent. The package does not resume worker transcripts or carry session-only provider registrations or one-shot API keys into a new process.
- The worker subprocess uses the Node.js Pi CLI. No standalone binary or broad provider or OS matrix was verified.
