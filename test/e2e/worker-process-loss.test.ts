import { spawn } from 'node:child_process'
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { expect, onTestFinished, test, vi } from 'vitest'

import { parseJson } from '../../src/lib/validation.ts'
import { guardSupported } from '../../src/internal/worker-lease.mjs'
import { assertWriterSettled, inspectWriter } from '../../src/internal/worker-recovery.ts'
import {
  alive,
  groupAlive,
  killGroup,
  posix,
  scratch,
  writerPids,
  writerScript
} from '../integration/process-fixtures.ts'

const id = 'worker-1-e2e'
const workerProcess = pathToFileURL(
  fileURLToPath(new URL('../../src/internal/worker-process.ts', import.meta.url))
).href
const guardScript = fileURLToPath(new URL('../../src/internal/worker-guard.mjs', import.meta.url))
const testTimeoutMs = 30_000
const settleGraceMs = 250

/**
 * The supervising Pi process, as a scratch process that runs a worker through the real worker runner. The test kills it
 * with SIGKILL, which no cleanup handler can observe, the way a crash or an OOM kill does.
 */
async function supervise(dir: string, workerScriptSource: string) {
  const file = join(dir, 'supervisor.mjs')
  await writeFile(
    file,
    `import { runWorkerProcess } from ${JSON.stringify(workerProcess)}
await runWorkerProcess({ bin: process.execPath, args: ['-e', ${JSON.stringify(workerScriptSource)}], cwd: ${JSON.stringify(dir)}, lease: { dir: ${JSON.stringify(dir)}, id: ${JSON.stringify(id)} } })
`
  )
  const supervisor = spawn(process.execPath, [file], { stdio: 'ignore' })
  const exited = Promise.withResolvers<void>()
  supervisor.once('exit', () => exited.resolve())
  onTestFinished(() => void supervisor.kill('SIGKILL'))
  const pids = await writerPids(dir)
  // Whatever the code under test does, this test never leaves its own stand-in running.
  onTestFinished(() => killGroup(pids.leader))
  return { supervisor, exited: exited.promise, ...pids }
}

const noWriterRemains = (pids: { leader: number; grandchild: number }) =>
  vi.waitFor(
    () => {
      if (alive(pids.leader) || alive(pids.grandchild)) throw new Error('a worker process is still running')
    },
    { timeout: 15_000, interval: 25 }
  )
const receipt = async (dir: string) => {
  const name = await vi.waitFor(async () => {
    const found = (await readdir(dir)).find((file) => file.endsWith('.receipt.json'))
    if (!found) throw new Error('no receipt was published')
    return found
  })
  return parseJson(await readFile(join(dir, name), 'utf8'), 'receipt')
}
const targetFor = (dir: string) => ({ dir, id, sessionDir: join(dir, id), saved: 'queued' })

test('the process guard is part of the supported hosts only', () => {
  expect(guardSupported()).toBe(posix)
})

if (posix) {
  test('SIGKILL of the supervising process leaves no writer, a terminal receipt, and a verified settled state', {
    timeout: testTimeoutMs
  }, async () => {
    const dir = await scratch()
    const worker = await supervise(dir, writerScript(dir))
    expect(alive(worker.leader) && alive(worker.grandchild)).toBe(true)
    const grown = await vi.waitFor(async () => {
      const { size } = await stat(join(dir, 'ticks.log'))
      expect(size).toBeGreaterThan(0)
      return size
    })

    worker.supervisor.kill('SIGKILL')
    await worker.exited

    await noWriterRemains(worker)
    expect(await receipt(dir)).toMatchObject({ outcome: 'supervisor-lost', by: 'guard', exit: { signal: 'SIGTERM' } })
    // No writer is left to append, so the log stops growing.
    const size = (await stat(join(dir, 'ticks.log'))).size
    await new Promise((resolve) => setTimeout(resolve, settleGraceMs))
    expect((await stat(join(dir, 'ticks.log'))).size).toBe(size)
    expect(size).toBeGreaterThanOrEqual(grown)
    expect(groupAlive(worker.leader)).toBe(false)

    expect(await inspectWriter(targetFor(dir))).toStrictEqual({
      settled: true,
      proof: 'receipt',
      outcome: 'supervisor-lost'
    })
    await expect(assertWriterSettled(targetFor(dir))).resolves.toBeUndefined()
  })

  test('a worker that ignores TERM is still gone after its supervisor is SIGKILLed', {
    timeout: testTimeoutMs
  }, async () => {
    const dir = await scratch()
    const worker = await supervise(dir, writerScript(dir, { ignoreTerm: true }))

    worker.supervisor.kill('SIGKILL')
    await worker.exited

    await noWriterRemains(worker)
    expect(await receipt(dir)).toMatchObject({ outcome: 'supervisor-lost', exit: { signal: 'SIGKILL' } })
    expect(await inspectWriter(targetFor(dir))).toMatchObject({ settled: true, proof: 'receipt' })
  })

  test('a restarted session sees a still-cancelling writer as live, and may resume only after the receipt', {
    timeout: testTimeoutMs
  }, async () => {
    const dir = await scratch()
    const worker = await supervise(dir, writerScript(dir, { ignoreTerm: true }))

    worker.supervisor.kill('SIGKILL')
    // The worker ignores TERM, so the guard is still inside its grace period when a new session looks.
    const early = await inspectWriter(targetFor(dir))
    expect(early).toMatchObject({ settled: false, reason: 'guard-live' })
    await expect(assertWriterSettled(targetFor(dir), { waitMs: 0 })).rejects.toThrow(/cannot be resumed/)

    await expect(assertWriterSettled(targetFor(dir))).resolves.toBeUndefined()
    expect(alive(worker.leader) || alive(worker.grandchild)).toBe(false)
  })

  test('a guard that is told to stop cancels its own worker group and exits with a receipt', async () => {
    const dir = await scratch()
    const guard = spawn(
      process.execPath,
      [guardScript, '--dir', dir, '--id', id, '--run', 'run-e2e', '--', process.execPath, '-e', writerScript(dir)],
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }
    )
    onTestFinished(() => void guard.kill('SIGKILL'))
    const pids = await writerPids(dir)
    onTestFinished(() => killGroup(pids.leader))
    const exited = Promise.withResolvers<number | null>()
    guard.once('exit', (code) => exited.resolve(code))

    guard.kill('SIGTERM')

    expect(await exited.promise).toBe(0)
    await noWriterRemains(pids)
    expect(await receipt(dir)).toMatchObject({ outcome: 'cancelled', run: 'run-e2e', exit: { signal: 'SIGTERM' } })
  })
}
