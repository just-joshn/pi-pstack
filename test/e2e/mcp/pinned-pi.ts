import { fileURLToPath } from 'node:url'

export const piCli = fileURLToPath(
  new URL('../../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', import.meta.url)
)
process.env.PSTACK_PI_BIN = piCli
