import { access, chmod, readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'

import { type Channel, main, runGuard } from '../../src/internal/worker-guard.mjs'
import { guardSupported, receiptPath } from '../../src/internal/worker-lease.mjs'
import {
  alive,
  groupAlive,
  guardId,
  guardRun,
  killGroup,
  posix,
  readLease as lease,
  readReceipt as receipt,
  scratch,
  supervisor,
  writerPids,
  writerScript
} from './process-fixtures.ts'

const run = guardRun
const id = guardId
const stuckExit = 70
const readOnlyDir = 0o500
const privateDir = 0o700

const guard = (dir: string, channel: Channel, args: string[], extra: Partial<Parameters<typeof runGuard>[0]> = {}) =>
  runGuard({ dir, id, run, file: process.execPath, args, channel, stdio: 'ignore', ...extra })

test('a guard is built for hosts with process groups and declared unsupported elsewhere', () => {
  expect(guardSupported()).toBe(posix)
})

if (posix) {
  test('two guards cannot launch writers for the same worker at once', async () => {
    const dir = await scratch()
    const owner = supervisor()
    const args = ['--dir', dir, '--id', id]
    const first = main([...args, '--run', run, '--', process.execPath, '-e', writerScript(dir)], owner.channel)
    const { leader } = await writerPids(dir)
    const marker = join(dir, 'duplicate')
    const retry = () =>
      main(
        [
          ...args,
          '--run',
          'retry',
          '--',
          process.execPath,
          '-e',
          `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`
        ],
        supervisor().channel
      )
    try {
      await expect(retry()).rejects.toMatchObject({ code: 'EEXIST' })
      await expect(access(marker)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(alive(leader)).toBe(true)
    } finally {
      owner.tell({ type: 'kill' })
      await first
    }
    expect(await retry()).toBe(0)
    await expect(access(marker)).resolves.toBeUndefined()
  })

  test('a lost supervisor gets its worker group cancelled, every writer gone, and a receipt before the guard exits', async () => {
    const dir = await scratch()
    const { channel, sent, disappear } = supervisor()
    const finished = guard(dir, channel, ['-e', writerScript(dir)])
    const { leader, grandchild } = await writerPids(dir)
    expect(alive(leader) && alive(grandchild)).toBe(true)

    disappear()

    expect(await finished).toBe(0)
    expect(alive(leader) || alive(grandchild)).toBe(false)
    expect(await receipt(dir)).toMatchObject({ outcome: 'supervisor-lost', by: 'guard', exit: { signal: 'SIGTERM' } })
    expect(await lease(dir)).toMatchObject({ state: 'running', group: { pgid: leader, start: expect.any(String) } })
    expect(sent.map((message) => message.type)).toStrictEqual(['launched', 'leader-exit', 'settled'])
  })

  test('a worker that ignores TERM is killed after the grace period, and the receipt records the escalation', async () => {
    const dir = await scratch()
    const { channel, tell } = supervisor()
    const finished = guard(dir, channel, ['-e', writerScript(dir, { ignoreTerm: true })], { graceMs: 50 })
    const { leader, grandchild } = await writerPids(dir)

    tell({ type: 'term' })

    await finished
    expect(alive(leader) || alive(grandchild)).toBe(false)
    expect(await receipt(dir)).toMatchObject({ outcome: 'cancelled', exit: { signal: 'SIGKILL' } })
  })

  test('a kill command skips the grace period, and an unknown command is ignored', async () => {
    const dir = await scratch()
    const { channel, tell } = supervisor()
    const finished = guard(dir, channel, ['-e', writerScript(dir, { ignoreTerm: true })], { graceMs: 60_000 })
    const { leader } = await writerPids(dir)

    tell('not an object')
    tell({ type: 'unknown' })
    expect(alive(leader)).toBe(true)
    tell({ type: 'kill' })

    await finished
    expect(groupAlive(leader)).toBe(false)
    expect(await receipt(dir)).toMatchObject({ outcome: 'cancelled', exit: { signal: 'SIGKILL' } })
  })

  test('a worker that exits on its own is receipted with its exit code', async () => {
    const dir = await scratch()
    const { channel, sent } = supervisor()
    await guard(dir, channel, ['-e', 'process.exit(3)'])
    expect(await receipt(dir)).toMatchObject({ outcome: 'exited', exit: { code: 3, signal: null } })
    expect(sent.at(-1)).toStrictEqual({ type: 'settled', outcome: 'exited', code: 3, signal: null })
  })

  test('a grandchild that outlives its leader keeps the worker unsettled until the supervisor kills it', async () => {
    const dir = await scratch()
    const { channel, sent, tell } = supervisor()
    const finished = guard(dir, channel, ['-e', writerScript(dir, { leaderExits: true })])
    const { leader, grandchild } = await writerPids(dir)
    await vi.waitFor(() => expect(sent.map((message) => message.type)).toContain('leader-exit'))
    expect(alive(grandchild)).toBe(true)
    await expect(access(receiptPath(dir, id, run))).rejects.toMatchObject({ code: 'ENOENT' })

    tell({ type: 'kill' })

    await finished
    expect(groupAlive(leader)).toBe(false)
    expect(await receipt(dir)).toMatchObject({ outcome: 'cancelled' })
  })

  test('a worker that cannot be started is receipted as a launch failure and the supervisor is told', async () => {
    const dir = await scratch()
    const { channel, sent } = supervisor()
    await guard(dir, channel, [], { file: join(dir, 'no-such-pi') })
    expect(await receipt(dir)).toMatchObject({ outcome: 'launch-failed', exit: null })
    expect(sent.map((message) => message.type)).toStrictEqual(['launch-failed', 'settled'])
    expect(sent[0]?.message).toMatch(/ENOENT/)
    expect(await lease(dir)).toMatchObject({ state: 'launching', group: null })
  })

  test('a supervisor that is already gone prevents the worker from ever starting', async () => {
    const dir = await scratch()
    const marker = join(dir, 'started')
    const { channel } = supervisor(false)
    await guard(dir, channel, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`])
    expect(await receipt(dir)).toMatchObject({ outcome: 'supervisor-lost', exit: null })
    await expect(access(marker)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test('a group that SIGKILL cannot clear is reported as stuck and never receipted', async () => {
    const dir = await scratch()
    const { channel, sent, tell } = supervisor()
    const real = process.kill.bind(process)
    const group = { pgid: 0 }
    // The kernel is made to claim the group stays populated, while the real signals still stop the stand-in.
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === -group.pgid) return true
      return real(pid, signal ?? 'SIGTERM')
    })
    const finished = guard(dir, channel, ['-e', writerScript(dir)], { killWaitMs: 30 })
    group.pgid = (await writerPids(dir)).leader

    tell({ type: 'kill' })

    expect(await finished).toBe(stuckExit)
    expect(sent.at(-1)).toMatchObject({ type: 'stuck', pgid: group.pgid })
    await expect(access(receiptPath(dir, id, run))).rejects.toMatchObject({ code: 'ENOENT' })
    vi.restoreAllMocks()
    await vi.waitFor(() => expect(groupAlive(group.pgid)).toBe(false))
  })

  test('a group that cannot be signalled is reported on stderr and ends as stuck, not as a crash', async () => {
    const dir = await scratch()
    const { channel, sent, tell } = supervisor()
    const real = process.kill.bind(process)
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const group = { pgid: 0 }
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 || pid !== -group.pgid) return real(pid, signal ?? 'SIGTERM')
      throw Object.assign(new Error('unsupported'), { code: 'EINVAL' })
    })
    const finished = guard(dir, channel, ['-e', writerScript(dir)], { graceMs: 20, killWaitMs: 30 })
    group.pgid = (await writerPids(dir)).leader

    tell({ type: 'term' })

    expect(await finished).toBe(stuckExit)
    expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/could not signal its group.*unsupported/))
    expect(sent.at(-1)).toMatchObject({ type: 'stuck' })
    vi.restoreAllMocks()
    killGroup(group.pgid)
  })

  test('a kill that arrives before the worker is launched prevents the launch, and a second kill changes nothing', async () => {
    const dir = await scratch()
    const marker = join(dir, 'started')
    const { channel, tell } = supervisor()
    const finished = guard(dir, channel, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`])
    tell({ type: 'kill' })
    tell({ type: 'kill' })
    await finished
    expect(await receipt(dir)).toMatchObject({ outcome: 'cancelled', exit: null })
    await expect(access(marker)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test('a second kill after the group was already killed is ignored', async () => {
    const dir = await scratch()
    const { channel, tell } = supervisor()
    const finished = guard(dir, channel, ['-e', writerScript(dir, { ignoreTerm: true })])
    await writerPids(dir)
    tell({ type: 'kill' })
    tell({ type: 'kill' })
    await finished
    expect(await receipt(dir)).toMatchObject({ outcome: 'cancelled', exit: { signal: 'SIGKILL' } })
  })

  test('an internal failure still kills the group it started and is rethrown', async () => {
    const dir = await scratch()
    const { channel } = supervisor()
    await expect(guard(join(dir, 'missing'), channel, ['-e', 'setInterval(() => {}, 1000)'])).rejects.toMatchObject({
      code: 'ENOENT'
    })
    expect(await readdir(dir)).toStrictEqual([])
  })

  test('a receipt that cannot be written is reported on stderr and does not strand the supervisor', async () => {
    const dir = await scratch()
    const { channel, sent, disappear } = supervisor()
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const finished = guard(dir, channel, ['-e', writerScript(dir)])
    await writerPids(dir)
    await vi.waitFor(async () => expect(await lease(dir)).toMatchObject({ group: { start: expect.any(String) } }))
    await chmod(dir, readOnlyDir)
    try {
      disappear()
      await finished
    } finally {
      await chmod(dir, privateDir)
    }
    expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/could not publish its receipt/))
    expect(sent.at(-1)).toMatchObject({ type: 'settled', outcome: 'supervisor-lost' })
    await expect(access(receiptPath(dir, id, run))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test('main runs a guard from its arguments and leaves no signal handler behind', async () => {
    const dir = await scratch()
    const { channel } = supervisor()
    const before = ['SIGTERM', 'SIGINT', 'SIGHUP'].map((name) => process.listenerCount(name))
    expect(await main(['--dir', dir, '--id', id, '--run', run, '--', process.execPath, '-e', '1'], channel)).toBe(0)
    expect(['SIGTERM', 'SIGINT', 'SIGHUP'].map((name) => process.listenerCount(name))).toStrictEqual(before)
    expect(await receipt(dir)).toMatchObject({ outcome: 'exited' })
  })
}
