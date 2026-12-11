# Pstack for Pi

Pstack adds engineering playbooks, principles, model roles, and local delegates to Pi. It packages the playbooks as native Pi skills and uses extension commands and tools for the stateful parts of a workflow.

This rebuild uses pstack 0.15.51 at [`8b41f6814e68`](https://github.com/cursor/plugins/tree/8b41f6814e682e6c9614ab8537724a0dc72bdc3a/pstack). The [coverage table](docs/atlas-coverage.md) and [branch ledger](docs/branch-ledger.md) record the parity evidence, and [approved differences](docs/approved-differences.md) lists where Pi deliberately differs from the Claude Code reference. The [source and probe notes](docs/reference-notes.md) identify the exact Pi and Claude Code references.

## Install

Install Pstack from Git with Pi's package manager. This adds it to your personal settings, `~/.pi/agent/settings.json`, so every Pi session loads it:

```sh
pi install git:github.com/just-joshn/pstack-pi-adaptor
```

Pi clones the repository into its agent directory and follows the default branch. Use Pi 1.8.0 or 1.9.0, the versions the packaged replay checks, with a Node.js version allowed by [`package.json`](package.json). Pstack has no runtime dependencies of its own. Pi supplies the packages it imports.

Choose another scope or version if you need one:

| Goal | Command |
| --- | --- |
| Install for one project only | `pi install -l git:github.com/just-joshn/pstack-pi-adaptor` |
| Pin a tag, branch, or commit | `pi install git:github.com/just-joshn/pstack-pi-adaptor@<ref>` |
| Try it for one run without installing | `pi -e git:github.com/just-joshn/pstack-pi-adaptor` |
| Update to the latest commit | `pi update git:github.com/just-joshn/pstack-pi-adaptor` |
| Remove it | `pi remove git:github.com/just-joshn/pstack-pi-adaptor` |

- **Project installs:** a project install writes `.pi/settings.json`, and Pi loads it only after you trust the project.
- **Pinned refs:** a pinned tag or commit stays fixed when you update. Tags before `v3` contain the earlier adaptor.
- **Reviewing the code:** Pstack runs extension code and gives the model instructions to run programs, so review the repository before you install it.

`pi list` shows the installed package. To check that Pstack loaded, run `/pstack-mode status` in a Pi session. It reports `Poteto mode is off.`, and the commands below appear in Pi's completion list.

## Use

| Command | What it does |
| --- | --- |
| `/skill:poteto-mode <goal>` or `/poteto-mode <goal>` | Attaches the routing and engineering instructions to one task. |
| `/pstack-mode on`, `off`, or `status` | Controls whether subsequent tasks receive Poteto mode on this session branch. |
| `/skill:<name> <goal>` | Runs a particular skill. Use this form to see the command in Pi's completion list. |
| `/setup-pstack` | Opens model and reasoning-budget setup. Review and confirm the role table before it writes. |
| `/pstack-loop <interval> <condition>` | Starts a local heartbeat in an open Pi session. Use `stop` to disarm it, or `resume` to re-arm a saved schedule. |

Setup saves native settings to `$PI_CODING_AGENT_DIR/pstack/role-settings.json`. If that file is absent, Pstack reads the first existing legacy settings file in this order: `rules/pstack-models.md`, `pstack/models.json`, `pstack-models.json`. Setup leaves those files intact. If a settings file cannot be read, the error names it and `/setup-pstack` starts from defaults so you can replace it. Read the [Pi adaptor guide](docs/harness/pi.md) for tool arguments, confirmation rules, and worker storage and scope.

## Develop locally

From a clone, load the working tree for one run:

```sh
pi -e . '/skill:poteto-mode Investigate why this test fails. Read only.'
```

To keep a clone installed while you change it, run `pi install /absolute/path/to/pstack-pi-adaptor`. Pi loads a local path in place. The packaged replay checks Pi 1.8.0 and 1.9.0. CI runs the Linux, macOS, and Windows combinations in [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

## Reproduce the checks

```sh
npm ci --ignore-scripts
npm run check
npm run test:coverage
npm run test:package
npx --yes --package=node@22.23.5 -- npm run test:package -- 1.8.0
npm run parity:verify -- "$HOME/Downloads/pstack_flowchart.html"
npm run audit
npm run pack:check
python3 scripts/smoke-tui.py
npm run replay -- /path/to/cursor/plugins
node scripts/compare-instructions.mjs /path/to/cursor/plugins
node scripts/bench-startup.mjs
```

`test:package` packs a tarball, installs it with scripts disabled, registers the installed package through `pi install`, and drives real Pi sessions with a loopback model fixture. It covers command discovery, playbook delivery, session state, setup, worker decisions and side effects, and local wake behavior. It uses no model credentials.

The terminal check uses a local POSIX pseudo-terminal and cancels setup without calling a model.

For the pinned reference comparison, check out the exact pstack commit in a separate directory:

```sh
git clone --filter=blob:none https://github.com/cursor/plugins.git cursor-plugins
git -C cursor-plugins checkout --detach 8b41f6814e682e6c9614ab8537724a0dc72bdc3a
npm run generate:check -- --source cursor-plugins
node scripts/compare-reference.mjs cursor-plugins
```

`compare-reference.mjs` requires the `claude` CLI. It runs Claude Code with the pinned plugin and checks that both hosts send the same user goal and skill instructions to the loopback fixture. It does not use a real model to grade instruction following.

Run the bundled PR-watcher tests with Bun 1.4.5:

```sh
cd skills/poteto-mode/scripts
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun test watch-pr
```

The same commands work in `cursor-plugins/harness/pstack/claude-code/skills/poteto-mode/scripts`.
