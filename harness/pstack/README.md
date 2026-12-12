# pstack harness tree

[`pi/`](pi/) contains the skills, agents, and docs for Pi. It follows upstream's [`claude-code/`](https://github.com/cursor/plugins/tree/c6a1d764ee9eb0308ee099e17c04e566c76128b9/harness/pstack/claude-code) layout. The repository's root `package.json` points Pi to these skills and the extension in `src/`.

Run [`scripts/generate-pstack-harness-trees.mjs`](../../scripts/generate-pstack-harness-trees.mjs) from the repository root to refresh the shared files from pinned upstream. Edit the [Pi adaptor guide](pi/docs/harness/pi.md) directly. See [VERIFICATION.md](../../VERIFICATION.md) for the regeneration command and checks.
