# pstack for Pi

This Pi package installs the upstream pstack skills, playbooks, and guides. It adds Pi tools for delegation, model selection, questions, and locating the current session transcript.

## Install

Use Pi 1.10.0. The npm distribution of Pi requires Node 22.19.0 or newer. This package is verified on macOS arm64.

Install the package directory with Pi:

```sh
pi install /absolute/path/to/pstack-pi-adaptor-rebuild
pi list
```

To install from the npm tarball, extract it first. Pi's documented local installer takes the extracted directory:

```sh
mkdir -p "$HOME/.local/share/pstack-pi-adaptor"
tar -xzf justjoshn-pstack-pi-adaptor-2.0.0.tgz -C "$HOME/.local/share/pstack-pi-adaptor"
pi install "$HOME/.local/share/pstack-pi-adaptor/package"
```

In Pi, start with `/skill:poteto-mode` or `/skill:poteto-help`. Use `/skill:setup-pstack` to configure worker models. Run `/reload` if Pi is already open. See the [Pi adaptor guide](harness/pstack/pi/docs/harness/pi.md) for tool names and differences from the shared instructions.

## Repository layout

- [`harness/pstack/pi/`](harness/pstack/pi/) mirrors upstream's Claude Code tree with the Pi guide, skills, agents, and shared docs.
- [`scripts/`](scripts/) generates and validates the Pi tree.
- [`src/`](src/) contains the Pi extension. The root `package.json` declares both the extension and the harness skills. Pi provides the declared peer dependencies.

See [VERIFICATION.md](VERIFICATION.md) for checks and regeneration.
