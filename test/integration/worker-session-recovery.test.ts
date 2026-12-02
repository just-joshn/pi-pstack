import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { expect, test, vi } from 'vitest'

import * as workerLease from '../../src/internal/worker-lease.mjs'
import { parseJson } from '../../src/lib/validation.ts'
import {
  acquireClaim,
  type Lease,
  guardSupported,
  publishReceipt,
  receiptPath,
  writeLeaseSync
} from '../../src/internal/worker-lease.mjs'
import { delegated, fulfilled, type Host, host, noRepository, readResult } from './host.ts'
import { deadGuard, identity, killGroup, posix, sleeper, startToken } from './process-fixtures.ts'
import { flag } from './support.ts'

const run = 'run-1'
const at = '2026-01-01T00:00:00.000Z'

async function crashedWorker(options: { mode?: 'tui' | 'print' } = {}) {
  const executions: string[] = []
  const h = host({
    ...options,
    execute: async (bin, args) => {
      if (bin === 'git') return noRepository
      executions.push(flag(args, '--session-id') ?? '')
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{}')
      return { code: 0, stdout: 'report', stderr: '' }
    }
  })
  const first = fulfilled(delegated(await h.call('pstack_delegate', { mode: 'single', tasks: ['work'] })).outputs)
  const dir = dirname(first.sessionDir)
  await writeFile(join(dir, `${first.id}.status.json`), JSON.stringify({ state: 'queued' }))
  executions.length = 0
  const lease = (fields: Pick<Lease, 'guard' | 'group'> & Partial<Lease>) =>
    writeLeaseSync(dir, { v: 1, id: first.id, run, state: 'running', at, ...fields }, true)
  const receipt = (outcome: 'supervisor-lost' | 'exited') =>
    publishReceipt(dir, { v: 1, id: first.id, run, outcome, exit: null, by: 'guard', at })
  const resume = () => h.call('pstack_delegate', { mode: 'single', tasks: ['more'], resume: first.sessionDir })
  const status = async () => parseJson(await readFile(join(dir, `${first.id}.status.json`), 'utf8'), 'status')
  return { h, id: first.id, dir, sessionDir: first.sessionDir, executions, lease, receipt, resume, status }
}

const listed = async (h: Host) => {
  const rows = readResult(await h.call('pstack_workers', { action: 'list' }))
  return Array.isArray(rows) ? rows : []
}

test('a session that starts over a worker its predecessor lost reports the proof that its writer is gone', async () => {
  const w = await crashedWorker()
  w.lease({ state: 'launching', guard: await identity(process.pid), group: null })
  await w.receipt('supervisor-lost')

  await w.h.emit('session_start')

  expect(w.h.notifications).toHaveLength(1)
  expect(w.h.notifications[0]).toContain(
    `${w.id}: interrupted; no writer remains (the previous writer has a release receipt).`
  )
  expect(await w.status()).toMatchObject({ state: 'interrupted' })
  expect(await listed(w.h)).toEqual([
    expect.objectContaining({
      id: w.id,
      state: 'interrupted',
      writer: { settled: true, proof: 'receipt', outcome: 'supervisor-lost' }
    })
  ])

  await w.h.emit('session_start')
  expect(w.h.notifications).toHaveLength(1)

  const resumed = await w.resume()
  expect(resumed.isError).toBe(false)
  expect(w.executions).toStrictEqual([w.id])
})

test('a worker that finished normally and a session with no workers raise no notice', async () => {
  const quiet = host()
  await quiet.emit('session_start')
  expect(quiet.notifications).toStrictEqual([])

  const w = await crashedWorker()
  await writeFile(join(w.dir, `${w.id}.status.json`), JSON.stringify({ state: 'done' }))
  await w.h.emit('session_start')
  expect(w.h.notifications).toStrictEqual([])
  expect((await w.resume()).isError).toBe(false)
})

test('a worker with no guard record is reported unverified and refused, while a fresh worker is not', async () => {
  const w = await crashedWorker()
  await w.h.emit('session_start')
  const missingRecord = guardSupported()
    ? 'No process-guard record exists for this worker.'
    : 'This OS has no process guard, so the exit of this worker was never recorded.'
  expect(w.h.notifications[0]).toContain(`not confirmed gone (unverified). ${missingRecord}`)
  await expect(w.resume()).rejects.toThrow(/Start a fresh worker with the prior report/)
  const fresh = await w.h.call('pstack_delegate', { mode: 'single', tasks: ['fresh'] })
  expect(fresh.isError).toBe(false)
})

test('without a UI the notice is delivered as a message', async () => {
  const w = await crashedWorker({ mode: 'print' })
  w.lease({ guard: await identity(process.pid), group: null })
  await w.receipt('supervisor-lost')
  await w.h.emit('session_start')
  expect(w.h.messages).toEqual([expect.stringContaining('A previous session left 1 worker unfinished')])
})

test('a notice lists a bounded number of workers', async () => {
  const w = await crashedWorker()
  const many = 10
  const shown = 8
  const ids = Array.from({ length: many }, (_unused, i) => `worker-${i + 2}-lost`)
  for (const id of ids) await writeFile(join(w.dir, `${id}.status.json`), JSON.stringify({ state: 'queued' }))
  await w.h.emit('session_start')
  const [notice = ''] = w.h.notifications
  expect(notice).toContain(`A previous session left ${many + 1} workers unfinished`)
  expect(notice).toContain(`${many + 1 - shown} more in pstack_workers`)
})

test('a failure to read earlier workers is reported and does not stop the session from starting', async () => {
  const h = host()
  await mkdir(h.artifacts, { recursive: true })
  await writeFile(join(h.artifacts, 'workers'), 'not a directory')
  await h.emit('session_start')
  expect(h.notifications).toEqual([expect.stringMatching(/^Could not reconcile earlier workers: /)])
})

test('waiting for a live SDK writer refreshes its state when the attempt receipts shutdown', async () => {
  const w = await crashedWorker()
  await acquireClaim(w.dir, { id: w.id, run, kind: 'sdk', owner: { pid: process.pid, start: null } })
  expect(await listed(w.h)).toEqual([
    expect.objectContaining({
      id: w.id,
      state: 'interrupted',
      writer: expect.objectContaining({ settled: false, reason: 'guard-live' })
    })
  ])

  const guardStatus = workerLease.guardStatus
  vi.spyOn(workerLease, 'guardStatus').mockImplementationOnce(async (owner) => {
    const state = await guardStatus(owner)
    await publishReceipt(w.dir, { v: 1, id: w.id, run, outcome: 'exited', exit: null, by: 'sdk', at })
    return state
  })

  expect(readResult(await w.h.call('pstack_workers', { action: 'wait', id: w.id }))).toMatchObject({
    id: w.id,
    writer: { settled: true, proof: 'receipt', outcome: 'exited' }
  })
})

test('waiting for a worker requires an id', async () => {
  await expect(host().call('pstack_workers', { action: 'wait' })).rejects.toThrow('Worker id is required to wait')
})

if (posix) {
  async function orphanedWorker() {
    const crashed = await crashedWorker()
    const worker = await sleeper()
    const group = { pgid: worker.pgid, start: await startToken(worker.pgid) }
    crashed.lease({ guard: await deadGuard(), group })
    return { ...crashed, worker }
  }

  test('a lost worker whose writer is still running is reported, blocks a resume, and unblocks once it is gone', async () => {
    const w = await orphanedWorker()

    await w.h.emit('session_start')

    expect(w.h.notifications).toHaveLength(1)
    expect(w.h.notifications[0]).toMatch(/orphaned.*Process group \d+ is still running.*Resume is blocked/s)
    expect(await w.status()).toMatchObject({ state: 'queued' })
    expect(await listed(w.h)).toEqual([
      expect.objectContaining({ id: w.id, state: 'interrupted', writer: expect.objectContaining({ settled: false }) })
    ])
    await expect(w.resume()).rejects.toThrow(/cannot be resumed: its previous writer is not confirmed gone/)
    expect(w.executions).toStrictEqual([])

    killGroup(w.worker.pgid)
    await expect.poll(async () => (await listed(w.h))[0]).toMatchObject({ writer: { settled: true } })
    expect((await w.resume()).isError).toBe(false)
    expect(w.executions).toStrictEqual([w.id])
    await expect(access(receiptPath(w.dir, w.id, run))).resolves.toBeUndefined()
  })

  test('waiting for a worker whose guard is still cancelling returns when its receipt appears', async () => {
    const w = await crashedWorker()
    const worker = await sleeper()
    const group = { pgid: worker.pgid, start: await startToken(worker.pgid) }
    w.lease({ guard: await identity(process.pid), group })
    const cancel = new AbortController()
    const aborted = w.h.call('pstack_workers', { action: 'wait', id: w.id }, cancel.signal)
    cancel.abort(Error('stop waiting'))
    await expect(aborted).rejects.toThrow('stop waiting')

    const waiting = w.h.call('pstack_workers', { action: 'wait', id: w.id })
    await w.receipt('exited')
    expect(readResult(await waiting)).toMatchObject({ id: w.id, writer: { settled: true, proof: 'receipt' } })
    killGroup(worker.pgid)
  })
}
