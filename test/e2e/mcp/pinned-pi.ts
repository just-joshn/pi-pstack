import { fileURLToPath } from 'node:url'

/** Pi 1.7.0 as the repository pins it, so these tests run the same Pi that a worker would. */
export const piCli = fileURLToPath(
  new URL('../../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', import.meta.url)
)
// src/support.ts reads this once, when it loads, and delegation probes worker models with that binary. Modules
// that import support.ts must therefore load after this one.
process.env.PSTACK_PI_BIN = piCli
