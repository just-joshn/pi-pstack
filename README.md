# pstack for Pi

This Pi package includes pstack skills, its guide, and a local worker extension. It uses the workflow content shipped for Claude Code at Cursor plugins commit [`c6a1d764ee9eb0308ee099e17c04e566c76128b9`](https://github.com/cursor/plugins/tree/c6a1d764ee9eb0308ee099e17c04e566c76128b9/harness/pstack/claude-code).

## Install

Use the Node.js CLI for Pi **1.10.0**. Pi requires Node.js 22.19 or later. The verified combination is Node.js 26.14.0 on macOS.

```sh
pi install /absolute/path/to/pstack-pi-adaptor
pi list
```

Start Pi in your project. Type `/skill:setup-pstack` to choose a model and budget per role, or start a task with `/skill:poteto-mode <goal>`. Invoke individual skills as `/skill:<name>`.

See the [Pi adapter](bundle/docs/harness/pi.md) for dispatch tools, model selection, worktrees, and differences from Claude Code. See the [rebuild handoff](https://github.com/just-joshn/pstack-pi-adaptor/blob/main/docs/pi-rebuild-handoff.md) for upstream trace and verification.
