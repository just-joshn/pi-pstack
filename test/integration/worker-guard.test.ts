import { EventEmitter } from 'node:events'
import { access, readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'

import { type Channel, main, parseArgs, processChannel, runGuard } from '../../src/internal/worker-guard.mjs'
import { receiptPath } from '../../src/internal/worker-lease.mjs'
import { guardId, guardRun, readLease, readReceipt, scratch, supervisor } from './process-fixtures.ts'

const spawnMock = vi.hoisted(() => vi.fn())
const publishing = vi.hoisted(() => ({ fails: false }))
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: spawnMock
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    link: (...args: Parameters<typeof actual.link>) =>
      publishing.fails
        ? Promise.reject(Object.assign(new Error('read-only file system'), { code: 'EROFS' }))
        : actual.link(...args)
  }
})

const id = guardId
const run = guardRun
const stuckExit = 70
const leaderPid = 7001
const graceMs = 20
const killWaitMs = 25
const exitCode = 3
const idleObservationMs = 200

function world(options: { ignoreTerm?: boolean; stubborn?: boolean } = {}) {
  const state: { members: number } = { members: 1 }
  const signals: (string | number | undefined)[] = []
  const child: EventEmitter & { pid?: number | undefined } = Object.assign(new EventEmitter(), { pid: leaderPid })
  vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (target > 0) return true
    if (target !== -leaderPid) throw new Error(`the guard signalled ${target}`)
    if (signal === 0) {
      if (!state.members) throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
      return true
    }
    signals.push(signal)
    const dies = signal === 'SIGKILL' ? !options.stubborn : signal === 'SIGTERM' && !options.ignoreTerm
    if (dies) {
      state.members = 0
      queueMicrotask(() => child.emit('exit', null, signal))
    }
    return true
  })
  spawnMock.mockReturnValue(child)
  return {
    child,
    signals,
    state,
    leaderExits(code: number) {
      child.emit('exit', code, null)
    }
  }
}

const guard = (dir: string, channel: Channel, extra: Partial<Parameters<typeof runGuard>[0]> = {}) =>
  runGuard({ dir, id, run, file: 'pi', args: ['--mode', 'json'], channel, ...extra })
const types = (sent: Record<string, unknown>[]) => sent.map((message) => message.type)
const started = (sent: Record<string, unknown>[]) =>
  vi.waitFor(() => {
    if (!types(sent).includes('launched')) throw new Error('the guard has not launched its worker yet')
  })

test('a lost supervisor gets exactly its own group cancelled, then a receipt, before the guard exits', async () => {
  const dir = await scratch()
  const { channel, sent, disappear } = supervisor()
  const w = world()
  const finished = guard(dir, channel)
  await started(sent)
  expect(spawnMock).toHaveBeenCalledWith('pi', ['--mode', 'json'], expect.objectContaining({ detached: true }))

  disappear()

  expect(await finished).toBe(0)
  expect(w.signals).toStrictEqual(['SIGTERM'])
  expect(await readReceipt(dir)).toMatchObject({ outcome: 'supervisor-lost', by: 'guard', exit: { signal: 'SIGTERM' } })
  expect(await readLease(dir)).toMatchObject({ state: 'running', group: { pgid: leaderPid } })
  expect(types(sent)).toStrictEqual(['launched', 'leader-exit', 'settled'])
})

test('while the worker runs the guard is idle: it neither polls its group nor signals it', async () => {
  const dir = await scratch()
  const { channel, sent, disappear } = supervisor()
  world()
  const finished = guard(dir, channel)
  await started(sent)
  await new Promise((resolve) => setTimeout(resolve, idleObservationMs))
  const groupProbes = vi.mocked(process.kill).mock.calls.filter(([target]) => target === -leaderPid)
  expect(groupProbes).toStrictEqual([])
  disappear()
  await finished
})

test('a worker that ignores TERM is killed after the grace period', async () => {
  const dir = await scratch()
  const { channel, sent, tell } = supervisor()
  const w = world({ ignoreTerm: true })
  const finished = guard(dir, channel, { graceMs })
  await started(sent)

  tell({ type: 'term' })
  await finished

  expect(w.signals).toStrictEqual(['SIGTERM', 'SIGKILL'])
  expect(await readReceipt(dir)).toMatchObject({ outcome: 'cancelled', exit: { signal: 'SIGKILL' } })
})

test('a kill command skips TERM and the grace period, and a second one changes nothing', async () => {
  const dir = await scratch()
  const { channel, sent, tell } = supervisor()
  const w = world({ ignoreTerm: true })
  const finished = guard(dir, channel, { graceMs: 60_000 })
  await started(sent)

  tell('not an object')
  tell({ type: 'unknown' })
  expect(w.signals).toStrictEqual([])
  tell({ type: 'kill' })
  tell({ type: 'kill' })
  tell({ type: 'term' })
  await finished

  expect(w.signals).toStrictEqual(['SIGKILL'])
  expect(await readReceipt(dir)).toMatchObject({ outcome: 'cancelled' })
})

test('a worker that exits on its own is receipted with its exit code and is never signalled', async () => {
  const dir = await scratch()
  const { channel, sent } = supervisor()
  const w = world()
  const finished = guard(dir, channel)
  await started(sent)

  w.state.members = 0
  w.leaderExits(exitCode)
  await finished

  expect(w.signals).toStrictEqual([])
  expect(await readReceipt(dir)).toMatchObject({ outcome: 'exited', exit: { code: exitCode, signal: null } })
  expect(sent.at(-1)).toStrictEqual({ type: 'settled', outcome: 'exited', code: exitCode, signal: null })
})

test('a member that outlives the leader keeps the worker unsettled until the supervisor kills it', async () => {
  const dir = await scratch()
  const { channel, sent, tell } = supervisor()
  const w = world()
  const finished = guard(dir, channel)
  await started(sent)

  w.leaderExits(0)
  await vi.waitFor(() => expect(types(sent)).toContain('leader-exit'))
  await expect(access(receiptPath(dir, id, run))).rejects.toMatchObject({ code: 'ENOENT' })

  tell({ type: 'kill' })
  await finished

  expect(w.signals).toStrictEqual(['SIGKILL'])
  expect(await readReceipt(dir)).toMatchObject({ outcome: 'cancelled' })
})

test('a worker that cannot be started is receipted as a launch failure and the supervisor is told why', async () => {
  const dir = await scratch()
  const { channel, sent } = supervisor()
  const child = Object.assign(new EventEmitter(), { pid: undefined })
  spawnMock.mockImplementation(() => {
    setImmediate(() => child.emit('error', new Error('spawn pi ENOENT')))
    return child
  })
  await guard(dir, channel)
  expect(sent[0]).toStrictEqual({ type: 'launch-failed', message: 'spawn pi ENOENT' })
  expect(types(sent)).toStrictEqual(['launch-failed', 'settled'])
  expect(await readReceipt(dir)).toMatchObject({ outcome: 'launch-failed', exit: null })
  expect(await readLease(dir)).toMatchObject({ state: 'launching', group: null })
})

test('a launch failure that carries no error object still gets a reason', async () => {
  const dir = await scratch()
  const { channel, sent } = supervisor()
  const child = Object.assign(new EventEmitter(), { pid: undefined })
  spawnMock.mockImplementation(() => {
    setImmediate(() => child.emit('error', 'refused'))
    return child
  })
  await guard(dir, channel)
  expect(sent[0]).toStrictEqual({ type: 'launch-failed', message: 'spawn failed' })
})

test('a supervisor that is already gone prevents the worker from ever starting', async () => {
  const dir = await scratch()
  const { channel } = supervisor(false)
  world()
  expect(await guard(dir, channel)).toBe(0)
  expect(spawnMock).not.toHaveBeenCalled()
  expect(await readReceipt(dir)).toMatchObject({ outcome: 'supervisor-lost', exit: null })
})

test('a kill that arrives before the worker is launched prevents the launch', async () => {
  const dir = await scratch()
  const { channel, tell } = supervisor()
  world()
  const finished = guard(dir, channel)
  tell({ type: 'kill' })
  await finished
  expect(spawnMock).not.toHaveBeenCalled()
  expect(await readReceipt(dir)).toMatchObject({ outcome: 'cancelled', exit: null })
})

test('a group that SIGKILL cannot clear is reported as stuck and never receipted', async () => {
  const dir = await scratch()
  const { channel, sent, tell } = supervisor()
  const w = world({ stubborn: true })
  const finished = guard(dir, channel, { killWaitMs })
  await started(sent)

  tell({ type: 'kill' })

  expect(await finished).toBe(stuckExit)
  expect(w.signals).toStrictEqual(['SIGKILL'])
  expect(sent.at(-1)).toStrictEqual({ type: 'stuck', pgid: leaderPid })
  await expect(access(receiptPath(dir, id, run))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('a group that cannot be signalled is reported on stderr and ends as stuck, not as a crash', async () => {
  const dir = await scratch()
  const { channel, sent, tell } = supervisor()
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  const w = world()
  const kill = vi.mocked(process.kill)
  const scripted = kill.getMockImplementation()
  kill.mockImplementation((target, signal) => {
    if (target === -leaderPid && signal !== 0) throw Object.assign(new Error('unsupported'), { code: 'EINVAL' })
    return scripted ? scripted(target, signal ?? 'SIGTERM') : true
  })
  const finished = guard(dir, channel, { graceMs, killWaitMs })
  await started(sent)

  tell({ type: 'term' })

  expect(await finished).toBe(stuckExit)
  expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/could not signal its group.*unsupported/))
  expect(w.signals).toStrictEqual([])
})

test.each(['ESRCH', 'EPERM'])(
  'a group the kernel answers %s for when signalled is already as good as gone',
  async (code) => {
    const dir = await scratch()
    const { channel, sent, tell } = supervisor()
    const w = world({ ignoreTerm: true })
    vi.mocked(process.kill).mockImplementation((target, signal) => {
      if (target > 0) return true
      if (signal === 0) {
        if (!w.state.members) throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
        return true
      }
      w.state.members = 0
      queueMicrotask(() => w.child.emit('exit', null, 'SIGTERM'))
      throw Object.assign(new Error(code), { code })
    })
    const finished = guard(dir, channel)
    await started(sent)
    tell({ type: 'term' })
    expect(await finished).toBe(0)
    expect(await readReceipt(dir)).toMatchObject({ outcome: 'cancelled' })
  }
)

test('an internal failure still kills the group it started and is rethrown', async () => {
  const dir = await scratch()
  const { channel } = supervisor()
  const w = world()
  await expect(guard(join(dir, 'missing'), channel)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readdir(dir)).toStrictEqual([])
  expect(w.signals).toStrictEqual([])
})

test('an internal failure after spawning kills the group and clears timers before rethrowing', async () => {
  const dir = await scratch()
  const { channel } = supervisor()
  const w = world({ stubborn: true })
  const clearSpy = vi.spyOn(globalThis, 'clearTimeout')
  const failingChannel: Channel = {
    ...channel,
    send: async (message) => {
      if ('type' in message && message.type === 'launched') throw new Error('ipc broken')
      await channel.send(message)
    }
  }
  await expect(guard(dir, failingChannel, { killWaitMs: 60_000 })).rejects.toThrow('ipc broken')
  expect(w.signals).toStrictEqual(['SIGKILL'])
  expect(clearSpy).toHaveBeenCalled()
})

test('a receipt that cannot be written is reported on stderr and fails without falsely settling', async () => {
  const dir = await scratch()
  const { channel, sent, disappear } = supervisor()
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  world()
  const finished = guard(dir, channel)
  await started(sent)
  publishing.fails = true
  try {
    disappear()
    await expect(finished).rejects.toMatchObject({ code: 'EROFS' })
  } finally {
    publishing.fails = false
  }
  expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/could not publish its receipt.*read-only/))
  expect(types(sent)).not.toContain('settled')
  await expect(access(receiptPath(dir, id, run))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('the entry point validates its arguments before it touches any file', async () => {
  const dir = await scratch()
  const base = ['--dir', dir, '--id', id, '--run', run, '--', 'pi', '--mode', 'json']
  expect(parseArgs(base)).toStrictEqual({ dir, id, run, file: 'pi', args: ['--mode', 'json'] })
  const flagsOnly = base.slice(0, base.indexOf('--') + 1)
  for (const argv of [
    [],
    flagsOnly,
    ['--dir', dir, '--id', '../escape', '--run', run, '--', 'pi'],
    ['--dir', dir, '--id', id, '--run', 'a/b', '--', 'pi'],
    ['--id', id, '--run', run, '--', 'pi']
  ])
    expect(() => parseArgs(argv)).toThrow(/Usage/)
  expect(await readdir(dir)).toStrictEqual([])
})

test('main runs a guard from its arguments and leaves no signal handler behind', async () => {
  const dir = await scratch()
  const { channel, sent } = supervisor()
  const names = ['SIGTERM', 'SIGINT', 'SIGHUP']
  const before = names.map((name) => process.listenerCount(name))
  const w = world()
  const finished = main(['--dir', dir, '--id', id, '--run', run, '--', 'pi'], channel)
  await started(sent)
  w.state.members = 0
  w.leaderExits(0)
  expect(await finished).toBe(0)
  expect(names.map((name) => process.listenerCount(name))).toStrictEqual(before)
  expect(await readReceipt(dir)).toMatchObject({ outcome: 'exited' })
})

test('a guard that fails before spawning releases its claim with a receipt, so the worker can start again', async () => {
  const dir = await scratch()
  const argv = ['--dir', dir, '--id', id, '--run', run, '--', 'pi']
  spawnMock.mockImplementationOnce(() => {
    throw new Error('EAGAIN: cannot fork')
  })
  await expect(main(argv, supervisor().channel)).rejects.toThrow('EAGAIN')
  expect(await readReceipt(dir)).toMatchObject({ outcome: 'launch-failed', by: 'guard' })

  const w = world()
  const retry = main(['--dir', dir, '--id', id, '--run', 'run-2', '--', 'pi'], supervisor().channel)
  w.state.members = 0
  await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2))
  w.leaderExits(0)
  expect(await retry).toBe(0)
})

test('the process channel speaks over the IPC channel this process was started with', async () => {
  const names = ['connected', 'send', 'disconnect'] as const
  const saved = names.map((name) => [name, Object.getOwnPropertyDescriptor(process, name)] as const)
  const define = (name: (typeof names)[number], value: unknown) =>
    Object.defineProperty(process, name, { value, configurable: true, writable: true })
  const sent: unknown[] = []
  const disconnect = vi.fn()
  const listener = vi.fn()
  try {
    define('connected', true)
    define('send', (message: unknown, callback: () => void) => {
      sent.push(message)
      callback()
      return true
    })
    define('disconnect', disconnect)
    const channel = processChannel()
    expect(channel.connected()).toBe(true)
    await channel.send({ type: 'launched' })
    channel.onMessage(listener)
    channel.onLost(listener)
    channel.close()
    process.off('message', listener)
    process.off('disconnect', listener)

    define('connected', false)
    await channel.send({ type: 'dropped' })
    channel.close()
  } finally {
    for (const [name, descriptor] of saved)
      if (descriptor) Object.defineProperty(process, name, descriptor)
      else Reflect.deleteProperty(process, name)
  }
  expect(sent).toStrictEqual([{ type: 'launched' }])
  expect(disconnect).toHaveBeenCalledOnce()
})
