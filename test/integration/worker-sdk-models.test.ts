import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { beforeEach, expect, test, vi } from 'vitest'

import type { SdkWorkerOptions } from '../../src/internal/worker-sdk.ts'
import { emptyUsage } from '../../src/lib/usage.ts'
import { acquireClaim, publishReceipt } from '../../src/internal/worker-lease.mjs'
import { delegated, fulfilled, host, noRepository } from './host.ts'
import { deadGuard, identity } from './process-fixtures.ts'

const sdkRuns = vi.hoisted((): SdkWorkerOptions[] => [])
vi.mock('../../src/internal/worker-sdk.ts', () => ({
  runSdkWorker: async (options: SdkWorkerOptions) => {
    sdkRuns.push(options)
    return { status: 'success', report: 'sdk report', diagnostics: '', usage: emptyUsage() }
  }
}))

beforeEach(() => {
  sdkRuns.length = 0
})

const sdkHost = () =>
  host({
    extensionProviders: ['anthropic'],
    loadedExtensions: ['/extensions/provider.ts'],
    execute: async (bin) => {
      if (bin === 'git') return noRepository
      throw new Error('the SDK runtime must not probe or launch Pi subprocesses')
    }
  })
const sdk = { mode: 'single', tasks: ['inspect'], readOnly: true, runtime: 'sdk' }

test('the SDK refuses a model that only a provider extension supplies, before reserving any worker', async () => {
  const h = sdkHost()
  await expect(h.call('pstack_delegate', { ...sdk, model: 'anthropic/claude' })).rejects.toThrow(
    /Unavailable in the current worker scope: anthropic\/claude/
  )
  expect(sdkRuns).toHaveLength(0)
  expect(h.executions.filter(([bin]) => bin !== 'git')).toStrictEqual([])
  expect(h.entries).toStrictEqual([])
})

test('the SDK runs a model that needs no extension and hands its runner the worker writer slot', async () => {
  const h = sdkHost()
  const output = fulfilled(delegated(await h.call('pstack_delegate', { ...sdk, model: 'google/gemini' })).outputs)
  expect(sdkRuns).toHaveLength(1)
  const [run] = sdkRuns
  expect(run?.writer).toStrictEqual({ dir: dirname(output.sessionDir), id: output.id })
  expect(run?.model).toMatchObject({ provider: 'google', id: 'gemini' })
  expect(h.executions.filter(([bin]) => bin !== 'git')).toStrictEqual([])
})

async function interruptedSdkWorker(owner: { pid: number; start: string | null }) {
  const h = sdkHost()
  const output = fulfilled(delegated(await h.call('pstack_delegate', { ...sdk, model: 'google/gemini' })).outputs)
  const dir = dirname(output.sessionDir)
  await writeFile(join(output.sessionDir, 'session.jsonl'), '{}')
  await writeFile(join(dir, `${output.id}.status.json`), JSON.stringify({ state: 'running' }))
  await acquireClaim(dir, { id: output.id, run: 'previous-pi', kind: 'sdk', owner })
  sdkRuns.length = 0
  const resume = () => h.call('pstack_delegate', { mode: 'single', tasks: ['continue'], resume: output.sessionDir })
  return { resume, dir, id: output.id }
}

const settleWindowTimeoutMs = 15_000

test('a second Pi process cannot resume an SDK worker whose first owner is still alive', {
  timeout: settleWindowTimeoutMs
}, async () => {
  const worker = await interruptedSdkWorker(await identity(process.pid))
  await expect(worker.resume()).rejects.toThrow(/cannot be resumed.*Pi process/)
  expect(sdkRuns).toHaveLength(0)
})

test('an SDK worker needs its previous attempt to publish a release before resume', async () => {
  const worker = await interruptedSdkWorker(await deadGuard())
  await expect(worker.resume()).rejects.toThrow(/exited without confirming shutdown/)
  expect(sdkRuns).toHaveLength(0)
  await publishReceipt(worker.dir, {
    v: 1,
    id: worker.id,
    run: 'previous-pi',
    at: new Date().toISOString(),
    by: 'sdk',
    outcome: 'exited',
    exit: null
  })
  await worker.resume()
  expect(sdkRuns).toHaveLength(1)
  expect(sdkRuns[0]?.writer).toStrictEqual({ dir: worker.dir, id: worker.id })
  expect(sdkRuns[0]?.resumeFile).toMatch(/session\.jsonl$/)
})
