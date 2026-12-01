import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'

import { expect, onTestFinished, test } from 'vitest'

import { checkpoints, ROOT_WAKE_SECONDS, rootWake, startPlan } from '../../src/lib/state.ts'
import { isRecord } from '../../src/lib/validation.ts'

const cli = fileURLToPath(new URL('cli.js', import.meta.resolve('@earendil-works/pi-coding-agent')))
const extension = fileURLToPath(new URL('../../extensions/pstack.ts', import.meta.url))
const MILLISECONDS_PER_SECOND = 1000
const HOUR_MS = ROOT_WAKE_SECONDS * MILLISECONDS_PER_SECOND
const CASE_TIMEOUT_MS = 20_000
const OUTPUT_LIMIT = 32_768

async function setup(granted: boolean) {
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-root-rpc-'))
  onTestFinished(() => rm(cwd, { recursive: true, force: true }))
  const plan = startPlan('autopilot-full', 'Verify the scratch queue')
  const wake = { ...rootWake(plan.runId), nextAt: Date.now() + HOUR_MS }
  const file = join(cwd, 'saved.jsonl')
  const timestamp = new Date().toISOString()
  const header = { type: 'session', version: 3, timestamp, cwd, id: randomUUID() }
  const entryList: { type: string; customType: string; data: unknown }[] = checkpoints({ mode: true, plan, wake })
  if (granted)
    entryList.push({
      type: 'custom',
      customType: 'pstack.authorization',
      data: { action: 'start-run', route: plan.route, runId: plan.runId }
    })
  let parentId: string | null = null
  const entries = entryList.map((record) => {
    const id = randomUUID()
    const entry = { ...record, id, parentId, timestamp }
    parentId = id
    return entry
  })
  await writeFile(file, `${[header, ...entries].map((record) => JSON.stringify(record)).join('\n')}\n`)
  return { cwd, file, runId: plan.runId }
}

function startHost({ cwd, file, runId }: Awaited<ReturnType<typeof setup>>) {
  const child = spawn(
    process.execPath,
    [cli, '--no-extensions', '--no-mcp', '--no-approve', '-e', extension, '--session', file, '--mode', 'rpc'],
    {
      cwd,
      env: Object.fromEntries([
        ['PATH', process.env.PATH],
        ['SystemRoot', process.env.SystemRoot],
        ['HOME', cwd],
        ['USERPROFILE', cwd],
        ['PI_CODING_AGENT_DIR', join(cwd, 'agent')],
        ['PI_OFFLINE', '1'],
        ['PSTACK_SUPERVISE_RUN', runId]
      ]),
      stdio: ['pipe', 'pipe', 'ignore']
    }
  )
  const closed = once(child, 'close')
  onTestFinished(async () => {
    child.kill('SIGKILL')
    await closed
  })
  return { child, closed }
}

async function command(host: ReturnType<typeof startHost>, text: string) {
  const id = randomUUID()
  const decoder = new StringDecoder('utf8')
  let buffered = ''
  let lastMessage = ''
  const handle = (chunk: Buffer) => {
    buffered += decoder.write(chunk)
    if (buffered.length > OUTPUT_LIMIT) return reply.reject(Error('RPC output exceeded the test limit'))
    let newline = buffered.indexOf('\n')
    while (newline !== -1) {
      const event: unknown = JSON.parse(buffered.slice(0, newline))
      buffered = buffered.slice(newline + 1)
      newline = buffered.indexOf('\n')
      if (!isRecord(event)) continue
      if (event.type === 'extension_ui_request' && event.method === 'notify') lastMessage = String(event.message)
      if (event.type !== 'response' || event.id !== id) continue
      if (event.success === true) reply.resolve(lastMessage)
      else reply.reject(Error(`RPC command failed: ${String(event.error)}`))
    }
  }
  const reply = Promise.withResolvers<string>()
  const timeout = setTimeout(() => reply.reject(Error(`No RPC response for ${text}`)), CASE_TIMEOUT_MS / 2)
  host.child.stdout.on('data', handle)
  try {
    host.child.stdin.write(`${JSON.stringify({ id, type: 'prompt', message: text })}\n`)
    return await reply.promise
  } finally {
    clearTimeout(timeout)
    host.child.stdout.off('data', handle)
  }
}

test('an approved RPC root resumes after a crash, excludes a second host and persists an operator hold', {
  timeout: CASE_TIMEOUT_MS
}, async () => {
  const spec = await setup(true)
  const first = startHost(spec)
  expect(await command(first, '/loop')).toMatch(/"running": true/)
  const duplicate = startHost(spec)
  expect(await command(duplicate, '/loop')).toMatch(/"running": false/)
  duplicate.child.stdin.end()
  await duplicate.closed
  first.child.kill('SIGKILL')
  expect((await first.closed)[1]).toBe('SIGKILL')
  const replacement = startHost(spec)
  expect(await command(replacement, '/loop')).toMatch(/"running": true/)
  expect(await command(replacement, '/loop stop')).toContain('Paused. Resume note:')
  replacement.child.stdin.end()
  await replacement.closed
  const saved = await readFile(spec.file, 'utf8')
  expect(saved).toContain('"phase":"paused"')
  const restarted = startHost(spec)
  expect(await command(restarted, '/loop')).toMatch(/"running": false/)
})

test('the root environment setting cannot rearm a run without its recorded authorization', {
  timeout: CASE_TIMEOUT_MS
}, async () => {
  const host = startHost(await setup(false))
  expect(await command(host, '/loop')).toMatch(/"running": false/)
})
