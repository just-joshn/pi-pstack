import type { Model } from '@earendil-works/pi-ai'
import { expect, it } from 'vitest'
import { parseHeartbeat } from '../../src/heartbeat.ts'
import { type ModelSettings, parseSettings, selectModel, suggestedChoices, validateChoices } from '../../src/models.ts'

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

it('rejects invalid configuration, extra seats and non-panel Fable', () => {
  expect(() => parseSettings({ budget: 'unlimited', roles: {} })).toThrow(/budget/)
  expect(() => parseSettings({ budget: 'large', roles: { 'bug-fix': ['x', 'y'] } })).toThrow(/bug-fix/)
  expect(() => parseSettings(false)).toThrow(/models object/)
  expect(validateChoices({ 'bug-fix': ['relay/unavailable:high'] }, catalog)).toMatch(/unavailable/)
  expect(() => selectModel(defaults, catalog, opus, 'off', 'bug-fix', 1, 0)).toThrow(/no seat/)
  expect(() =>
    selectModel(
      { ...defaults, roles: { 'bug-fix': ['relay/anthropic/claude-fable-5-2'] } },
      catalog,
      opus,
      'off',
      'bug-fix',
      0,
      0
    )
  ).toThrow(/outside a panel/)
  expect(selectModel(defaults, [], opus, 'off', 'swarm workers', 0, 0).notice).toMatch(/Used parent model/)
})
it('accepts a checkable local heartbeat descriptor and rejects unsafe bounds', () => {
  expect(parseHeartbeat('5m Tests pass')).toEqual({ interval: 300_000, predicate: 'Tests pass' })
  expect(() => parseHeartbeat('25h Too long')).toThrow(/24-hour/)
  expect(() => parseHeartbeat('5m')).toThrow(/exit condition/)
})
