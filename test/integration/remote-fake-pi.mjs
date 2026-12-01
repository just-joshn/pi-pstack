/// <reference types="node" />
import { execFileSync } from 'node:child_process'
import { appendFileSync, realpathSync, writeFileSync } from 'node:fs'

const KEEPALIVE_MS = 1000
const args = process.argv.slice(2)
if (args[0] === '--version') {
  process.stdout.write('1.7.0-fake\n')
  process.exit(0)
}
const prompt = args.at(-1) ?? ''
/** @param {string} key */
const pick = (key) => new RegExp(`${key}=(\\S+)`).exec(prompt)?.[1]
const mark = pick('MARK')
const pidFile = pick('PIDFILE')
if (mark) appendFileSync(mark, 'started\n')
if (pidFile) writeFileSync(pidFile, String(process.pid))
/** @param {object} event */
const out = (event) => process.stdout.write(`${JSON.stringify(event)}\n`)
out({ type: 'agent_start' })
if (prompt.includes('MODE:hang')) {
  setInterval(() => undefined, KEEPALIVE_MS)
} else {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const names = ['ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'PSTACK_TEST_PASSED']
  const seen = {
    cwd: realpathSync.native('.'),
    head,
    args: args.slice(0, -1),
    prompt,
    secrets: names.map((name) => [name, process.env[name] ?? null])
  }
  const selected = args[args.indexOf('--model') + 1] ?? ''
  const [provider, ...model] = (prompt.includes('MODE:wrong-model') ? 'other/model' : selected).split('/')
  out({
    type: 'message_end',
    message: {
      role: 'assistant',
      provider,
      model: model.join('/'),
      stopReason: 'stop',
      content: [{ type: 'text', text: JSON.stringify(seen) }]
    }
  })
  out({ type: 'agent_settled', aborted: false })
}
