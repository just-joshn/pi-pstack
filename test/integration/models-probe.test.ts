import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, onTestFinished, test, vi } from 'vitest'

import { workerExtensions } from '../../src/models.ts'
import { configFile, host, model, type Run, sandbox, swarm } from './host.ts'
import { testPi } from './pi-fixture.ts'

const canonicalFile = join(sandbox, 'pstack', 'models.json')
const EXTENSION_COUNT = 8
const MAX_PROBE_CONCURRENCY = 4
const PROBE_DELAY_MS = 10
const TOTAL_DISCOVERY_DEADLINE_MS = 30_000
const BASELINE_ELAPSED_MS = 20_000
const EXTENSION_ELAPSED_MS = 15_000

const listsModels = (args: readonly string[]) => args.includes('--list-models')
const loadedBy = (args: readonly string[]) => args.filter((_, i) => args[i - 1] === '-e')

function probeReport(...models: string[]): Run {
  return {
    code: 0,
    stderr: '',
    stdout: `${JSON.stringify({ type: 'entry_appended', entry: { type: 'custom', customType: 'pstack-worker-models', data: models } })}\n`
  }
}

test('extension model probing bounds concurrency to four processes at a time', async () => {
  const extensions = Array.from({ length: EXTENSION_COUNT }, (_, i) => `/extensions/ext-${i}.ts`)
  let active = 0
  let maxActive = 0
  const h = host({
    extensionProviders: ['anthropic'],
    loadedExtensions: extensions,
    execute: async (_, args) => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, PROBE_DELAY_MS))
      active--
      if (listsModels(args)) return { code: 0, stderr: '', stdout: 'provider  model  context\ngoogle    gemini 1K' }
      return loadedBy(args).includes('/extensions/ext-7.ts') ? probeReport('anthropic/claude') : probeReport()
    }
  })
  await h.cmd('setup-pstack', 'show')
  expect(maxActive).toBeLessThanOrEqual(MAX_PROBE_CONCURRENCY)
  expect(maxActive).toBeGreaterThan(1)
  expect(h.shown().available).toContain('anthropic/claude')
})

test('readModelProbe ignores non-JSON diagnostic lines and surfaces failed extension probes', async () => {
  const noisy = '/extensions/noisy.ts'
  const brokenExt = '/extensions/broken.ts'
  const h = host({
    extensionProviders: ['anthropic'],
    loadedExtensions: [noisy, brokenExt],
    execute: async (_, args) => {
      if (listsModels(args)) return { code: 0, stderr: '', stdout: 'provider  model  context\ngoogle    gemini 1K' }
      if (loadedBy(args).includes(noisy)) {
        return {
          code: 0,
          stderr: '',
          stdout: `diagnostic line before json\n${probeReport('anthropic/claude').stdout}trailing log\n`
        }
      }
      return { code: 1, stderr: 'boom', stdout: '' }
    }
  })
  await h.cmd('setup-pstack', 'show')
  expect(h.shown().available).toContain('anthropic/claude')
  expect(h.notifications.some((note) => note.includes(brokenExt) && note.includes('exited with code 1'))).toBe(true)
  const payload: unknown = JSON.parse(h.notifications.at(-1) ?? 'null')
  expect(payload).toMatchObject({
    probeWarnings: [expect.stringContaining(`${brokenExt}: probe exited with code 1`)]
  })
})

test('baseline failure fails fast before starting any extension probe', async () => {
  const extensions = Array.from({ length: EXTENSION_COUNT }, (_, i) => `/extensions/ext-${i}.ts`)
  const h = host({
    extensionProviders: ['anthropic'],
    loadedExtensions: extensions,
    execute: async (_bin, args) => {
      if (listsModels(args)) return { code: 1, stderr: 'baseline failed', stdout: '' }
      return probeReport('anthropic/claude')
    }
  })
  await expect(() => h.cmd('setup-pstack', 'show')).rejects.toThrow(/could not list worker models/i)
  expect(h.executions).toHaveLength(1)
  expect(listsModels(h.executions[0]?.[1] ?? [])).toBe(true)
})

test('baseline completes before any extension probe starts', async () => {
  const order: string[] = []
  const h = host({
    extensionProviders: ['anthropic'],
    loadedExtensions: ['/extensions/ext-0.ts', '/extensions/ext-1.ts'],
    execute: async (_bin, args) => {
      if (listsModels(args)) {
        order.push('baseline:start')
        await new Promise((resolve) => setTimeout(resolve, PROBE_DELAY_MS))
        order.push('baseline:end')
        return { code: 0, stderr: '', stdout: 'provider  model  context\ngoogle    gemini 1K' }
      }
      order.push(`probe:${loadedBy(args)[0]}`)
      return probeReport('anthropic/claude')
    }
  })
  await h.cmd('setup-pstack', 'show')
  expect(order.slice(0, 2)).toStrictEqual(['baseline:start', 'baseline:end'])
  expect(order).toHaveLength(MAX_PROBE_CONCURRENCY)
})

test('model discovery enforces one total deadline across baseline and extensions without scheduling past deadline', async () => {
  vi.useFakeTimers()
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const extensions = Array.from({ length: EXTENSION_COUNT }, (_, i) => `/extensions/ext-${i}.ts`)
  const seenOptions: { timeout?: number; signal?: AbortSignal }[] = []
  const h = host({
    extensionProviders: ['anthropic'],
    loadedExtensions: extensions,
    execute: async (_bin, args, options) => {
      if (options) seenOptions.push(options)
      const delayMs = listsModels(args) ? BASELINE_ELAPSED_MS : EXTENSION_ELAPSED_MS
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delayMs)
        options?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            resolve()
          },
          { once: true }
        )
      })
      if (options?.signal?.aborted) return { code: 143, killed: true, stderr: '', stdout: '' }
      return listsModels(args)
        ? { code: 0, stderr: '', stdout: 'provider  model  context\ngoogle    gemini 1K' }
        : probeReport('anthropic/claude')
    }
  })
  const failure = expect(h.cmd('setup-pstack', 'show')).rejects.toThrow(/timed out/i)
  await vi.advanceTimersByTimeAsync(TOTAL_DISCOVERY_DEADLINE_MS)
  await failure
  expect(h.executions).toHaveLength(1 + MAX_PROBE_CONCURRENCY)
  expect(seenOptions[0]?.timeout).toBe(TOTAL_DISCOVERY_DEADLINE_MS)
  expect(
    seenOptions.slice(1).every((opt) => (opt.timeout ?? Infinity) <= TOTAL_DISCOVERY_DEADLINE_MS - BASELINE_ELAPSED_MS)
  ).toBe(true)
  expect(seenOptions.slice(1).every((opt) => opt.signal?.aborted)).toBe(true)
})

test('baseline reaching the total deadline surfaces timeout and schedules no extension probes', async () => {
  vi.useFakeTimers()
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const h = host({
    extensionProviders: ['anthropic'],
    loadedExtensions: ['/extensions/ext-0.ts'],
    execute: async (_bin, _args, options) => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, TOTAL_DISCOVERY_DEADLINE_MS + PROBE_DELAY_MS)
        options?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            resolve()
          },
          { once: true }
        )
      })
      return { code: 143, killed: true, stderr: '', stdout: '' }
    }
  })
  const failure = expect(h.call('pstack_delegate', swarm)).rejects.toThrow(/timed out/i)
  await vi.advanceTimersByTimeAsync(TOTAL_DISCOVERY_DEADLINE_MS)
  await failure
  expect(h.executions).toHaveLength(1)
})

test('caller cancellation propagates through exec signal and stops queued extension probes', async () => {
  const cancel = new AbortController()
  const extensions = Array.from({ length: EXTENSION_COUNT }, (_, i) => `/extensions/ext-${i}.ts`)
  const receivedSignals: AbortSignal[] = []
  let abortedInExec = false
  const h = host({
    extensionProviders: ['anthropic'],
    loadedExtensions: extensions,
    execute: async (_bin, args, options) => {
      if (options?.signal) receivedSignals.push(options.signal)
      if (listsModels(args)) {
        return { code: 0, stderr: '', stdout: 'provider  model  context\ngoogle    gemini 1K' }
      }
      await new Promise<void>((resolve) => {
        options?.signal?.addEventListener(
          'abort',
          () => {
            abortedInExec = true
            resolve()
          },
          { once: true }
        )
        if (loadedBy(args).includes('/extensions/ext-0.ts')) cancel.abort()
      })
      return { code: 143, killed: true, stderr: '', stdout: '' }
    }
  })
  await expect(h.call('pstack_delegate', swarm, cancel.signal)).rejects.toThrow(/Cancelled/)
  expect(abortedInExec).toBe(true)
  expect(receivedSignals.every((sig) => sig instanceof AbortSignal)).toBe(true)
  expect(receivedSignals.slice(1).every((sig) => sig.aborted)).toBe(true)
  expect(h.executions.length).toBeLessThanOrEqual(1 + MAX_PROBE_CONCURRENCY)
})

test('unexpected baseline rejection propagates without starting extension probes', async () => {
  const extensions = Array.from({ length: EXTENSION_COUNT }, (_, i) => `/extensions/ext-${i}.ts`)
  const h = host({
    extensionProviders: ['anthropic'],
    loadedExtensions: extensions,
    execute: async () => {
      throw new Error('baseline exec failed')
    }
  })
  await expect(() => h.call('pstack_delegate', swarm)).rejects.toThrow(/baseline exec failed/)
  expect(h.executions).toHaveLength(1)
  expect(listsModels(h.executions[0]?.[1] ?? [])).toBe(true)
})

test('headless delegation preserves unexpected probe rejections instead of returning a partial model map', async () => {
  const extensions = ['/extensions/good.ts', '/extensions/crash.ts', '/extensions/later.ts']
  const h = host({
    mode: 'print',
    extensionProviders: ['anthropic'],
    loadedExtensions: extensions,
    execute: async (_bin, args) => {
      if (listsModels(args)) return { code: 0, stderr: '', stdout: 'provider  model  context\ngoogle    gemini 1K' }
      if (loadedBy(args).includes('/extensions/crash.ts')) throw new Error('exec transport crashed')
      return probeReport('anthropic/claude')
    }
  })
  h.ctx.model = model('google', 'gemini')
  await expect(h.call('pstack_delegate', swarm)).rejects.toThrow(/exec transport crashed/)
})

test('headless delegation still treats expected extension process failures as unavailable without failing built-ins', async () => {
  const h = host({
    mode: 'print',
    extensionProviders: ['anthropic'],
    loadedExtensions: ['/extensions/broken.ts'],
    execute: async (bin, args) => {
      if (bin === 'git') return { code: 128, stdout: '', stderr: 'not a repo' }
      if (listsModels(args)) return { code: 0, stderr: '', stdout: 'provider  model  context\ngoogle    gemini 1K' }
      if (args.some((arg) => arg.endsWith('model-probe.ts'))) return { code: 1, stderr: 'boom', stdout: '' }
      return { code: 0, stderr: '', stdout: 'built-in ok' }
    }
  })
  h.ctx.model = model('google', 'gemini')
  const response = await h.call('pstack_delegate', swarm)
  expect(response.isError).not.toBe(true)
})

test('pre-aborted signal rejects immediately without running baseline or extension probes', async () => {
  const exec = vi.fn()
  const h = host({
    extensionProviders: ['anthropic'],
    loadedExtensions: ['/extensions/ext-0.ts']
  })
  const pi = testPi({
    getCommands: () => [
      {
        name: 'command',
        source: 'extension',
        sourceInfo: { path: '/extensions/ext-0.ts', source: 'local', scope: 'user', origin: 'top-level' }
      }
    ],
    exec
  })
  await expect(workerExtensions(pi, h.ctx, AbortSignal.abort())).rejects.toThrow(/Cancelled/)
  expect(exec).not.toHaveBeenCalled()
})

test('optional verification skill scan warns and preserves the saved configuration when reading skills fails', async () => {
  onTestFinished(async () => {
    await Promise.all([rm(configFile, { force: true }), rm(canonicalFile, { force: true })])
  })
  const h = host({ confirm: true })
  await mkdir(join(h.ctx.cwd, '.pi'), { recursive: true })
  await writeFile(join(h.ctx.cwd, '.pi', 'skills'), 'not a directory')
  onTestFinished(() => rm(join(h.ctx.cwd, '.pi'), { recursive: true, force: true }))
  await h.cmd('setup-pstack', JSON.stringify({ budget: 'medium' }))
  const saved: unknown = JSON.parse(await readFile(canonicalFile, 'utf8'))
  expect(saved).toMatchObject({ budget: 'medium' })
  expect(h.notifications.some((note) => note.includes(`Saved ${canonicalFile}`))).toBe(true)
  expect(h.notifications.some((note) => note.includes('ENOTDIR'))).toBe(true)
  expect(h.messages).toStrictEqual([])
})
