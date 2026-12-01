# Third-party licenses

Much of this package is derived from two plugins in [cursor/plugins](https://github.com/cursor/plugins). The current port targets [`eb55343`](https://github.com/cursor/plugins/tree/eb55343ae3a4756eb49fee9367d1e870992414b4). Both plugins are under the MIT License. Their notices are kept here, unchanged:

- [`pstack.LICENSE`](./pstack.LICENSE): pstack through 0.15.50, copyright (c) 2026 Lauren Tan.
- [`cursor-team-kit.LICENSE`](./cursor-team-kit.LICENSE): Cursor Team Kit 1.2.0, copyright (c) 2026 Cursor.

## What comes from where

From Cursor Team Kit:

- The skills `check-compiler-errors`, `control-cli`, `control-ui`, `deslop`, `fix-ci`, `fix-merge-conflicts`, `get-pr-comments`, `loop-on-ci`, `make-pr-easy-to-review`, `new-branch-and-pr`, `pr-review-canvas`, `review-and-ship`, `run-smoke-tests`, `thermo-nuclear-code-quality-review`, `verify-this`, `weekly-review`, `what-did-i-get-done`, `workflow-from-chats` in `src/skills/`, with the PR review canvas assets.
- The agents `ci-watcher` and `thermo-nuclear-code-quality-review` in `src/agents/`.
- The rules `no-inline-imports` and `typescript-exhaustive-switch` in `src/reference/rules/`.

From pstack, everything else that is ported:

- Every other skill in `src/skills/`, with its references, templates and scripts, including the poteto-mode playbooks, `worker.md`, `watch-pr`, `worktree-audit.sh`, `log.sh` and the statechart tools.
- The agents `poteto-agent` and `comment-sicko` in `src/agents/`.
- The guide in `src/docs/guide/`, with its images.
- The Benny automation pack in `src/automations/benny/`.

The package preserves runtime-independent text where it can. The [source audit](../reference/FLOWCHART-CONFORMANCE.md) records the comparison with the pinned tree and the remaining gaps. The extension's own code and tests use the root `LICENSE`.
