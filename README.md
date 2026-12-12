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

In Pi, start with `/skill:poteto-mode` or `/skill:poteto-help`. Use `/skill:setup-pstack` to configure worker models. Run `/reload` if Pi is already open. See the [Pi adaptor guide](bundle/docs/harness/pi.md) for tool names and differences from the shared instructions.

## Verify

Run these commands from the source directory with ripgrep (`rg`) on your `PATH`. The tests pack the package and install the extracted tarball into a temporary Pi home. They use a loopback fixture provider with no live model calls or credentials.

```sh
npm ci --ignore-scripts
npm run check
node test/prototypes.mjs
PSTACK_TUI=1 npm test
PSTACK_TUI=1 npm run test:coverage
npm audit --audit-level=high
npm pack --dry-run --ignore-scripts
```

The terminal `/reload` check uses `python3` and a POSIX pseudo-terminal. Run `npm test` to run the RPC, print, and JSON checks without the terminal check.

The installed runtime has no package dependencies of its own. Pi provides the declared peers.

## Regenerate

```sh
work="$(mktemp -d)"
curl --fail --location \
  https://codeload.github.com/cursor/plugins/tar.gz/c6a1d764ee9eb0308ee099e17c04e566c76128b9 \
  --output "$work/plugins.tar.gz"
npm run generate -- --archive "$work/plugins.tar.gz" --check
npm run generate -- --archive "$work/plugins.tar.gz" --out "$work/bundle"
npm run generate -- --archive "$work/plugins.tar.gz" --out "$work/bundle" --check
```

Omit `--check` and `--out` to regenerate the checked-in bundle. The generator verifies the archive checksum, compares bytes and executable bits, and leaves `bundle/docs/harness/pi.md` under maintainer control. See the [contract](CONTRACT.md) for the source pins and the [verification report](VERIFICATION.md) for the choices and results.
