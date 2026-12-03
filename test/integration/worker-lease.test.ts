import { spawn } from 'node:child_process'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, onTestFinished, test } from 'vitest'

import {
  faultPath,
  groupExists,
  groupStatus,
  guardStatus,
  guardSupported,
  isToken,
  leasePath,
  processStart,
  publishReceipt,
  readFault,
  readReceipt,
  type Receipt,
  receiptPath,
  signalGroup,
  writeLeaseSync
} from '../../src/internal/worker-lease.mjs'
import { alive, killGroup, posix, scratch, sleeper } from './process-fixtures.ts'

const receipt = (outcome: Receipt['outcome'], by: Receipt['by']): Receipt => ({
  v: 1,
  id: 'worker-1',
  run: 'run-1',
  outcome,
  exit: null,
  by,
  at: '2026-01-01T00:00:00.000Z'
})

const maxTokenLength = 64
const notTokens = [
  '',
  '../x',
  'a/b',
  'a.b',
  '-lead',
  'x'.repeat(maxTokenLength + 1),
  Number.MAX_SAFE_INTEGER,
  undefined
]
const negativeGroup = -5
const fractionalGroup = 1.5
const invalidGroups = [0, 1, negativeGroup, fractionalGroup, Number.NaN]

test('ids that become file names must be flat tokens', () => {
  expect(['worker-1-abc12345', 'a', 'run_1'].every(isToken)).toBe(true)
  expect(notTokens.some(isToken)).toBe(false)
  expect(() => leasePath('/d', '../x')).toThrow('Invalid worker identifier')
  expect(() => receiptPath('/d', 'ok', 'a/b')).toThrow('Invalid worker identifier')
  expect(guardSupported()).toBe(process.platform !== 'win32')
})

test('the first receipt published for a run is the one that stays', async () => {
  const dir = await scratch()
  await publishReceipt(dir, receipt('exited', 'guard'))
  await publishReceipt(dir, receipt('recovered', 'recovery'))
  const kept = JSON.parse(await readFile(receiptPath(dir, 'worker-1', 'run-1'), 'utf8'))
  expect(kept).toMatchObject({ outcome: 'exited', by: 'guard' })
  expect(await readdir(dir)).toStrictEqual(['worker-1.run-1.receipt.json'])
})

test('a missing receipt is undefined, while malformed or mismatched receipts are invalid', async () => {
  const dir = await scratch()
  const path = receiptPath(dir, 'worker-1', 'run-1')
  await expect(readReceipt(dir, 'worker-1', 'run-1')).resolves.toBeUndefined()
  await writeFile(path, '{')
  await expect(readReceipt(dir, 'worker-1', 'run-1')).resolves.toBe('invalid')
  await writeFile(path, JSON.stringify({ ...receipt('exited', 'guard'), run: 'run-2' }))
  await expect(readReceipt(dir, 'worker-1', 'run-1')).resolves.toBe('invalid')
})

test('a receipt is never visible half-written and other runs are unaffected', async () => {
  const dir = await scratch()
  await publishReceipt(dir, { ...receipt('exited', 'guard'), run: 'run-a' })
  await publishReceipt(dir, { ...receipt('cancelled', 'guard'), run: 'run-b' })
  expect((await readdir(dir)).toSorted()).toStrictEqual(['worker-1.run-a.receipt.json', 'worker-1.run-b.receipt.json'])
})

test('a missing SDK fault is optional, but a malformed or mismatched record is not ignored', async () => {
  const dir = await scratch()
  const file = faultPath(dir, 'worker-1', 'run-1')
  await expect(readFault(dir, 'worker-1', 'run-1')).resolves.toBeUndefined()
  await writeFile(file, '{')
  await expect(readFault(dir, 'worker-1', 'run-1')).rejects.toBeInstanceOf(SyntaxError)
  await writeFile(file, JSON.stringify({ v: 1, id: 'worker-1', run: 'run-2', error: 'wrong run', at: 'then' }))
  await expect(readFault(dir, 'worker-1', 'run-1')).rejects.toThrow('Invalid SDK writer fault record')
})

test('a lease replaces the previous one atomically and leaves no temporary file', async () => {
  const dir = await scratch()
  const base = { v: 1 as const, id: 'worker-1', run: 'run-1', guard: { pid: 1234, start: null }, at: 'then' }
  writeLeaseSync(dir, { ...base, state: 'launching', group: null })
  writeLeaseSync(dir, { ...base, state: 'running', group: { pgid: 5678, start: 'ps:x' } })
  expect(JSON.parse(await readFile(leasePath(dir, 'worker-1', base.run), 'utf8'))).toMatchObject({
    state: 'running',
    group: { pgid: 5678 }
  })
  expect(await readdir(dir)).toStrictEqual(['worker-1.run-1.guard.json'])
  expect(() => writeLeaseSync(join(dir, 'missing'), { ...base, state: 'launching', group: null })).toThrow(/ENOENT/)
})

if (posix) {
  test('a start time identifies one process incarnation and a missing process has none', async () => {
    const first = await processStart(process.pid)
    expect(first).toStrictEqual({ status: 'found', token: expect.stringMatching(/^(proc|ps):./) })
    expect(await processStart(process.pid)).toStrictEqual(first)
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
    const exited = Promise.withResolvers<void>()
    child.once('exit', () => exited.resolve())
    await exited.promise
    expect(await processStart(child.pid ?? 0)).toStrictEqual({ status: 'gone' })
  })

  test('a live process group is alive for its recorded identity and gone for a different one', async () => {
    const worker = await sleeper()
    const recorded = await processStart(worker.pgid)
    expect(recorded.status).toBe('found')
    const start = recorded.status === 'found' ? recorded.token : null
    expect(groupExists(worker.pgid)).toBe(true)
    expect(await groupStatus({ pgid: worker.pgid, start })).toBe('alive')
    expect(await groupStatus({ pgid: worker.pgid, start: null })).toBe('alive')
    const kind = String(start).split(':')[0]
    expect(await groupStatus({ pgid: worker.pgid, start: `${kind}:another incarnation` })).toBe('gone')
    expect(await groupStatus({ pgid: worker.pgid, start: 'unknown-kind:1' })).toBe('alive')

    killGroup(worker.pgid)
    await expect.poll(() => groupExists(worker.pgid)).toBe(false)
    expect(await groupStatus({ pgid: worker.pgid, start })).toBe('gone')
  })

  test('a group whose leader has exited is still alive while any member remains', async () => {
    const worker = await sleeper({ leaderExits: true })
    await expect.poll(() => alive(worker.leader)).toBe(false)
    expect(groupExists(worker.pgid)).toBe(true)
    expect(await groupStatus({ pgid: worker.pgid, start: 'ps:recorded while the leader lived' })).toBe('alive')
    killGroup(worker.pgid)
    await expect.poll(() => groupExists(worker.pgid)).toBe(false)
  })

  test('process group IDs that signal the caller or everything are rejected before any signal is sent', () => {
    for (const pgid of invalidGroups) {
      expect(() => groupExists(pgid)).toThrow(RangeError)
      expect(() => signalGroup(pgid, 'SIGTERM')).toThrow(RangeError)
    }
  })

  test('a guard is alive only while its recorded process incarnation exists', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    onTestFinished(() => void child.kill('SIGKILL'))
    const pid = child.pid ?? 0
    const recorded = await processStart(pid)
    const start = recorded.status === 'found' ? recorded.token : null
    expect(await guardStatus({ pid, start })).toBe('alive')
    expect(await guardStatus({ pid, start: `${String(start).split(':')[0]}:other` })).toBe('gone')
    const exited = Promise.withResolvers<void>()
    child.once('exit', () => exited.resolve())
    child.kill('SIGKILL')
    await exited.promise
    expect(await guardStatus({ pid, start })).toBe('gone')
  })
}
