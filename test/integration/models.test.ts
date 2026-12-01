import { fixture } from './fixture.ts'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { expect, onTestFinished, test, vi } from 'vitest'
import { Type } from 'typebox'

import { checkedPayload } from './checked-payload.ts'

import {
  crossJudge,
  defaultConfig,
  effort,
  family,
  modelFor,
  parseModelConfig,
  resolveDefault,
  type Role,
  roles,
  selectPanel,
  upstreamReferences,
  validateConfig,
  vendor
} from '../../src/lib/models.ts'
import { migrateConfig } from '../../src/lib/models-migration.ts'
import {
  configFile,
  delegated,
  fulfilled,
  type HostOptions,
  host,
  model,
  noRepository,
  type Run,
  sandbox,
  swarm
} from './host.ts'
import modelProbe from '../../src/internal/model-probe.ts'
import { testContext, testPi, testRegistry } from './pi-fixture.ts'
import { flag, nth } from './support.ts'

const canonicalFile = join(sandbox, 'pstack', 'models.json')
const savedConfig = async () => fixture('RoleConfig', JSON.parse(await readFile(canonicalFile, 'utf8')))
const cleanConfigs = () =>
  onTestFinished(async () => {
    await Promise.all([rm(configFile, { force: true }), rm(canonicalFile, { force: true })])
  })
async function store(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value))
}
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
  cleanConfigs()
  const h = host({ confirm: false })
  const args = JSON.stringify({
    budget: 'small',
    roles: { 'arena cross-judge pool': ['google/gemini'] }
  })
  await h.cmd('setup-pstack', args)
  await expect(() => readFile(canonicalFile)).rejects.toThrow()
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
  cleanConfigs()
  const h = host({ confirm: true, extensionProviders: ['openai'] })
  const picks = ['anthropic/claude', 'google/gemini', 'Done']
  const budgetOptions: string[] = []
  h.ctx.ui.select = async (label, choices) => {
    if (label === 'Reasoning budget') {
      budgetOptions.push(...choices)
      return choices[1]
    }
    if (choices.includes('Keep current')) {
      return label.startsWith('swarm workers:') ? 'Choose model(s)' : 'Keep current'
    }
    expect(!choices.includes('openai/gpt'), 'no loaded extension lists this model').toBeTruthy()
    if (label.startsWith('swarm workers')) return 'anthropic/claude'
    return label.startsWith('arena runners') ? picks.shift() : 'inherit-parent'
  }
  await h.cmd('setup-pstack')
  const config = await savedConfig()
  expect(budgetOptions).toStrictEqual([
    'large — xhigh reasoning',
    'medium — high reasoning',
    'small — medium reasoning'
  ])
  expect(config.budget).toBe('medium')
  expect(config.roles['swarm workers']).toStrictEqual(['anthropic/claude'])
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

test('every model probe resolves an absolute Node CLI to the current Node.js instead of spawning it', async () => {
  // A pinned Pi is an absolute .js file, which Windows cannot spawn as a command (EFTYPE).
  const cli = join(sandbox, 'pi-cli.js')
  vi.stubEnv('PSTACK_PI_BIN', cli)
  const h = host({
    extensionProviders: ['anthropic'],
    loadedExtensions: ['/extensions/provider.ts'],
    execute: async (_, args) => (listsModels(args) ? modelTable('anthropic/claude') : probeReport('anthropic/claude'))
  })
  await h.cmd('setup-pstack', 'show')
  expect(h.shown().available).toStrictEqual(['anthropic/claude', 'google/gemini', 'openai/gpt'])
  const probes = h.executions.filter(([, args]) => listsModels(args) || probesModels(args))
  expect(probes, 'the baseline listing and the extension probe').toHaveLength(2)
  for (const [bin, args] of probes) {
    expect(bin, 'never the raw .js file').toBe(process.execPath)
    expect(args.slice(0, 2)).toStrictEqual(['--', cli])
  }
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
  const unknown = 'relay/opaque-model-id'
  expect(vendor(unknown)).toBeUndefined()
  expect(crossJudge(cfg, unknown, new Set([a, b, c, unknown]))).toBeUndefined()
  const withUnknown = { ...cfg, roles: { ...cfg.roles, 'arena cross-judge pool': [unknown, b] } }
  expect(crossJudge(withUnknown, a, new Set([unknown, b]))).toBe(b)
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
  const skill = await readFile(new URL('../../skills/setup-pstack/SKILL.md', import.meta.url), 'utf8')
  const example = /```\n(\{[\s\S]*?\n\})\n```/.exec(skill)?.[1]
  if (example === undefined) throw new Error('the setup skill shows no configuration example')
  const config = parseModelConfig(JSON.parse(example))
  expect(config.budget).toBe('large')
  expect(config.roles['interrogate reviewers'].length).toBe(reviewerSeats)
})

test('setup offers each verification skill the project lacks, then starts the one accepted', async () => {
  cleanConfigs()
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
  expect(h.messages.at(-1)).toBe('/skill:create-verification-skill')
})

const allInherit = () =>
  Object.fromEntries(roles.map((r) => [r, r === 'arena cross-judge pool' ? [] : ['inherit-parent']]))
const chosenRoles = (overrides: Record<string, unknown> = {}) => ({
  ...Object.fromEntries(
    roles.map((r) => [r, r === 'arena cross-judge pool' ? ['google/gemini'] : ['anthropic/claude']])
  ),
  ...overrides
})
const withModels = (h: ReturnType<typeof host>, ...ids: [provider: string, id: string][]) => {
  h.ctx.modelRegistry.getAvailable = () => ids.map(([provider, id]) => model(provider, id))
}
const upstreamModels: [string, string][] = [
  ['anthropic', 'claude-opus-5-5'],
  ['anthropic', 'claude-fable-5-2'],
  ['google', 'gemini-4-neon']
]
const Shown = Type.Object({
  source: Type.String(),
  path: Type.String(),
  notes: Type.Array(Type.String()),
  unresolved: Type.Array(Type.String()),
  config: Type.Object({ budget: Type.String(), roles: Type.Record(Type.String(), Type.Array(Type.String())) })
})
const shownJson = (h: ReturnType<typeof host>) => checkedPayload(Shown, JSON.parse(h.notifications.at(-1) ?? 'null'))
const keepAll =
  (budget = 0) =>
  async (label: string, choices: string[]) =>
    label === 'Reasoning budget' ? choices[budget] : 'Keep current'

test('upstream role defaults stay exactly as the translation contract lists them', () => {
  const opusXhigh = ['claude-opus-5-5-xhigh-fast', 'xhigh']
  const opusHigh = ['claude-opus-5-5-high-fast', 'high']
  const fable = ['claude-fable-5-2-high', 'high']
  const neon = ['gemini-4-neon-xhigh', 'xhigh']
  const expected: Record<Role, string[][]> = {
    'feature, refactoring': [opusXhigh],
    'bug-fix': [opusXhigh],
    'perf-issue': [opusXhigh],
    hillclimb: [opusXhigh],
    'judgment and prose': [opusXhigh],
    'arena runners': [fable, opusHigh, neon],
    'arena cross-judge pool': [opusHigh, neon],
    'swarm workers': [opusHigh],
    'interrogate reviewers': [fable, opusHigh, neon]
  }
  for (const role of roles) {
    const seats = upstreamReferences[role]
    expect(seats.map(({ slug, thinking }) => [slug, thinking])).toStrictEqual(expected[role])
    for (const { slug, thinking } of seats) expect(effort(role, 'large', slug)).toBe(thinking)
  }
})

test('a same-family alternative must be at or below the target and never above it', () => {
  expect(resolveDefault('claude-opus-5-5', ['a/claude-opus-6-0'])).toBe(undefined)
  expect(resolveDefault('claude-opus-5-5', ['a/claude-opus-6-0', 'a/claude-opus-4-8', 'a/claude-sonnet-5-5'])).toBe(
    'a/claude-opus-4-8'
  )
  expect(resolveDefault('claude-opus-5-5', ['a/claude-opus-5-5-20260101'])).toBe('a/claude-opus-5-5-20260101')
  expect(resolveDefault('claude-opus-5-5', ['a/claude-opus-4-8', 'b/claude-opus-5-5'])).toBe('b/claude-opus-5-5')
  expect(resolveDefault('gemini-4-neon', ['g/gemini-5-ultra', 'g/gemini-3-pro'])).toBe('g/gemini-3-pro')
  expect(resolveDefault('claude-fable-5-2', ['a/claude-opus-4-8'])).toBe(undefined)
})

test('setup saves to the canonical pstack file and leaves the legacy file in place', async () => {
  cleanConfigs()
  const legacy = JSON.stringify({ defaults: 3, budget: 'small', roles: chosenRoles() })
  await store(configFile, legacy)
  const h = host({ confirm: true })
  await h.cmd('setup-pstack', JSON.stringify({ budget: 'medium' }))
  const saved = await savedConfig()
  expect(saved.budget).toBe('medium')
  expect(saved.roles['bug-fix']).toStrictEqual(['anthropic/claude'])
  expect(await readFile(configFile, 'utf8')).toBe(legacy)
  expect(h.notifications).toContain(`Saved ${canonicalFile}. Parent model unchanged.`)
})

test('the legacy file is read while the canonical file is absent, and the canonical file wins once it exists', async () => {
  cleanConfigs()
  await store(configFile, { defaults: 3, budget: 'small', roles: chosenRoles({ 'bug-fix': ['google/gemini'] }) })
  const h = host()
  await h.cmd('setup-pstack', 'show')
  const legacy = shownJson(h)
  expect(legacy.source).toBe('legacy')
  expect(legacy.path).toBe(canonicalFile)
  expect(legacy.config.budget).toBe('small')
  expect(legacy.config.roles['bug-fix']).toStrictEqual(['google/gemini'])
  expect(legacy.notes.join('\n')).toContain(configFile)

  await store(canonicalFile, { defaults: 3, budget: 'medium', roles: chosenRoles() })
  await h.cmd('setup-pstack', 'show')
  const canonical = shownJson(h)
  expect(canonical.source).toBe('canonical')
  expect(canonical.config.budget).toBe('medium')
  expect(canonical.config.roles['bug-fix']).toStrictEqual(['anthropic/claude'])
})

const broken: Record<string, [content: unknown, message: RegExp]> = {
  'is not JSON': ['{', /Invalid JSON/],
  'names a role pstack does not know': [
    { defaults: 3, budget: 'large', roles: chosenRoles({ 'mystery role': ['anthropic/claude'] }) },
    /Unknown role mystery role/
  ],
  'has a budget outside the ladder': [
    { defaults: 3, budget: 'unlimited', roles: chosenRoles() },
    /Invalid model configuration/
  ],
  'leaves a role empty': [{ defaults: 3, budget: 'large', roles: chosenRoles({ hillclimb: [] }) }, /Invalid selection/],
  'puts an alias in the judge pool': [
    { defaults: 3, budget: 'large', roles: chosenRoles({ 'arena cross-judge pool': ['auto'] }) },
    /Judge pool requires explicit models/
  ],
  'holds a non-string entry in an old file': [
    { budget: 'large', roles: chosenRoles({ hillclimb: [null] }) },
    /Invalid selection for hillclimb/
  ],
  'is not an object': [[], /Invalid model configuration/]
}
for (const [problem, [content, message]] of Object.entries(broken))
  test(`an invalid canonical file that ${problem} stops setup and delegation before any save or worker`, async () => {
    cleanConfigs()
    await store(canonicalFile, content)
    await store(configFile, { defaults: 3, budget: 'large', roles: chosenRoles() })
    const before = await readFile(canonicalFile, 'utf8')
    const h = host({ confirm: true })
    await expect(() => h.cmd('setup-pstack', 'show')).rejects.toThrow(message)
    await expect(() => h.cmd('setup-pstack', 'show')).rejects.toThrow(canonicalFile)
    await expect(() => h.cmd('setup-pstack', JSON.stringify({ budget: 'small' }))).rejects.toThrow(message)
    await expect(() => h.call('pstack_delegate', swarm)).rejects.toThrow(canonicalFile)
    expect(await readFile(canonicalFile, 'utf8')).toBe(before)
    expect(h.executions).toStrictEqual([])
  })

test('a legacy file that is not a recognized shape also fails closed instead of falling back to defaults', async () => {
  cleanConfigs()
  await store(configFile, { defaults: 2, budget: 'large', roles: chosenRoles({ 'bug-fix': { model: 'x' } }) })
  const h = host({ confirm: true })
  await expect(() => h.cmd('setup-pstack', 'show')).rejects.toThrow(/Invalid selection for bug-fix/)
  await expect(() => h.call('pstack_delegate', swarm)).rejects.toThrow(configFile)
})

test('an old all-inherit-parent file migrates its defaults interactively and keeps the legacy file', async () => {
  cleanConfigs()
  const legacy = JSON.stringify({ defaults: 3, budget: 'large', roles: allInherit() })
  await store(configFile, legacy)
  const confirmations: string[] = []
  const h = host({
    confirm: (title, message) => {
      confirmations.push(title, message)
      return true
    }
  })
  withModels(h, ...upstreamModels)
  h.ctx.ui.select = keepAll(1)
  await h.cmd('setup-pstack')
  const saved = await savedConfig()
  expect(saved.budget).toBe('medium')
  expect(saved.roles['feature, refactoring']).toStrictEqual(['anthropic/claude-opus-5-5'])
  expect(saved.roles['arena runners']).toStrictEqual([
    'anthropic/claude-fable-5-2',
    'anthropic/claude-opus-5-5',
    'google/gemini-4-neon'
  ])
  expect(saved.roles['arena cross-judge pool']).toStrictEqual(['anthropic/claude-opus-5-5', 'google/gemini-4-neon'])
  expect(await readFile(configFile, 'utf8')).toBe(legacy)
  expect(h.notifications.join('\n')).toMatch(/swarm workers: an earlier version wrote this as an old default/)
  const shown = confirmations.join('\n')
  expect(shown).toContain('feature, refactoring: anthropic/claude-opus-5-5 (high)')
  expect(shown).toContain('swarm workers: anthropic/claude-opus-5-5 (medium)')
  expect(shown).toContain('google/gemini-4-neon (high)')
})

test('migrating an older file replaces only recognized old defaults and keeps every valid custom choice', async () => {
  cleanConfigs()
  await store(configFile, {
    budget: 'unlimited',
    roles: {
      ...chosenRoles({
        'bug-fix': 'google/gemini',
        'swarm workers': ['openai/gpt', 'google/gemini'],
        'arena cross-judge pool': ['auto', 'google/gemini'],
        'arena runners': ['anthropic/claude', 'auto'],
        hillclimb: ['inherit-parent']
      }),
      'hardest tasks': ['anthropic/claude']
    }
  })
  const h = host({ confirm: true })
  h.ctx.ui.select = keepAll()
  await h.cmd('setup-pstack')
  const saved = await savedConfig()
  expect(saved.defaults).toBe(configDefaults)
  expect(saved.budget).toBe('large')
  expect(Object.keys(saved.roles).toSorted()).toStrictEqual([...roles].toSorted())
  expect(saved.roles['bug-fix']).toStrictEqual(['google/gemini'])
  expect(saved.roles['swarm workers']).toStrictEqual(['openai/gpt'])
  expect(saved.roles['arena cross-judge pool']).toStrictEqual(['google/gemini'])
  expect(saved.roles['arena runners']).toStrictEqual(['anthropic/claude', 'auto'])
  expect(saved.roles.hillclimb).toStrictEqual(['inherit-parent'])
  const notes = h.notifications.join('\n')
  expect(notes).toMatch(/budget: unlimited.*becomes large/)
  expect(notes).toMatch(/hardest tasks: retired role dropped/)
})

test('a canonical file with a custom choice is kept as it is, with no migration notes', () => {
  const stored = { defaults: 3, budget: 'medium', roles: chosenRoles({ hillclimb: ['inherit-parent'] }) }
  const loaded = migrateConfig(stored, ['anthropic/claude', 'google/gemini'])
  expect(loaded.notes).toStrictEqual([])
  expect(loaded.unresolved).toStrictEqual([])
  expect(loaded.config).toStrictEqual(stored)
})

test("migration applies upstream's old Gemini, judge-pool and Grok default rules", () => {
  const available = ['a/claude-opus-5-5', 'a/claude-fable-5-2', 'g/gemini-4-neon', 'x/grok-4']
  const fillers = chosenRoles()
  const gemini = migrateConfig(
    {
      defaults: 3,
      budget: 'large',
      roles: {
        ...fillers,
        'arena runners': ['a/claude-opus-5-5', 'g/gemini-4-pro'],
        'interrogate reviewers': ['g/gemini-4-neon-high', 'g/gemini-4-neon'],
        'swarm workers': ['g/gemini-4-pro']
      }
    },
    available
  )
  expect(gemini.config.roles['arena runners']).toStrictEqual(['a/claude-opus-5-5', 'g/gemini-4-neon'])
  expect(gemini.config.roles['interrogate reviewers']).toStrictEqual(['g/gemini-4-neon', 'g/gemini-4-neon'])
  expect(gemini.config.roles['swarm workers']).toStrictEqual(['g/gemini-4-pro'])

  const pool = migrateConfig(
    {
      defaults: 2,
      budget: 'large',
      roles: { ...fillers, 'arena cross-judge pool': ['g/gemini-4-neon', 'a/claude-fable-5-2', 'a/claude-opus-5-5'] }
    },
    available
  )
  expect(pool.config.roles['arena cross-judge pool']).toStrictEqual(['a/claude-opus-5-5', 'g/gemini-4-neon'])

  const grok = migrateConfig(
    {
      budget: 'large',
      roles: {
        ...fillers,
        'bug-fix': ['x/grok-4'],
        'arena runners': ['a/claude-opus-5-5', 'x/grok-4'],
        'interrogate reviewers': ['g/gemini-4-neon', 'x/grok-4', 'a/claude-fable-5-2']
      }
    },
    available
  )
  expect(grok.config.roles['bug-fix']).toStrictEqual(['a/claude-opus-5-5'])
  expect(grok.config.roles['arena runners']).toStrictEqual([
    'a/claude-fable-5-2',
    'a/claude-opus-5-5',
    'g/gemini-4-neon'
  ])
  expect(grok.config.roles['interrogate reviewers']).toStrictEqual([
    'g/gemini-4-neon',
    'a/claude-opus-5-5',
    'a/claude-fable-5-2'
  ])
  const kept = migrateConfig(
    { defaults: 2, budget: 'large', roles: chosenRoles({ 'bug-fix': ['x/grok-4'] }) },
    available
  )
  expect(kept.config.roles['bug-fix']).toStrictEqual(['x/grok-4'])
})

test('roles without a confirmed model must be selected, and explicit inherit-parent is accepted', async () => {
  cleanConfigs()
  const h = host({ confirm: true })
  const prompts: string[] = []
  const runnerAnswers = ['Done', 'inherit-parent', 'anthropic/claude', 'Done']
  const reviewerAnswers = ['google/gemini', 'Done']
  const answers: Record<string, string[]> = {
    'arena runners': [...runnerAnswers],
    'interrogate reviewers': [...reviewerAnswers]
  }
  h.ctx.ui.select = async (label, choices) => {
    if (label === 'Reasoning budget') return choices[0]
    if (choices.includes('Keep current')) return 'Keep current'
    prompts.push(label)
    expect(choices).toContain('inherit-parent')
    return answers[label.split(' (needs')[0] ?? '']?.shift()
  }
  await h.cmd('setup-pstack')
  const asked = (role: string) => prompts.filter((label) => label.startsWith(`${role} (needs a model)`)).length
  expect(asked('arena runners')).toBe(runnerAnswers.length)
  expect(asked('interrogate reviewers')).toBe(reviewerAnswers.length)
  const saved = await savedConfig()
  expect(saved.roles['arena runners']).toStrictEqual(['inherit-parent', 'anthropic/claude'])
  expect(saved.roles['interrogate reviewers']).toStrictEqual(['google/gemini'])
  expect(saved.roles['bug-fix']).toStrictEqual(['anthropic/claude'])
})

test('leaving a role that needs a model unanswered saves nothing', async () => {
  cleanConfigs()
  const h = host({ confirm: true })
  h.ctx.ui.select = async (label, choices) => {
    if (label === 'Reasoning budget' || choices.includes('Keep current')) return choices[0]
    return undefined
  }
  await h.cmd('setup-pstack')
  await expect(() => readFile(canonicalFile)).rejects.toThrow()
  expect(h.notifications.join('\n')).not.toMatch(/^Saved/m)
})

test('show lists the roles that need a model and a role whose saved model is no longer available', async () => {
  cleanConfigs()
  const h = host()
  withModels(h, ['anthropic', 'claude-opus-6-0'], ['google', 'gemini-4-neon'])
  await h.cmd('setup-pstack', 'show')
  const fresh = shownJson(h)
  expect(fresh.source).toBe('defaults')
  expect(fresh.unresolved).toContain('feature, refactoring')
  expect(fresh.config.roles['arena cross-judge pool']).toStrictEqual(['google/gemini-4-neon'])
  expect(fresh.config.roles['bug-fix']).toStrictEqual(['inherit-parent'])
  await store(canonicalFile, { defaults: 3, budget: 'large', roles: chosenRoles({ 'bug-fix': ['openai/gone'] }) })
  await h.cmd('setup-pstack', 'show')
  const stale = shownJson(h)
  expect(stale.unresolved).toContain('bug-fix')
  expect(stale.config.roles['bug-fix']).toStrictEqual(['openai/gone'])
})
