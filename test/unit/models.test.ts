import type { Model } from '@earendil-works/pi-ai'
import { expect, it } from 'vitest'
import { parseHeartbeat } from '../../src/heartbeat.ts'
import {
  type ModelSettings,
  parseSettings,
  requestModel,
  selectModel,
  suggestedChoices,
  validateChoices
} from '../../src/models.ts'

function model(provider: string, id: string): Model<'openai-completions'> {
  return {
    provider,
    id,
    name: id,
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1',
    reasoning: true,
    thinkingLevelMap: { off: 'off', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
    input: ['text'],
    contextWindow: 20_000,
    maxTokens: 1000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  }
}

const opus = model('anthropic', 'claude-opus-5-5')
const fable = model('relay', 'anthropic/claude-fable-5-2')
const gemini = model('google', 'gemini-4-neon')
const catalog = [opus, fable, gemini]
const defaults: ModelSettings = { defaults: 3, budget: 'large', roles: {} }

const routineAdjustment = -4
it('retains early Pi selectors, panel order, and aliased seats', () => {
  const settings = parseSettings({
    budget: 'small',
    roles: {
      'arena runners': ['auto', 'relay/anthropic/claude-fable-5-2', 'google/gemini-4-neon'],
      'old role': ['auto']
    }
  })
  expect(settings.defaults).toBe(0)
  expect(suggestedChoices(settings, catalog, 'small')['arena runners']).toEqual([
    'auto',
    'relay/anthropic/claude-fable-5-2:low',
    'google/gemini-4-neon:medium'
  ])
  expect(selectModel(settings, catalog, opus, 'max', 'arena runners', 0, -1).effort).toBe('xhigh')
  expect(selectModel(settings, catalog, opus, 'off', 'arena runners', 2, routineAdjustment).effort).toBe('medium')
})

it('keeps role-specific efforts and clamps adjustments to the supported ladder', () => {
  expect(suggestedChoices(defaults, catalog, 'medium')['arena cross-judge pool']).toEqual([
    'anthropic/claude-opus-5-5:medium',
    'google/gemini-4-neon:high'
  ])
  expect(selectModel(defaults, catalog, opus, 'off', 'bug-fix', 0, 1).effort).toBe('xhigh')
  expect(selectModel(defaults, catalog, opus, 'off', 'judgment and prose', 0, -1).effort).toBe('high')
  expect(selectModel(defaults, catalog, opus, 'off', 'arena runners', 0, 1).model).toBe(fable)
})

it('chooses the first available judge from a different vendor', () => {
  const settings = parseSettings({
    defaults: 3,
    budget: 'large',
    roles: { 'arena cross-judge pool': ['auto', 'relay/anthropic/claude-fable-5-2', 'google/gemini-4-neon'] }
  })
  expect(selectModel(settings, catalog, opus, 'off', 'arena cross-judge pool', 0, 0).model).toBe(gemini)
  expect(() => selectModel(settings, [opus, fable], opus, 'off', 'arena cross-judge pool', 0, 0)).toThrow(
    /another vendor/
  )
})

it.each([
  ['amazon-bedrock', 'us.anthropic.claude-fable-5-2-v1:0'],
  ['amazon-bedrock', 'anthropic.claude-opus-5-5-v1:0']
])('treats the Bedrock Claude ID %s/%s as the same vendor as a Claude parent', (provider, id) => {
  const bedrock = model(provider, id)
  const local = [opus, bedrock, gemini]
  const pool = (first: string) =>
    parseSettings({ budget: 'large', roles: { 'arena cross-judge pool': [first, 'google/gemini-4-neon'] } })
  const judge = (settings: ModelSettings, parent: typeof opus) =>
    selectModel(settings, local, parent, 'off', 'arena cross-judge pool', 0, 0).model
  expect(judge(pool(`${provider}/${id}`), opus)).toBe(gemini)
  expect(judge(pool('anthropic/claude-opus-5-5'), bedrock)).toBe(gemini)
})

it('keeps aliases and missing models out of the judge pool draft and rejects alias judges', () => {
  const plain = model('fixture', 'fixture-model')
  const stored = parseSettings({
    budget: 'large',
    roles: { 'arena cross-judge pool': ['auto', 'google/gemini-4-neon'] }
  })
  expect(suggestedChoices(defaults, [plain], 'large')['arena cross-judge pool']).toEqual([])
  expect(suggestedChoices(stored, catalog, 'large')['arena cross-judge pool']).toEqual(['google/gemini-4-neon:xhigh'])
  expect(parseSettings({ budget: 'large', roles: { 'arena cross-judge pool': [] } }).roles).toEqual({
    'arena cross-judge pool': []
  })
  expect(validateChoices({ 'arena cross-judge pool': ['inherit-parent'] }, catalog)).toMatch(
    /arena cross-judge pool: inherit-parent never judges/
  )
  expect(validateChoices({ 'bug-fix': ['auto'], 'arena cross-judge pool': [] }, catalog)).toBeUndefined()
})

it('resolves colon-bearing model IDs with an optional final effort and prefers exact catalog IDs', () => {
  const tagged = model('ollama', 'qwen3:30b')
  const bedrock = model('bedrock', 'anthropic.claude-v1:0')
  const plain = model('ollama', 'qwen')
  const literal = model('ollama', 'qwen:high')
  const local = [opus, gemini, tagged, bedrock, plain, literal]
  const pick = (value: string, role: 'bug-fix' | 'arena cross-judge pool' = 'bug-fix') =>
    selectModel(parseSettings({ budget: 'large', roles: { [role]: [value] } }), local, opus, 'off', role, 0, 0)
  expect(pick('ollama/qwen3:30b')).toMatchObject({ model: tagged, effort: 'xhigh' })
  expect(pick('ollama/qwen3:30b:low')).toMatchObject({ model: tagged, effort: 'low' })
  expect(pick('bedrock/anthropic.claude-v1:0:medium')).toMatchObject({ model: bedrock, effort: 'medium' })
  expect(pick('ollama/qwen:high')).toMatchObject({ model: literal, effort: 'xhigh' })
  expect(pick('ollama/qwen:high:low')).toMatchObject({ model: literal, effort: 'low' })
  expect(pick('ollama/qwen:medium')).toMatchObject({ model: plain, effort: 'medium' })
  expect(pick('ollama/qwen3:30b:low', 'arena cross-judge pool')).toMatchObject({ model: tagged, effort: 'low' })
  expect(validateChoices({ 'bug-fix': ['ollama/qwen3:30b:low'], 'swarm workers': ['ollama/qwen:high'] }, local)).toBe(
    undefined
  )
  expect(validateChoices({ 'bug-fix': ['ollama/qwen3:30b:max'] }, local)).toMatch(/unavailable/)
  const suggested = suggestedChoices(
    parseSettings({ budget: 'large', roles: { 'bug-fix': ['ollama/qwen:high'] } }),
    local,
    'large'
  )
  expect(suggested['bug-fix']).toEqual(['ollama/qwen:high:xhigh'])
  expect(pick(suggested['bug-fix']?.[0] ?? '')).toMatchObject({ model: literal, effort: 'xhigh' })
})

it('honors a configured non-panel Fable choice without changing defaults', () => {
  const settings = parseSettings({ budget: 'large', roles: { 'bug-fix': ['relay/anthropic/claude-fable-5-2:high'] } })
  expect(selectModel(settings, catalog, opus, 'off', 'bug-fix', 0, 0)).toMatchObject({ model: fable, effort: 'high' })
  expect(selectModel(defaults, catalog, opus, 'off', 'bug-fix', 0, 0).model).toBe(opus)
  expect(suggestedChoices(defaults, catalog, 'large')['bug-fix']).toEqual(['anthropic/claude-opus-5-5:xhigh'])
})

it('preserves the chosen model when adding effort would collide with a literal model ID', () => {
  const plain = model('ollama', 'qwen')
  const tagged = model('ollama', 'qwen:high')
  const local = [plain, tagged]
  const current = parseSettings({ budget: 'medium', roles: { 'bug-fix': ['ollama/qwen'] } })
  const saved = parseSettings({ ...current, roles: suggestedChoices(current, local, 'medium') })

  expect(validateChoices(saved.roles, local)).toBeUndefined()
  expect(selectModel(saved, local, opus, 'off', 'bug-fix', 0, 0)).toMatchObject({ model: plain, effort: 'high' })
})

it('rejects invalid configuration and extra seats', () => {
  expect(() => parseSettings({ budget: 'unlimited', roles: {} })).toThrow(/budget/)
  expect(() => parseSettings({ budget: 'large', roles: { 'bug-fix': ['x', 'y'] } })).toThrow(/bug-fix/)
  expect(() => parseSettings(false)).toThrow(/models object/)
  expect(validateChoices({ 'bug-fix': ['relay/unavailable:high'] }, catalog)).toMatch(/unavailable/)
  expect(() => selectModel(defaults, catalog, opus, 'off', 'bug-fix', 1, 0)).toThrow(/no seat/)
  expect(selectModel(defaults, [], opus, 'off', 'swarm workers', 0, 0).notice).toMatch(/Used parent model/)
})
it('accepts a checkable local heartbeat descriptor and rejects unsafe bounds', () => {
  expect(parseHeartbeat('5m Tests pass')).toEqual({ interval: 300_000, predicate: 'Tests pass' })
  expect(() => parseHeartbeat('25h Too long')).toThrow(/24-hour/)
  expect(() => parseHeartbeat('5m')).toThrow(/exit condition/)
})

it('keeps a named judge from the parent vendor out of the judge lane', () => {
  const judge = selectModel(defaults, catalog, opus, 'off', 'arena cross-judge pool', 0, 0)
  expect(requestModel('relay/anthropic/claude-fable-5-2', 'arena cross-judge pool', judge, catalog, opus)).toEqual({
    ...judge,
    notice: "relay/anthropic/claude-fable-5-2 shares the parent's vendor, so it cannot judge. Used the judge pool."
  })
  expect(requestModel('google/gemini-4-neon:high', 'arena cross-judge pool', judge, catalog, opus)).toMatchObject({
    model: gemini
  })
})
