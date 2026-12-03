import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'

import {
  assertWriterSettled,
  inspectWriter,
  recordGroupGone,
  settleWriter,
  summarizeWriter,
  type WriterTarget
} from '../../src/internal/worker-recovery.ts'
import {
  acquireClaim,
  type Lease,
  leasePath,
  publishReceipt,
  type Receipt,
  receiptPath,
  writeLeaseSync
} from '../../src/internal/worker-lease.mjs'
import { scratch } from './process-fixtures.ts'

const kernel = vi.hoisted(() => ({ guard: vi.fn(), group: vi.fn() }))
vi.mock('../../src/internal/worker-lease.mjs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/internal/worker-lease.mjs')>()),
  guardStatus: kernel.guard,
  groupStatus: kernel.group
}))

const id = 'worker-1'
const run = 'run-1'
const at = '2026-01-01T00:00:00.000Z'
const settleWaitMs = 40
const publishAfterMs = 100
const guardPid = 4101
const pgid = 4102
const guard = { pid: guardPid, start: 'ps:guard' }
const group = { pgid, start: 'ps:group' }

function kernelSays(answers: { guard: 'alive' | 'gone'; group: 'alive' | 'gone' }) {
  kernel.guard.mockResolvedValue(answers.guard)
  kernel.group.mockResolvedValue(answers.group)
}
const writeLease = (dir: string, fields: Partial<Lease> = {}) =>
  writeLeaseSync(dir, { v: 1, id, run, state: 'running', at, guard, group, ...fields }, true)
const target = (dir: string, extra: Partial<WriterTarget> = {}): WriterTarget => ({
  dir,
  id,
  sessionDir: join(dir, id),
  saved: 'queued',
  ...extra
})
const exited: Receipt = { v: 1, id, run, outcome: 'exited', exit: { code: 0, signal: null }, by: 'guard', at }

test('a receipt is the proof that the writer is gone, and the kernel is not asked', async () => {
  const dir = await scratch()
  writeLease(dir)
  await publishReceipt(dir, exited)
  const report = await inspectWriter(target(dir))
  expect(report).toStrictEqual({ settled: true, proof: 'receipt', outcome: 'exited' })
  expect(summarizeWriter(report)).toStrictEqual({ settled: true, proof: 'receipt', outcome: 'exited' })
  await expect(assertWriterSettled(target(dir))).resolves.toBeUndefined()
  expect(kernel.guard).not.toHaveBeenCalled()
  expect(kernel.group).not.toHaveBeenCalled()
})

test('a live group whose guard is gone is an orphan that blocks restart until it is gone, then is recorded', async () => {
  const dir = await scratch()
  writeLease(dir)
  kernelSays({ guard: 'gone', group: 'alive' })

  const blocked = await inspectWriter(target(dir))
  expect(blocked).toMatchObject({ settled: false, reason: 'orphaned', detail: expect.stringContaining(`${pgid}`) })
  await expect(assertWriterSettled(target(dir))).rejects.toThrow(/cannot be resumed.*orphan/)
  expect(summarizeWriter(blocked)).toStrictEqual({ settled: false, reason: 'orphaned', detail: expect.any(String) })

  kernelSays({ guard: 'gone', group: 'gone' })
  expect(await inspectWriter(target(dir))).toMatchObject({ settled: true, proof: 'group-gone' })
  await settleWriter(target(dir))
  expect(await inspectWriter(target(dir))).toStrictEqual({ settled: true, proof: 'receipt', outcome: 'recovered' })
  await expect(assertWriterSettled(target(dir))).resolves.toBeUndefined()
})

test('a recovery receipt never replaces the receipt the guard published', async () => {
  const dir = await scratch()
  const lease: Lease = { v: 1, id, run, state: 'running', at, guard, group }
  writeLeaseSync(dir, lease, true)
  await publishReceipt(dir, exited)
  await recordGroupGone(dir, lease)
  expect(await inspectWriter(target(dir))).toMatchObject({ proof: 'receipt', outcome: 'exited' })
})

test('a live guard still owns its group: wait for the receipt, then proceed', async () => {
  const dir = await scratch()
  writeLease(dir)
  kernelSays({ guard: 'alive', group: 'alive' })
  expect(await settleWriter(target(dir), { waitMs: settleWaitMs })).toMatchObject({
    settled: false,
    reason: 'guard-live'
  })
  await expect(assertWriterSettled(target(dir), { waitMs: settleWaitMs })).rejects.toThrow(
    /cannot be resumed.*Guard \d+ still owns process group.*pstack_workers action wait/
  )

  const settled = settleWriter(target(dir), { waitMs: 5000 })
  setTimeout(() => void publishReceipt(dir, exited), publishAfterMs)
  expect(await settled).toStrictEqual({ settled: true, proof: 'receipt', outcome: 'exited' })
})

test('waiting for a guard that is still cancelling can be aborted with the caller’s reason', async () => {
  const dir = await scratch()
  writeLease(dir)
  kernelSays({ guard: 'alive', group: 'alive' })
  await expect(settleWriter(target(dir), { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' })
  const reason = new Error('the caller gave up')
  const controller = new AbortController()
  const waiting = settleWriter(target(dir), { signal: controller.signal })
  controller.abort(reason)
  await expect(waiting).rejects.toBe(reason)
})

test('a lease whose worker was not recorded yet is live while its guard lives and unverified once it is gone', async () => {
  const dir = await scratch()
  writeLease(dir, { state: 'launching', group: null })
  kernelSays({ guard: 'alive', group: 'alive' })
  expect(await inspectWriter(target(dir))).toMatchObject({ settled: false, reason: 'guard-live' })
  kernelSays({ guard: 'gone', group: 'gone' })
  expect(await inspectWriter(target(dir))).toMatchObject({ settled: false, reason: 'unverified' })
})

test('a worker with no lease is settled only by its own terminal status or by never having started', async () => {
  const dir = await scratch()
  const sessionDir = join(dir, id)
  await mkdir(sessionDir)
  expect(await inspectWriter(target(dir))).toStrictEqual({ settled: true, proof: 'never-launched' })
  await writeFile(join(sessionDir, 'session.jsonl'), '{}')
  for (const saved of ['done', 'failed', 'stopped'])
    expect(await inspectWriter(target(dir, { saved }))).toStrictEqual({ settled: true, proof: 'supervisor-status' })
  for (const saved of ['queued', 'running', 'interrupted', undefined])
    expect(await inspectWriter(target(dir, { saved }))).toMatchObject({ settled: false, reason: 'unverified' })
  await expect(assertWriterSettled(target(dir))).rejects.toThrow(/Start a fresh worker with the prior report/)
})

test('an OS without a process guard says so instead of claiming a record is missing', async () => {
  const dir = await scratch()
  await mkdir(join(dir, id))
  await writeFile(join(dir, id, 'session.jsonl'), '{}')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  try {
    expect(await inspectWriter(target(dir))).toMatchObject({
      settled: false,
      detail: expect.stringContaining('no process guard')
    })
  } finally {
    if (platform) Object.defineProperty(process, 'platform', platform)
  }
})

test('an unreadable lease, a bad worker ID, and impossible values are unverified, not trusted', async () => {
  const dir = await scratch()
  const valid = { v: 1, id, run, state: 'running', guard: { pid: guardPid, start: null }, group: null, at }
  const bad = [
    'not json',
    '[]',
    JSON.stringify({ ...valid, v: 2 }),
    JSON.stringify({ ...valid, state: 'finished' }),
    JSON.stringify({ ...valid, id: '../x' }),
    JSON.stringify({ ...valid, guard: { pid: 0, start: null } }),
    JSON.stringify({ ...valid, guard: null }),
    JSON.stringify({ ...valid, group: { pgid: 1, start: null } }),
    JSON.stringify({ ...valid, group: 'all' }),
    JSON.stringify({ ...valid, at: 5 })
  ]
  for (const text of bad) {
    await writeFile(leasePath(dir, id), text)
    expect(await inspectWriter(target(dir))).toMatchObject({
      settled: false,
      reason: 'unverified',
      detail: /unreadable/
    })
  }
  expect(await inspectWriter(target(dir, { id: '../escape' }))).toMatchObject({ settled: false, reason: 'unverified' })
  expect(kernel.guard).not.toHaveBeenCalled()
})

test('a lease with a missing start time or group start is still a valid lease', async () => {
  const dir = await scratch()
  await writeFile(
    leasePath(dir, id),
    JSON.stringify({ v: 1, id, run, state: 'running', guard: { pid: guardPid }, group: { pgid }, at })
  )
  kernelSays({ guard: 'gone', group: 'alive' })
  expect(await inspectWriter(target(dir))).toMatchObject({ settled: false, reason: 'orphaned' })
  expect(kernel.group).toHaveBeenCalledWith({ pgid, start: null })
  expect(kernel.guard).toHaveBeenCalledWith({ pid: guardPid, start: null })
})

test('a receipt for another run, or one that is malformed, is treated as unreadable', async () => {
  const dir = await scratch()
  writeLease(dir)
  kernelSays({ guard: 'gone', group: 'alive' })
  const path = receiptPath(dir, id, run)
  for (const text of [
    'not json',
    JSON.stringify({ ...exited, outcome: 'vanished' }),
    JSON.stringify({ ...exited, by: 'someone' }),
    JSON.stringify({ ...exited, id: 'worker-2' }),
    JSON.stringify({ ...exited, v: 9 })
  ]) {
    await writeFile(path, text)
    expect(await inspectWriter(target(dir))).toMatchObject({
      settled: false,
      reason: 'unverified',
      detail: /unreadable/
    })
  }
  await writeFile(path, JSON.stringify({ ...exited, exit: { code: 'x', signal: 9 } }))
  expect(await inspectWriter(target(dir))).toStrictEqual({ settled: true, proof: 'receipt', outcome: 'exited' })
})

test('every unsettled reason tells the operator what to do instead of resuming', async () => {
  const dir = await scratch()
  writeLease(dir)
  kernelSays({ guard: 'gone', group: 'alive' })
  await expect(assertWriterSettled(target(dir))).rejects.toThrow(/Stop that process group, or start a fresh worker/)
  await mkdir(join(dir, 'other'))
  await writeFile(join(dir, 'other', 'session.jsonl'), '{}')
  await expect(assertWriterSettled(target(dir, { id: 'other', sessionDir: join(dir, 'other') }))).rejects.toThrow(
    /Start a fresh worker with the prior report/
  )
})

test('settlement releases a stale legacy claim with a receipt and never deletes the claim file', async () => {
  const dir = await scratch()
  writeLease(dir)
  const claim = join(dir, `${id}.guard.lock`)
  await writeFile(claim, run)
  kernelSays({ guard: 'gone', group: 'gone' })
  await assertWriterSettled(target(dir))
  expect(await readFile(claim, 'utf8')).toBe(run)
  expect(await inspectWriter(target(dir))).toStrictEqual({ settled: true, proof: 'receipt', outcome: 'recovered' })
  expect(await acquireClaim(dir, { id, run: 'run-2', kind: 'guard', owner: null })).toMatchObject({ gen: 1 })
})
