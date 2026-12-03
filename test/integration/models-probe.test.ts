import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, onTestFinished, test } from 'vitest'

import { configFile, host, type Run, sandbox } from './host.ts'

const canonicalFile = join(sandbox, 'pstack', 'models.json')
const EXTENSION_COUNT = 8
const MAX_PROBE_CONCURRENCY = 4
const PROBE_DELAY_MS = 10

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

test('offerVerification rethrows non-ENOENT errors from reading skills directories', async () => {
  onTestFinished(async () => {
    await Promise.all([rm(configFile, { force: true }), rm(canonicalFile, { force: true })])
  })
  const h = host({ confirm: true })
  await mkdir(join(h.ctx.cwd, '.pi'), { recursive: true })
  await writeFile(join(h.ctx.cwd, '.pi', 'skills'), 'not a directory')
  onTestFinished(() => rm(join(h.ctx.cwd, '.pi'), { recursive: true, force: true }))
  await expect(() => h.cmd('setup-pstack', JSON.stringify({ budget: 'medium' }))).rejects.toThrow(/ENOTDIR/)
})
