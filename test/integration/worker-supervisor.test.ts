import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import { afterEach, expect, test, vi } from 'vitest'

import { runWorkerProcess, type WorkerRunOutcome } from '../../src/internal/worker-process.ts'

const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: spawnMock
}))
vi.mock('../../src/internal/worker-lease.mjs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/internal/worker-lease.mjs')>()),
  guardSupported: () => true
}))

afterEach(() => vi.useRealTimers())

const pgid = 5002
const termGraceMs = 2000
const idleDrainMs = 1000
const deadlineMs = 50
const exitCode = 3
const guardFailure = 70
const event = (value: object) => `${JSON.stringify(value)}\n`
const final = event({
  type: 'message_end',
  message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] }
})
const settled = event({ type: 'agent_settled', aborted: false })
const flush = () => new Promise((resolve) => setImmediate(resolve))

class FakeGuard extends EventEmitter {
  pid = 5001
  connected = true
  stdout = new PassThrough()
  stderr = new PassThrough()
  sent: unknown[] = []
  kills: string[] = []
  disconnected = false

  send(message: unknown, callback?: (error: Error | null) => void) {
    this.sent.push(message)
    callback?.(null)
    return true
  }
  kill(signal: string) {
    this.kills.push(signal)
    return true
  }
  disconnect() {
    this.connected = false
    this.disconnected = true
  }
  message(value: unknown) {
    this.emit('message', value)
  }
  launched() {
    this.message({ type: 'launched', pgid })
  }
  async finish(code: number | null = 0, signal: string | null = null) {
    await flush()
    this.emit('exit', code, signal)
    this.stdout.end()
    this.stderr.end()
    await flush()
    this.emit('close', code, signal)
  }
}

function start(options: Partial<Parameters<typeof runWorkerProcess>[0]> = {}) {
  const guard = new FakeGuard()
  spawnMock.mockReturnValue(guard)
  const outcome = runWorkerProcess({
    bin: 'pi',
    args: ['--mode', 'json'],
    cwd: '/work',
    lease: { dir: '/batch', id: 'worker-1' },
    ...options
  })
  return { guard, outcome }
}

function failed(outcome: WorkerRunOutcome) {
  if (outcome.status !== 'failed') throw new Error(`the worker ended ${outcome.status} instead of failing`)
  return outcome
}

test('the worker is launched by a guard in its own session, over an IPC channel, with its directory and ids', async () => {
  const { guard, outcome } = start()
  const [file, args, options] = spawnMock.mock.calls[0] ?? []
  expect(file).toBe(process.execPath)
  expect(args).toStrictEqual([
    expect.stringMatching(/worker-guard\.mjs$/),
    '--dir',
    '/batch',
    '--id',
    'worker-1',
    '--run',
    expect.stringMatching(/^[0-9a-f-]{36}$/),
    '--',
    'pi',
    '--mode',
    'json'
  ])
  expect(options).toMatchObject({ cwd: '/work', detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })

  guard.launched()
  guard.stdout.write(final + settled)
  await flush()
  guard.message({ type: 'leader-exit' })
  guard.message({ type: 'settled', outcome: 'exited', code: 0, signal: null })
  await guard.finish()

  expect(await outcome).toMatchObject({ status: 'success', report: 'done' })
  expect(guard.disconnected).toBe(true)
  expect(guard.sent).toStrictEqual([])
})

test('a JavaScript Pi entry is run through Node by the guard, as it is without one', () => {
  start({ bin: '/opt/pi/cli.js', args: ['--mode', 'json'] })
  const [, args] = spawnMock.mock.calls[0] ?? []
  expect(args?.slice(args.indexOf('--'))).toStrictEqual([
    '--',
    process.execPath,
    '--',
    '/opt/pi/cli.js',
    '--mode',
    'json'
  ])
})

test('the worker’s own exit, not the guard’s, decides the outcome', async () => {
  for (const [code, signal, reason] of [
    [exitCode, null, `worker exited (${exitCode})`],
    [null, 'SIGKILL', 'worker exited (SIGKILL)']
  ] as const) {
    const { guard, outcome } = start()
    guard.launched()
    guard.message({ type: 'settled', outcome: 'exited', code, signal })
    await guard.finish(0)
    expect(failed(await outcome).reason).toBe(reason)
  }
})

test('malformed guard messages are ignored', async () => {
  const { guard, outcome } = start()
  for (const message of [
    'text',
    null,
    { type: 'nope' },
    { type: 'launched', pgid: 'x' },
    { type: 'settled', code: 'x' }
  ])
    guard.message(message)
  guard.stdout.write(final + settled)
  await flush()
  guard.message({ type: 'settled', outcome: 'exited', code: 0, signal: null })
  await guard.finish()
  expect(await outcome).toMatchObject({ status: 'success' })
})

test('cancelling asks the guard to stop, escalates to kill, and finally reaps what it launched itself', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
  const controller = new AbortController()
  const { guard, outcome } = start({ signal: controller.signal })
  guard.launched()

  controller.abort()
  expect(guard.sent).toStrictEqual([{ type: 'term' }])
  await vi.advanceTimersByTimeAsync(termGraceMs)
  expect(guard.sent).toStrictEqual([{ type: 'term' }, { type: 'kill' }])
  expect(guard.stdout.destroyed).toBe(true)
  expect(kill).not.toHaveBeenCalled()

  await vi.advanceTimersByTimeAsync(termGraceMs)
  expect(guard.kills).toStrictEqual(['SIGKILL'])
  expect(kill).toHaveBeenCalledExactlyOnceWith(-pgid, 'SIGKILL')

  await guard.finish(null, 'SIGKILL')
  expect(await outcome).toMatchObject({ status: 'stopped', reason: 'cancelled' })
})

test('the deadline asks the guard to stop the worker', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { guard, outcome } = start({ timeoutMs: deadlineMs })
  guard.launched()
  await vi.advanceTimersByTimeAsync(deadlineMs)
  expect(guard.sent).toStrictEqual([{ type: 'term' }])
  guard.message({ type: 'settled', outcome: 'cancelled', code: null, signal: 'SIGTERM' })
  await guard.finish(0)
  expect(await outcome).toMatchObject({ status: 'stopped', reason: 'timeout' })
})

test('a silent grandchild holding the pipes is killed through the guard once the worker has exited', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { guard, outcome } = start()
  guard.launched()
  guard.stdout.write(final + settled)
  await flush()
  guard.message({ type: 'leader-exit' })
  guard.message({ type: 'leader-exit' })

  await vi.advanceTimersByTimeAsync(idleDrainMs)
  expect(guard.sent).toStrictEqual([{ type: 'kill' }])

  guard.message({ type: 'settled', outcome: 'cancelled', code: 0, signal: null })
  await guard.finish(0)
  expect(await outcome).toMatchObject({ status: 'success', report: 'done' })
})

test('a guard that exits without confirming is failed and what it launched is reaped', async () => {
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
  const { guard, outcome } = start()
  guard.launched()
  await guard.finish(0)
  expect(failed(await outcome).reason).toMatch(/guard exited without confirming/)
  expect(guard.kills).toStrictEqual(['SIGKILL'])
  expect(kill).toHaveBeenCalledExactlyOnceWith(-pgid, 'SIGKILL')
})

test('a guard that dies before reporting a group is reaped without signalling any group', async () => {
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
  const { guard, outcome } = start()
  await guard.finish(1)
  expect(failed(await outcome).reason).toMatch(/guard exited without confirming/)
  expect(kill).not.toHaveBeenCalled()
})

test('a group that is already gone, or holds only zombies, is not an error when reaping', async () => {
  for (const code of ['ESRCH', 'EPERM']) {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error(code), { code })
    })
    const { guard, outcome } = start()
    guard.launched()
    await guard.finish(0)
    expect(failed(await outcome).reason).toMatch(/guard exited without confirming/)
  }
})

test('a group that cannot be signalled while reaping is reported as such', async () => {
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('refused'), { code: 'EINVAL' })
  })
  const { guard, outcome } = start()
  guard.launched()
  await guard.finish(0)
  expect(failed(await outcome).reason).toBe('could not signal worker')
})

test('cancelling after the guard’s channel has closed reaps directly', async () => {
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
  const controller = new AbortController()
  const { guard, outcome } = start({ signal: controller.signal })
  guard.launched()
  guard.connected = false
  controller.abort()
  expect(guard.sent).toStrictEqual([])
  expect(guard.kills).toStrictEqual(['SIGKILL'])
  expect(kill).toHaveBeenCalledWith(-pgid, 'SIGKILL')
  await guard.finish(null, 'SIGKILL')
  expect(await outcome).toMatchObject({ status: 'stopped', reason: 'cancelled' })
})

test('a launch failure and a stuck group reported by the guard fail the worker with their own reasons', async () => {
  const launch = start()
  launch.guard.message({ type: 'launch-failed', message: 'spawn pi ENOENT' })
  launch.guard.message({ type: 'settled', outcome: 'launch-failed', code: null, signal: null })
  await launch.guard.finish(0)
  expect(failed(await launch.outcome).reason).toBe('could not start worker; check PSTACK_PI_BIN')

  vi.spyOn(process, 'kill').mockReturnValue(true)
  const stuck = start()
  stuck.guard.launched()
  stuck.guard.message({ type: 'stuck', pgid })
  await stuck.guard.finish(guardFailure)
  expect(failed(await stuck.outcome).reason).toBe('worker did not exit after SIGKILL')
})

test('a guard that cannot be started at all fails the worker', async () => {
  const { guard, outcome } = start()
  guard.emit('error', new Error('spawn ENOENT'))
  await guard.finish(1)
  expect(failed(await outcome).reason).toBe('could not start worker; check PSTACK_PI_BIN')

  spawnMock.mockImplementation(() => {
    throw new Error('spawn failed synchronously')
  })
  expect(
    failed(await runWorkerProcess({ bin: 'pi', args: [], cwd: '/work', lease: { dir: '/b', id: 'w' } })).reason
  ).toBe('could not start worker: spawn failed synchronously')
})

test('a Benny worker’s guard inherits the filtered environment, so Pi never sees Slack credentials', () => {
  vi.stubEnv('PSTACK_BENNY_RUN', '1')
  vi.stubEnv('SLACK_SIGNING_SECRET', 'fixture')
  vi.stubEnv('PSTACK_TEST_PROVIDER_TOKEN', 'keep')
  start()
  const [, , options] = spawnMock.mock.calls[0] ?? []
  expect(options.env).toHaveProperty(['PSTACK_TEST_PROVIDER_TOKEN'], 'keep')
  expect(options.env).not.toHaveProperty('SLACK_SIGNING_SECRET')
})

test('a Benny worker still strips Slack and event secrets when options.env is passed', () => {
  vi.stubEnv('PSTACK_BENNY_RUN', '1')
  start({
    env: Object.fromEntries([
      ['SLACK_BOT_TOKEN', 'secret'],
      ['PSTACK_EVENT_SECRET', 'secret'],
      ['KEEP', 'ok']
    ])
  })
  const [, , options] = spawnMock.mock.calls[0] ?? []
  expect(options.env).toStrictEqual(Object.fromEntries([['KEEP', 'ok']]))
})
