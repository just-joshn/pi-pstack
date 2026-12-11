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

it(
  'shows every report-only command result in print mode and keeps JSON stdout parseable',
  async () => {
    const fx = await fixture(() => ({ text: 'No model request expected' }))
    const base = new URL('../../', import.meta.url)
    const cli = fileURLToPath(new URL('node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', base))
    const extension = fileURLToPath(new URL('extensions/pstack-pi-adaptor.ts', base))
    const commands = ['/pstack-mode status', '/pstack-loop status', '/setup-pstack', '/skill:setup-pstack']
    const pi = async (...args: string[]) => {
      const pending = exec(
        process.execPath,
        [cli, '--agent-dir', fx.agent, '--offline', '--no-approve', '--no-mcp', '-e', extension, ...args, ...commands],
        { cwd: fx.cwd, env: fx.env, timeout: cliDeadline }
      )
      pending.child.stdin?.end()
      return pending
    }
    const expected = [
      'Poteto mode is off.',
      'Pstack heartbeat is stopped.',
      'Setup needs an interactive Pi session with model and approval dialogs. No model settings were written.',
      'Setup needs an interactive Pi session with model and approval dialogs. No model settings were written.'
    ]
    try {
      const print = await pi('-p')
      expect(print.stdout).toBe('')
      expect(print.stderr.trim().split('\n')).toEqual(expected)
      const json = await pi('--mode', 'json')
      const records = json.stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const record: unknown = JSON.parse(line)
          return record
        })
      expect(records.filter((record) => JSON.stringify(record).includes('"type":"message_end"'))).toMatchObject(
        expected.map((content) => ({ type: 'message_end', message: { customType: 'pstack.notice', content } }))
      )
      expect(fx.requests).toHaveLength(0)
    } finally {
      await fx.close()
    }
  },
  cliDeadline
)
