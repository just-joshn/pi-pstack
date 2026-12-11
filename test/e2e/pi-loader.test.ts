import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { fixture } from '../helpers/model-fixture.mts'

const cliDeadline = 30_000
const exec = promisify(execFile)

it(
  'loads pstack through the normal Pi CLI and expands the explicit skill alias',
  async () => {
    const fx = await fixture(() => ({ text: 'CLI fixture completed' }))
    const base = new URL('../../', import.meta.url)
    const directory = fileURLToPath(base)
    const cli = fileURLToPath(new URL('node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', base))
    const options = { cwd: fx.cwd, env: fx.env, timeout: cliDeadline }
    try {
      await exec(process.execPath, [cli, '--agent-dir', fx.agent, 'install', directory], options)
      const pending = exec(
        process.execPath,
        [
          cli,
          '--agent-dir',
          fx.agent,
          '--offline',
          '--no-approve',
          '--no-mcp',
          '--model',
          'fixture/fixture-model',
          '-p',
          '/bro Clarify the fixture result'
        ],
        options
      )
      pending.child.stdin?.end()
      const reply = await pending
      expect(reply.stdout.trim()).toBe('CLI fixture completed')
      expect(JSON.stringify(fx.requests.at(-1)?.messages)).toContain('Restate your last message.')
      expect(JSON.stringify(fx.requests.at(-1)?.messages)).toContain('Clarify the fixture result')
    } finally {
      await fx.close()
    }
  },
  cliDeadline
)
