import { readdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'

import { isRecord, parseJson } from '../../src/lib/validation.ts'
import { latestClaim, leasePath } from '../../src/internal/worker-lease.mjs'
import { runWorkerProcess, type WorkerRunOutcome } from '../../src/internal/worker-process.ts'
import { alive, groupAlive, posix, scratch, writerPids, writerScript } from './process-fixtures.ts'

const id = 'worker-1-guarded'
const event = (value: object) => `${JSON.stringify(value)}\n`
const final = (text: string) =>
  event({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } })
const settled = event({ type: 'agent_settled', aborted: false })
const progress = event({ type: 'tool_execution_start', toolName: 'read' })
const emit = (stream: string) => `process.stdout.write(${JSON.stringify(stream)});`

async function guarded(script: string, options: Partial<Parameters<typeof runWorkerProcess>[0]> = {}) {
  const dir = await scratch()
  const outcome = () =>
    runWorkerProcess({ bin: process.execPath, args: ['-e', script], cwd: dir, lease: { dir, id }, ...options })
  return { dir, outcome }
}
const files = async (dir: string) => (await readdir(dir)).toSorted()
const receiptOf = async (dir: string) => {
  const name = (await readdir(dir)).find((file) => file.endsWith('.receipt.json'))
  return name ? parseJson(await readFile(join(dir, name), 'utf8'), 'receipt') : undefined
}
async function guardedLease(dir: string) {
  const claim = await latestClaim(dir, id)
  if (!claim || claim === 'invalid') throw Error('The guard did not publish a claim')
  return parseJson(await readFile(leasePath(dir, id, claim.run), 'utf8'), 'lease')
}
function stopped(outcome: WorkerRunOutcome) {
  if (outcome.status !== 'stopped') throw new Error(`the worker ended ${outcome.status} instead of stopping`)
  return outcome
}

if (posix) {
  test('a guarded worker reports like an unguarded one and leaves a lease, its released claim, and an exit receipt', async () => {
    const { dir, outcome } = await guarded(emit(final('done') + settled))
    const result = await outcome()
    expect(result).toMatchObject({ status: 'success', report: 'done' })
    const names = (await files(dir)).map((name) => name.replace(/\.[0-9a-f-]{36}\./, '.run.'))
    expect(names.toSorted()).toStrictEqual([
      'worker-1-guarded.claim.1.json',
      'worker-1-guarded.run.guard.json',
      'worker-1-guarded.run.receipt.json'
    ])
    expect(await receiptOf(dir)).toMatchObject({ id, outcome: 'exited', by: 'guard', exit: { code: 0, signal: null } })
    expect(await guardedLease(dir)).toMatchObject({
      state: 'running',
      group: { pgid: expect.any(Number) }
    })
  })

  test('the guarded worker runs in the requested directory and its exit status decides the outcome', async () => {
    const { dir, outcome } = await guarded('process.exit(3)')
    const result = await outcome()
    expect(result).toMatchObject({ status: 'failed', reason: 'worker exited (3)' })
    expect(await receiptOf(dir)).toMatchObject({ outcome: 'exited', exit: { code: 3 } })

    const cwd = await guarded(
      `process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: process.cwd() }] } }) + '\\n' + ${JSON.stringify(settled)})`
    )
    expect((await cwd.outcome()).report).toBe(await realpath(cwd.dir))
  })

  test('a worker killed by a signal is failed with the signal and receipted with it', async () => {
    const { dir, outcome } = await guarded("process.kill(process.pid, 'SIGKILL')")
    expect(await outcome()).toMatchObject({ status: 'failed', reason: 'worker exited (SIGKILL)' })
    expect(await receiptOf(dir)).toMatchObject({ outcome: 'exited', exit: { signal: 'SIGKILL' } })
  })

  test('cancelling stops the worker and every writer it spawned before the outcome is returned', async () => {
    const controller = new AbortController()
    const ready = Promise.withResolvers<void>()
    const dir = await scratch()
    const script = emit(progress) + writerScript(dir)
    const pending = runWorkerProcess({
      bin: process.execPath,
      args: ['-e', script],
      cwd: dir,
      lease: { dir, id },
      signal: controller.signal,
      onActivity: () => ready.resolve()
    })
    await ready.promise
    const { leader, grandchild } = await writerPids(dir)

    controller.abort()

    expect(stopped(await pending).reason).toBe('cancelled')
    expect(alive(leader) || alive(grandchild)).toBe(false)
    expect(await receiptOf(dir)).toMatchObject({ outcome: 'cancelled' })
  })

  test('the deadline stops the worker and every writer it spawned', async () => {
    const dir = await scratch()
    const pending = runWorkerProcess({
      bin: process.execPath,
      args: ['-e', writerScript(dir)],
      cwd: dir,
      lease: { dir, id },
      timeoutMs: 400
    })
    const { leader, grandchild } = await writerPids(dir)
    expect(stopped(await pending).reason).toBe('timeout')
    expect(alive(leader) || alive(grandchild)).toBe(false)
    expect(await receiptOf(dir)).toMatchObject({ outcome: 'cancelled' })
  })

  test('a worker that ignores TERM is killed after the grace period and nothing survives', async () => {
    const controller = new AbortController()
    const ready = Promise.withResolvers<void>()
    const dir = await scratch()
    const pending = runWorkerProcess({
      bin: process.execPath,
      args: ['-e', emit(progress) + writerScript(dir, { ignoreTerm: true })],
      cwd: dir,
      lease: { dir, id },
      signal: controller.signal,
      onActivity: () => ready.resolve()
    })
    await ready.promise
    const { leader, grandchild } = await writerPids(dir)
    controller.abort()
    expect(stopped(await pending).reason).toBe('cancelled')
    expect(alive(leader) || alive(grandchild)).toBe(false)
    expect(await receiptOf(dir)).toMatchObject({ outcome: 'cancelled', exit: { signal: 'SIGKILL' } })
  })

  test('a cancelled worker keeps the cleanup output it writes while handling TERM', async () => {
    const controller = new AbortController()
    const ready = Promise.withResolvers<void>()
    const script = `process.on('SIGTERM', () => setTimeout(() => { require('node:fs').writeSync(2, 'flushed'); process.exit(0) }, 300)); ${emit(progress)} setInterval(() => {}, 1000);`
    const { outcome } = await guarded(script, { signal: controller.signal, onActivity: () => ready.resolve() })
    const pending = outcome()
    await ready.promise
    controller.abort()
    const result = await pending
    expect(result.status).toBe('stopped')
    expect(result.diagnostics).toBe('flushed')
  })

  test('a silent grandchild that holds the pipes is killed once the worker has exited and is idle', async () => {
    const { dir, outcome } = await guarded(
      `require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit' }).unref(); ${emit(final('done') + settled)}`
    )
    const result = await outcome()
    expect(result).toMatchObject({ status: 'success', report: 'done' })
    expect(await receiptOf(dir)).toMatchObject({ outcome: 'cancelled' })
  })

  test('output from a grandchild that outlives the launcher is still collected', async () => {
    const stream = final('late report') + settled
    const writer = `process.send('ready', () => process.disconnect()); let n = 0; const timer = setInterval(() => { process.stderr.write('activity\\n'); if (++n === 8) { clearInterval(timer); process.stdout.write(${JSON.stringify(stream)}); } }, 100);`
    const launcher = `const { spawn } = require('node:child_process'); const child = spawn(process.execPath, ['-e', ${JSON.stringify(writer)}], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }); child.once('message', () => process.exit(0));`
    const { outcome } = await guarded(launcher, { timeoutMs: 4000 })
    expect(await outcome()).toMatchObject({ status: 'success', report: 'late report' })
  })

  test('a worker that cannot start is failed with the usual reason and receipted as a launch failure', async () => {
    const { dir, outcome } = await guarded('', { bin: '/no/such/worker' })
    expect(await outcome()).toMatchObject({
      status: 'failed',
      reason: 'could not start worker; check PSTACK_PI_BIN'
    })
    expect(await receiptOf(dir)).toMatchObject({ outcome: 'launch-failed' })
  })

  test('a guard that dies without confirming is failed, and the worker group it reported is reaped', async () => {
    const dir = await scratch()
    const pending = runWorkerProcess({
      bin: process.execPath,
      args: ['-e', writerScript(dir)],
      cwd: dir,
      lease: { dir, id }
    })
    const { leader, grandchild } = await writerPids(dir)
    const lease = await guardedLease(dir)
    const guard = isRecord(lease) && isRecord(lease.guard) ? lease.guard : {}
    process.kill(Number(guard.pid), 'SIGKILL')

    const result = await pending

    expect(result).toMatchObject({ status: 'failed', reason: expect.stringMatching(/guard exited without confirming/) })
    await vi.waitFor(() => expect(groupAlive(leader) || alive(grandchild)).toBe(false))
  })

  test('a Benny worker under a guard still loses Slack and admission credentials', async () => {
    vi.stubEnv('PSTACK_BENNY_RUN', '1')
    vi.stubEnv('SLACK_SIGNING_SECRET', 'fixture')
    vi.stubEnv('PSTACK_TEST_PROVIDER_TOKEN', 'keep')
    const script = `
    const names = ['SLACK_SIGNING_SECRET', 'PSTACK_TEST_PROVIDER_TOKEN'];
    const text = JSON.stringify(names.map((name) => name in process.env));
    process.stdout.write(JSON.stringify({ type: 'message_end', message: {
      role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }]
    } }) + '\\n');
    process.stdout.write(${JSON.stringify(settled)});
  `
    const { outcome } = await guarded(script)
    expect(JSON.parse((await outcome()).report)).toStrictEqual([false, true])
  })
}

test('an OS without process groups runs the worker unguarded and records nothing it cannot honour', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  try {
    const { dir, outcome } = await guarded(emit(final('plain') + settled))
    expect(await outcome()).toMatchObject({ status: 'success', report: 'plain' })
    expect(await readdir(dir)).toStrictEqual([])
  } finally {
    if (platform) Object.defineProperty(process, 'platform', platform)
  }
})
