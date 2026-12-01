import { expect, test, vi } from 'vitest'

import {
  type Lease,
  publishReceipt,
  type Receipt,
  processStart,
  writeLeaseSync
} from '../../src/internal/worker-lease.mjs'
import {
  assertWriterSettled,
  inspectWriter,
  settleWriter,
  type WriterTarget
} from '../../src/internal/worker-recovery.ts'
import { deadGuard, identity, killGroup, posix, scratch, sleeper } from './process-fixtures.ts'
import { join } from 'node:path'

const id = 'worker-1'
const run = 'run-1'
const at = '2026-01-01T00:00:00.000Z'
const settleWaitMs = 40
const publishAfterMs = 100

const writeLease = (dir: string, fields: Pick<Lease, 'guard' | 'group'> & Partial<Lease>) =>
  writeLeaseSync(dir, { v: 1, id, run, state: 'running', at, ...fields })
const target = (dir: string): WriterTarget => ({ dir, id, sessionDir: join(dir, id), saved: 'queued' })
const exited: Receipt = { v: 1, id, run, outcome: 'exited', exit: { code: 0, signal: null }, by: 'guard', at }

async function orphan() {
  const dir = await scratch()
  const worker = await sleeper()
  const group = { pgid: worker.pgid, start: (await processStart(worker.pgid)) ?? null }
  return { dir, worker, group, guard: await deadGuard() }
}

test('the kernel proof needs process groups, which this OS either has or declares unsupported', () => {
  expect(posix).toBe(process.platform !== 'win32')
})

if (posix) {
  test('a live group whose guard is really gone is an orphan until the group really ends, then it is recorded', async () => {
    const { dir, worker, group, guard } = await orphan()
    writeLease(dir, { guard, group })

    expect(await inspectWriter(target(dir))).toMatchObject({
      settled: false,
      reason: 'orphaned',
      detail: expect.stringContaining(`${worker.pgid}`)
    })
    await expect(assertWriterSettled(target(dir))).rejects.toThrow(/cannot be resumed.*orphan/)

    killGroup(worker.pgid)
    await vi.waitFor(async () => expect(await inspectWriter(target(dir))).toMatchObject({ proof: 'group-gone' }))
    await settleWriter(target(dir))
    expect(await inspectWriter(target(dir))).toStrictEqual({ settled: true, proof: 'receipt', outcome: 'recovered' })
    await expect(assertWriterSettled(target(dir))).resolves.toBeUndefined()
  })

  test('a reused process group ID is not mistaken for the worker that held it', async () => {
    const { dir, group, guard } = await orphan()
    const kind = String(group.start).split(':')[0]
    writeLease(dir, { guard, group: { pgid: group.pgid, start: `${kind}:an earlier process` } })
    expect(await inspectWriter(target(dir))).toMatchObject({ settled: true, proof: 'group-gone' })
  })

  test('a group whose leader died but whose members run is still the worker', async () => {
    const dir = await scratch()
    const worker = await sleeper({ leaderExits: true })
    await vi.waitFor(() => expect(() => process.kill(worker.leader, 0)).toThrow())
    writeLease(dir, {
      guard: await deadGuard(),
      group: { pgid: worker.pgid, start: 'ps:recorded while the leader lived' }
    })
    expect(await inspectWriter(target(dir))).toMatchObject({ settled: false, reason: 'orphaned' })
  })

  test('a live guard still owns its group until its receipt appears', async () => {
    const { dir, worker, group } = await orphan()
    writeLease(dir, { guard: await identity(process.pid), group })
    expect(await settleWriter(target(dir), { waitMs: settleWaitMs })).toMatchObject({
      settled: false,
      reason: 'guard-live'
    })

    const settled = settleWriter(target(dir), { waitMs: 5000 })
    setTimeout(() => void publishReceipt(dir, exited), publishAfterMs)
    expect(await settled).toStrictEqual({ settled: true, proof: 'receipt', outcome: 'exited' })
    killGroup(worker.pgid)
  })
}
