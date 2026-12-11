import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { resolve } from 'node:path'

export { fixture } from '../test/helpers/model-fixture.mts'

export const cli = resolve('node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')
const timeoutMs = 20_000

export function piArgs(fx, ...args) {
  return [fx.cli ?? cli, '--offline', '--agent-dir', fx.agent, '--no-mcp', '--no-context-files',
    '--model', 'fixture/fixture-model', ...args]
}

export async function run(file, args, { timeout = timeoutMs, ...options } = {}) {
  const child = spawn(file, args, { ...options, signal: AbortSignal.timeout(timeout), stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (part) => { stdout += part })
  child.stderr.setEncoding('utf8').on('data', (part) => { stderr += part })
  const [code] = await once(child, 'close')
  return { code, stdout, stderr }
}

export function rpc(fx, extra = [], onDialog = () => ({})) {
  const child = spawn(process.execPath, piArgs(fx, '--mode', 'rpc', ...extra), { cwd: fx.cwd, env: fx.env })
  let stderr = ''
  let buffer = ''
  let id = 0
  const records = []
  const events = new EventEmitter()
  const closed = once(child, 'close')
  const send = (value) => child.stdin.write(`${JSON.stringify(value)}\n`)
  child.stderr.setEncoding('utf8').on('data', (part) => { stderr += part })
  child.stdout.setEncoding('utf8').on('data', (part) => {
    buffer += part
    let newline = buffer.indexOf('\n')
    while (newline !== -1) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      newline = buffer.indexOf('\n')
      const record = JSON.parse(line)
      records.push(record)
      if (record.type === 'extension_ui_request' && ['select', 'confirm', 'input', 'editor'].includes(record.method)) {
        send({ type: 'extension_ui_response', id: record.id, cancelled: true, ...onDialog(record) })
      }
      events.emit('record', record)
    }
  })
  child.on('close', () => events.emit('closed'))
  function wait(predicate, from = 0) {
    const existing = records.slice(from).find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise((done, fail) => {
      const cleanup = () => {
        clearTimeout(timer)
        events.off('record', receive)
        events.off('closed', exit)
      }
      const receive = (record) => {
        if (!predicate(record)) return
        cleanup()
        done(record)
      }
      const exit = () => {
        cleanup()
        fail(new Error(`Pi RPC exited: ${stderr}`))
      }
      const timer = setTimeout(() => {
        cleanup()
        fail(new Error(`Pi RPC timed out: ${stderr}\n${JSON.stringify(records.slice(-4))}`))
      }, timeoutMs)
      events.on('record', receive)
      events.once('closed', exit)
    })
  }
  async function command(type, args = {}) {
    const request = String(++id)
    send({ ...args, id: request, type })
    const result = await wait((record) => record.type === 'response' && record.id === request)
    assert.ok(result.success, `${type}: ${result.error ?? ''}\n${stderr}`)
    return result.data
  }
  return {
    records, wait, command,
    async prompt(message) {
      const cursor = records.length
      const result = await command('prompt', { message })
      if (result.disposition === 'started') await wait((record) => record.type === 'agent_settled', cursor)
      return records.slice(cursor)
    },
    async close() {
      child.stdin.end()
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
      try {
        const [code] = await closed
        assert.equal(code, 0, stderr)
      } finally {
        clearTimeout(timer)
      }
    }
  }
}
