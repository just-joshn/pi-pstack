import type * as LeaseModule from '../../src/internal/worker-lease.mjs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'

import {
  assertWriterSettled,
  inspectWriter,
  settleWriter,
  type WriterTarget
} from '../../src/internal/worker-recovery.ts'
import {
  acquireClaim,
  type Claim,
  type Lease,
  latestClaim,
  publishReceipt,
  type Receipt,
  receiptPath,
  writeLeaseSync
} from '../../src/internal/worker-lease.mjs'
import { loadWriterTarget } from '../../src/internal/worker-store.ts'
import { scratch } from './process-fixtures.ts'

const kernel = vi.hoisted(() => ({ guard: vi.fn(), group: vi.fn() }))
vi.mock('../../src/internal/worker-lease.mjs', async (importOriginal) => ({
  ...(await importOriginal<typeof LeaseModule>()),
  guardStatus: kernel.guard,
  groupStatus: kernel.group
}))

const id = 'worker-1'
const at = '2026-01-01T00:00:00.000Z'
const owner = { pid: 4201, start: 'ps:owner' }
const group = { pgid: 4202, start: 'ps:group' }
const contenders = 8
const rounds = 12

const kernelSays = (answers: { guard: 'alive' | 'gone'; group?: 'alive' | 'gone' }) => {
  kernel.guard.mockResolvedValue(answers.guard)
  kernel.group.mockResolvedValue(answers.group ?? 'gone')
}
const target = (dir: string, extra: Partial<WriterTarget> = {}): WriterTarget => ({
  dir,
  id,
  sessionDir: join(dir, id),
  saved: 'running',
  ...extra
})
const claim = (dir: string, run: string, kind: Claim['kind'] = 'guard') => acquireClaim(dir, { id, run, kind, owner })
const receipt = (dir: string, run: string) =>
  publishReceipt(dir, { v: 1, id, run, outcome: 'exited', exit: null, by: 'guard', at } satisfies Receipt)
const lease = (dir: string, run: string, fields: Partial<Lease> = {}) =>
  writeLeaseSync(dir, { v: 1, id, run, state: 'running', at, guard: owner, group, ...fields })

test('claims advance by atomic creation: the newest run owns the worker until its receipt', async () => {
  const dir = await scratch()
  expect(await latestClaim(dir, id)).toBeUndefined()
  expect(await claim(dir, 'run-1')).toMatchObject({ gen: 1, run: 'run-1', kind: 'guard', owner })
  await expect(claim(dir, 'run-2')).rejects.toMatchObject({ code: 'EEXIST' })
  await receipt(dir, 'run-1')
  expect(await claim(dir, 'run-2')).toMatchObject({ gen: 2 })
  await expect(claim(dir, 'run-3')).rejects.toMatchObject({ code: 'EEXIST' })
  expect(await latestClaim(dir, id)).toMatchObject({ gen: 2, run: 'run-2' })
})

test('of many contenders for a released worker exactly one wins each generation', async () => {
  for (let round = 0; round < rounds; round += 1) {
    const dir = await scratch()
    const results = await Promise.allSettled(
      Array.from({ length: contenders }, (_, index) => claim(dir, `run-${index}`))
    )
    const winners = results.filter((result) => result.status === 'fulfilled')
    expect(winners).toHaveLength(1)
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(contenders - 1)
    expect(await latestClaim(dir, id)).toMatchObject({ gen: 1, run: winners[0]?.value.run })
  }
})

test('a run whose receipt already exists cannot claim again', async () => {
  const dir = await scratch()
  await receipt(dir, 'run-1')
  await expect(claim(dir, 'run-1')).rejects.toMatchObject({ code: 'EEXIST' })
})

test('a verifier that read an earlier run never settles or releases the newer run', async () => {
  const dir = await scratch()
  lease(dir, 'run-1')
  await claim(dir, 'run-1')
  await receipt(dir, 'run-1')
  await claim(dir, 'run-2')
  kernelSays({ guard: 'alive' })

  expect(await inspectWriter(target(dir))).toMatchObject({ settled: false, reason: 'guard-live' })
  await expect(assertWriterSettled(target(dir), { waitMs: 0 })).rejects.toThrow(/cannot be resumed/)
  expect(await latestClaim(dir, id)).toMatchObject({ gen: 2, run: 'run-2' })
  await expect(claim(dir, 'run-3')).rejects.toMatchObject({ code: 'EEXIST' })
})

test('a late lease update by the previous guard cannot hide the new guard process group', async () => {
  const dir = await scratch()
  await claim(dir, 'run-1')
  await receipt(dir, 'run-1')
  await claim(dir, 'run-2')
  lease(dir, 'run-2')
  lease(dir, 'run-1', { group: { pgid: owner.pid, start: 'ps:other' } })
  kernelSays({ guard: 'gone', group: 'alive' })
  expect(await inspectWriter(target(dir))).toMatchObject({
    settled: false,
    reason: 'orphaned',
    detail: expect.stringContaining(`Process group ${group.pgid}`)
  })
})

test('a corrupt receipt cannot authorize another writer and reports unreadable', async () => {
  const dir = await scratch()
  await claim(dir, 'run-1')
  await writeFile(receiptPath(dir, id, 'run-1'), JSON.stringify({ v: 1, id, run: 'run-1', outcome: 'unknown' }))
  await expect(claim(dir, 'run-2')).rejects.toMatchObject({
    code: 'EEXIST',
    message: expect.stringMatching(/unreadable/)
  })
  expect(await inspectWriter(target(dir))).toMatchObject({
    settled: false,
    reason: 'unverified',
    detail: /unreadable/
  })
})

test('a guard that died after claiming but before recording a group is never presumed gone', async () => {
  const dir = await scratch()
  await claim(dir, 'run-1')
  kernelSays({ guard: 'gone' })
  expect(await inspectWriter(target(dir))).toMatchObject({ settled: false, reason: 'unverified' })
  await expect(assertWriterSettled(target(dir))).rejects.toThrow(/cannot be resumed/)
  await expect(claim(dir, 'run-2')).rejects.toMatchObject({ code: 'EEXIST' })
})

test('SDK recovery needs a release receipt even when its Pi process is gone', async () => {
  const dir = await scratch()
  await claim(dir, 'run-1', 'sdk')

  kernelSays({ guard: 'alive' })
  expect(await inspectWriter(target(dir))).toMatchObject({ settled: false, reason: 'guard-live' })
  await expect(assertWriterSettled(target(dir), { waitMs: 0 })).rejects.toThrow(/Pi process/)
  await expect(claim(dir, 'run-2', 'sdk')).rejects.toMatchObject({ code: 'EEXIST' })

  kernelSays({ guard: 'gone' })
  expect(await settleWriter(target(dir))).toMatchObject({ settled: false, reason: 'unverified' })
  await expect(claim(dir, 'run-2', 'sdk')).rejects.toMatchObject({ code: 'EEXIST' })

  await publishReceipt(dir, { v: 1, id, run: 'run-1', outcome: 'exited', exit: null, by: 'sdk', at })
  expect(await inspectWriter(target(dir))).toStrictEqual({ settled: true, proof: 'receipt', outcome: 'exited' })
  expect(await claim(dir, 'run-2', 'sdk')).toMatchObject({ gen: 2 })
})

test('an SDK worker with no durable claim is not presumed gone from its runtime name', async () => {
  const dir = await scratch()
  const sessionDir = join(dir, id)
  await mkdir(sessionDir)
  await writeFile(join(sessionDir, 'session.jsonl'), '{}')
  await writeFile(join(sessionDir, 'worker.json'), JSON.stringify({ runtime: 'sdk' }))
  await writeFile(join(dir, `${id}.status.json`), JSON.stringify({ state: 'running' }))

  const loaded = await loadWriterTarget(id, sessionDir)
  expect(await inspectWriter(loaded)).toMatchObject({ settled: false, reason: 'unverified' })
  await expect(assertWriterSettled(loaded)).rejects.toThrow(/cannot be resumed/)
})

test('a claim file from before generations is kept, read conservatively, and released by its receipt', async () => {
  const dir = await scratch()
  const legacy = join(dir, `${id}.guard.lock`)
  await writeFile(legacy, 'run-1')
  kernelSays({ guard: 'gone' })
  expect(await latestClaim(dir, id)).toMatchObject({ gen: 0, run: 'run-1', owner: null })
  expect(await inspectWriter(target(dir))).toMatchObject({ settled: false, reason: 'unverified' })
  await expect(claim(dir, 'run-2')).rejects.toMatchObject({ code: 'EEXIST' })

  await receipt(dir, 'run-1')
  expect(await claim(dir, 'run-2')).toMatchObject({ gen: 1 })
  expect(await latestClaim(dir, id)).toMatchObject({ gen: 1, run: 'run-2' })
})

test('an unreadable claim blocks resume and acquisition rather than being replaced', async () => {
  const dir = await scratch()
  await writeFile(join(dir, `${id}.claim.1.json`), '{ not json')
  expect(await latestClaim(dir, id)).toBe('invalid')
  expect(await inspectWriter(target(dir))).toMatchObject({ settled: false, reason: 'unverified' })
  await expect(claim(dir, 'run-2')).rejects.toMatchObject({ code: 'EEXIST' })
})
