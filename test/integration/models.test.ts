import { fixture } from './fixture.ts'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { expect, onTestFinished, test, vi } from 'vitest'

import {
  crossJudge,
  defaultConfig,
  effort,
  family,
  modelFor,
  parseModelConfig,
  selectPanel,
  validateConfig,
  vendor
} from '../../src/lib/models.ts'
import {
  configFile,
  delegated,
  fulfilled,
  type HostOptions,
  host,
  model,
  noRepository,
  type Run,
  swarm
} from './host.ts'
import modelProbe from '../../src/model-probe.ts'
import { testContext, testPi, testRegistry } from './pi-fixture.ts'
import { flag, nth } from './support.ts'

const savedConfig = async () => fixture('RoleConfig', JSON.parse(await readFile(configFile, 'utf8')))
const configDefaults = 3
const configuredRoleCount = 9
const panelSize = 4
const reviewerSeats = 3
function modelTable(...models: string[]): Run {
  const rows = models.map((listed) => {
    const [provider = '', ...id] = listed.split('/')
    return [provider, id.join('/'), '1K'] as const
  })
  const table = [['provider', 'model', 'context'] as const, ...rows]
  const width = (column: 0 | 1) => Math.max(...table.map((row) => row[column].length))
  const stdout = table
    .map(([provider, id, size]) => `${provider.padEnd(width(0))}  ${id.padEnd(width(1))}  ${size}`)
    .join('\n')
  return { code: 0, stderr: '', stdout }
}
function probeReport(...models: string[]): Run {
  return {
    code: 0,
    stderr: '',
    stdout: `${JSON.stringify({ type: 'entry_appended', entry: { type: 'custom', customType: 'pstack-worker-models', data: models } })}\n`
  }
}
const listsModels = (args: readonly string[]) => args.includes('--list-models')
const probesModels = (args: readonly string[]) => args.some((arg) => basename(arg) === 'model-probe.ts')
const loadedBy = (args: readonly string[]) => args.filter((_, i) => args[i - 1] === '-e')
const unlisted: Record<string, HostOptions> = {
  'no loaded extension registers a command': { loadedExtensions: [] },
  'a command-bearing extension does not register the listed provider': {
    execute: async (_, args) => (listsModels(args) ? modelTable('anthropic/claude') : probeReport())
  },
  'the extension lists only a longer model id': {
    execute: async (_, args) =>
      listsModels(args) ? modelTable('google/gemini') : probeReport('anthropic/claude extra')
  },
  "the extension's listing fails": {
    execute: async (_, args) => (listsModels(args) ? modelTable() : { ...probeReport('anthropic/claude'), code: 1 })
  },
  'the probe report is missing': {
    execute: async (_, args) => (listsModels(args) ? modelTable() : { code: 0, stderr: '', stdout: '' })
  },
  'the probe report is malformed': {
    execute: async (_, args) => (listsModels(args) ? modelTable() : { code: 0, stderr: '', stdout: '{' })
  },
  'the probe report has invalid data': {
    execute: async (_, args) =>
      listsModels(args)
        ? modelTable()
        : {
            ...probeReport(),
            stdout: JSON.stringify({
              type: 'entry_appended',
              entry: { type: 'custom', customType: 'pstack-worker-models', data: ['anthropic/claude', 2] }
            })
          }
  },
  'the probe output is truncated': {
    execute: async (_, args) =>
      listsModels(args) ? modelTable() : { ...probeReport('anthropic/claude'), truncated: true }
  },
  'the probe is killed': {
    execute: async (_, args) =>
      listsModels(args) ? modelTable() : { ...probeReport('anthropic/claude'), killed: true }
  },
  'the probe emits duplicate reports': {
    execute: async (_, args) =>
      listsModels(args) ? modelTable() : { ...probeReport(), stdout: probeReport('anthropic/claude').stdout.repeat(2) }
  }
}
const unknownScope: Record<string, Run> = {
  'exits with an error': { code: 1, stdout: '', stderr: 'spawn pi ENOENT' },
  'is stopped before it answers': { code: 0, killed: true, stdout: '', stderr: '' }
}

test('model configuration validates available models and saves only after confirmation', async () => {
  onTestFinished(() => rm(configFile, { force: true }))
  const h = host({ confirm: false })
  const args = JSON.stringify({
    budget: 'small',
    roles: { 'arena cross-judge pool': ['google/gemini'] }
  })
  await h.cmd('setup-pstack', args)
  await expect(() => readFile(configFile)).rejects.toThrow()
  const yes = host({ confirm: true, extensionProviders: ['openai'] })
  await yes.cmd('setup-pstack', args)
  const config = await savedConfig()
  expect(config.budget).toBe('small')
  expect(config.roles['arena cross-judge pool']).toStrictEqual(['google/gemini'])
  await expect(() =>
    yes.cmd('setup-pstack', JSON.stringify({ roles: { 'bug-fix': ['invalid/model'] } }))
  ).rejects.toThrow()
  await expect(() => yes.cmd('setup-pstack', JSON.stringify({ roles: { 'bug-fix': ['openai/gpt'] } }))).rejects.toThrow(
    /Unavailable model for bug-fix/
  )
})

test('interactive setup saves the selected budget and panel without changing the parent model', async () => {
  onTestFinished(() => rm(configFile, { force: true }))
  const h = host({ confirm: true, extensionProviders: ['openai'] })
  let panelSeats = 0
  h.ctx.ui.select = async (label, choices) => {
    if (label === 'Reasoning budget') return choices[1]
    if (choices.includes('Keep current')) {
      return label.startsWith('arena runners:') ? 'Choose model(s)' : 'Keep current'
    }
    expect(!choices.includes('openai/gpt'), 'no loaded extension lists this model').toBeTruthy()
    return ['anthropic/claude', 'google/gemini', 'Done'][panelSeats++]
  }
  await h.cmd('setup-pstack')
  const config = await savedConfig()
  expect(config.budget).toBe('medium')
  expect(config.roles['arena runners']).toStrictEqual(['anthropic/claude', 'google/gemini'])
  expect(h.ctx.model).toMatchObject({ provider: 'anthropic', id: 'claude' })
})

test('model setup rejects malformed JSON shapes before saving', async () => {
  const h = host({ confirm: false })
  await Promise.all(
    [null, [], true, { roles: null }, { roles: [] }].map((value) =>
      expect(() => h.cmd('setup-pstack', JSON.stringify(value))).rejects.toThrow(/Invalid model configuration/)
    )
  )
})

test('setup lists each worker model once, in sorted order', async () => {
  const h = host()
  h.ctx.modelRegistry.getAvailable = () => [
    model('openai', 'gpt'),
    model('anthropic', 'claude'),
    model('openai', 'gpt')
  ]
  await h.cmd('setup-pstack', 'show')
  expect(h.shown().available).toStrictEqual(['anthropic/claude', 'openai/gpt'])
})

test('the probe reports available models only for registered providers', async () => {
  const api = testPi()
  const on = vi.spyOn(api, 'on').mockImplementation(() => vi.fn())
  const append = vi.spyOn(api, 'appendEntry').mockImplementation(() => undefined)
  const registry = testRegistry()
  registry.getRegisteredProviderIds = () => ['anthropic']
  registry.getAvailable = () => [model('anthropic', 'claude'), model('google', 'gemini')]
  modelProbe(api)
  expect(on.mock.calls[0]?.[0]).toBe('session_start')
  const callback = on.mock.calls[0]?.[1]
  if (!callback) throw new Error('Probe did not register a session_start handler')
  await Reflect.apply(callback, undefined, [{ type: 'session_start' }, testContext({ modelRegistry: registry })])
  expect(append).toHaveBeenCalledWith('pstack-worker-models', ['anthropic/claude'])
})

test('an Anthropic override owns the same catalog as the built-in provider', async () => {
  const provider = '/extensions/oauth.ts'
  const unrelated = '/extensions/unrelated.ts'
  const workers: string[][] = []
  const h = host({
    extensionProviders: ['anthropic'],
    loadedExtensions: [provider, unrelated],
    execute: async (bin, args) => {
      if (bin === 'git') return noRepository
      if (listsModels(args)) return modelTable('anthropic/claude', 'google/gemini')
      if (probesModels(args)) {
        const models = loadedBy(args).includes(provider) ? ['anthropic/claude'] : []
        return probeReport(...models)
      }
      workers.push(args)
      return { code: 0, stdout: 'worker report', stderr: '' }
    }
  })
  await h.cmd('setup-pstack', 'show')
  expect(h.shown().available).toContain('anthropic/claude')
  const result = delegated(await h.call('pstack_delegate', swarm))
  expect(fulfilled(result.outputs).model).toBe('anthropic/claude')
  expect(loadedBy(nth(workers, 0))).toStrictEqual([provider])
})

test('ambiguous extension models are unavailable without dropping built-ins or launching workers', async () => {
  const candidates = ['/extensions/first.ts', '/extensions/second.ts']
  const h = host({
    extensionProviders: ['anthropic'],
    loadedExtensions: candidates,
    execute: async (_, args) =>
      listsModels(args) ? modelTable('anthropic/claude', 'google/gemini') : probeReport('anthropic/claude')
  })
  await h.cmd('setup-pstack', 'show')
  expect(h.shown().available).toStrictEqual(['google/gemini', 'openai/gpt'])
  await expect(() => h.call('pstack_delegate', swarm)).rejects.toThrow(
    /Unavailable in the current worker scope: anthropic\/claude/
  )
  expect(h.executions.every(([, args]) => listsModels(args) || probesModels(args))).toBeTruthy()
})

test('a worker loads only the extension that registers its model provider', async () => {
  const provider = '/extensions/provider.ts'
  const others = ['/extensions/before.ts', '/extensions/after.ts']
  const workers: string[][] = []
  const probes: string[][] = []
  const h = host({
    extensionProviders: ['anthropic'],
    loadedExtensions: [...others.slice(0, 1), provider, ...others.slice(1)],
    execute: async (bin, args) => {
      if (bin === 'git') return noRepository
      if (listsModels(args)) return modelTable('openai/gpt')
      if (probesModels(args)) {
        probes.push(args)
        if (loadedBy(args)[0] === provider) return probeReport('anthropic/claude', 'google/gemini')
        return probeReport('anthropic/other')
      }
      workers.push(args)
      return { code: 0, stdout: 'worker report', stderr: '' }
    }
  })
  await h.cmd('setup-pstack', 'show')
  const shown = h.shown()
  expect(shown.available).toStrictEqual(['anthropic/claude', 'google/gemini', 'openai/gpt'])
  expect(shown.warning).toBe(undefined)
  expect(probes.map((args) => loadedBy(args)[0])).toStrictEqual([others[0], provider, others[1]])
  expect(
    probes.every(
      (args) => args.includes('--no-extensions') && args.includes('--no-session') && loadedBy(args).length === 2
    )
  ).toBeTruthy()

  const provided = delegated(await h.call('pstack_delegate', swarm))
  expect(fulfilled(provided.outputs).model).toBe('anthropic/claude')
  expect(loadedBy(nth(workers, 0))).toStrictEqual([provider])
  expect(nth(workers, 0).includes('--no-extensions')).toBeTruthy()
  expect(flag(nth(workers, 0), '--tools')).toBe('read,grep,find,ls')

  h.ctx.model = model('google', 'gemini')
  const builtIn = delegated(await h.call('pstack_delegate', { ...swarm, model: 'inherit-parent' }))
  expect(fulfilled(builtIn.outputs).model).toBe('google/gemini')
  expect(loadedBy(nth(workers, 1))).toStrictEqual([])
})

for (const [reason, options] of Object.entries(unlisted))
  test(`delegation refuses an extension model before spawning when ${reason}`, async () => {
    const h = host({
      extensionProviders: ['anthropic'],
      loadedExtensions: ['/extensions/provider.ts'],
      ...options
    })
    await h.cmd('setup-pstack', 'show')
    const shown = h.shown()
    expect(shown.available).toStrictEqual(['google/gemini', 'openai/gpt'])
    expect(shown.warning ?? '').toMatch(/inherit-parent.*anthropic\/claude/)
    await expect(() => h.call('pstack_delegate', swarm)).rejects.toThrow(
      /Unavailable in the current worker scope: anthropic\/claude/
    )
    expect(h.executions.every(([, args]) => listsModels(args) || probesModels(args))).toBeTruthy()
  })

for (const [failure, listing] of Object.entries(unknownScope))
  test(`nothing is offered or spawned when the listing without extensions ${failure}`, async () => {
    const h = host({
      extensionProviders: ['anthropic'],
      loadedExtensions: ['/extensions/provider.ts'],
      execute: async (_, args) => (listsModels(args) ? listing : probeReport('anthropic/claude', 'google/gemini'))
    })
    h.ctx.model = model('google', 'gemini')
    await expect(() => h.cmd('setup-pstack', 'show')).rejects.toThrow(/could not list worker models/i)
    await expect(() => h.call('pstack_delegate', swarm)).rejects.toThrow(/could not list worker models/i)
    expect(h.executions.every(([, args]) => listsModels(args) || probesModels(args))).toBeTruthy()
  })

test('a model id with spaces and slashes keeps its extension', async () => {
  const wide = model('local ai', 'org/big model')
  const workers: string[][] = []
  const h = host({
    extensionProviders: [wide.provider],
    loadedExtensions: ['/extensions/provider.ts'],
    execute: async (bin, args) => {
      if (bin === 'git') return noRepository
      if (listsModels(args)) return modelTable()
      if (probesModels(args)) return probeReport('local ai/org/big model')
      workers.push(args)
      return { code: 0, stdout: 'worker report', stderr: '' }
    }
  })
  h.ctx.model = wide
  h.ctx.scopedModels = [{ model: wide }]
  const output = delegated(await h.call('pstack_delegate', swarm))
  expect(fulfilled(output.outputs).model).toBe('local ai/org/big model')
  expect(loadedBy(nth(workers, 0))).toStrictEqual(['/extensions/provider.ts'])
})

test('cancelling while worker models are listed reports the cancellation', async () => {
  const cancel = new AbortController()
  const h = host({
    extensionProviders: ['anthropic'],
    loadedExtensions: ['/extensions/provider.ts'],
    execute: async () => {
      cancel.abort()
      return { code: 143, killed: true, stdout: '', stderr: '' }
    }
  })
  await expect(() => h.call('pstack_delegate', swarm, cancel.signal)).rejects.toThrow(/Cancelled/)
})

test('roles, budget, alias and cross-vendor judge validation', () => {
  const cfg = defaultConfig()
  expect(cfg.defaults).toBe(configDefaults)
  expect(cfg.budget).toBe('large')
  expect(Object.keys(cfg.roles).length).toBe(configuredRoleCount)
  validateConfig(cfg, [])
  const a = 'anthropic/claude-sonnet',
    b = 'google/gemini-pro',
    c = 'openai/gpt-5'
  cfg.roles['arena runners'] = [a, b, c]
  cfg.roles['arena cross-judge pool'] = [a, b]
  validateConfig(cfg, [a, b, c])
  expect(modelFor('auto', a)).toBe(a)
  expect(modelFor('inherit-parent', a)).toBe(a)
  expect(crossJudge(cfg, a, new Set([a, b, c]))).toBe(b)
  expect(vendor('openrouter/anthropic/claude-sonnet')).toBe('anthropic')
  expect(vendor('openrouter/openai/gpt-5')).toBe('openai')
  expect(effort('feature, refactoring', 'large')).toBe('xhigh')
  expect(effort('feature, refactoring', 'medium')).toBe('high')
  expect(effort('feature, refactoring', 'small')).toBe('medium')
  expect(selectPanel(cfg, 'arena runners', panelSize)).toStrictEqual([a, b, c, a])
  expect(() => validateConfig(cfg, [a])).toThrow()
  cfg.roles['arena cross-judge pool'] = ['auto']
  expect(() => validateConfig(cfg, [a, b, c])).toThrow()
  expect(() => modelFor('auto', '')).toThrow()
})

test("with no saved configuration, each role takes upstream's default from the models workers can use", () => {
  const exact = defaultConfig(['anthropic/claude-opus-5-5', 'claude/claude-fable-5-2', 'openai/gpt-6'])
  expect(exact.roles['feature, refactoring']).toStrictEqual(['anthropic/claude-opus-5-5'])
  expect(exact.roles['swarm workers']).toStrictEqual(['anthropic/claude-opus-5-5'])
  expect(exact.roles['arena runners']).toStrictEqual([
    'claude/claude-fable-5-2',
    'anthropic/claude-opus-5-5',
    'inherit-parent'
  ])
  expect(exact.roles['arena cross-judge pool']).toStrictEqual(['anthropic/claude-opus-5-5'])

  const sameFamily = defaultConfig(['a/claude-sonnet-5-5', 'a/claude-opus-4-8', 'g/gemini-3-pro'])
  expect(sameFamily.roles['bug-fix']).toStrictEqual(['a/claude-opus-4-8'])
  expect(sameFamily.roles['interrogate reviewers']).toStrictEqual([
    'inherit-parent',
    'a/claude-opus-4-8',
    'g/gemini-3-pro'
  ])
  expect(sameFamily.roles['arena cross-judge pool']).toStrictEqual(['a/claude-opus-4-8', 'g/gemini-3-pro'])

  const none = defaultConfig(['openai/gpt-6'])
  expect(none.roles.hillclimb).toStrictEqual(['inherit-parent'])
  expect(none.roles['arena runners']).toStrictEqual(['inherit-parent', 'inherit-parent', 'inherit-parent'])
  expect(none.roles['arena cross-judge pool']).toStrictEqual([])
})

test("model families follow arena's prefixes", () => {
  expect(family('claude/claude-fable-5-2')).toBe('claude-fable')
  expect(family('anthropic/claude-opus-5-5')).toBe('claude')
  expect(family('google/gemini-4-neon')).toBe('gemini')
  expect(family('openai-codex/gpt-6.1-terra')).toBe('gpt')
})

test('the file shape setup-pstack shows is one pstack_delegate accepts', async () => {
  const skill = await readFile(new URL('../../src/skills/setup-pstack/SKILL.md', import.meta.url), 'utf8')
  const example = /```\n(\{[\s\S]*?\n\})\n```/.exec(skill)?.[1]
  if (example === undefined) throw new Error('the setup skill shows no configuration example')
  const config = parseModelConfig(JSON.parse(example))
  expect(config.budget).toBe('large')
  expect(config.roles['interrogate reviewers'].length).toBe(reviewerSeats)
})

test('setup offers each verification skill the project lacks, then starts the one accepted', async () => {
  onTestFinished(() => rm(configFile, { force: true }))
  const asked: string[] = []
  const h = host({
    confirm: (title) => {
      asked.push(title)
      return !title.startsWith('Want a formal')
    }
  })
  await mkdir(join(h.ctx.cwd, '.pi', 'skills', 'tla-checks'), { recursive: true })
  onTestFinished(() => rm(join(h.ctx.cwd, '.pi'), { recursive: true, force: true }))
  await h.cmd('setup-pstack', JSON.stringify({ budget: 'medium' }))
  expect(asked.slice(1)).toStrictEqual([
    'Want a project-local verification skill, so agents can drive the app the way a user does and prove changes work?'
  ])
  expect(h.messages.at(-1) ?? '').toMatch(/^Execute the Pi-native workflow create-verification-skill/)
})
